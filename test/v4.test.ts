import net from "node:net";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryMailCache } from "../src/cache";
import { ImapClient } from "../src/imap";
import { MailConfig, checkInbox, readMessage, searchMail } from "../src/mail";
import { largeMailbox, msg, sampleMailbox, startFakeImap } from "./fake-imap";

function connectorFor(port: number) {
  return async () => {
    const sock = net.connect(port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
    return { ...web, close: () => void sock.destroy() };
  };
}

/** Version 3 listing: full-mailbox UID SEARCH, then a header fetch. Used only as the benchmark baseline. */
async function searchMailV3(cfg: MailConfig, folder: string, limit: number) {
  const client = new ImapClient(cfg.connector);
  try {
    await client.connect();
    await client.login(cfg.username, cfg.password);
    await client.examine(folder);
    const d = { str: "@" + cfg.domain };
    const uids = await client.search(["OR", "OR", "TO", d, "CC", d, "FROM", d]);
    const pick = uids.slice(-Math.min(limit * 2, 100)).reverse();
    await client.fetchHeaders(pick);
    return uids.length;
  } finally {
    await client.logout();
  }
}

async function readMessageV3(cfg: MailConfig, uid: number, folder: string) {
  const client = new ImapClient(cfg.connector);
  try {
    await client.connect();
    await client.login(cfg.username, cfg.password);
    await client.examine(folder);
    await client.fetchRaw(uid, 2 * 1024 * 1024);
  } finally {
    await client.logout();
  }
}

describe("v4 tail-window listing", () => {
  let server: Awaited<ReturnType<typeof startFakeImap>>;
  let cfg: MailConfig;

  beforeAll(async () => {
    const box = largeMailbox(2000);
    server = await startFakeImap(box);
    cfg = {
      connector: connectorFor(server.port),
      username: box.user,
      password: box.pass,
      domain: "salataventures.com",
      accountId: "salata",
    };
  });

  afterAll(() => server.close());

  it("lists newest domain mail without a full-mailbox UID SEARCH", async () => {
    server.resetStats();
    const r = await searchMail(cfg, { limit: 15 });
    expect(r.messages).toHaveLength(15);
    expect(r.messages[0].uid).toBe(2000);
    expect(r.messages.every((m) => m.to.includes("salataventures.com") || m.from.includes("salataventures.com"))).toBe(true);
    expect(JSON.stringify(r)).not.toContain("Personal note");
    expect(server.stats.searches).toBe(0);
    expect(server.stats.searchScanned).toBe(0);
    expect(server.stats.fetchReturned).toBeLessThanOrEqual(100);
    expect(server.log.some((l) => l.startsWith("FETCH "))).toBe(true);
    expect(server.log.join("\n")).not.toMatch(/UID SEARCH/);
    for (const entry of server.log) {
      if (entry.startsWith("FETCH ") || entry.startsWith("UID FETCH")) expect(entry).toContain("BODY.PEEK[");
    }
  });

  it("still uses UID SEARCH for deep filters and keeps the domain check", async () => {
    server.resetStats();
    const r = await searchMail(cfg, { text: "Business body 1999", limit: 5 });
    expect(r.messages.map((m) => m.uid)).toEqual([1999]);
    expect(server.stats.searches).toBeGreaterThan(0);
    const personal = await searchMail(cfg, { text: "Personal body 1998", limit: 5 });
    expect(personal.messages).toEqual([]);
  });

  it("expands the tail window when domain filtering drops most recent messages", async () => {
    const box = sampleMailbox();
    // 80 personal messages on top of one business message at the bottom.
    box.folders.INBOX = [
      msg(1, { From: "A <a@example.com>", To: "gabriel@salataventures.com", Subject: "Only business", Date: "Mon, 14 Dec 2026 09:00:00 -0700" }, "hi"),
      ...Array.from({ length: 80 }, (_, i) =>
        msg(10 + i, { From: "P <p@icloud.com>", To: "personal.person@icloud.com", Subject: `Personal ${i}`, Date: "Mon, 14 Dec 2026 09:00:00 -0700" }, "secret"),
      ),
    ];
    const s = await startFakeImap(box);
    try {
      const local: MailConfig = { connector: connectorFor(s.port), username: box.user, password: box.pass, domain: "salataventures.com" };
      const r = await searchMail(local, { limit: 5 });
      expect(r.messages.map((m) => m.uid)).toEqual([1]);
      expect(s.stats.searches).toBe(0);
    } finally {
      s.close();
    }
  });
});

describe("v4 cache and single-session check", () => {
  let server: Awaited<ReturnType<typeof startFakeImap>>;
  let cfg: MailConfig;
  let cache: ReturnType<typeof createMemoryMailCache>;

  beforeAll(async () => {
    const box = largeMailbox(2000);
    server = await startFakeImap(box);
    cache = createMemoryMailCache();
    cfg = {
      connector: connectorFor(server.port),
      username: box.user,
      password: box.pass,
      domain: "salataventures.com",
      accountId: "salata",
      cache,
    };
  });

  afterAll(() => server.close());

  it("serves a warm search from cache with no IMAP login", async () => {
    await searchMail(cfg, { limit: 10, fresh: true });
    server.resetStats();
    const r = await searchMail(cfg, { limit: 10 });
    expect(r.messages).toHaveLength(10);
    expect(server.stats.logins).toBe(0);
    expect(server.stats.connections).toBe(0);
  });

  it("delta-fetches only new UIDs after the watermark moves", async () => {
    await searchMail(cfg, { limit: 10, fresh: true });
    const client = new ImapClient(cfg.connector, 20000, { appendFolder: "INBOX" });
    await client.connect();
    await client.login(cfg.username, cfg.password);
    await client.appendSent(
      "INBOX",
      new TextEncoder().encode("From: New <new@example.com>\r\nTo: gabriel@salataventures.com\r\nSubject: Brand new\r\n\r\nHello\r\n"),
    );
    await client.logout();

    // Age the folder index past the short TTL so the next call revalidates UIDNEXT
    // and delta-fetches, without dropping the cached watermark.
    for (const [key, row] of cache.store) {
      if (!key.includes("idx:")) continue;
      const parsed = JSON.parse(row.value) as { cachedAt: number };
      parsed.cachedAt = Date.now() - 120_000;
      cache.store.set(key, { ...row, value: JSON.stringify(parsed) });
    }
    server.resetStats();
    const r = await searchMail(cfg, { limit: 5 });
    expect(r.messages[0].subject).toBe("Brand new");
    expect(server.stats.searches).toBe(0);
    expect(server.stats.fetchReturned).toBeLessThan(20);
  });

  it("caches read_message so a repeat read skips IMAP", async () => {
    const first = await readMessage(cfg, 1999, "INBOX", { fresh: true });
    expect(first.body).toContain("Business body 1999");
    server.resetStats();
    const t0 = Date.now();
    const second = await readMessage(cfg, 1999, "INBOX");
    const elapsed = Date.now() - t0;
    expect(second.body).toBe(first.body);
    expect(server.stats.logins).toBe(0);
    expect(elapsed).toBeLessThan(50);
  });

  it("never writes credentials into the cache", async () => {
    await searchMail(cfg, { limit: 5, fresh: true });
    await readMessage(cfg, 1996, "INBOX", { fresh: true });
    const dumped = [...cache.store.values()].map((v) => v.value).join("\n");
    expect(dumped).not.toContain(cfg.password);
    expect(dumped).not.toContain("app-pass-1234");
    expect(dumped.toLowerCase()).not.toMatch(/password|icloud_app/);
  });

  it("checks INBOX and Junk in one IMAP session", async () => {
    server.resetStats();
    const r = await checkInbox(cfg, { limit: 8, fresh: true });
    expect(r.folders.map((f) => f.folder)).toEqual(["INBOX", "Junk"]);
    expect(r.folders[0].messages.length).toBeGreaterThan(0);
    expect(r.folders[1].messages.length).toBeGreaterThan(0);
    expect(server.stats.logins).toBe(1);
    expect(server.stats.connections).toBe(1);
    expect(server.stats.searches).toBe(0);
  });

  it("search_mail folders[] stays in one session and keeps single-folder shape otherwise", async () => {
    const single = await searchMail(cfg, { folder: "INBOX", limit: 3, fresh: true });
    expect(single.folder).toBe("INBOX");
    expect(single.messages).toHaveLength(3);
    server.resetStats();
    const multi = await searchMail(cfg, { folders: ["INBOX", "Junk"], limit: 3, fresh: true });
    expect(multi.folders?.map((f) => f.folder)).toEqual(["INBOX", "Junk"]);
    expect(server.stats.logins).toBe(1);
  });

  it("fresh:true bypasses a warm cache", async () => {
    await searchMail(cfg, { limit: 4 });
    server.resetStats();
    await searchMail(cfg, { limit: 4, fresh: true });
    expect(server.stats.logins).toBe(1);
  });
});

describe("v4 vs v3 benchmark on a 2,000-message mailbox", () => {
  it("cuts scanned messages, round-trips and simulated latency by at least 10x", async () => {
    const box = largeMailbox(2000);
    const server = await startFakeImap(box);
    const cache = createMemoryMailCache();
    const cfg: MailConfig = {
      connector: connectorFor(server.port),
      username: box.user,
      password: box.pass,
      domain: "salataventures.com",
      accountId: "salata",
      cache,
    };
    try {
      // v3: check INBOX, check Junk, read one message = 3 cold logins and 2 full-mailbox scans.
      server.resetStats();
      await searchMailV3(cfg, "INBOX", 15);
      await searchMailV3(cfg, "Junk", 15);
      await readMessageV3(cfg, 1999, "INBOX");
      const v3 = { ...server.stats, log: server.log.length };

      // v4 cold: one check_inbox session with tail windows, then a read.
      server.resetStats();
      await checkInbox({ ...cfg, cache: undefined }, { limit: 15, fresh: true });
      await readMessage({ ...cfg, cache: undefined }, 1999, "INBOX", { fresh: true });
      const v4cold = { ...server.stats };

      // v4 warm: cache hits, no IMAP.
      await checkInbox(cfg, { limit: 15, fresh: true });
      await readMessage(cfg, 1999, "INBOX", { fresh: true });
      server.resetStats();
      await checkInbox(cfg, { limit: 15 });
      const t0 = Date.now();
      await readMessage(cfg, 1999, "INBOX");
      const warmReadMs = Date.now() - t0;
      const v4warm = { ...server.stats };

      const scannedRatio = v3.searchScanned / Math.max(v4cold.searchScanned + v4cold.fetchReturned, 1);
      const roundTripRatio = v3.commands / Math.max(v4cold.commands, 1);
      const latencyRatio = v3.simulatedMs / Math.max(v4cold.simulatedMs, 1);
      const warmLatencyRatio = v3.simulatedMs / Math.max(v4warm.simulatedMs, 1);

      // Printed so the README and PR can quote exact numbers.
      console.log(
        JSON.stringify(
          {
            v3: {
              logins: v3.logins,
              commands: v3.commands,
              searchScanned: v3.searchScanned,
              fetchReturned: v3.fetchReturned,
              simulatedMs: Math.round(v3.simulatedMs),
            },
            v4cold: {
              logins: v4cold.logins,
              commands: v4cold.commands,
              searchScanned: v4cold.searchScanned,
              fetchReturned: v4cold.fetchReturned,
              simulatedMs: Math.round(v4cold.simulatedMs),
            },
            v4warm: {
              logins: v4warm.logins,
              commands: v4warm.commands,
              simulatedMs: v4warm.simulatedMs,
              warmReadMs,
            },
            ratios: {
              scanned: Number(scannedRatio.toFixed(1)),
              roundTripsCold: Number(roundTripRatio.toFixed(1)),
              roundTripsWarm: Number((v3.commands / Math.max(v4warm.commands, 1)).toFixed(1)),
              latencyCold: Number(latencyRatio.toFixed(1)),
              latencyWarm: Number(warmLatencyRatio.toFixed(1)),
            },
          },
          null,
          2,
        ),
      );

      expect(v3.searchScanned).toBeGreaterThanOrEqual(2000);
      expect(v3.logins).toBe(3);
      expect(v4cold.logins).toBe(2);
      expect(v4cold.searchScanned).toBe(0);
      expect(scannedRatio).toBeGreaterThanOrEqual(10);
      expect(v3.commands / Math.max(v4warm.commands, 1)).toBeGreaterThanOrEqual(10);
      expect(latencyRatio).toBeGreaterThanOrEqual(10);
      expect(v4warm.logins).toBe(0);
      expect(warmLatencyRatio).toBeGreaterThanOrEqual(10);
      expect(warmReadMs).toBeLessThan(50);
    } finally {
      server.close();
    }
  });
});
