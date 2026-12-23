import net from "node:net";
import { Duplex } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CacheStore, createMailCache } from "../src/cache";
import { ImapClient } from "../src/imap";
import { MailConfig, checkInbox, readAttachment, readMessage, readMessages, readThread, searchMail, sendMail } from "../src/mail";
import { buildServer } from "../src/server";
import { FakeMailbox, FakeMessage, largeMailbox, msg, startFakeImap } from "./fake-imap";
import { nodeSmtpConnector, startFakeSmtp } from "./fake-smtp";

const ME = "gabriel@salataventures.com";
const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  cleanup.splice(0).forEach((f) => f());
});

/** A KV stand-in with real expiry that counts writes. */
function fakeKv() {
  const data = new Map<string, { value: string; exp: number }>();
  const kv: CacheStore & { data: typeof data; writes: number } = {
    data,
    writes: 0,
    async get(k) {
      const hit = data.get(k);
      return hit && hit.exp > Date.now() ? hit.value : null;
    },
    async put(k, value, o) {
      kv.writes++;
      data.set(k, { value, exp: Date.now() + (o?.expirationTtl ?? 1e9) * 1000 });
    },
    async delete(k) {
      data.delete(k);
    },
  };
  return kv;
}

async function setup(box: FakeMailbox, { rttMs = 0, domain = "salataventures.com" } = {}) {
  const server = await startFakeImap(box, 0, rttMs);
  cleanup.push(server.close);
  const kv = fakeKv();
  const cfg: MailConfig = {
    connector: async () => {
      const sock = net.connect(server.port, "127.0.0.1");
      await new Promise((r) => sock.once("connect", r));
      // TCP and TLS 1.3 handshakes take one round-trip each.
      if (rttMs) await new Promise((r) => setTimeout(r, rttMs * 2));
      const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
      return { ...web, close: () => void sock.destroy() };
    },
    username: box.user, password: box.pass, domain, accountId: "salata",
    cache: createMailCache(kv, { prefix: "t:", memory: new Map() }),
  };
  return { server, cfg, kv, inbox: box.folders.INBOX };
}

const mail = (uid: number, to = ME, flags: string[] = []): FakeMessage =>
  msg(uid, { From: `C <c${uid}@example.com>`, To: to, Subject: `S${uid}`, Date: "Mon, 14 Dec 2026 09:00:00 -0700", "Message-ID": `<m${uid}@example.com>` }, `Body ${uid}`, flags);
const inboxOf = (messages: FakeMessage[], more: FakeMailbox["folders"] = {}): FakeMailbox =>
  ({ user: "tester", pass: "app-pass-1234", folders: { INBOX: messages, ...more } });
const range = (n: number, f: (uid: number) => FakeMessage = (uid) => mail(uid)) => Array.from({ length: n }, (_, i) => f(i + 1));
const uids = (r: { messages: { uid: number }[] }) => r.messages.map((m) => m.uid);
/** Moves past the freshness window without touching stored data. */
const later = (ms = 61_000) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });

describe("listing recent mail", () => {
  it("reads the tail of a large folder without searching it", async () => {
    const { server, cfg } = await setup(largeMailbox(2000));
    const r = await searchMail(cfg, { limit: 15 });
    expect(uids(r)).toEqual(range(2000).map((m) => m.uid).filter((u) => u % 3).slice(-15).reverse());
    expect(JSON.stringify(r)).not.toContain("Personal");
    expect(server.stats).toMatchObject({ searches: 0, fetchReturned: 50 });
  });

  it("says when the total is a minimum, and counts exactly on request", async () => {
    const { cfg } = await setup(largeMailbox(2000));
    const quick = await searchMail(cfg, { limit: 15 });
    expect(quick.total_is_minimum).toBe(true);
    const exact = await searchMail(cfg, { limit: 15, exact_total: true });
    expect(exact.total_matches).toBe(1334);
    expect(exact.total_is_minimum).toBeUndefined();
  });

  it("gives an exact total without searching when there is no domain filter", async () => {
    const { cfg, server } = await setup(largeMailbox(2000), { domain: "" });
    expect(await searchMail(cfg, { limit: 15 })).toMatchObject({ total_matches: 2000, returned: 15 });
    expect(server.stats).toMatchObject({ searches: 0, fetchReturned: 15 });
  });

  it("lets the server search when recent mail rarely matches, instead of reading every header", async () => {
    const { cfg, server } = await setup(inboxOf(range(2000, (u) => mail(u, u <= 3 ? ME : "me@icloud.com"))));
    expect(uids(await searchMail(cfg, { limit: 5 }))).toEqual([3, 2, 1]);
    expect(server.stats.searches).toBe(1);
    expect(server.stats.fetchReturned).toBeLessThanOrEqual(353);
  });

  it("pages through every message once", async () => {
    const { cfg } = await setup(largeMailbox(200));
    const seen: number[] = [];
    let before_uid: number | undefined;
    do {
      const r = await searchMail(cfg, { limit: 30, before_uid });
      seen.push(...uids(r));
      before_uid = r.next_before_uid;
    } while (before_uid);
    expect(seen).toEqual(range(200).map((m) => m.uid).filter((u) => u % 3).reverse());
  });

  it("survives a message with a malformed date", async () => {
    const bad = msg(2, { From: "a@example.com", To: ME, Subject: "Bad", Date: "not a date" }, "x");
    const { cfg } = await setup(inboxOf([mail(1), bad]));
    expect(uids(await searchMail(cfg, {}))).toEqual([2, 1]);
  });

  it("sorts several folders by date, not by uid", async () => {
    const old = msg(900, { From: "a@example.com", To: ME, Subject: "Old", Date: "Tue, 01 Dec 2026 09:00:00 +0000" }, "x");
    const { cfg, server } = await setup(inboxOf([mail(1)], { Archive: [old] }));
    expect(uids(await searchMail(cfg, { folders: ["INBOX", "Archive"] }))).toEqual([1, 900]);
    expect(server.stats.logins).toBe(1);
  });
});

describe("cached listings stay correct", () => {
  it("answers a repeat without connecting, and fresh asks the server", async () => {
    const { server, cfg } = await setup(inboxOf(range(30)));
    await searchMail(cfg, { limit: 5 });
    await searchMail(cfg, { limit: 5 });
    expect(server.stats.connections).toBe(1);
    await searchMail(cfg, { limit: 5, fresh: true });
    expect(server.stats.connections).toBe(2);
  });

  it("doesn't cut a longer listing short after a shorter one", async () => {
    const { cfg } = await setup(inboxOf(range(80)));
    await searchMail(cfg, { limit: 5 });
    expect((await searchMail(cfg, { limit: 50 })).messages).toHaveLength(50);
  });

  it("picks up new, read and deleted mail with a small update", async () => {
    const { server, cfg, inbox } = await setup(largeMailbox(2000));
    await searchMail(cfg, { limit: 5 });
    inbox.find((m) => m.uid === 1999)!.flags.push("\\Seen");
    inbox.splice(inbox.findIndex((m) => m.uid === 1997), 1);
    inbox.push(mail(2001), mail(2002, "me@icloud.com"));
    later();
    server.resetStats();
    const r = await searchMail(cfg, { limit: 5 });
    expect(uids(r)).toEqual([2001, 2000, 1999, 1996, 1994]);
    expect(r.messages[2].unread).toBe(false);
    expect(server.stats.searches).toBe(0);
    expect(server.log.filter((l) => /HEADER\.FIELDS/.test(l))).toHaveLength(1);
    expect(server.log.find((l) => /HEADER\.FIELDS/.test(l))).toContain("2001:*");
  });

  it("starts over when the folder is rebuilt", async () => {
    const box = inboxOf(range(10));
    const { cfg } = await setup(box);
    await searchMail(cfg, { limit: 5 });
    box.uidvalidity = { INBOX: 2 };
    box.folders.INBOX.splice(0, 10, msg(10, { From: "a@example.com", To: ME, Subject: "Rebuilt", Date: "Mon, 14 Dec 2026 09:00:00 +0000" }, "x"));
    later();
    expect((await searchMail(cfg, { limit: 5 })).messages.map((m) => m.subject)).toEqual(["Rebuilt"]);
  });

  it("writes to KV only when something changed", async () => {
    const { cfg, kv } = await setup(inboxOf(range(30), { Junk: [] }));
    await checkInbox(cfg);
    const writes = kv.writes;
    later();
    await checkInbox(cfg);
    await readMessages(cfg, [1, 2, 3]);
    expect(kv.writes).toBe(writes);
  });

  it("keeps the sign-in name and password out of keys and values", async () => {
    const { cfg, kv } = await setup(inboxOf(range(3), { Junk: [] }));
    await checkInbox(cfg);
    await readMessage(cfg, 1);
    const dump = JSON.stringify([...kv.data]);
    expect(kv.data.size).toBeGreaterThan(2);
    expect(dump).not.toContain(cfg.password);
    expect(dump).not.toContain(cfg.username);
  });

  it("works when the cache is broken or missing", async () => {
    const { cfg } = await setup(inboxOf(range(3)));
    const down = async () => { throw new Error("KV down"); };
    const broken = createMailCache({ get: down, put: down, delete: down }, { prefix: "t:" });
    for (const cache of [broken, undefined]) {
      expect(uids(await searchMail({ ...cfg, cache }, {}))).toEqual([3, 2, 1]);
      expect((await readMessage({ ...cfg, cache }, 1)).body).toBe("Body 1");
    }
  });

  it("doesn't serve a cached message once the domain filter excludes it", async () => {
    const { cfg } = await setup(inboxOf(range(3)));
    await readMessage({ ...cfg, domain: "" }, 1);
    await expect(readMessage({ ...cfg, domain: "other.example" }, 1)).rejects.toThrow(/isn't to or from/);
  });

  it("shows a just-sent message in Sent straight away", async () => {
    const { cfg } = await setup(inboxOf(range(3), { "Sent Messages": [] }));
    const smtp = await startFakeSmtp({ user: "tester@icloud.com", pass: "app-pass-1234" });
    cleanup.push(smtp.close);
    await searchMail(cfg, { folder: "Sent Messages" });
    await sendMail({ ...cfg, send: { smtpConnector: nodeSmtpConnector(smtp.port), from: ME, sentFolder: "Sent Messages" } }, { to: ["a@example.com"], subject: "Just sent", body: "x" });
    expect((await searchMail(cfg, { folder: "Sent Messages" })).messages[0].subject).toBe("Just sent");
  });
});

describe("check_inbox", () => {
  it("checks INBOX and Junk in one sign-in with the folder's unread count", async () => {
    const { server, cfg } = await setup(inboxOf(range(30), { Junk: [mail(1)] }));
    const r = await checkInbox(cfg, { limit: 5 });
    expect(r.folders).toMatchObject([{ folder: "INBOX", unread: 30, returned: 5 }, { folder: "Junk", unread: 1 }]);
    expect(server.stats.logins).toBe(1);
  });

  it("says when older unread mail wasn't counted; unread_only counts it all", async () => {
    const { cfg } = await setup(largeMailbox(2000));
    expect((await checkInbox(cfg, { limit: 5 })).folders[0]).toMatchObject({ unread_is_minimum: true });
    expect((await checkInbox(cfg, { limit: 5, unread_only: true })).folders[0]).toMatchObject({ unread: 1000, returned: 5 });
  });

  it("reports a failing INBOX instead of returning nothing", async () => {
    const { cfg } = await setup({ user: "tester", pass: "app-pass-1234", folders: { Junk: [] } });
    await expect(checkInbox(cfg)).rejects.toThrow(/no such folder/);
  });

  it("covers every account at once, and one failure doesn't hide the rest", async () => {
    const a = await setup(inboxOf(range(3)));
    const b = await setup(inboxOf(range(2)));
    const mcp = buildServer([
      { id: "one", label: "One", email: ME, cfg: a.cfg },
      { id: "two", label: "Two", email: ME, cfg: { ...b.cfg, password: "wrong-pass" } },
    ]);
    const [x, y] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([mcp.connect(x), client.connect(y)]);
    const res = (await client.callTool({ name: "check_inbox", arguments: { all_accounts: true } })) as { content: { text: string }[] };
    await client.close();
    const { accounts } = JSON.parse(res.content[0].text);
    expect(accounts[0].folders[0].unread).toBe(3);
    expect(accounts[1].error).toMatch(/refused the sign-in/);
    expect(res.content[0].text).not.toContain("wrong-pass");
  });
});

describe("reading", () => {
  it("reads several in one sign-in and reports the ones it can't show", async () => {
    const { server, cfg } = await setup(inboxOf([...range(6), mail(7, "me@icloud.com")]));
    const r = await readMessages(cfg, [1, 2, 3, 4, 5, 7, 99], "INBOX", { max_chars: 4 });
    expect(r.messages[0]).toMatchObject({ uid: 1, body: "Body", body_truncated: true });
    expect(r.messages[5]).toEqual({ uid: 7, error: expect.stringMatching(/isn't to or from/) });
    expect(r.messages[6]).toEqual({ uid: 99, error: expect.stringMatching(/No message/) });
    expect(server.stats.logins).toBe(1);
  });

  it("puts a conversation together across INBOX and Sent, leaving out personal mail", async () => {
    const part = (uid: number, from: string, to: string, day: number, extra = {}) =>
      msg(uid, { From: from, To: to, Subject: "Quote", Date: `${day} Dec 2026 09:00:00 +0000`, "Message-ID": `<q${uid}@x.com>`, ...extra }, `Part ${uid}`);
    const re = { References: "<q1@x.com>", "In-Reply-To": "<q1@x.com>" };
    const { cfg } = await setup(inboxOf(
      [part(1, "c@x.com", ME, 1), mail(2), part(3, "c@x.com", ME, 3, re), part(4, "c@x.com", "me@icloud.com", 4, re)],
      { "Sent Messages": [part(5, ME, "c@x.com", 2, re)] },
    ));
    cfg.send = { smtpConnector: async () => { throw new Error("unused"); }, from: ME, sentFolder: "Sent Messages" };
    const r = await readThread(cfg, 3);
    expect(r.messages.map((m) => m.body)).toEqual(["Part 1", "Part 5", "Part 3"]);
  });

  it("opens text and image attachments only, and respects the domain filter", async () => {
    const part = (type: string, name: string, data: string) =>
      `--b\nContent-Type: ${type}; name="${name}"\nContent-Disposition: attachment; filename="${name}"\nContent-Transfer-Encoding: base64\n\n${Buffer.from(data).toString("base64")}\n`;
    const files = (uid: number, to: string) => msg(uid, { From: "c@x.com", To: to, Subject: "Files", "MIME-Version": "1.0", "Content-Type": 'multipart/mixed; boundary="b"' },
      `${part("text/csv", "a.csv", "x,y\n1,ñ")}${part("image/png", "b.png", "png!")}${part("application/pdf", "c.pdf", "%PDF")}--b--\n`);
    const { cfg } = await setup(inboxOf([files(1, ME), files(2, "me@icloud.com")]));
    expect((await readAttachment(cfg, 1, "INBOX", 1)).info).toMatchObject({ name: "a.csv", text: "x,y\n1,ñ" });
    expect((await readAttachment(cfg, 1, "INBOX", 2)).image).toEqual({ mimeType: "image/png", data: Buffer.from("png!").toString("base64") });
    await expect(readAttachment(cfg, 1, "INBOX", 3)).rejects.toThrow(/Only text and image/);
    await expect(readAttachment(cfg, 1, "INBOX", 4)).rejects.toThrow(/no number 4/);
    await expect(readAttachment(cfg, 2, "INBOX", 1)).rejects.toThrow(/isn't to or from/);
  });

  it("never sends anything but read-only commands", async () => {
    const { server, cfg } = await setup(inboxOf(range(5), { Junk: [], Sent: [] }));
    await checkInbox(cfg);
    await readThread(cfg, 1);
    await searchMail(cfg, { text: "Body", fresh: true });
    for (const l of server.log) {
      expect(l).toMatch(/^(CAPABILITY|LOGIN|LIST|EXAMINE|FETCH|UID SEARCH|UID FETCH|LOGOUT)\b/);
      if (/BODY/.test(l) && /FETCH/.test(l)) expect(l).toContain("BODY.PEEK[");
    }
  });
});

/** Version 3's command sequence: sign in, open, do the work, and wait for the sign-out, for every call. */
async function v3Call(cfg: MailConfig, folder: string, work: (c: ImapClient) => Promise<unknown>) {
  const c = new ImapClient(cfg.connector);
  await c.connect();
  await c.command("CAPABILITY");
  await c.command("LOGIN", [{ str: cfg.username }, { str: cfg.password }]);
  await c.examine(folder);
  await work(c);
  await c.command("LOGOUT");
  await c.close();
}
const v3List = (cfg: MailConfig, folder: string) => v3Call(cfg, folder, async (c) => {
  const d = { str: `@${cfg.domain}` };
  await c.fetchHeaders((await c.search(["OR", "OR", "TO", d, "CC", d, "FROM", d])).slice(-30));
});

describe("benchmark: check INBOX and Junk, then read 5 messages (2,000-message INBOX)", () => {
  it("is measured with a 20 ms network round-trip and free server-side search", async () => {
    const { server, cfg } = await setup(largeMailbox(2000), { rttMs: 20 });
    const ids = [2000, 1999, 1997, 1996, 1994];
    const measure = async (work: () => Promise<unknown>) => {
      server.resetStats();
      const t = performance.now();
      await work();
      const { logins, commands, searchScanned } = server.stats;
      return { ms: Math.round(performance.now() - t), logins, commands, searchScanned };
    };
    const v3 = await measure(async () => {
      await v3List(cfg, "INBOX");
      await v3List(cfg, "Junk");
      for (const id of ids) await v3Call(cfg, "INBOX", (c) => c.fetchRaw(id, 1e6));
    });
    const v4 = async () => {
      await checkInbox(cfg);
      await readMessages(cfg, ids);
    };
    const cold = await measure(v4);
    const repeat = await measure(v4);
    later();
    const update = await measure(() => checkInbox(cfg));
    console.log(JSON.stringify({ v3, cold, repeat, update }));
    expect(v3).toMatchObject({ logins: 7, searchScanned: 2040 });
    expect(cold).toMatchObject({ logins: 2, searchScanned: 0 });
    expect(repeat).toMatchObject({ logins: 0, commands: 0 });
    expect(update).toMatchObject({ logins: 1, searchScanned: 0 });
    expect(cold.ms).toBeLessThan(v3.ms);
  });
});
