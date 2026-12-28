/**
 * Reconstruct IMAP threads from Message-ID / In-Reply-To / References,
 * with a normalized-subject fallback when headers are missing.
 */
import PostalMime from "postal-mime";
import { splitMessageIds } from "./compose";
import { validateFolderName, validateUid } from "./folders";
import { MailConfig, readMessage, withMailbox } from "./mail";

const MAX_THREADS = 20;
const MAX_SCAN = 200;

interface HeaderRow {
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

async function scanFolder(cfg: MailConfig, folder: string): Promise<HeaderRow[]> {
  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    const uids = (await c.search(["ALL"])).slice(-MAX_SCAN);
    const fetched = await c.fetchHeaders(uids);
    const rows: HeaderRow[] = [];
    for (const f of fetched) {
      if (!f.body) continue;
      const header = new Uint8Array(f.body.length + 2);
      header.set(f.body);
      header.set([13, 10], f.body.length);
      const email = await PostalMime.parse(header);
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
  });
}

function threadKey(row: HeaderRow): string {
  return normId(row.messageId) ?? `uid:${row.folder}:${row.uid}`;
}

function groupThreads(rows: HeaderRow[]): Map<string, HeaderRow[]> {
  const uf = new UnionFind();
  const byId = new Map<string, HeaderRow>();
  for (const row of rows) {
    const key = threadKey(row);
    uf.find(key);
    if (row.messageId) byId.set(normId(row.messageId)!, row);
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

async function loadRows(cfg: MailConfig, folder?: string): Promise<HeaderRow[]> {
  if (folder) return scanFolder(cfg, validateFolderName(folder));
  const folders = await withMailbox(cfg, (c) => c.listFolders());
  const skip = /trash|junk|spam|deleted/i;
  const rows: HeaderRow[] = [];
  for (const f of folders) {
    if (skip.test(f.name)) continue;
    try {
      rows.push(...(await scanFolder(cfg, f.name)));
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

export async function getThread(
  cfg: MailConfig,
  opts: { thread_id?: string; uid?: number; folder?: string; max_chars?: number },
) {
  if (!opts.thread_id && opts.uid === undefined) throw new Error("Pass thread_id, or uid of a message in the thread");
  if (opts.uid !== undefined) validateUid(opts.uid);
  const rows = await loadRows(cfg, opts.folder && !opts.thread_id ? opts.folder : undefined);
  const groups = groupThreads(rows);
  const threadId = opts.thread_id || (opts.uid !== undefined ? `uid:${opts.folder || "INBOX"}:${opts.uid}` : "");
  const group = findGroup(groups, threadId, opts.uid, opts.folder || "INBOX");
  if (!group?.length) throw new Error("No thread matched that id");
  const max = Math.min(Math.max(opts.max_chars ?? 50000, 1), 200000);
  let used = 0;
  const messages = [];
  const skipped: { uid: number; folder: string; error: string }[] = [];
  for (const row of group) {
    try {
      const msg = await readMessage(cfg, row.uid, row.folder);
      const remain = Math.max(0, max - used);
      let body = msg.body;
      let truncated = !!msg.body_truncated;
      if (body.length > remain) {
        body = body.slice(0, remain);
        truncated = true;
      }
      used += body.length;
      messages.push({ ...msg, body, ...(truncated ? { body_truncated: true } : {}) });
    } catch (e) {
      const error = e instanceof Error ? e.message : "Couldn't read this message";
      const requested =
        opts.uid !== undefined && row.uid === opts.uid && row.folder === (opts.folder || "INBOX");
      if (requested) throw e instanceof Error ? e : new Error(error);
      // Personal mail can share headers with a business thread. Hide it the same way read_message does.
      if (/isn't to or from /.test(error)) continue;
      skipped.push({ uid: row.uid, folder: row.folder, error });
    }
  }
  if (!messages.length) throw new Error("No thread matched that id");
  const id = normId(messages[0].message_id) ?? threadKey(group[0]);
  return { thread_id: id, message_count: messages.length, messages, ...(skipped.length ? { skipped } : {}) };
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
  const threads = [];
  const errors: { thread_id: string; error: string }[] = [];
  for (const id of take) {
    try {
      threads.push(await getThread(cfg, { thread_id: id, folder: opts.folder, max_chars: opts.max_chars }));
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
}
