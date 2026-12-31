/**
 * A small IMAP client.
 *
 * By default it is read-only: LOGIN, CAPABILITY, LIST, STATUS, EXAMINE
 * (read-only select), UID SEARCH, UID FETCH with BODY.PEEK (never marks mail
 * as read), and LOGOUT. Reading tools always use this default client.
 *
 * A client made with `appendFolder` may APPEND a new message to that one
 * folder (the Sent folder), so a copy of mail the connector just sent is
 * saved the way a normal mail app saves it.
 *
 * A client made with `write: true` may also SELECT, STORE, COPY, MOVE,
 * EXPUNGE, APPEND, CREATE, RENAME and DELETE. Mutating tools use that mode.
 * Folder names and UIDs are validated before they reach the wire.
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

const READ_COMMANDS = new Set([
  "CAPABILITY",
  "LOGIN",
  "LIST",
  "STATUS",
  "EXAMINE",
  "UID SEARCH",
  "UID FETCH",
  "LOGOUT",
  "NOOP",
]);

const WRITE_COMMANDS = new Set([
  ...READ_COMMANDS,
  "SELECT",
  "UID STORE",
  "UID COPY",
  "UID MOVE",
  "EXPUNGE",
  "UID EXPUNGE",
  "APPEND",
  "CREATE",
  "DELETE",
  "RENAME",
  "CLOSE",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const latin1 = new TextDecoder("latin1");
const FETCH_CHUNK = 80;

function uidChunks(uids: number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < uids.length; i += FETCH_CHUNK) out.push(uids.slice(i, i + FETCH_CHUNK));
  return out;
}

export class ImapError extends Error {
  constructor(message: string, readonly kind: "auth" | "protocol" | "network" | "no" = "protocol") {
    super(message);
  }
}

/** Buffered reader over a byte stream that yields CRLF-terminated lines and fixed-size chunks. */
class ByteReader {
  private buf = new Uint8Array(65536);
  private start = 0;
  private end = 0;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  private available() {
    return this.end - this.start;
  }

  private compact() {
    if (this.start === 0) return;
    this.buf.copyWithin(0, this.start, this.end);
    this.end -= this.start;
    this.start = 0;
  }

  private ensure(extra: number) {
    if (this.buf.length - this.end >= extra) return;
    this.compact();
    if (this.buf.length - this.end >= extra) return;
    let cap = this.buf.length;
    while (cap - this.end < extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(this.start, this.end));
    this.end -= this.start;
    this.start = 0;
    this.buf = next;
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const { value, done } = await this.reader.read();
    if (done) {
      this.done = true;
      return false;
    }
    if (value && value.length) {
      this.ensure(value.length);
      this.buf.set(value, this.end);
      this.end += value.length;
    }
    return true;
  }

  async readLine(): Promise<string> {
    for (;;) {
      for (let i = this.start; i + 1 < this.end; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const line = this.buf.subarray(this.start, i);
          this.start = i + 2;
          // IMAP lines are mostly ASCII; latin1 keeps every byte as one char.
          return latin1.decode(line);
        }
      }
      if (!(await this.fill())) throw new ImapError("Mail server closed the connection", "network");
    }
  }

  async readBytes(n: number): Promise<Uint8Array> {
    while (this.available() < n) {
      if (!(await this.fill())) throw new ImapError("Mail server closed the connection", "network");
    }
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
  lastTagged = "";

  private appendFolder?: string;
  private write: boolean;

  constructor(private connector: Connector, private timeoutMs = 20000, opts: { appendFolder?: string; write?: boolean } = {}) {
    this.appendFolder = opts.appendFolder?.trim() || undefined;
    this.write = opts.write === true;
  }

  async connect(): Promise<void> {
    this.stream = await this.withTimeout(this.connector(), "connecting to the mail server");
    this.reader = new ByteReader(this.stream.readable);
    this.writer = this.stream.writable.getWriter();
    const greeting = await this.withTimeout(this.readResponse(), "waiting for the mail server");
    if (greeting.tag !== "*" || !/^(OK|PREAUTH)\b/i.test(greeting.text)) {
      throw new ImapError("Unexpected greeting from the mail server", "protocol");
    }
  }

  private withTimeout<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
      p.finally(() => clearTimeout(timer)),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          void this.close();
          reject(new ImapError(`Timed out ${what}`, "network"));
        }, this.timeoutMs);
      }),
    ]);
  }

  private assertAllowed(name: string, args: Arg[] = []) {
    if (name === "APPEND") {
      const target = args[0];
      const folder = typeof target !== "string" && target && "str" in target ? target.str : null;
      const sentOk = !!this.appendFolder && folder === encodeMailboxName(this.appendFolder);
      if (!this.write && !sentOk) {
        throw new ImapError("Command APPEND is not allowed (read-only client)");
      }
    } else if (this.write) {
      if (!WRITE_COMMANDS.has(name)) throw new ImapError(`Command ${name} is not allowed`);
    } else if (!READ_COMMANDS.has(name)) {
      throw new ImapError(`Command ${name} is not allowed (read-only client)`);
    }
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
    this.assertAllowed(name, args);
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
    for (;;) {
      const r = await this.withTimeout(this.readResponse(), "waiting for the mail server");
      if (r.tag === tag) {
        this.lastTagged = r.text;
        if (/^OK\b/i.test(r.text)) return untagged;
        throw this.failure(name, r, opts.secret);
      }
      if (r.tag === "*" && /^BYE\b/i.test(r.text) && name !== "LOGOUT") {
        throw new ImapError("Mail server ended the session", "network");
      }
      untagged.push(r);
    }
  }

  /**
   * Send several independent commands before reading replies.
   * Used for STATUS across folders so LIST counts are not N round-trips.
   */
  async pipeline(ops: { name: string; args?: Arg[] }[]): Promise<ImapResponse[][]> {
    if (!ops.length) return [];
    const pending: { tag: string; name: string; untagged: ImapResponse[] }[] = [];
    for (const op of ops) {
      this.assertAllowed(op.name, op.args ?? []);
      if ((op.args ?? []).some((a) => typeof a !== "string" && "bytes" in a)) {
        throw new ImapError("Pipelined commands can't include literals");
      }
      const tag = `A${++this.tagCounter}`;
      let line = `${tag} ${op.name}`;
      for (const a of op.args ?? []) {
        if (typeof a === "string") line += " " + a;
        else if ("str" in a) {
          const q = quoteImap(a.str);
          if (q === null) throw new ImapError("Pipelined commands can't include literals");
          line += " " + q;
        } else {
          throw new ImapError("Pipelined commands can't include literals");
        }
      }
      await this.writer.write(encoder.encode(line + "\r\n"));
      pending.push({ tag, name: op.name, untagged: [] });
    }
    const out: ImapResponse[][] = [];
    for (const item of pending) {
      for (;;) {
        const r = await this.withTimeout(this.readResponse(), "waiting for the mail server");
        if (r.tag === item.tag) {
          this.lastTagged = r.text;
          if (!/^OK\b/i.test(r.text)) throw this.failure(item.name, r);
          out.push(item.untagged);
          break;
        }
        if (r.tag === "*" && /^BYE\b/i.test(r.text)) {
          throw new ImapError("Mail server ended the session", "network");
        }
        item.untagged.push(r);
      }
    }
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
    const caps = await this.command("CAPABILITY");
    for (const r of caps) {
      const m = /^CAPABILITY (.*)$/i.exec(r.text);
      if (m) m[1].split(/\s+/).forEach((c) => this.capabilities.add(c.toUpperCase()));
    }
    await this.command("LOGIN", [{ str: user }, { str: password }], { secret: true });
    try {
      const after = await this.command("CAPABILITY");
      for (const r of after) {
        const m = /^CAPABILITY (.*)$/i.exec(r.text);
        if (m) m[1].split(/\s+/).forEach((c) => this.capabilities.add(c.toUpperCase()));
      }
    } catch {
      /* keep the pre-login capabilities */
    }
  }

  async listFolders(): Promise<{ name: string; flags: string[] }[]> {
    const parse = (res: ImapResponse[]) => {
      const out: { name: string; flags: string[] }[] = [];
      for (const r of res) {
        const m = /^LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.*)$/i.exec(r.text);
        if (!m) continue;
        const flags = m[1].split(/\s+/).filter(Boolean);
        if (flags.some((f) => f.toLowerCase() === "\\noselect")) continue;
        out.push({ name: decodeMailboxName(parseAstring(m[2], r.literals)), flags });
      }
      return out;
    };
    if (this.capabilities.has("SPECIAL-USE") || this.capabilities.has("LIST-EXTENDED")) {
      try {
        return parse(await this.command("LIST", ['""', '"*"', "RETURN", "(SPECIAL-USE)"]));
      } catch {
        /* fall through to a plain LIST */
      }
    }
    return parse(await this.command("LIST", ['""', '"*"']));
  }

  private parseStatus(res: ImapResponse[]): { messages: number; unseen: number } {
    let messages = 0;
    let unseen = 0;
    for (const r of res) {
      const m = /^STATUS\s+(?:"(?:[^"\\]|\\.)*"|[^\s]+)\s+\((.*)\)$/i.exec(r.text);
      if (!m) continue;
      const messagesM = /\bMESSAGES\s+(\d+)/i.exec(m[1]);
      const unseenM = /\bUNSEEN\s+(\d+)/i.exec(m[1]);
      if (messagesM) messages = Number(messagesM[1]);
      if (unseenM) unseen = Number(unseenM[1]);
    }
    return { messages, unseen };
  }

  /** Folder totals. Read-only. */
  async status(folder: string): Promise<{ messages: number; unseen: number }> {
    return this.parseStatus(await this.command("STATUS", [{ str: encodeMailboxName(folder) }, "(MESSAGES UNSEEN)"]));
  }

  /** STATUS for many folders in one pipelined burst. Failed folders are omitted. */
  async statusMany(folders: string[]): Promise<Map<string, { messages: number; unseen: number }>> {
    const out = new Map<string, { messages: number; unseen: number }>();
    if (!folders.length) return out;
    try {
      const replies = await this.pipeline(
        folders.map((folder) => ({ name: "STATUS", args: [{ str: encodeMailboxName(folder) }, "(MESSAGES UNSEEN)"] })),
      );
      folders.forEach((folder, i) => out.set(folder, this.parseStatus(replies[i] ?? [])));
    } catch {
      for (const folder of folders) {
        try {
          out.set(folder, await this.status(folder));
        } catch {
          /* STATUS isn't available on every folder */
        }
      }
    }
    return out;
  }

  /** Open a folder read-only. Returns the message count. */
  async examine(folder: string): Promise<number> {
    return this.openFolder("EXAMINE", folder);
  }

  /** Open a folder read-write. Only on a write client. */
  async select(folder: string): Promise<number> {
    return this.openFolder("SELECT", folder);
  }

  private async openFolder(cmd: "EXAMINE" | "SELECT", folder: string): Promise<number> {
    const res = await this.command(cmd, [{ str: encodeMailboxName(folder) }]);
    let exists = 0;
    for (const r of res) {
      const m = /^(\d+) EXISTS/i.exec(r.text);
      if (m) exists = Number(m[1]);
    }
    return exists;
  }

  /** UID SEARCH with prepared criteria. Returns UIDs ascending. */
  async search(criteria: Arg[]): Promise<number[]> {
    const nonAscii = criteria.some((c) => typeof c !== "string" && "str" in c && /[^\x20-\x7e]/.test(c.str));
    const args: Arg[] = nonAscii ? ["CHARSET", "UTF-8", ...criteria] : criteria;
    const res = await this.command("UID SEARCH", args);
    const uids: number[] = [];
    for (const r of res) {
      const m = /^SEARCH(?: (.*))?$/i.exec(r.text);
      if (m && m[1]) {
        for (const n of m[1].trim().split(/\s+/)) {
          const v = Number(n);
          if (Number.isFinite(v)) uids.push(v);
        }
      }
    }
    return uids.sort((a, b) => a - b);
  }

  /** Fetch headers for a set of UIDs (does not mark as read). */
  async fetchHeaders(uids: number[]): Promise<FetchedMessage[]> {
    const out: FetchedMessage[] = [];
    for (const chunk of uidChunks(uids)) {
      const res = await this.command("UID FETCH", [
        chunk.join(","),
        "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC BCC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)])",
      ]);
      out.push(...res.map(parseFetch).filter((m): m is FetchedMessage => m !== null));
    }
    return out;
  }

  /** Fetch a whole raw message, capped at maxBytes (does not mark as read). */
  async fetchRaw(uid: number, maxBytes: number): Promise<FetchedMessage | null> {
    const found = await this.fetchRawMany([uid], maxBytes);
    return found.find((m) => m.uid === uid) ?? null;
  }

  /** Fetch several raw messages in as few UID FETCH commands as possible. */
  async fetchRawMany(uids: number[], maxBytes: number): Promise<FetchedMessage[]> {
    const out: FetchedMessage[] = [];
    for (const chunk of uidChunks(uids)) {
      const res = await this.command("UID FETCH", [
        chunk.join(","),
        `(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[]<0.${maxBytes}>)`,
      ]);
      out.push(...res.map(parseFetch).filter((m): m is FetchedMessage => m !== null));
    }
    return out;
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

  /** APPEND a message. Write clients may append to any folder; Sent-copy clients only to their folder. */
  async append(folder: string, raw: Uint8Array, flags: string[] = []): Promise<number | null> {
    const flagList = flags.length ? `(${flags.join(" ")})` : "()";
    await this.command("APPEND", [{ str: encodeMailboxName(folder) }, flagList, { bytes: raw }]);
    const m = /\[APPENDUID\s+\d+\s+(\d+)\]/i.exec(this.lastTagged);
    return m ? Number(m[1]) : null;
  }

  async uidStore(uids: number[], op: "+FLAGS" | "-FLAGS" | "FLAGS" | "+X-GM-LABELS" | "-X-GM-LABELS", flags: string[]): Promise<void> {
    if (!uids.length) return;
    await this.command("UID STORE", [uids.join(","), op, `(${flags.join(" ")})`]);
  }

  async uidCopy(uids: number[], folder: string): Promise<void> {
    if (!uids.length) return;
    await this.command("UID COPY", [uids.join(","), { str: encodeMailboxName(folder) }]);
  }

  async uidMove(uids: number[], folder: string): Promise<void> {
    if (!uids.length) return;
    if (this.capabilities.has("MOVE")) {
      await this.command("UID MOVE", [uids.join(","), { str: encodeMailboxName(folder) }]);
      return;
    }
    await this.uidCopy(uids, folder);
    await this.uidStore(uids, "+FLAGS", ["\\Deleted"]);
    await this.expungeUids(uids);
  }

  async expungeUids(uids: number[]): Promise<void> {
    if (!uids.length) return;
    if (this.capabilities.has("UIDPLUS")) {
      await this.command("UID EXPUNGE", [uids.join(",")]);
      return;
    }
    await this.command("EXPUNGE");
  }

  async createFolder(folder: string): Promise<void> {
    await this.command("CREATE", [{ str: encodeMailboxName(folder) }]);
  }

  async deleteFolder(folder: string): Promise<void> {
    await this.command("DELETE", [{ str: encodeMailboxName(folder) }]);
  }

  async renameFolder(from: string, to: string): Promise<void> {
    await this.command("RENAME", [{ str: encodeMailboxName(from) }, { str: encodeMailboxName(to) }]);
  }

  /** Fetch BODYSTRUCTURE for attachment detection. Does not mark as read. */
  async fetchStructures(uids: number[]): Promise<{ uid: number; structure: string }[]> {
    const out: { uid: number; structure: string }[] = [];
    for (const chunk of uidChunks(uids)) {
      const res = await this.command("UID FETCH", [chunk.join(","), "(UID BODYSTRUCTURE)"]);
      for (const r of res) {
        if (r.tag !== "*") continue;
        const uid = /\bUID (\d+)/i.exec(r.text);
        const st = /\bBODYSTRUCTURE\s+(.*)$/i.exec(r.text);
        if (uid && st) out.push({ uid: Number(uid[1]), structure: st[1] });
      }
    }
    return out;
  }

  /**
   * Fetch one MIME part by IMAP section number (for example "2" or "1.2").
   * Uses BODY.PEEK so the message is not marked read. Caps the encoded bytes.
   */
  async fetchBodyPart(uid: number, section: string, maxBytes: number): Promise<FetchedMessage | null> {
    if (!/^[0-9]+(?:\.[0-9]+)*$/.test(section)) throw new ImapError("Invalid MIME part number");
    const cap = Math.max(1, Math.min(maxBytes, 25 * 1024 * 1024));
    const res = await this.command("UID FETCH", [
      String(uid),
      `(UID FLAGS RFC822.SIZE BODY.PEEK[${section}]<0.${cap}>)`,
    ]);
    return res.map(parseFetch).find((m) => m?.uid === uid) ?? null;
  }

  /** Fetch flags for UIDs. Does not mark as read. */
  async fetchFlags(uids: number[]): Promise<{ uid: number; flags: string[] }[]> {
    const out: { uid: number; flags: string[] }[] = [];
    for (const chunk of uidChunks(uids)) {
      const res = await this.command("UID FETCH", [chunk.join(","), "(UID FLAGS)"]);
      out.push(...res.map(parseFetch).filter((m): m is FetchedMessage => m !== null).map((m) => ({ uid: m.uid, flags: m.flags })));
    }
    return out;
  }

  async logout() {
    try {
      await this.withTimeout(this.command("LOGOUT"), "signing out");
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
