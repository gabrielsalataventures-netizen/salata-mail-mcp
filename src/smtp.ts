/**
 * A small SMTP client for sending one message through iCloud Mail
 * (smtp.mail.me.com, port 587). It upgrades to an encrypted connection with
 * STARTTLS before signing in, and refuses to sign in over a plain connection
 * unless the server is on this machine (local tests only).
 */

const encoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");

export interface SmtpStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close?: () => Promise<void> | void;
  /** Upgrade this connection to TLS and return the encrypted stream. Absent when TLS isn't possible. */
  startTls?: () => SmtpStream | Promise<SmtpStream>;
}

export interface SmtpOptions {
  connector: () => Promise<SmtpStream>;
  /** Sign-in names to try in order (iCloud wants the full address; the bare name is a fallback). */
  usernames: string[];
  password: string;
  /** Name sent in EHLO. */
  heloName: string;
  /** Only for a test server on this machine. */
  allowPlaintext?: boolean;
  /** The connection is already encrypted (port 465), so no STARTTLS. */
  implicitTls?: boolean;
  timeoutMs?: number;
}

export class SmtpError extends Error {
  constructor(message: string, readonly kind: "auth" | "rejected" | "network" | "protocol" = "protocol") {
    super(message);
  }
}

interface Reply {
  code: number;
  lines: string[];
}

class LineReader {
  private buf = new Uint8Array(0);
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }
  get buffered() {
    return this.buf.length;
  }
  async readLine(): Promise<string> {
    for (;;) {
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const line = latin1.decode(this.buf.subarray(0, i));
          this.buf = this.buf.slice(i + 2);
          return line;
        }
      }
      const { value, done } = await this.reader.read();
      if (done) throw new SmtpError("Mail server closed the connection", "network");
      if (value?.length) {
        const next = new Uint8Array(this.buf.length + value.length);
        next.set(this.buf);
        next.set(value, this.buf.length);
        this.buf = next;
      }
    }
  }
  release() {
    this.reader.releaseLock();
  }
  async cancel() {
    try {
      await this.reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

/** SMTP dot-stuffing: a line that starts with "." gets a second one. */
export function dotStuff(raw: string): string {
  const normalized = raw.replace(/\r?\n/g, "\r\n");
  return normalized.replace(/(^|\r\n)\./g, "$1..");
}

export interface SendResult {
  accepted: string[];
  rejected: { address: string; reason: string }[];
  serverReply: string;
}

export class SmtpClient {
  private stream!: SmtpStream;
  private reader!: LineReader;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private tls = false;
  private ext = new Map<string, string>();

  constructor(private opts: SmtpOptions) {}

  private timeout<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
      p.finally(() => clearTimeout(timer)),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new SmtpError(`Timed out ${what}`, "network")), this.opts.timeoutMs ?? 20000);
      }),
    ]);
  }

  private attach(stream: SmtpStream) {
    this.stream = stream;
    this.reader = new LineReader(stream.readable);
    this.writer = stream.writable.getWriter();
  }

  private async read(what = "waiting for the mail server"): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.timeout(this.reader.readLine(), what);
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) throw new SmtpError("The mail server sent something unexpected", "protocol");
      lines.push(m[3]);
      if (m[2] === " ") return { code: Number(m[1]), lines };
    }
  }

  private async send(line: string) {
    if (/[\r\n]/.test(line)) throw new SmtpError("Internal error: line break in an SMTP command");
    await this.writer.write(encoder.encode(line + "\r\n"));
  }

  private async cmd(line: string, expect: number[], what: string, secret = false): Promise<Reply> {
    await this.send(line);
    const r = await this.read(what);
    if (!expect.includes(r.code)) {
      const detail = secret ? "" : `: ${r.code} ${r.lines.join(" ").slice(0, 200)}`;
      throw new SmtpError(`The mail server refused ${what}${detail}`, r.code >= 500 ? "rejected" : "protocol");
    }
    return r;
  }

  private async ehlo() {
    const r = await this.cmd(`EHLO ${this.opts.heloName}`, [250], "the greeting");
    this.ext.clear();
    for (const l of r.lines.slice(1)) {
      const [k, ...rest] = l.trim().split(/\s+/);
      this.ext.set(k.toUpperCase(), rest.join(" ").toUpperCase());
    }
  }

  async connect() {
    this.attach(await this.timeout(this.opts.connector(), "connecting to the mail server"));
    const greet = await this.read("waiting for the mail server's greeting");
    if (greet.code !== 220) throw new SmtpError("The mail server didn't accept the connection", "protocol");
    await this.ehlo();
    if (this.opts.implicitTls) {
      this.tls = true;
    } else if (this.ext.has("STARTTLS") && this.stream.startTls) {
      await this.cmd("STARTTLS", [220], "starting encryption");
      if (this.reader.buffered) throw new SmtpError("The mail server sent data before encryption started", "protocol");
      this.reader.release();
      this.writer.releaseLock();
      this.attach(await this.timeout(Promise.resolve(this.stream.startTls()), "starting encryption"));
      this.tls = true;
      await this.ehlo();
    }
    if (!this.tls && !this.opts.allowPlaintext) {
      throw new SmtpError("The mail server didn't offer encryption, so the connector won't sign in", "protocol");
    }
  }

  async login() {
    const methods = (this.ext.get("AUTH") ?? "").split(/\s+/);
    const usePlain = methods.includes("PLAIN") || !methods.includes("LOGIN");
    for (const user of this.opts.usernames) {
      let r: Reply;
      if (usePlain) {
        const token = btoa(String.fromCharCode(...encoder.encode(`\u0000${user}\u0000${this.opts.password}`)));
        await this.send(`AUTH PLAIN ${token}`);
        r = await this.read("signing in");
      } else {
        await this.cmd("AUTH LOGIN", [334], "signing in", true);
        await this.send(btoa(String.fromCharCode(...encoder.encode(user))));
        const r2 = await this.read("signing in");
        if (r2.code !== 334) {
          r = r2;
        } else {
          await this.send(btoa(String.fromCharCode(...encoder.encode(this.opts.password))));
          r = await this.read("signing in");
        }
      }
      if (r.code === 235) return user;
      if (r.code !== 535 && r.code !== 534 && r.code !== 501) {
        throw new SmtpError(`The mail server refused the sign-in (${r.code})`, "auth");
      }
    }
    throw new SmtpError(
      "iCloud refused the sign-in for sending. Check the iCloud username and app-specific password secrets.",
      "auth",
    );
  }

  /** Send one message. Raw must be the full message with CRLF line ends. */
  async sendMessage(from: string, recipients: string[], raw: string): Promise<SendResult> {
    // The message is plain ASCII (quoted-printable body, encoded subject), so no 8BITMIME is needed.
    await this.cmd(`MAIL FROM:<${from}>`, [250], `the sender address ${from}`);
    const accepted: string[] = [];
    const rejected: { address: string; reason: string }[] = [];
    for (const rcpt of recipients) {
      await this.send(`RCPT TO:<${rcpt}>`);
      const r = await this.read(`adding ${rcpt}`);
      if (r.code === 250 || r.code === 251) accepted.push(rcpt);
      else rejected.push({ address: rcpt, reason: `${r.code} ${r.lines.join(" ").slice(0, 160)}` });
    }
    if (!accepted.length) {
      await this.cmd("RSET", [250], "resetting").catch(() => undefined);
      throw new SmtpError(
        `The mail server refused every recipient: ${rejected.map((x) => `${x.address} (${x.reason})`).join("; ")}`,
        "rejected",
      );
    }
    await this.cmd("DATA", [354], "the message");
    let body = dotStuff(raw);
    if (!body.endsWith("\r\n")) body += "\r\n";
    await this.writer.write(encoder.encode(body + ".\r\n"));
    const done = await this.read("sending the message");
    if (done.code !== 250) {
      throw new SmtpError(`The mail server didn't accept the message: ${done.code} ${done.lines.join(" ").slice(0, 200)}`, "rejected");
    }
    return { accepted, rejected, serverReply: done.lines.join(" ").slice(0, 200) };
  }

  async quit() {
    try {
      await this.send("QUIT");
      await this.timeout(this.read("signing out"), "signing out");
    } catch {
      /* ignore */
    }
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

/** iCloud SMTP wants the full iCloud address; the IMAP secret may hold only the part before @. */
export function smtpUsernames(username: string, explicit?: string): string[] {
  const out: string[] = [];
  if (explicit?.trim()) out.push(explicit.trim());
  const u = username.trim();
  if (u.includes("@")) out.push(u);
  else out.push(`${u}@icloud.com`, u);
  return [...new Set(out)];
}
