/**
 * A small, read-only IMAP client.
 *
 * It only ever sends: LOGIN, CAPABILITY (skipped when the greeting already
 * listed capabilities), LIST, EXAMINE (read-only select), FETCH / UID FETCH
 * with BODY.PEEK (never marks mail as read), UID SEARCH, and LOGOUT.
 * There is deliberately no code path that sends STORE, COPY, MOVE, EXPUNGE,
 * DELETE, CREATE, RENAME or SELECT (read-write).
 *
 * One narrow exception: a client made with `appendFolder` may APPEND a new
 * message to that one folder (the Sent folder), so a copy of mail the connector
 * just sent is saved the way a normal mail app saves it. It still can't change,
 * move or delete anything that's already in the mailbox, and every other client
 * (all the reading tools) is made without it.
 */

export interface ByteStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close?: () => Promise<void> | void;
}

export type Connector = () => Promise<ByteStream>;

/** One server response: the text of its line(s) with literals cut out, plus those literals. */
export interface ImapResponse {
  /** "*" for untagged, "+" for continuation, or the command tag. */
  tag: string;
  /** Full line text after the tag, with each literal replaced by a `\u0000{index}\u0000` marker. */
  text: string;
  literals: Uint8Array[];
}

const ALLOWED_COMMANDS = new Set([
  "CAPABILITY",
  "LOGIN",
  "LIST",
  "EXAMINE",
  "FETCH",
  "UID SEARCH",
  "UID FETCH",
  "LOGOUT",
  "NOOP",
]);

const HEADER_FETCH =
  "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO)])";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const latin1 = new TextDecoder("latin1");

export class ImapError extends Error {
  constructor(message: string, readonly kind: "auth" | "protocol" | "network" | "no" = "protocol") {
    super(message);
  }
}

/** Buffered reader over a byte stream that yields CRLF-terminated lines and fixed-size chunks. */
class ByteReader {
  // Unread bytes are buf[start..end). The buffer doubles as it grows, so large messages aren't recopied per chunk.
  private buf = new Uint8Array(16 * 1024);
  private start = 0;
  private end = 0;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  private async fill(): Promise<void> {
    const { value, done } = this.done ? { value: undefined, done: true } : await this.reader.read();
    if (done || !value) {
      this.done = true;
      throw new ImapError("Mail server closed the connection", "network");
    }
    const unread = this.end - this.start;
    if (this.end + value.length > this.buf.length) {
      const needed = unread + value.length;
      const target = needed > this.buf.length ? new Uint8Array(Math.max(needed, this.buf.length * 2)) : this.buf;
      target.set(this.buf.subarray(this.start, this.end));
      this.buf = target;
      this.start = 0;
      this.end = unread;
    }
    this.buf.set(value, this.end);
    this.end += value.length;
  }

  async readLine(): Promise<string> {
    let scanned = 0;
    for (;;) {
      for (let i = this.start + scanned; i + 1 < this.end; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          // IMAP lines are mostly ASCII; latin1 keeps every byte as one char.
          const line = latin1.decode(this.buf.subarray(this.start, i));
          this.start = i + 2;
          return line;
        }
      }
      scanned = Math.max(0, this.end - this.start - 1);
      await this.fill();
    }
  }

  async readBytes(n: number): Promise<Uint8Array> {
    while (this.end - this.start < n) await this.fill();
    const out = this.buf.slice(this.start, this.start + n);
    this.start += n;
    return out;
  }

  async cancel() {
    try {
      await this.reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

/** Quote a string as an IMAP quoted string, or return null if it needs a literal. */
export function quoteImap(value: string): string | null {
  if (/[\r\n\u0000]/.test(value)) throw new ImapError("Search text can't contain line breaks");
  // Non-ASCII must go as a literal.
  if (/[^\x20-\x7e]/.test(value)) return null;
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/** A piece of a command: plain ASCII text, a string sent quoted or as a literal, or raw bytes sent as a literal. */
export type Arg = string | { str: string } | { bytes: Uint8Array };

export class ImapClient {
  private reader!: ByteReader;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private stream!: ByteStream;
  private tagCounter = 0;
  capabilities = new Set<string>();

  private appendFolder?: string;

  constructor(private connector: Connector, private timeoutMs = 20000, opts: { appendFolder?: string } = {}) {
    this.appendFolder = opts.appendFolder?.trim() || undefined;
  }

  async connect(): Promise<void> {
    this.stream = await this.withTimeout(this.connector(), "connecting to the mail server");
    this.reader = new ByteReader(this.stream.readable);
    this.writer = this.stream.writable.getWriter();
    const greeting = await this.withTimeout(this.readResponse(), "waiting for the mail server");
    if (greeting.tag !== "*" || !/^(OK|PREAUTH)\b/i.test(greeting.text)) {
      throw new ImapError("Unexpected greeting from the mail server", "protocol");
    }
    parseCapabilityList(greeting.text, this.capabilities);
  }

  private withTimeout<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
      p.finally(() => clearTimeout(timer)),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new ImapError(`Timed out ${what}`, "network")), this.timeoutMs);
      }),
    ]);
  }

  /** Read one full response (a line plus any literals it announces). */
  async readResponse(): Promise<ImapResponse> {
    let line = await this.reader.readLine();
    const literals: Uint8Array[] = [];
    let text = "";
    for (;;) {
      const m = /\{(\d+)\+?\}$/.exec(line);
      if (!m) {
        text += line;
        break;
      }
      const size = Number(m[1]);
      if (size > 25 * 1024 * 1024) throw new ImapError("Message too large to read", "protocol");
      text += line.slice(0, m.index) + `\u0000${literals.length}\u0000`;
      literals.push(await this.reader.readBytes(size));
      line = await this.reader.readLine();
    }
    let tag: string;
    let rest: string;
    if (text.startsWith("+")) {
      tag = "+";
      rest = text.slice(1).trimStart();
    } else {
      const sp = text.indexOf(" ");
      tag = sp === -1 ? text : text.slice(0, sp);
      rest = sp === -1 ? "" : text.slice(sp + 1);
    }
    return { tag, text: rest, literals };
  }

  /**
   * Send a command and collect untagged responses until its tagged completion.
   * Arguments given as {str} are sent as quoted strings or synchronizing literals.
   */
  async command(name: string, args: Arg[] = [], opts: { secret?: boolean } = {}): Promise<ImapResponse[]> {
    if (name === "APPEND") {
      const target = args[0];
      if (!this.appendFolder || typeof target === "string" || !("str" in target) || target.str !== encodeMailboxName(this.appendFolder)) {
        throw new ImapError("Command APPEND is not allowed (read-only client)");
      }
    } else if (!ALLOWED_COMMANDS.has(name)) {
      throw new ImapError(`Command ${name} is not allowed (read-only client)`);
    }
    const tag = `A${++this.tagCounter}`;
    // Build segments: each segment ends where a literal must be sent.
    const segments: { text: string; literal?: Uint8Array }[] = [];
    let current = `${tag} ${name}`;
    for (const a of args) {
      if (typeof a === "string") {
        current += " " + a;
      } else if ("bytes" in a) {
        segments.push({ text: current + ` {${a.bytes.length}}`, literal: a.bytes });
        current = "";
      } else {
        const q = quoteImap(a.str);
        if (q !== null) current += " " + q;
        else {
          const bytes = encoder.encode(a.str);
          segments.push({ text: current + ` {${bytes.length}}`, literal: bytes });
          current = "";
        }
      }
    }
    segments.push({ text: current });

    const untagged: ImapResponse[] = [];
    for (const seg of segments) {
      await this.writer.write(encoder.encode(seg.text + "\r\n"));
      if (seg.literal) {
        // Wait for the continuation before sending literal bytes.
        for (;;) {
          const r = await this.withTimeout(this.readResponse(), "waiting for the mail server");
          if (r.tag === "+") break;
          if (r.tag === tag) throw this.failure(name, r, opts.secret);
          untagged.push(r);
        }
        await this.writer.write(seg.literal);
      }
    }
    return this.finish(tag, name, untagged, opts.secret);
  }

  /** Collect untagged responses until the tagged completion. */
  private async finish(tag: string, name: string, untagged: ImapResponse[] = [], secret?: boolean): Promise<ImapResponse[]> {
    for (;;) {
      const r = await this.withTimeout(this.readResponse(), "waiting for the mail server");
      if (r.tag === tag) {
        if (/^OK\b/i.test(r.text)) return untagged;
        throw this.failure(name, r, secret);
      }
      if (r.tag === "*" && /^BYE\b/i.test(r.text) && name !== "LOGOUT") {
        throw new ImapError("Mail server ended the session", "network");
      }
      untagged.push(r);
    }
  }

  /** Send several read commands at once, so together they cost one round-trip. Plain-text arguments only. */
  async pipeline(commands: { name: "FETCH" | "UID FETCH" | "UID SEARCH"; args: string[] }[]): Promise<ImapResponse[][]> {
    const sent = commands.map((c) => ({ ...c, tag: `A${++this.tagCounter}` }));
    await this.writer.write(encoder.encode(sent.map((c) => `${c.tag} ${c.name} ${c.args.join(" ")}\r\n`).join("")));
    const out: ImapResponse[][] = [];
    for (const c of sent) out.push(await this.finish(c.tag, c.name));
    return out;
  }

  private failure(name: string, r: ImapResponse, secret?: boolean): ImapError {
    if (name === "LOGIN") {
      return new ImapError(
        "iCloud refused the sign-in. Check the iCloud username and app-specific password secrets.",
        "auth",
      );
    }
    const detail = secret ? "" : `: ${r.text.replace(/\u0000\d+\u0000/g, "").slice(0, 200)}`;
    return new ImapError(`Mail server said no to ${name}${detail}`, "no");
  }

  async login(user: string, password: string) {
    // Many servers list their capabilities in the greeting, which saves a round-trip.
    if (![...this.capabilities].some((c) => c.startsWith("IMAP4"))) {
      const caps = await this.command("CAPABILITY");
      for (const r of caps) parseCapabilityList(r.text, this.capabilities);
    }
    await this.command("LOGIN", [{ str: user }, { str: password }], { secret: true });
  }

  async listFolders(): Promise<{ name: string; flags: string[] }[]> {
    const res = await this.command("LIST", ['""', '"*"']);
    const out: { name: string; flags: string[] }[] = [];
    for (const r of res) {
      const m = /^LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.*)$/i.exec(r.text);
      if (!m) continue;
      const flags = m[1].split(/\s+/).filter(Boolean);
      if (flags.some((f) => f.toLowerCase() === "\\noselect")) continue;
      out.push({ name: decodeMailboxName(parseAstring(m[2], r.literals)), flags });
    }
    return out;
  }

  /** Open a folder read-only. Returns EXISTS, UIDVALIDITY and UIDNEXT. */
  async examine(folder: string): Promise<MailboxStatus> {
    const res = await this.command("EXAMINE", [{ str: encodeMailboxName(folder) }]);
    const status: MailboxStatus = { exists: 0, uidvalidity: 0, uidnext: 0 };
    for (const r of res) {
      const exists = /^(\d+) EXISTS/i.exec(r.text);
      if (exists) status.exists = Number(exists[1]);
      const validity = /\[UIDVALIDITY (\d+)\]/i.exec(r.text);
      if (validity) status.uidvalidity = Number(validity[1]);
      const next = /\[UIDNEXT (\d+)\]/i.exec(r.text);
      if (next) status.uidnext = Number(next[1]);
    }
    return status;
  }

  /** UID SEARCH with prepared criteria. Returns UIDs ascending. */
  async search(criteria: Arg[]): Promise<number[]> {
    const nonAscii = criteria.some((c) => typeof c !== "string" && "str" in c && /[^\x20-\x7e]/.test(c.str));
    const args: Arg[] = nonAscii ? ["CHARSET", "UTF-8", ...criteria] : criteria;
    return parseSearch(await this.command("UID SEARCH", args));
  }

  /** Fetch headers for a set of UIDs (does not mark as read). */
  async fetchHeaders(uids: number[]): Promise<FetchedMessage[]> {
    if (!uids.length) return [];
    return parseFetches(await this.command("UID FETCH", [uids.join(","), HEADER_FETCH]));
  }

  /** Fetch headers for a range of sequence numbers; optionally also list unread UIDs in the same round-trip. */
  async fetchWindow(from: number, to: number, withUnseen: boolean): Promise<{ messages: FetchedMessage[]; unseen?: number[] }> {
    const [fetched, unseen] = await this.pipeline([
      { name: "FETCH", args: [`${from}:${to}`, HEADER_FETCH] },
      ...(withUnseen ? [{ name: "UID SEARCH" as const, args: ["UNSEEN"] }] : []),
    ]);
    return { messages: parseFetches(fetched), unseen: unseen && parseSearch(unseen) };
  }

  /** In one round-trip: current flags of known messages, headers from `newFrom` up, and unread UIDs. */
  async refresh(known: number[], newFrom: number | null, withUnseen: boolean) {
    const commands: Parameters<ImapClient["pipeline"]>[0] = [];
    if (known.length) commands.push({ name: "UID FETCH", args: [known.join(","), "(UID FLAGS)"] });
    if (newFrom !== null) commands.push({ name: "UID FETCH", args: [`${newFrom}:*`, HEADER_FETCH] });
    if (withUnseen) commands.push({ name: "UID SEARCH", args: ["UNSEEN"] });
    const results = commands.length ? await this.pipeline(commands) : [];
    const flags = known.length ? parseFetches(results.shift()!) : [];
    // "n:*" always includes the last message, even when its UID is below n.
    const added = newFrom !== null ? parseFetches(results.shift()!).filter((m) => m.uid >= newFrom) : [];
    return { flags, added, unseen: withUnseen ? parseSearch(results.shift()!) : undefined };
  }

  /** Fetch a whole raw message, capped at maxBytes (does not mark as read). */
  async fetchRaw(uid: number, maxBytes: number): Promise<FetchedMessage | null> {
    const res = await this.command("UID FETCH", [
      String(uid),
      `(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[]<0.${maxBytes}>)`,
    ]);
    for (const r of res) {
      const m = parseFetch(r);
      if (m && m.uid === uid) return m;
    }
    return null;
  }

  /** Fetch several raw messages in one command, each capped at maxBytes (does not mark as read). */
  async fetchRawMany(uids: number[], maxBytes: number): Promise<FetchedMessage[]> {
    if (!uids.length) return [];
    return parseFetches(
      await this.command("UID FETCH", [uids.join(","), `(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[]<0.${maxBytes}>)`]),
    );
  }

  /**
   * Save a copy of a message that was just sent into the Sent folder, marked as read.
   * Only works on a client made with appendFolder, and only into that folder.
   */
  async appendSent(folder: string, raw: Uint8Array): Promise<void> {
    if (!this.appendFolder || folder !== this.appendFolder) {
      throw new ImapError("Command APPEND is not allowed (read-only client)");
    }
    await this.command("APPEND", [{ str: encodeMailboxName(folder) }, "(\\Seen)", { bytes: raw }]);
  }

  async logout() {
    // Send LOGOUT and close without waiting for BYE: the TCP close is enough, and
    // waiting on a slow server only adds latency after the useful work is done.
    try {
      const tag = `A${++this.tagCounter}`;
      await this.writer?.write(encoder.encode(`${tag} LOGOUT\r\n`));
    } catch {
      /* ignore */
    }
    await this.close();
  }

  async close() {
    try {
      await this.writer?.close();
    } catch {
      /* ignore */
    }
    await this.reader?.cancel();
    try {
      await this.stream?.close?.();
    } catch {
      /* ignore */
    }
  }
}

export interface FetchedMessage {
  uid: number;
  flags: string[];
  internalDate?: string;
  size?: number;
  /** The BODY[...] literal: header block or full raw message. */
  body?: Uint8Array;
}

function parseFetches(res: ImapResponse[]): FetchedMessage[] {
  return res.map(parseFetch).filter((m): m is FetchedMessage => m !== null);
}

function parseSearch(res: ImapResponse[]): number[] {
  const uids: number[] = [];
  for (const r of res) {
    const m = /^SEARCH(?: (.*))?$/i.exec(r.text);
    if (m?.[1]) uids.push(...m[1].trim().split(/\s+/).map(Number).filter(Number.isFinite));
  }
  return uids.sort((a, b) => a - b);
}

/** Parse an untagged "n FETCH (...)" response. */
export function parseFetch(r: ImapResponse): FetchedMessage | null {
  if (r.tag !== "*") return null;
  const m = /^\d+ FETCH \((.*)\)$/is.exec(r.text);
  if (!m) return null;
  const inner = m[1];
  const uid = /\bUID (\d+)/i.exec(inner);
  if (!uid) return null;
  const flags = /\bFLAGS \(([^)]*)\)/i.exec(inner);
  const date = /\bINTERNALDATE "([^"]*)"/i.exec(inner);
  const size = /\bRFC822\.SIZE (\d+)/i.exec(inner);
  const body = /\bBODY\[[^\]]*\](?:<\d+>)? (?:\u0000(\d+)\u0000|"((?:[^"\\]|\\.)*)"|NIL)/i.exec(inner);
  let bodyBytes: Uint8Array | undefined;
  if (body) {
    if (body[1] !== undefined) bodyBytes = r.literals[Number(body[1])];
    else if (body[2] !== undefined) bodyBytes = encoder.encode(body[2].replace(/\\(.)/g, "$1"));
  }
  return {
    uid: Number(uid[1]),
    flags: flags ? flags[1].split(/\s+/).filter(Boolean) : [],
    internalDate: date?.[1],
    size: size ? Number(size[1]) : undefined,
    body: bodyBytes,
  };
}

/** Parse an IMAP astring (atom, quoted string or literal marker). */
export function parseAstring(s: string, literals: Uint8Array[]): string {
  s = s.trim();
  const lit = /^\u0000(\d+)\u0000$/.exec(s);
  if (lit) return decoder.decode(literals[Number(lit[1])]);
  if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\(.)/g, "$1");
  return s;
}

/** Decode IMAP "modified UTF-7" mailbox names (RFC 3501 5.1.3). */
export function decodeMailboxName(name: string): string {
  return name.replace(/&([^-]*)-/g, (_, b64: string) => {
    if (b64 === "") return "&";
    const std = b64.replace(/,/g, "/");
    const bin = atob(std + "===".slice((std.length + 3) % 4));
    let out = "";
    for (let i = 0; i + 1 < bin.length; i += 2) out += String.fromCharCode((bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1));
    return out;
  });
}

/** Encode a mailbox name to modified UTF-7. */
export function encodeMailboxName(name: string): string {
  let out = "";
  let pending = "";
  const flush = () => {
    if (!pending) return;
    let bin = "";
    for (const ch of pending) {
      const c = ch.charCodeAt(0);
      bin += String.fromCharCode(c >> 8, c & 0xff);
    }
    out += "&" + btoa(bin).replace(/=+$/, "").replace(/\//g, ",") + "-";
    pending = "";
  };
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    const c = ch.charCodeAt(0);
    if (c >= 0x20 && c <= 0x7e) {
      flush();
      out += ch === "&" ? "&-" : ch;
    } else pending += ch;
  }
  flush();
  return out;
}

/** Format a Date as an IMAP search date, e.g. 1-Dec-2026. */
export function imapDate(d: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getUTCDate()}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

export interface MailboxStatus {
  exists: number;
  uidvalidity: number;
  uidnext: number;
}

function parseCapabilityList(text: string, into: Set<string>) {
  const tagged = /\[CAPABILITY ([^\]]+)\]/i.exec(text);
  const plain = /^CAPABILITY (.*)$/i.exec(text);
  const list = tagged?.[1] ?? plain?.[1];
  if (!list) return;
  list.split(/\s+/).forEach((c) => {
    if (c) into.add(c.toUpperCase());
  });
}
