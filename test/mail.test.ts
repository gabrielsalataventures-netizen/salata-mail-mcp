import net from "node:net";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImapClient, decodeMailboxName, encodeMailboxName, quoteImap } from "../src/imap";
import { MailConfig, listFolders, readMessage, searchMail } from "../src/mail";
import { sampleMailbox, startFakeImap } from "./fake-imap";

let server: Awaited<ReturnType<typeof startFakeImap>>;
let cfg: MailConfig;

beforeAll(async () => {
  const box = sampleMailbox();
  server = await startFakeImap(box);
  const connector = async () => {
    const sock = net.connect(server.port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    const web = Duplex.toWeb(sock) as unknown as {
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
    };
    return { ...web, close: () => void sock.destroy() };
  };
  cfg = { connector, username: box.user, password: box.pass, domain: "salataventures.com" };
});

afterAll(() => server.close());

describe("search_mail", () => {
  it("returns only Salata Ventures mail, newest first, with decoded subjects", async () => {
    const r = await searchMail(cfg, {});
    expect(r.messages.map((m) => m.uid)).toEqual([103, 101]);
    expect(r.messages[1].subject).toBe("Cotización para el pan");
    expect(r.messages[1].unread).toBe(true);
    expect(r.messages[0].unread).toBe(false);
    expect(JSON.stringify(r)).not.toContain("Personal");
  });

  it("searches with non-ASCII text as a literal", async () => {
    const r = await searchMail(cfg, { text: "cotización" });
    expect(r.messages.map((m) => m.uid)).toEqual([101]);
  });

  it("filters by sender and reads the Sent folder", async () => {
    expect((await searchMail(cfg, { from: "client@example.com" })).messages.map((m) => m.uid)).toEqual([101]);
    const sent = await searchMail(cfg, { folder: "Sent Messages" });
    expect(sent.messages.map((m) => m.uid)).toEqual([201]);
  });

  it("can't be talked into returning personal mail", async () => {
    const r = await searchMail(cfg, { text: "statement" });
    expect(r.messages).toEqual([]);
  });
});

describe("read_message", () => {
  it("reads a multipart message with attachment names", async () => {
    const m = await readMessage(cfg, 101);
    expect(m.body).toContain("¿me mandas la cotización");
    expect(m.attachments).toEqual([{ name: "menu.pdf", type: "application/pdf", size_kb: 1 }]);
  });

  it("turns HTML-only mail into text and drops scripts", async () => {
    const m = await readMessage(cfg, 103);
    expect(m.body).toContain("Notes from today");
    expect(m.body).toContain("- Proposal due Friday");
    expect(m.body).not.toContain("alert");
  });

  it("refuses personal mail even by uid", async () => {
    await expect(readMessage(cfg, 102)).rejects.toThrow(/isn't to or from salataventures.com/);
  });
});

describe("safety", () => {
  it("only ever sends read-only commands and never marks mail as read", async () => {
    await listFolders(cfg);
    for (const entry of server.log) {
      expect(entry).toMatch(/^(CAPABILITY|LOGIN|LIST|EXAMINE|FETCH|UID SEARCH|UID FETCH|LOGOUT)\b/);
      if (entry.startsWith("UID FETCH") || entry.startsWith("FETCH ")) {
        expect(entry).toContain("BODY.PEEK[");
      }
    }
    expect(server.log.join("\n")).not.toMatch(/STORE|EXPUNGE|MOVE|COPY|APPEND|SELECT|DELETE/);
  });

  it("refuses write commands at the client", async () => {
    const c = new ImapClient(cfg.connector);
    await expect(c.command("STORE", ["1", "+FLAGS", "(\\Seen)"])).rejects.toThrow(/not allowed/);
  });

  it("reports a wrong password without echoing it", async () => {
    await expect(searchMail({ ...cfg, password: "wrong-secret-xyz" }, {})).rejects.toThrow(/refused the sign-in/);
    await expect(searchMail({ ...cfg, password: "wrong-secret-xyz" }, {})).rejects.not.toThrow(/wrong-secret-xyz/);
  });
});

describe("helpers", () => {
  it("quotes and escapes safely", () => {
    expect(quoteImap('a "b" \\c')).toBe('"a \\"b\\" \\\\c"');
    expect(quoteImap("ñ")).toBeNull();
    expect(() => quoteImap("a\r\nb")).toThrow();
  });
  it("round-trips modified UTF-7 folder names", () => {
    for (const n of ["INBOX", "Facturación", "R&D", "日本"]) expect(decodeMailboxName(encodeMailboxName(n))).toBe(n);
  });
});
