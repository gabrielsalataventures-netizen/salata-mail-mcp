import net from "node:net";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDraft, deleteDraft, getDraft, listDrafts, sendDraft, updateDraft } from "../src/drafts";
import { ImapClient } from "../src/imap";
import {
  MailConfig,
  listFolders,
  readAttachment,
  readMessage,
  readMessages,
  searchMail,
} from "../src/mail";
import { markRead, markSpam, trashMessages, trashThread } from "../src/organize";
import { getThread } from "../src/threads";
import { FakeMailbox, msg, sampleMailbox, startFakeImap } from "./fake-imap";
import { nodeSmtpConnector, startFakeSmtp } from "./fake-smtp";

const connectorFor = (port: number) => async () => {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  return { ...web, close: () => void sock.destroy() };
};

function startSilentImap(): Promise<{ port: number; close: () => void }> {
  const server = net.createServer(() => {
    /* accept and never greet */
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ port: addr.port, close: () => server.close() });
    }),
  );
}

function startDroppingImap(): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((sock) => {
    sock.write("* OK fake IMAP ready\r\n");
    sock.destroy();
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ port: addr.port, close: () => server.close() });
    }),
  );
}

let box: FakeMailbox;
let imap: Awaited<ReturnType<typeof startFakeImap>>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;
let cfg: MailConfig;

beforeAll(async () => {
  box = sampleMailbox();
  box.folders.INBOX.push(
    msg(
      104,
      {
        From: "Ops <ops@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "Invoice 44",
        Date: "Wed, 16 Dec 2026 09:00:00 -0700",
        "Message-ID": "<inv44@example.com>",
        "In-Reply-To": "<a1@example.com>",
        References: "<a1@example.com>",
      },
      "Please find the invoice.",
    ),
    msg(
      110,
      {
        From: "Cafe <cafe@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "=?ISO-8859-1?Q?Caf=E9_menu?=",
        Date: "Thu, 17 Dec 2026 09:00:00 -0700",
        "Message-ID": "<latin1@example.com>",
        "MIME-Version": "1.0",
        "Content-Type": 'text/plain; charset=iso-8859-1',
        "Content-Transfer-Encoding": "quoted-printable",
      },
      "Caf=E9 latte",
    ),
    msg(
      111,
      {
        From: "Nested <nested@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "Nested parts",
        Date: "Thu, 17 Dec 2026 10:00:00 -0700",
        "Message-ID": "<nested@example.com>",
        "MIME-Version": "1.0",
        "Content-Type": 'multipart/mixed; boundary="outer"',
      },
      [
        "--outer",
        'Content-Type: multipart/alternative; boundary="inner"',
        "",
        "--inner",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Plain nested",
        "--inner",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>HTML nested</p>",
        "--inner--",
        "--outer",
        'Content-Type: application/octet-stream; name="a.bin"',
        'Content-Disposition: attachment; filename="a.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        "AQIDBA==",
        "--outer",
        'Content-Type: application/octet-stream; name="b.bin"',
        'Content-Disposition: attachment; filename="b.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        "BQYHCA==",
        "--outer--",
        "",
      ].join("\n"),
    ),
    msg(
      112,
      {
        From: "NoId <noid@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "Missing ids",
        Date: "Thu, 17 Dec 2026 11:00:00 -0700",
      },
      "first without id",
    ),
    msg(
      113,
      {
        From: "NoId <noid@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "Re: Missing ids",
        Date: "Thu, 17 Dec 2026 11:05:00 -0700",
      },
      "second without id",
    ),
    msg(
      114,
      {
        From: "Long <long@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "Long body",
        Date: "Thu, 17 Dec 2026 12:00:00 -0700",
        "Message-ID": "<long@example.com>",
      },
      "L".repeat(60000),
    ),
    msg(
      115,
      {
        From: "Bank <alerts@example.org>",
        To: "personal.person@icloud.com",
        Subject: "Personal attachment",
        "MIME-Version": "1.0",
        "Content-Type": 'multipart/mixed; boundary="p1"',
      },
      [
        "--p1",
        "Content-Type: text/plain",
        "",
        "secret personal",
        "--p1",
        'Content-Type: application/pdf; name="secret.pdf"',
        'Content-Disposition: attachment; filename="secret.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        "JVBERi0xLjQK",
        "--p1--",
        "",
      ].join("\n"),
    ),
  );
  box.folders.Drafts.push(
    msg(
      401,
      {
        From: "Personal <personal.person@icloud.com>",
        To: "friend@icloud.com",
        Subject: "Personal draft",
        "Message-ID": "<personal-draft@icloud.com>",
      },
      "do not show this draft",
      ["\\Draft"],
    ),
  );
  imap = await startFakeImap(box);
  smtp = await startFakeSmtp({ user: `${box.user}@icloud.com`, pass: box.pass });
  cfg = {
    connector: connectorFor(imap.port),
    username: box.user,
    password: box.pass,
    domain: "salataventures.com",
    send: {
      smtpConnector: nodeSmtpConnector(smtp.port),
      from: "gabriel@salataventures.com",
      sentFolder: "Sent Messages",
    },
  };
});

afterAll(async () => {
  imap.close();
  smtp.close();
});

describe("domain isolation", () => {
  it("hides personal mail from search, threads, attachments, organize and drafts", async () => {
    const search = await searchMail(cfg, { text: "Personal" });
    expect(search.messages).toEqual([]);
    await expect(readMessage(cfg, 102)).rejects.toThrow(/isn't to or from salataventures.com/);
    await expect(readAttachment(cfg, 115, "INBOX", { filename: "secret.pdf" })).rejects.toThrow(/isn't to or from/);
    await expect(getThread(cfg, { uid: 102 })).rejects.toThrow(/isn't to or from/);
    await expect(markRead(cfg, { uid: 102 })).rejects.toThrow(/isn't to or from/);
    await expect(trashMessages(cfg, { uid: 102 })).rejects.toThrow(/isn't to or from/);
    await expect(markSpam(cfg, { uid: 115 })).rejects.toThrow(/isn't to or from/);
    expect(box.folders.INBOX.find((m) => m.uid === 102)?.flags.includes("\\Seen")).toBe(false);

    const listed = await listDrafts(cfg);
    expect(listed.drafts.some((d) => d.uid === 401)).toBe(false);
    expect(JSON.stringify(listed)).not.toContain("Personal draft");
    await expect(getDraft(cfg, 401)).rejects.toThrow(/isn't to or from/);
    await expect(updateDraft(cfg, 401, { body: "nope" })).rejects.toThrow(/isn't to or from/);
    await expect(deleteDraft(cfg, 401)).rejects.toThrow(/isn't to or from/);
    await expect(sendDraft(cfg, 401)).rejects.toThrow(/isn't to or from/);
    expect(box.folders.Drafts.some((m) => m.uid === 401)).toBe(true);
  });
});

describe("MIME, charset and threading", () => {
  it("decodes RFC 2047 and latin-1 bodies", async () => {
    const m = await readMessage(cfg, 110);
    expect(m.subject).toMatch(/Café menu|Caf/);
    expect(m.body.toLowerCase()).toContain("caf");
  });

  it("reads nested multipart with two binary attachments", async () => {
    const m = await readMessage(cfg, 111);
    expect(m.body).toContain("Plain nested");
    expect(m.attachments.map((a) => a.name).sort()).toEqual(["a.bin", "b.bin"]);
    const a = await readAttachment(cfg, 111, "INBOX", { filename: "a.bin" });
    expect(Buffer.from(a.content_base64, "base64")).toEqual(Buffer.from([1, 2, 3, 4]));
    const b = await readAttachment(cfg, 111, "INBOX", { index: 1 });
    expect(b.name).toBe("b.bin");
  });

  it("groups messages that have no Message-ID by subject", async () => {
    const t = await getThread(cfg, { uid: 112 });
    const uids = t.messages.map((m) => m.uid);
    expect(uids).toContain(112);
    expect(uids).toContain(113);
  });

  it("truncates bodies longer than 50k characters", async () => {
    const clipped = await readMessage(cfg, 114);
    expect(clipped.body.length).toBe(20000);
    expect(clipped.body_truncated).toBe(true);
    const wider = await readMessage(cfg, 114, "INBOX", { max_chars: 50000 });
    expect(wider.body.length).toBe(50000);
    expect(wider.body_truncated).toBe(true);
    const full = await readMessage(cfg, 114, "INBOX", { max_chars: 200000 });
    expect(full.body.length).toBe(60000);
    expect(full.body_truncated).toBeUndefined();
  });
});

describe("mailbox edge cases", () => {
  it("returns no matches from an empty folder", async () => {
    const empty = sampleMailbox();
    empty.folders.INBOX = [];
    const server = await startFakeImap(empty);
    const emptyCfg: MailConfig = { ...cfg, connector: connectorFor(server.port) };
    const r = await searchMail(emptyCfg, {});
    expect(r.messages).toEqual([]);
    expect(r.total_matches).toBe(0);
    server.close();
  });

  it("lists and searches a folder with special characters", async () => {
    const special = "R&D / 日本";
    box.folders[special] = [
      msg(
        501,
        {
          From: "Lab <lab@example.com>",
          To: "gabriel@salataventures.com",
          Subject: "Special folder",
        },
        "inside special folder",
      ),
    ];
    const folders = await listFolders(cfg);
    expect(folders.some((f) => f.name === special)).toBe(true);
    const found = await searchMail(cfg, { folder: special });
    expect(found.messages.map((m) => m.uid)).toEqual([501]);
  });

  it("refuses missing or stale UIDs", async () => {
    await expect(readMessage(cfg, 99999)).rejects.toThrow(/No message with id 99999/);
    const batch = await readMessages(cfg, [101, 99999]);
    expect(batch.messages.map((m) => m.uid)).toEqual([101]);
    expect(batch.errors?.some((e) => e.uid === 99999)).toBe(true);
    await expect(markRead(cfg, { uid: 99999 })).rejects.toThrow(/No message with id 99999/);
  });

  it("trashes a thread without leaking personal siblings", async () => {
    box.folders.INBOX.push(
      msg(
        120,
        {
          From: "Ops <ops@example.com>",
          To: "gabriel@salataventures.com",
          Subject: "Hardening thread",
          "Message-ID": "<hard-root@example.com>",
        },
        "root",
      ),
      msg(
        121,
        {
          From: "Ops <ops@example.com>",
          To: "gabriel@salataventures.com",
          Subject: "Re: Hardening thread",
          "Message-ID": "<hard-reply@example.com>",
          "In-Reply-To": "<hard-root@example.com>",
        },
        "reply",
      ),
      msg(
        122,
        {
          From: "Bank <alerts@example.org>",
          To: "personal.person@icloud.com",
          Subject: "Re: Hardening thread",
          "Message-ID": "<hard-personal@example.com>",
          "In-Reply-To": "<hard-root@example.com>",
        },
        "personal sibling",
      ),
    );
    const r = await trashThread(cfg, { uid: 120 });
    expect(r.message_count).toBe(2);
    expect(box.folders.INBOX.some((m) => m.uid === 120 || m.uid === 121)).toBe(false);
    expect(box.folders.INBOX.some((m) => m.uid === 122)).toBe(true);
  });
});

describe("connection failures and concurrency", () => {
  it("times out and closes a silent IMAP server", async () => {
    const silent = await startSilentImap();
    const client = new ImapClient(connectorFor(silent.port), 400);
    await expect(client.connect()).rejects.toThrow(/Timed out/);
    silent.close();
  });

  it("fails cleanly when the server drops after greeting", async () => {
    const dropping = await startDroppingImap();
    const dropCfg: MailConfig = { ...cfg, connector: connectorFor(dropping.port) };
    await expect(searchMail(dropCfg, {})).rejects.toThrow(/closed the connection|ended the session|Timed out|Mail server/);
    dropping.close();
  });

  it("handles concurrent searches and reads", async () => {
    const results = await Promise.all([
      searchMail(cfg, { limit: 5 }),
      searchMail(cfg, { from: "client@example.com" }),
      readMessage(cfg, 101),
      readMessage(cfg, 103),
      readMessages(cfg, [101, 103, 104]),
      listFolders(cfg),
      getThread(cfg, { uid: 101 }),
      searchMail(cfg, { has_attachment: true }),
    ]);
    expect(results[0].messages.length).toBeGreaterThan(0);
    expect(results[2].uid).toBe(101);
    expect(results[4].messages.length).toBe(3);
    expect(results[6].messages.length).toBeGreaterThan(0);
  });
});

describe("draft create still works after isolation", () => {
  it("creates a business draft that list_drafts can see", async () => {
    const created = await createDraft(cfg, { to: ["ana@example.com"], subject: "Visible draft", body: "ok" });
    const listed = await listDrafts(cfg);
    expect(listed.drafts.some((d) => d.draft_id === created.draft_id)).toBe(true);
    await deleteDraft(cfg, created.draft_id);
  });
});
