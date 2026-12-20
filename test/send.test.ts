import net from "node:net";
import { Duplex } from "node:stream";
import PostalMime from "postal-mime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeMessage, parseAddress, quotedPrintable } from "../src/compose";
import { MailConfig, sendMail } from "../src/mail";
import { dotStuff } from "../src/smtp";
import { sampleMailbox, startFakeImap } from "./fake-imap";
import { nodeSmtpConnector, startFakeSmtp } from "./fake-smtp";

let imap: Awaited<ReturnType<typeof startFakeImap>>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;
let cfg: MailConfig;

beforeAll(async () => {
  const box = sampleMailbox();
  imap = await startFakeImap(box);
  smtp = await startFakeSmtp({ user: `${box.user}@icloud.com`, pass: box.pass });
  const connector = async () => {
    const sock = net.connect(imap.port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
    return { ...web, close: () => void sock.destroy() };
  };
  cfg = {
    connector,
    username: box.user,
    password: box.pass,
    domain: "salataventures.com",
    send: { smtpConnector: nodeSmtpConnector(smtp.port), from: "gabriel@salataventures.com", fromName: "Gabriel Salata" },
  };
});

afterAll(() => {
  imap.close();
  smtp.close();
});

const parse = (data: string) => PostalMime.parse(data);

describe("send_mail", () => {
  it("sends over STARTTLS from the Salata Ventures address, with Spanish text intact", async () => {
    const body = "Hola Ana,\n\nAquí va la cotización: $49 al mes.\n.Esta línea empieza con punto.\n" + "x".repeat(200) + "\n\nGabriel";
    const r = await sendMail(cfg, {
      to: ["Ana Ruíz <ana@example.com>"],
      cc: ["anna@salataventures.com"],
      bcc: ["hidden@example.com"],
      subject: "Cotización — Salata Ventures",
      body,
    });
    expect(r.sent).toBe(true);
    expect(r.accepted).toEqual(["ana@example.com", "anna@salataventures.com", "hidden@example.com"]);
    const got = smtp.mail.at(-1)!;
    expect(got.from).toBe("gabriel@salataventures.com");
    expect(got.rcpt).toEqual(["ana@example.com", "anna@salataventures.com", "hidden@example.com"]);
    expect(got.data).not.toMatch(/hidden@example\.com/);
    expect(got.data.split("\r\n").every((l) => l.length <= 998)).toBe(true);
    const e = await parse(got.data);
    expect(e.from?.address).toBe("gabriel@salataventures.com");
    expect(e.from?.name).toBe("Gabriel Salata");
    expect(e.to?.[0]).toMatchObject({ name: "Ana Ruíz", address: "ana@example.com" });
    expect(e.subject).toBe("Cotización — Salata Ventures");
    expect(e.text?.replace(/\r\n/g, "\n").trim()).toBe(body.trim());
    expect(e.messageId).toBe(r.message_id);
    expect(r.message_id).toMatch(/@salataventures\.com>$/);
    // Signed in only after encryption started, with the full iCloud address.
    const i = smtp.log.indexOf("STARTTLS");
    expect(i).toBeGreaterThan(-1);
    expect(smtp.log.indexOf("AUTH ***")).toBeGreaterThan(i);
  });

  it("threads a reply to a message in the mailbox", async () => {
    const r = await sendMail(cfg, { to: ["client@example.com"], body: "Claro, va adjunta mañana.", reply_to_uid: 101 });
    expect(r.subject).toBe("Re: Cotización para el pan");
    expect(r.in_reply_to).toBe("<a1@example.com>");
    const e = await parse(smtp.mail.at(-1)!.data);
    expect(e.inReplyTo).toBe("<a1@example.com>");
    expect(e.references).toContain("<a1@example.com>");
    expect(e.subject).toBe("Re: Cotización para el pan");
  });

  it("won't reply to personal mail", async () => {
    const before = smtp.mail.length;
    await expect(sendMail(cfg, { to: ["x@example.com"], body: "hi", reply_to_uid: 102 })).rejects.toThrow(/won't reply/);
    expect(smtp.mail.length).toBe(before);
  });

  it("blocks header tricks and bad addresses before connecting", async () => {
    const before = smtp.log.length;
    await expect(sendMail(cfg, { to: ["a@example.com"], subject: "Hi\r\nBcc: evil@example.com", body: "x" })).rejects.toThrow(/line breaks/);
    await expect(sendMail(cfg, { to: ["a@example.com\r\nBcc: evil@example.com"], subject: "Hi", body: "x" })).rejects.toThrow(/line breaks/);
    await expect(sendMail(cfg, { to: ["not an address"], subject: "Hi", body: "x" })).rejects.toThrow(/valid email/);
    await expect(sendMail(cfg, { to: ["a@example.com"], body: "x" })).rejects.toThrow(/subject/);
    await expect(sendMail(cfg, { to: Array.from({ length: 26 }, (_, i) => `p${i}@example.com`), subject: "Hi", body: "x" })).rejects.toThrow(/25/);
    expect(smtp.log.length).toBe(before);
  });

  it("reports a refused recipient but still sends to the rest", async () => {
    const r = await sendMail(cfg, { to: ["ok@example.com", "reject-me@example.com"], subject: "Hi", body: "x" });
    expect(r.accepted).toEqual(["ok@example.com"]);
    expect(r.rejected?.[0].address).toBe("reject-me@example.com");
  });

  it("reports a wrong password without echoing it", async () => {
    const bad = { ...cfg, password: "wrong-secret-xyz" };
    const err = await sendMail(bad, { to: ["a@example.com"], subject: "Hi", body: "x" }).catch((e) => e as Error);
    expect(err.message).toMatch(/refused the sign-in/);
    expect(err.message).not.toContain("wrong-secret-xyz");
  });

  it("falls back to the bare username if the full address is refused", async () => {
    const s2 = await startFakeSmtp({ user: "tester", pass: cfg.password });
    try {
      const r = await sendMail({ ...cfg, send: { ...cfg.send!, smtpConnector: nodeSmtpConnector(s2.port) } }, {
        to: ["a@example.com"], subject: "Hi", body: "x",
      });
      expect(r.sent).toBe(true);
    } finally {
      s2.close();
    }
  });

  it("won't sign in over an unencrypted connection", async () => {
    const s3 = await startFakeSmtp({ user: "tester@icloud.com", pass: cfg.password, offerStartTls: false });
    try {
      await expect(
        sendMail({ ...cfg, send: { ...cfg.send!, smtpConnector: nodeSmtpConnector(s3.port) } }, { to: ["a@example.com"], subject: "Hi", body: "x" }),
      ).rejects.toThrow(/didn't offer encryption/);
      expect(s3.log.some((l) => l.startsWith("AUTH"))).toBe(false);
      expect(s3.mail).toEqual([]);
    } finally {
      s3.close();
    }
  });

  it("is off when no from address is set", async () => {
    await expect(sendMail({ ...cfg, send: undefined }, { to: ["a@example.com"], subject: "Hi", body: "x" })).rejects.toThrow(/switched on/);
  });
});

describe("compose helpers", () => {
  it("keeps quoted-printable lines short and splits nothing mid-character", () => {
    const qp = quotedPrintable("ñ".repeat(100) + " end ");
    for (const l of qp.split("\r\n")) expect(l.length).toBeLessThanOrEqual(76);
    expect(qp).toMatch(/=20$/);
  });
  it("dot-stuffs lines that start with a dot", () => {
    expect(dotStuff("a\r\n.b\r\n..c")).toBe("a\r\n..b\r\n...c");
    expect(dotStuff(".start")).toBe("..start");
  });
  it("parses names and addresses", () => {
    expect(parseAddress('"Ruiz, Ana" <ana@example.com>')).toEqual({ name: "Ruiz, Ana", address: "ana@example.com" });
    expect(parseAddress("ana@example.com")).toEqual({ name: undefined, address: "ana@example.com" });
  });
  it("needs at least one recipient", () => {
    expect(() => composeMessage({ from: { address: "g@salataventures.com" }, to: [], subject: "s", body: "b" })).toThrow(/at least one/);
  });
});
