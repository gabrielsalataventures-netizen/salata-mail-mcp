/**
 * Reconstruct IMAP threads from Message-ID / In-Reply-To / References,
 * with a normalized-subject fallback when headers are missing.
 */
import { splitMessageIds } from "./compose";
import { validateFolderName, validateUid } from "./folders";
import {
  MailConfig,
  addressesOf,
  domainCriteria,
  parseHeaderEmail,
  readMessagesOnClient,
  visibleToDomain,
  withMailbox,
} from "./mail";
import { ImapClient } from "./imap";

const MAX_THREADS = 20;
const MAX_SCAN = 200;

export interface HeaderRow {
  uid: number;
  folder: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  subject: string;
  date: string | null;
}

function normId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const t = id.trim().replace(/^<|>$/g, "").toLowerCase();
  return t || undefined;
}

function normSubject(subject: string): string {
  return subject.replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, "").trim().toLowerCase();
}

class UnionFind {
  parent = new Map<string, string>();
  find(x: string): string {
    const p = this.parent.get(x) ?? x;
    if (p !== x) {
      const r = this.find(p);
      this.parent.set(x, r);
      return r;
    }
    this.parent.set(x, x);
    return x;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

async function scanFolder(c: ImapClient, cfg: MailConfig, folder: string): Promise<HeaderRow[]> {
  await c.examine(folder);
  const criteria = domainCriteria(cfg.domain);
  const uids = (await c.search(criteria.length ? criteria : ["ALL"])).slice(-MAX_SCAN);
  const fetched = await c.fetchHeaders(uids);
  const rows: HeaderRow[] = [];
  for (const f of fetched) {
    if (!f.body) continue;
    const email = await parseHeaderEmail(f.body);
    if (!visibleToDomain(addressesOf(email), cfg.domain)) continue;
    rows.push({
      uid: f.uid,
      folder,
      messageId: email.messageId,
      inReplyTo: email.inReplyTo,
      references: splitMessageIds(email.references),
      subject: email.subject ?? "",
      date: email.date ? new Date(email.date).toISOString() : f.internalDate ?? null,
    });
  }
  return rows;
}

function threadKey(row: HeaderRow): string {
  return normId(row.messageId) ?? `uid:${row.folder}:${row.uid}`;
}

function groupThreads(rows: HeaderRow[]): Map<string, HeaderRow[]> {
  const uf = new UnionFind();
  for (const row of rows) {
    const key = threadKey(row);
    uf.find(key);
    for (const ref of [...row.references, ...(row.inReplyTo ? splitMessageIds(row.inReplyTo) : [])]) {
      const id = normId(ref);
      if (id) uf.union(key, id);
    }
  }
  const bySubject = new Map<string, HeaderRow[]>();
  for (const row of rows) {
    const s = normSubject(row.subject);
    if (!s) continue;
    const list = bySubject.get(s) ?? [];
    list.push(row);
    bySubject.set(s, list);
  }
  for (const list of bySubject.values()) {
    if (list.length < 2) continue;
    const missing = list.filter((r) => !r.inReplyTo && !r.references.length);
    if (missing.length === list.length) {
      for (let i = 1; i < list.length; i++) uf.union(threadKey(list[0]), threadKey(list[i]));
    } else {
      for (const row of list) {
        if (!row.messageId && !row.inReplyTo) uf.union(threadKey(list[0]), threadKey(row));
      }
    }
  }
  const groups = new Map<string, HeaderRow[]>();
  for (const row of rows) {
    const root = uf.find(threadKey(row));
    const list = groups.get(root) ?? [];
    list.push(row);
    groups.set(root, list);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.uid - b.uid);
  }
  return groups;
}

async function loadRows(c: ImapClient, cfg: MailConfig, folder?: string): Promise<HeaderRow[]> {
  if (folder) return scanFolder(c, cfg, validateFolderName(folder));
  const folders = await c.listFolders();
  const skip = /trash|junk|spam|deleted/i;
  const rows: HeaderRow[] = [];
  for (const f of folders) {
    if (skip.test(f.name)) continue;
    try {
      rows.push(...(await scanFolder(c, cfg, f.name)));
    } catch {
      /* skip folders that can't be opened */
    }
  }
  return rows;
}

function findGroup(groups: Map<string, HeaderRow[]>, threadId: string, uid?: number, folder?: string): HeaderRow[] | undefined {
  const want = threadId.trim();
  const asId = normId(want);
  for (const [root, list] of groups) {
    if (root === asId || root === want) return list;
    if (list.some((r) => normId(r.messageId) === asId)) return list;
    if (uid && list.some((r) => r.uid === uid && (!folder || r.folder === folder))) return list;
    if (want.startsWith("uid:")) {
      const m = /^uid:(.+):(\d+)$/.exec(want);
      if (m && list.some((r) => r.folder === m[1] && r.uid === Number(m[2]))) return list;
    }
  }
  return undefined;
}

async function assertRequestedVisible(c: ImapClient, cfg: MailConfig, uid: number, folder: string) {
  await c.examine(folder);
  const fetched = await c.fetchHeaders([uid]);
  const m = fetched.find((f) => f.uid === uid);
  if (!m?.body) throw new Error(`No message with id ${uid} in ${folder}`);
  const email = await parseHeaderEmail(m.body);
  if (!visibleToDomain(addressesOf(email), cfg.domain)) {
    throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't show it`);
  }
}

async function hydrateThread(
  cfg: MailConfig,
  c: ImapClient,
  group: HeaderRow[],
  maxChars: number,
) {
  const max = Math.min(Math.max(maxChars, 1), 200000);
  let used = 0;
  const messages = [];
  const skipped: { uid: number; folder: string; error: string }[] = [];
  const byFolder = new Map<string, number[]>();
  for (const row of group) {
    const list = byFolder.get(row.folder) ?? [];
    list.push(row.uid);
    byFolder.set(row.folder, list);
  }
  const loaded = new Map<string, Awaited<ReturnType<typeof readMessagesOnClient>>["messages"][number]>();
  for (const [folder, uids] of byFolder) {
    const batch = await readMessagesOnClient(cfg, c, uids, folder);
    for (const msg of batch.messages) loaded.set(`${folder}:${msg.uid}`, msg);
    for (const err of batch.errors ?? []) {
      if (/isn't to or from /.test(err.error)) continue;
      skipped.push({ uid: err.uid, folder, error: err.error });
    }
  }
  for (const row of group) {
    const msg = loaded.get(`${row.folder}:${row.uid}`);
    if (!msg) continue;
    const remain = Math.max(0, max - used);
    let body = msg.body;
    let truncated = !!msg.body_truncated;
    if (body.length > remain) {
      body = body.slice(0, remain);
      truncated = true;
    }
    used += body.length;
    messages.push({ ...msg, body, ...(truncated ? { body_truncated: true } : {}) });
  }
  if (!messages.length) throw new Error("No thread matched that id");
  const id = normId(messages[0].message_id) ?? threadKey(group[0]);
  return { thread_id: id, message_count: messages.length, messages, ...(skipped.length ? { skipped } : {}) };
}

export async function getThreadIndex(
  cfg: MailConfig,
  opts: { thread_id?: string; uid?: number; folder?: string },
) {
  if (!opts.thread_id && opts.uid === undefined) throw new Error("Pass thread_id, or uid of a message in the thread");
  if (opts.uid !== undefined) validateUid(opts.uid);
  return withMailbox(cfg, async (c) => {
    const folder = opts.folder || "INBOX";
    if (opts.uid !== undefined) await assertRequestedVisible(c, cfg, opts.uid, folder);
    const rows = await loadRows(c, cfg, opts.folder && !opts.thread_id ? opts.folder : undefined);
    const groups = groupThreads(rows);
    const threadId = opts.thread_id || (opts.uid !== undefined ? `uid:${folder}:${opts.uid}` : "");
    const group = findGroup(groups, threadId, opts.uid, folder);
    if (!group?.length) throw new Error("No thread matched that id");
    return {
      thread_id: normId(group[0].messageId) ?? threadKey(group[0]),
      messages: group.map((r) => ({ uid: r.uid, folder: r.folder })),
    };
  });
}

export async function getThread(
  cfg: MailConfig,
  opts: { thread_id?: string; uid?: number; folder?: string; max_chars?: number },
) {
  if (!opts.thread_id && opts.uid === undefined) throw new Error("Pass thread_id, or uid of a message in the thread");
  if (opts.uid !== undefined) validateUid(opts.uid);
  return withMailbox(cfg, async (c) => {
    const folder = opts.folder || "INBOX";
    if (opts.uid !== undefined) await assertRequestedVisible(c, cfg, opts.uid, folder);
    const rows = await loadRows(c, cfg, opts.folder && !opts.thread_id ? opts.folder : undefined);
    const groups = groupThreads(rows);
    const threadId = opts.thread_id || (opts.uid !== undefined ? `uid:${folder}:${opts.uid}` : "");
    const group = findGroup(groups, threadId, opts.uid, folder);
    if (!group?.length) throw new Error("No thread matched that id");
    return hydrateThread(cfg, c, group, opts.max_chars ?? 50000);
  });
}

export async function getThreads(
  cfg: MailConfig,
  opts: { thread_ids: string[]; folder?: string; max_chars?: number },
) {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of opts.thread_ids) {
    const t = id.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    unique.push(t);
  }
  if (!unique.length) throw new Error("Pass at least one thread id");
  const omitted = unique.slice(MAX_THREADS);
  const take = unique.slice(0, MAX_THREADS);
  return withMailbox(cfg, async (c) => {
    const rows = await loadRows(c, cfg, opts.folder);
    const groups = groupThreads(rows);
    const threads = [];
    const errors: { thread_id: string; error: string }[] = [];
    for (const id of take) {
      try {
        const group = findGroup(groups, id);
        if (!group?.length) throw new Error("No thread matched that id");
        threads.push(await hydrateThread(cfg, c, group, opts.max_chars ?? 50000));
      } catch (e) {
        errors.push({ thread_id: id, error: e instanceof Error ? e.message : "Couldn't read this thread" });
      }
    }
    return {
      returned: threads.length,
      threads,
      ...(errors.length ? { errors } : {}),
      ...(omitted.length ? { omitted_thread_ids: omitted } : {}),
    };
  });
}
