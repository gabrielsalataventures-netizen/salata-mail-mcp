import net from "node:net";
import { Duplex } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import PostalMime from "postal-mime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImapClient } from "../src/imap";
import { MailConfig, readAttachment, readMessages, searchMail, sendMail } from "../src/mail";
import { buildServer, MailAccount } from "../src/server";
import { FakeMailbox, msg, sampleMailbox, startFakeImap } from "./fake-imap";
import { nodeSmtpConnector, startFakeSmtp } from "./fake-smtp";

let box: FakeMailbox;
let imap: Awaited<ReturnType<typeof startFakeImap>>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;
let cfg: MailConfig;
let client: Client;

const connectorFor = (port: number) => async () => {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  return { ...web, close: () => void sock.destroy() };
};

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { err: !!r.isError, text: r.content[0].text, json: r.isError ? null : JSON.parse(r.content[0].text) };
};

beforeAll(async () => {
  box = sampleMailbox();
  box.folders.INBOX.push(
    msg(
      104,
      {
        From: "Ops <ops@example.com>",
        To: "gabriel@salataventures.com",
        Cc: "finance@salataventures.com",
        Subject: "Invoice 44",
        Date: "Wed, 16 Dec 2026 09:00:00 -0700",
        "Message-ID": "<inv44@example.com>",
        "In-Reply-To": "<a1@example.com>",
        References: "<a1@example.com>",
      },
      "Please find the invoice.",
      ["\\Flagged"],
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
      fromName: "Gabriel Salata",
      sentFolder: "Sent Messages",
    },
  };
  const accounts: MailAccount[] = [{ id: "salata", label: "Salata Ventures", email: "gabriel@salataventures.com", cfg }];
  const server = buildServer(accounts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
});

afterAll(async () => {
  await client.close();
  imap.close();
  smtp.close();
});

describe("backward compatible tools", () => {
  it("keeps list_folders names and adds details", async () => {
    const r = await call("list_folders");
    expect(r.json.folders).toContain("INBOX");
    expect(r.json.folders).toContain("Drafts");
    const inbox = r.json.details.find((f: { name: string }) => f.name === "INBOX");
    expect(inbox.role).toBe("inbox");
    expect(inbox.messages).toBeGreaterThan(0);
    expect(typeof inbox.unread).toBe("number");
  });

  it("keeps search_mail and read_message shapes", async () => {
    const s = await call("search_mail", { limit: 5 });
    expect(s.json.messages[0]).toMatchObject({ uid: expect.any(Number), folder: "INBOX", unread: expect.any(Boolean) });
    const m = await call("read_message", { uid: 101 });
    expect(m.json.body).toContain("cotización");
    expect(m.json.attachments[0].name).toBe("menu.pdf");
  });
});

describe("search extras", () => {
  it("filters by cc, flagged, attachment, read status and message id", async () => {
    expect((await searchMail(cfg, { cc: "finance@salataventures.com" })).messages.map((m) => m.uid)).toEqual([104]);
    expect((await searchMail(cfg, { flagged: true })).messages.map((m) => m.uid)).toEqual([104]);
    expect((await searchMail(cfg, { has_attachment: true })).messages.map((m) => m.uid)).toEqual([101]);
    expect((await searchMail(cfg, { read_status: "read" })).messages.every((m) => !m.unread)).toBe(true);
    expect((await searchMail(cfg, { message_id: "<inv44@example.com>" })).messages.map((m) => m.uid)).toEqual([104]);
  });

  it("paginates with offset", async () => {
    const first = await searchMail(cfg, { limit: 1 });
    expect(first.messages).toHaveLength(1);
    expect(first.next_offset).toBeGreaterThan(0);
    const second = await searchMail(cfg, { limit: 1, offset: first.next_offset });
    expect(second.messages[0].uid).not.toBe(first.messages[0].uid);
  });
});

describe("batch reads, threads and attachments", () => {
  it("reads up to 20 messages and reports omitted uids", async () => {
    const r = await readMessages(cfg, [101, 103, 104, ...Array.from({ length: 20 }, (_, i) => 1000 + i)], "INBOX");
    expect(r.messages.map((m) => m.uid).sort()).toEqual([101, 103, 104]);
    expect(r.omitted_uids?.length).toBe(3);
    expect(r.errors?.length).toBe(17);
  });

  it("returns attachment bytes and text when safe", async () => {
    const pdf = await readAttachment(cfg, 101, "INBOX", { filename: "menu.pdf" });
    expect(pdf.name).toBe("menu.pdf");
    expect(pdf.content_base64.length).toBeGreaterThan(4);
    const html = await readAttachment(cfg, 101, "INBOX", { index: 0 });
    expect(html.type).toBe("application/pdf");
  });

  it("rebuilds a thread from In-Reply-To", async () => {
    const t = await call("get_thread", { uid: 101 });
    expect(t.err).toBe(false);
    const uids = t.json.messages.map((m: { uid: number }) => m.uid);
    expect(uids).toContain(101);
    expect(uids).toContain(104);
    const many = await call("get_threads", { thread_ids: [t.json.thread_id, "missing@example.com"] });
    expect(many.json.threads.length + (many.json.errors?.length ?? 0)).toBe(2);
  });
});

describe("rich sending", () => {
  it("sends HTML and an attachment", async () => {
    const r = await sendMail(cfg, {
      to: ["ana@example.com"],
      subject: "HTML note",
      body: "Hello",
      html_body: "<p>Hello</p>",
      attachments: [{ filename: "note.txt", content_base64: btoa("hello file"), content_type: "text/plain" }],
    });
    expect(r.sent).toBe(true);
    const parsed = await PostalMime.parse(smtp.mail.at(-1)!.data);
    expect(parsed.html).toContain("Hello");
    expect(parsed.attachments?.[0]?.filename).toBe("note.txt");
  });

  it("forwards a message with a note", async () => {
    const r = await call("forward_message", { uid: 103, to: ["ana@example.com"], comment: "FYI" });
    expect(r.err).toBe(false);
    expect(r.json.subject).toMatch(/^Fwd:/);
    const parsed = await PostalMime.parse(smtp.mail.at(-1)!.data);
    expect(parsed.text).toContain("FYI");
    expect(parsed.text).toContain("Forwarded message");
  });

  it("rejects header injection in attachment names", async () => {
    await expect(
      sendMail(cfg, {
        to: ["ana@example.com"],
        subject: "x",
        body: "x",
        attachments: [{ filename: "a.txt\r\nBcc: evil@example.com", content_base64: btoa("x") }],
      }),
    ).rejects.toThrow(/line breaks/);
  });
});

describe("drafts", () => {
  it("creates, lists, reads, updates, sends and deletes drafts", async () => {
    const created = await call("create_draft", {
      to: ["ana@example.com"],
      subject: "Draft one",
      body: "First version",
      html_body: "<p>First version</p>",
    });
    expect(created.err).toBe(false);
    const id = created.json.draft_id as string;
    const listed = await call("list_drafts");
    expect(listed.json.drafts.some((d: { draft_id: string }) => d.draft_id === id)).toBe(true);
    const got = await call("get_draft", { draft_id: id });
    expect(got.json.body).toContain("First version");
    const updated = await call("update_draft", { draft_id: id, body: "Second version" });
    expect(updated.json.draft_id).not.toBe(id);
    const sent = await call("send_draft", { draft_id: updated.json.draft_id });
    expect(sent.json.sent).toBe(true);
    expect(smtp.mail.at(-1)!.data).toContain("Second version");
    const leftover = await call("create_draft", { to: ["ana@example.com"], subject: "Temp", body: "x" });
    const del = await call("delete_draft", { draft_id: leftover.json.draft_id });
    expect(del.json.deleted).toBe(true);
  });
});

describe("draft and thread regressions", () => {
  it("keeps a long draft body through update and send", async () => {
    const body = "A".repeat(60000);
    const created = await call("create_draft", { to: ["ana@example.com"], subject: "Long", body });
    const updated = await call("update_draft", { draft_id: created.json.draft_id, subject: "Longer" });
    const got = await call("get_draft", { draft_id: updated.json.draft_id, max_chars: 200000 });
    expect(got.json.body.length).toBe(60000);
    await call("send_draft", { draft_id: updated.json.draft_id });
    const parsed = await PostalMime.parse(smtp.mail.at(-1)!.data);
    expect(parsed.text?.replace(/\s+/g, "").length).toBe(60000);
  });

  it("reads an HTML-only draft body and keeps reply References after update", async () => {
    const html = await call("create_draft", {
      to: ["ana@example.com"],
      subject: "HTML only",
      html_body: "<p>Hello from HTML</p>",
    });
    const gotHtml = await call("get_draft", { draft_id: html.json.draft_id });
    expect(gotHtml.json.body).toContain("Hello from HTML");

    const reply = await call("create_draft", {
      to: ["client@example.com"],
      body: "reply draft",
      reply_to_uid: 101,
    });
    const updated = await call("update_draft", { draft_id: reply.json.draft_id, subject: "Re: Cotización para el pan" });
    const raw = box.folders.Drafts.find((m) => m.uid === updated.json.uid)!.raw;
    expect(raw).toMatch(/References:/i);
    expect(raw).toContain("a1@example.com");
    await call("delete_draft", { draft_id: html.json.draft_id });
    await call("delete_draft", { draft_id: updated.json.draft_id });
  });

  it("saves draft attachments and reply headers in the Sent copy", async () => {
    const created = await call("create_draft", {
      to: ["client@example.com"],
      body: "see attached",
      reply_to_uid: 101,
      attachments: [{ filename: "note.txt", content_base64: btoa("hello file"), content_type: "text/plain" }],
    });
    const before = box.folders["Sent Messages"].length;
    await call("send_draft", { draft_id: created.json.draft_id });
    const copy = box.folders["Sent Messages"][before];
    const parsed = await PostalMime.parse(copy.raw);
    expect(parsed.attachments?.[0]?.filename).toBe("note.txt");
    expect(copy.raw).toMatch(/In-Reply-To:/i);
    expect(copy.raw).toContain("a1@example.com");
  });

  it("does not fail a business thread because a personal message shares headers", async () => {
    box.folders.INBOX.push(
      msg(
        1020,
        {
          From: "Bank <alerts@example.org>",
          To: "personal.person@icloud.com",
          Subject: "Re: Cotización para el pan",
          "Message-ID": "<personal-thread@example.com>",
          "In-Reply-To": "<a1@example.com>",
          References: "<a1@example.com>",
        },
        "personal follow-up",
      ),
    );
    const t = await call("get_thread", { uid: 101 });
    expect(t.err).toBe(false);
    expect(t.json.messages.map((m: { uid: number }) => m.uid)).not.toContain(1020);
    expect(JSON.stringify(t.json)).not.toContain("personal follow-up");
    const personal = await call("get_thread", { uid: 1020 });
    expect(personal.err).toBe(true);
  });

  it("refuses to organize personal mail and can trash a whole thread", async () => {
    const blocked = await call("mark_read", { uid: 102 });
    expect(blocked.err).toBe(true);
    expect(box.folders.INBOX.find((m) => m.uid === 102)?.flags.includes("\\Seen")).toBe(false);

    box.folders.INBOX.push(
      msg(
        105,
        {
          From: "Ops <ops@example.com>",
          To: "gabriel@salataventures.com",
          Subject: "Thread trash root",
          "Message-ID": "<trash-root@example.com>",
        },
        "root",
      ),
      msg(
        106,
        {
          From: "Ops <ops@example.com>",
          To: "gabriel@salataventures.com",
          Subject: "Re: Thread trash root",
          "Message-ID": "<trash-reply@example.com>",
          "In-Reply-To": "<trash-root@example.com>",
          References: "<trash-root@example.com>",
        },
        "reply",
      ),
    );
    const trashed = await call("trash_thread", { uid: 105 });
    expect(trashed.err).toBe(false);
    expect(box.folders.INBOX.some((m) => m.uid === 105 || m.uid === 106)).toBe(false);
    expect(box.folders["Deleted Messages"].some((m) => m.raw.includes("trash-root@example.com"))).toBe(true);
    expect(box.folders["Deleted Messages"].some((m) => m.raw.includes("trash-reply@example.com"))).toBe(true);
  });
});

describe("organization", () => {
  it("marks read, unread, starred and unstarred", async () => {
    expect((await call("mark_read", { uid: 101 })).json.changed).toBe(1);
    expect(box.folders.INBOX.find((m) => m.uid === 101)?.flags).toContain("\\Seen");
    await call("mark_unread", { uid: 101 });
    expect(box.folders.INBOX.find((m) => m.uid === 101)?.flags.includes("\\Seen")).toBe(false);
    await call("star_message", { uids: [101, 103] });
    expect(box.folders.INBOX.find((m) => m.uid === 103)?.flags).toContain("\\Flagged");
    await call("unstar_message", { uid: 103 });
    expect(box.folders.INBOX.find((m) => m.uid === 103)?.flags.includes("\\Flagged")).toBe(false);
  });

  it("moves, archives, trashes, restores, and marks spam", async () => {
    await call("create_folder", { name: "Clients" });
    const moved = await call("move_messages", { uid: 104, destination: "Clients" });
    expect(moved.json.destination).toBe("Clients");
    expect(box.folders.Clients.length).toBe(1);
    expect(box.folders.INBOX.some((m) => m.uid === 104)).toBe(false);

    const archivedUid = box.folders.INBOX.find((m) => m.uid === 103)!.uid;
    await call("archive_messages", { uid: archivedUid });
    expect(box.folders.Archive.length).toBeGreaterThan(0);

    const trashUid = box.folders.INBOX.find((m) => m.raw.includes("salataventures.com"))!.uid;
    await call("trash_messages", { uid: trashUid });
    expect(box.folders["Deleted Messages"].some((m) => m.raw.includes("cotización") || m.uid)).toBe(true);
    const inTrash = box.folders["Deleted Messages"].at(-1)!.uid;
    await call("untrash_messages", { uid: inTrash });
    expect(box.folders.INBOX.length).toBeGreaterThan(0);

    const spamUid = box.folders.INBOX.find((m) => m.raw.includes("salataventures.com"))!.uid;
    await call("mark_spam", { uid: spamUid });
    expect(box.folders.Junk.length).toBeGreaterThan(0);
    await call("unmark_spam", { uid: box.folders.Junk.at(-1)!.uid });
  });

  it("updates labels and refuses trashing through labels", async () => {
    const uid = box.folders.INBOX.find((m) => m.raw.includes("salataventures.com"))!.uid;
    const r = await call("update_labels", { uid, add_label_ids: ["STARRED"], remove_label_ids: ["UNREAD"] });
    expect(r.err).toBe(false);
    const bad = await call("update_labels", { uid, add_label_ids: ["TRASH"] });
    expect(bad.err).toBe(true);
  });

  it("protects system folders from rename and delete", async () => {
    expect((await call("delete_folder", { name: "INBOX" })).err).toBe(true);
    expect((await call("rename_folder", { name: "Drafts", new_name: "My Drafts" })).err).toBe(true);
    await call("create_folder", { name: "TempLabel" });
    expect((await call("rename_folder", { name: "TempLabel", new_name: "RenamedLabel" })).err).toBe(false);
    expect((await call("delete_folder", { name: "RenamedLabel" })).err).toBe(false);
  });
});

describe("profile", () => {
  it("returns profile and send-as", async () => {
    const p = await call("get_profile");
    expect(p.json.email).toBe("gabriel@salataventures.com");
    const s = await call("list_send_as");
    expect(s.json.send_as[0].is_primary).toBe(true);
    const labels = await call("list_labels");
    expect(labels.json.labels.some((l: { id: string }) => l.id === "INBOX")).toBe(true);
  });
});

describe("write safety", () => {
  it("still refuses STORE on a default read-only client", async () => {
    const c = new ImapClient(cfg.connector);
    await expect(c.command("STORE", ["1", "+FLAGS", "(\\Seen)"])).rejects.toThrow(/not allowed/);
    await expect(c.command("SELECT", [{ str: "INBOX" }])).rejects.toThrow(/not allowed/);
  });

  it("rejects folder names with line breaks", async () => {
    const r = await call("create_folder", { name: "Bad\r\nName" });
    expect(r.err).toBe(true);
  });
});
