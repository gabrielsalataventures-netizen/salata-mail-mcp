import net from "node:net";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDraft, getDraft, listDrafts, sendDraft, updateDraft } from "../src/drafts";
import { MailConfig, listFolders, readAttachment, readMessage, readMessages, searchMail } from "../src/mail";
import { markRead, markSpam, trashMessages } from "../src/organize";
import { getThread, getThreads } from "../src/threads";
import { FakeMailbox, msg, sampleMailbox, startFakeImap } from "./fake-imap";
import { nodeSmtpConnector, startFakeSmtp } from "./fake-smtp";

let box: FakeMailbox;
let imap: Awaited<ReturnType<typeof startFakeImap>>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;
let cfg: MailConfig;

const connectorFor = (port: number) => async () => {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  return { ...web, close: () => void sock.destroy() };
};

function snapshot() {
  return imap.log.length;
}

function since(start: number) {
  return imap.log.slice(start);
}

function logins(entries: string[]) {
  return entries.filter((e) => e.startsWith("LOGIN")).length;
}

function fetches(entries: string[], kind: "raw" | "headers" | "structure" | "flags") {
  return entries.filter((e) => {
    if (!e.startsWith("UID FETCH")) return false;
    if (kind === "structure") return /BODYSTRUCTURE/i.test(e);
    if (kind === "flags") return /\bFLAGS\b/i.test(e) && !/BODY\.PEEK|BODY\[/i.test(e);
    if (kind === "headers") return /HEADER\.FIELDS/i.test(e);
    return /BODY\.PEEK\[\]/i.test(e);
  });
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T; cmds: string[] }> {
  const start = snapshot();
  const t0 = performance.now();
  const value = await fn();
  return { ms: performance.now() - t0, value, cmds: since(start) };
}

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
});

afterAll(async () => {
  imap.close();
  smtp.close();
});

describe("IMAP round-trips and latency", () => {
  it("lists folders with one login and pipelined STATUS", async () => {
    const r = await timed(() => listFolders(cfg));
    expect(logins(r.cmds)).toBe(1);
    expect(r.cmds.filter((c) => c.startsWith("STATUS")).length).toBe(Object.keys(box.folders).length);
    expect(r.ms).toBeLessThan(1500);
    console.log(`perf list_folders ${r.ms.toFixed(1)}ms cmds=${r.cmds.length} logins=${logins(r.cmds)}`);
  });

  it("searches with one login and header fetch, not full bodies", async () => {
    const r = await timed(() => searchMail(cfg, {}));
    expect(logins(r.cmds)).toBe(1);
    expect(fetches(r.cmds, "headers")).toHaveLength(1);
    expect(fetches(r.cmds, "raw")).toHaveLength(0);
    expect(r.ms).toBeLessThan(1500);
    console.log(`perf search_mail ${r.ms.toFixed(1)}ms cmds=${r.cmds.length} logins=${logins(r.cmds)}`);
  });

  it("detects attachments from BODYSTRUCTURE", async () => {
    const r = await timed(() => searchMail(cfg, { has_attachment: true }));
    expect(fetches(r.cmds, "structure").length).toBeGreaterThan(0);
    expect(fetches(r.cmds, "raw")).toHaveLength(0);
    console.log(`perf search_has_attachment ${r.ms.toFixed(1)}ms cmds=${r.cmds.length}`);
  });

  it("reads one message with one login", async () => {
    const r = await timed(() => readMessage(cfg, 101));
    expect(logins(r.cmds)).toBe(1);
    expect(fetches(r.cmds, "raw")).toHaveLength(1);
    expect(r.ms).toBeLessThan(1500);
    console.log(`perf read_message ${r.ms.toFixed(1)}ms cmds=${r.cmds.length}`);
  });

  it("batch-reads three messages in one UID FETCH", async () => {
    const r = await timed(() => readMessages(cfg, [101, 103, 104]));
    expect(logins(r.cmds)).toBe(1);
    const raw = fetches(r.cmds, "raw");
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatch(/101,103,104|101,104,103|103,101,104|104,101,103/);
    expect(r.value.messages).toHaveLength(3);
    console.log(`perf read_messages_3 ${r.ms.toFixed(1)}ms cmds=${r.cmds.length} fetches=${raw.length}`);
  });

  it("reads an attachment with one login", async () => {
    const r = await timed(() => readAttachment(cfg, 101, "INBOX", { filename: "menu.pdf" }));
    expect(logins(r.cmds)).toBe(1);
    expect(r.value.name).toBe("menu.pdf");
    console.log(`perf read_attachment ${r.ms.toFixed(1)}ms cmds=${r.cmds.length}`);
  });

  it("rebuilds a thread on one IMAP connection", async () => {
    const r = await timed(() => getThread(cfg, { uid: 101 }));
    expect(logins(r.cmds)).toBe(1);
    expect(r.cmds.length).toBeLessThan(25);
    expect(r.value.messages.length).toBeGreaterThan(1);
    expect(r.ms).toBeLessThan(2000);
    console.log(`perf get_thread ${r.ms.toFixed(1)}ms cmds=${r.cmds.length} logins=${logins(r.cmds)}`);
  });

  it("loads two threads on one IMAP connection", async () => {
    const first = await getThread(cfg, { uid: 101 });
    const r = await timed(() => getThreads(cfg, { thread_ids: [first.thread_id, "uid:INBOX:104"] }));
    expect(logins(r.cmds)).toBe(1);
    expect(r.cmds.length).toBeLessThan(30);
    console.log(`perf get_threads_2 ${r.ms.toFixed(1)}ms cmds=${r.cmds.length} logins=${logins(r.cmds)}`);
  });

  it("creates, lists, reads, updates and sends a draft with few logins", async () => {
    const created = await timed(() =>
      createDraft(cfg, { to: ["ana@example.com"], subject: "Perf draft", body: "hello" }),
    );
    expect(logins(created.cmds)).toBe(1);
    console.log(`perf create_draft ${created.ms.toFixed(1)}ms cmds=${created.cmds.length} logins=${logins(created.cmds)}`);

    const listed = await timed(() => listDrafts(cfg));
    expect(logins(listed.cmds)).toBe(1);
    expect(fetches(listed.cmds, "raw")).toHaveLength(0);
    console.log(`perf list_drafts ${listed.ms.toFixed(1)}ms cmds=${listed.cmds.length}`);

    const got = await timed(() => getDraft(cfg, created.value.draft_id));
    expect(logins(got.cmds)).toBe(1);
    console.log(`perf get_draft ${got.ms.toFixed(1)}ms cmds=${got.cmds.length}`);

    const updated = await timed(() => updateDraft(cfg, created.value.draft_id, { body: "hello again" }));
    expect(logins(updated.cmds)).toBe(1);
    expect(updated.cmds.length).toBeLessThan(20);
    console.log(`perf update_draft ${updated.ms.toFixed(1)}ms cmds=${updated.cmds.length} logins=${logins(updated.cmds)}`);

    const sent = await timed(() => sendDraft(cfg, updated.value.draft_id));
    expect(logins(sent.cmds)).toBeLessThanOrEqual(2);
    expect(sent.cmds.length).toBeLessThan(25);
    console.log(`perf send_draft ${sent.ms.toFixed(1)}ms cmds=${sent.cmds.length} logins=${logins(sent.cmds)}`);
  });

  it("marks, trashes and spams with one write login", async () => {
    const marked = await timed(() => markRead(cfg, { uids: [101, 103] }));
    expect(logins(marked.cmds)).toBe(1);
    expect(marked.cmds.filter((c) => c.startsWith("UID STORE"))).toHaveLength(1);
    console.log(`perf mark_read_batch ${marked.ms.toFixed(1)}ms cmds=${marked.cmds.length}`);

    box.folders.INBOX.push(
      msg(180, { From: "Ops <ops@example.com>", To: "gabriel@salataventures.com", Subject: "Trash me" }, "x"),
      msg(181, { From: "Ops <ops@example.com>", To: "gabriel@salataventures.com", Subject: "Spam me" }, "y"),
    );
    const trashed = await timed(() => trashMessages(cfg, { uid: 180 }));
    expect(logins(trashed.cmds)).toBe(1);
    console.log(`perf trash_one ${trashed.ms.toFixed(1)}ms cmds=${trashed.cmds.length} logins=${logins(trashed.cmds)}`);

    const spam = await timed(() => markSpam(cfg, { uid: 181 }));
    expect(logins(spam.cmds)).toBe(1);
    console.log(`perf spam_one ${spam.ms.toFixed(1)}ms cmds=${spam.cmds.length} logins=${logins(spam.cmds)}`);
  });
});
