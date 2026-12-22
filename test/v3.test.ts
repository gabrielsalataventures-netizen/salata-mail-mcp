import net from "node:net";
import { Duplex } from "node:stream";
import PostalMime from "postal-mime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImapClient } from "../src/imap";
import { MailConfig, readMessage, sendMail } from "../src/mail";
import { FakeMailbox, msg, sampleMailbox, startFakeImap } from "./fake-imap";
import { nodeSmtpConnector, startFakeSmtp } from "./fake-smtp";

let box: FakeMailbox;
let imap: Awaited<ReturnType<typeof startFakeImap>>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;
let cfg: MailConfig;

beforeAll(async () => {
  box = sampleMailbox();
  box.folders.Junk = [
    msg(
      301,
      {
        "Return-Path": "<gabriel@salataventures.com>",
        Received: "from [127.0.0.1] (unknown [203.0.113.7]) by smtp.example (Postfix) with ESMTPSA id X1",
        "Authentication-Results": "mx.example; dkim=pass header.d=salataventures.com; spf=pass smtp.mailfrom=salataventures.com; dmarc=none",
        "DKIM-Signature": "v=1; a=rsa-sha256; c=relaxed/relaxed; d=salataventures.com; s=sig1; h=from:to; bh=abc=; b=" + "A".repeat(300),
        "X-Proofpoint-Spam-Details": "rule=spam policy=default score=90",
        From: "Gabriel Salata <gabriel@salataventures.com>",
        To: "gabriel@salataventures.com",
        Subject: "Salata Mail test",
        Date: "Wed, 16 Dec 2026 00:07:02 +0000",
        "Message-ID": "<t1@salataventures.com>",
        "X-Secret-Internal": "not a delivery header",
      },
      "Test body",
    ),
  ];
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
    send: {
      smtpConnector: nodeSmtpConnector(smtp.port),
      from: "gabriel@salataventures.com",
      fromName: "Gabriel Salata",
      sentFolder: "Sent Messages",
    },
  };
});

afterAll(() => {
  imap.close();
  smtp.close();
});

describe("saving a copy in Sent", () => {
  it("saves the sent message in Sent Messages, read, with the same id and the Bcc line", async () => {
    const before = box.folders["Sent Messages"].length;
    const r = await sendMail(cfg, {
      to: ["ana@example.com"],
      bcc: ["hidden@example.com"],
      subject: "Propuesta",
      body: "Hola Ana,\n\nAquí está.\n\nGabriel",
    });
    expect(r.saved_to).toBe("Sent Messages");
    const sent = box.folders["Sent Messages"];
    expect(sent.length).toBe(before + 1);
    const copy = sent.at(-1)!;
    expect(copy.flags).toEqual(["\\Seen"]);
    const e = await PostalMime.parse(copy.raw);
    expect(e.messageId).toBe(r.message_id);
    expect(e.bcc?.[0]?.address).toBe("hidden@example.com");
    expect(e.text?.trim()).toContain("Aquí está.");
    // The copy that went out still hides the Bcc.
    expect(smtp.mail.at(-1)!.data).not.toMatch(/hidden@example\.com/);
  });

  it("only ever appends, and only to the Sent folder", async () => {
    const writes = imap.log.filter((l) => !/^(CAPABILITY|LOGIN|LIST|EXAMINE|FETCH|UID SEARCH|UID FETCH|LOGOUT)\b/.test(l));
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w).toMatch(/^APPEND "Sent Messages" \(\\Seen\) /);
    expect(imap.log.join("\n")).not.toMatch(/\b(STORE|EXPUNGE|MOVE|COPY|SELECT|DELETE|CREATE|RENAME)\b/);
  });

  it("reading clients still can't append, and the sending client can't append elsewhere", async () => {
    const reader = new ImapClient(cfg.connector);
    await expect(reader.appendSent("Sent Messages", new Uint8Array([65]))).rejects.toThrow(/not allowed/);
    await expect(reader.command("APPEND", [{ str: "Sent Messages" }, { bytes: new Uint8Array([65]) }])).rejects.toThrow(/not allowed/);
    const writer = new ImapClient(cfg.connector, 20000, { appendFolder: "Sent Messages" });
    await expect(writer.appendSent("INBOX", new Uint8Array([65]))).rejects.toThrow(/not allowed/);
    await expect(writer.command("APPEND", [{ str: "INBOX" }, { bytes: new Uint8Array([65]) }])).rejects.toThrow(/not allowed/);
    await expect(writer.command("STORE", ["1", "+FLAGS", "(\\Deleted)"])).rejects.toThrow(/not allowed/);
  });

  it("still reports the mail as sent when the copy can't be saved", async () => {
    const r = await sendMail({ ...cfg, send: { ...cfg.send!, sentFolder: "No Such Folder" } }, {
      to: ["ana@example.com"],
      subject: "Hola",
      body: "Hola",
    });
    expect(r.sent).toBe(true);
    expect(r.saved_to).toBeNull();
    expect(r.save_note).toMatch(/no copy was saved in No Such Folder/);
  });

  it("saves no copy when the Sent folder is switched off", async () => {
    const before = box.folders["Sent Messages"].length;
    const r = await sendMail({ ...cfg, send: { ...cfg.send!, sentFolder: "" } }, { to: ["ana@example.com"], subject: "x", body: "x" });
    expect(r.sent).toBe(true);
    expect("saved_to" in r).toBe(false);
    expect(box.folders["Sent Messages"].length).toBe(before);
  });
});

describe("SMTP greeting", () => {
  it("greets with an address literal like a mail app, not with the domain name", async () => {
    await sendMail({ ...cfg, send: { ...cfg.send!, sentFolder: "" } }, { to: ["ana@example.com"], subject: "x", body: "x" });
    const ehlo = smtp.log.filter((l) => l.startsWith("EHLO"));
    expect(ehlo.at(-1)).toBe("EHLO [127.0.0.1]");
    expect(smtp.log.some((l) => l === "EHLO salataventures.com")).toBe(false);
  });
});

describe("delivery headers", () => {
  it("are left out unless asked for", async () => {
    const m = await readMessage(cfg, 301, "Junk");
    expect("delivery_headers" in m).toBe(false);
  });

  it("show the authentication and spam-check results, with DKIM cut to signer and selector", async () => {
    const m = await readMessage(cfg, 301, "Junk", { delivery_headers: true });
    const h = m.delivery_headers!;
    const by = (n: string) => h.filter((x) => x.name === n).map((x) => x.value);
    expect(by("authentication-results")[0]).toMatch(/dkim=pass.*dmarc=none/);
    expect(by("dkim-signature")).toEqual(["d=salataventures.com; s=sig1"]);
    expect(by("x-proofpoint-spam-details")[0]).toMatch(/rule=spam/);
    expect(by("received")[0]).toMatch(/^from \[127\.0\.0\.1\]/);
    expect(h.some((x) => x.name === "x-secret-internal")).toBe(false);
  });

  it("still won't open personal mail", async () => {
    await expect(readMessage(cfg, 102, "INBOX", { delivery_headers: true })).rejects.toThrow(/isn't to or from/);
  });
});
