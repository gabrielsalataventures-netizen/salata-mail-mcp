/**
 * A tiny SMTP server for tests. It offers STARTTLS with a throwaway self-signed
 * certificate, only allows signing in after encryption, and records every
 * command and every message it receives.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

export interface FakeSmtpOptions {
  user: string;
  pass: string;
  offerStartTls?: boolean;
  port?: number;
}

export interface ReceivedMail {
  from: string;
  rcpt: string[];
  data: string;
}

export function makeCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smtp-cert-"));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"),
  ], { stdio: "ignore" });
  return { key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")) };
}

export async function startFakeSmtp(opts: FakeSmtpOptions) {
  const { key, cert } = makeCert();
  const log: string[] = [];
  const mail: ReceivedMail[] = [];

  const server = net.createServer((raw) => {
    let sock: net.Socket | tls.TLSSocket = raw;
    let secure = false;
    let authed = false;
    let buf = "";
    let inData = false;
    let data = "";
    let from = "";
    let rcpt: string[] = [];
    let authLogin: "user" | "pass" | null = null;
    let loginUser = "";
    const say = (s: string) => sock.write(s + "\r\n");

    const handle = (line: string) => {
      if (inData) {
        if (line === ".") {
          inData = false;
          mail.push({ from, rcpt, data: data.replace(/\r\n$/, "") });
          say("250 2.0.0 Ok: queued");
          from = "";
          rcpt = [];
          data = "";
        } else {
          data += (line.startsWith("..") ? line.slice(1) : line) + "\r\n";
        }
        return;
      }
      if (authLogin) {
        const v = Buffer.from(line, "base64").toString();
        if (authLogin === "user") {
          loginUser = v;
          authLogin = "pass";
          say("334 UGFzc3dvcmQ6");
        } else {
          authLogin = null;
          if (loginUser === opts.user && v === opts.pass) {
            authed = true;
            say("235 ok");
          } else say("535 5.7.8 Authentication failed");
        }
        return;
      }
      const verb = line.split(" ")[0].toUpperCase();
      log.push(verb === "AUTH" ? "AUTH ***" : line);
      if (verb === "EHLO") {
        const ext = ["250-fake.example"];
        if (!secure && opts.offerStartTls !== false) ext.push("250-STARTTLS");
        if (secure || opts.offerStartTls === false) ext.push("250-AUTH PLAIN LOGIN");
        ext.push("250 8BITMIME");
        sock.write(ext.join("\r\n") + "\r\n");
      } else if (verb === "STARTTLS") {
        say("220 2.0.0 Ready to start TLS");
        sock.removeAllListeners("data");
        const t = new tls.TLSSocket(sock as net.Socket, { isServer: true, key, cert });
        sock = t;
        secure = true;
        buf = "";
        t.on("data", onData);
        t.on("error", () => undefined);
      } else if (verb === "AUTH") {
        const [, mech, arg] = line.split(" ");
        if (mech?.toUpperCase() === "PLAIN") {
          const [, u, p] = Buffer.from(arg ?? "", "base64").toString().split("\u0000");
          if (u === opts.user && p === opts.pass) {
            authed = true;
            say("235 2.7.0 Authentication successful");
          } else say("535 5.7.8 Authentication failed");
        } else if (mech?.toUpperCase() === "LOGIN") {
          authLogin = "user";
          say("334 VXNlcm5hbWU6");
        } else say("504 unsupported");
      } else if (verb === "MAIL") {
        if (!authed) return say("530 5.7.0 Authentication required");
        from = /<([^>]*)>/.exec(line)?.[1] ?? "";
        say("250 2.1.0 Ok");
      } else if (verb === "RCPT") {
        const a = /<([^>]*)>/.exec(line)?.[1] ?? "";
        if (a.includes("reject")) return say("550 5.1.1 No such user");
        rcpt.push(a);
        say("250 2.1.5 Ok");
      } else if (verb === "DATA") {
        if (!rcpt.length) return say("554 no valid recipients");
        inData = true;
        say("354 End data with <CR><LF>.<CR><LF>");
      } else if (verb === "RSET") {
        from = "";
        rcpt = [];
        say("250 Ok");
      } else if (verb === "QUIT") {
        say("221 Bye");
        sock.end();
      } else say("502 5.5.2 Command not recognized");
    };

    function onData(chunk: Buffer) {
      buf += chunk.toString("latin1");
      let i: number;
      while ((i = buf.indexOf("\r\n")) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        handle(line);
      }
    }
    raw.on("data", onData);
    raw.on("error", () => undefined);
    say("220 fake.example ESMTP");
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return { port, log, mail, close: () => server.close() };
}

/** A client connector like the Workers one: a plain socket that can be upgraded with STARTTLS. */
export function nodeSmtpConnector(port: number) {
  return async () => {
    const sock = net.connect(port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    return wrap(sock, () => {
      sock.removeAllListeners("data");
      sock.pause();
      const t = tls.connect({ socket: sock, rejectUnauthorized: false, servername: "localhost" });
      return wrap(t);
    });
  };
}

function wrap(sock: net.Socket, startTls?: () => ReturnType<typeof wrap>) {
  let closed = false;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      sock.on("data", (c: Buffer) => controller.enqueue(new Uint8Array(c)));
      sock.on("end", () => {
        if (!closed) {
          closed = true;
          controller.close();
        }
      });
      sock.on("error", (e) => {
        if (!closed) {
          closed = true;
          controller.error(e);
        }
      });
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) => new Promise<void>((res, rej) => sock.write(chunk, (e) => (e ? rej(e) : res()))),
  });
  return { readable, writable, close: () => void sock.destroy(), ...(startTls ? { startTls } : {}) } as {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    close: () => void;
    startTls?: () => ReturnType<typeof wrap>;
  };
}
