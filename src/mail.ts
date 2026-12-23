import PostalMime from "postal-mime";
import { Address, composeMessage, parseAddress, splitMessageIds } from "./compose";
import {
  type CachedMessage, FOLDER_FRESH_MS, FOLDER_NAMES_TTL_SEC, FOLDER_TTL_SEC, type FolderIndex, MESSAGE_TTL_SEC, type MailCache,
} from "./cache";
import { Arg, Connector, FetchedMessage, ImapClient, ImapError, MailboxStatus, imapDate } from "./imap";
import { SmtpClient, SmtpStream, smtpUsernames } from "./smtp";

export interface SendConfig {
  smtpConnector: () => Promise<SmtpStream>;
  /** The one address mail is sent from, e.g. gabriel@salataventures.com. */
  from: string;
  fromName?: string;
  /** Overrides the SMTP sign-in name; by default the iCloud username with @icloud.com added. */
  smtpUsername?: string;
  /** Only for a test server on this machine. */
  allowPlaintext?: boolean;
  /** Folder that gets a copy of each sent message, like a mail app does. Empty or absent: no copy. */
  sentFolder?: string;
  /** Name given in the SMTP greeting. Default "[127.0.0.1]", the address-literal form mail apps use. */
  heloName?: string;
  /** The SMTP connection is encrypted from the start (port 465) instead of upgrading with STARTTLS. */
  implicitTls?: boolean;
  /** iCloud: if the sign-in name has no @, try it with @icloud.com added first. On unless set to false. */
  icloudUsernameFallback?: boolean;
}

export interface MailConfig {
  connector: Connector;
  username: string;
  password: string;
  /** Only mail to, from or copied to this domain is returned. Empty string turns the filter off. */
  domain: string;
  /** Present when sending is switched on. */
  send?: SendConfig;
  /** Short account name used as a cache key. */
  accountId?: string;
  /** Optional cache. Absent: every call asks the mail server. */
  cache?: MailCache;
}

export interface MessageSummary {
  uid: number;
  folder: string;
  date: string | null;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  unread: boolean;
  size_kb?: number;
}

const MAX_RAW_BYTES = 2 * 1024 * 1024;
const MAX_BODY_CHARS = 20000;
/** After reading this many recent headers without filling the list, let the server search instead. */
const MAX_TAIL_SCAN = 300;
const MAX_INDEXED = 200;
const JUNK_NAME = /^(\[gmail\]\/)?(junk|junk e-?mail|spam|bulk|bulk mail)$/i;

type Email = Awaited<ReturnType<typeof PostalMime.parse>>;
type Addr = { name?: string; address?: string; group?: Addr[] };

function fmtAddrs(list: Addr[] | Addr | undefined): string {
  if (!list) return "";
  const arr = Array.isArray(list) ? list : [list];
  const flat: Addr[] = [];
  for (const a of arr) {
    if (a.group) flat.push(...a.group);
    else flat.push(a);
  }
  return flat
    .map((a) => (a.name && a.address ? `${a.name} <${a.address}>` : a.address || a.name || ""))
    .filter(Boolean)
    .join(", ");
}

function addrList(list: Addr[] | Addr | undefined): string[] {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  const out: string[] = [];
  for (const a of arr) {
    if (a.group) out.push(...addrList(a.group));
    else if (a.address) out.push(a.address.toLowerCase());
  }
  return out;
}

function inDomain(addresses: string[], domain: string): boolean {
  if (!domain) return true;
  const d = "@" + domain.toLowerCase();
  return addresses.some((a) => a.endsWith(d));
}

/** IMAP criteria matching mail sent to, copied to, or sent from the domain. */
function domainCriteria(domain: string): Arg[] {
  if (!domain) return [];
  const d = { str: "@" + domain };
  return ["OR", "OR", "TO", d, "CC", d, "FROM", d];
}

/** A short one-way fingerprint, so the sign-in name (a secret) isn't written into cache keys. */
function fingerprint(value: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 2654435761);
    b = Math.imul(b ^ value.charCodeAt(i), 1597334677);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

/** Changing the sign-in or the domain filter changes the key, so nothing cached under the old one is served. */
function cacheKey(cfg: MailConfig, kind: "idx" | "msg" | "folders", folder = ""): string {
  const scope = `${encodeURIComponent(cfg.accountId ?? "default")}:${fingerprint(`${cfg.username}\n${cfg.domain}`)}`;
  return `${kind}:${scope}:${encodeURIComponent(folder)}`;
}

/** Signs in on first use, so work answered from the cache never connects. */
type OpenMailbox = () => Promise<ImapClient>;

async function withMailbox<T>(cfg: MailConfig, fn: (open: OpenMailbox) => Promise<T>): Promise<T> {
  let client: ImapClient | undefined;
  let ready: Promise<ImapClient> | undefined;
  const connect = async () => {
    client = new ImapClient(cfg.connector);
    await client.connect();
    await client.login(cfg.username, cfg.password);
    return client;
  };
  try {
    return await fn(() => (ready ??= connect()));
  } finally {
    await client?.logout();
  }
}

const isUnread = (m: FetchedMessage) => !m.flags.some((f) => f.toLowerCase() === "\\seen");

/** Null for a missing or malformed Date header, so one bad message can't fail a whole listing. */
function isoDate(value: string | undefined): string | null {
  const d = new Date(value ?? NaN);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

async function summarize(m: FetchedMessage, folder: string, domain: string): Promise<MessageSummary | null> {
  if (!m.body) return null;
  // A header block plus a blank line parses as a message with an empty body.
  const header = new Uint8Array(m.body.length + 2);
  header.set(m.body);
  header.set([13, 10], m.body.length);
  const email = await PostalMime.parse(header);
  const addrs = [...addrList(email.from as Addr), ...addrList(email.to as Addr[]), ...addrList(email.cc as Addr[])];
  if (!inDomain(addrs, domain)) return null;
  return {
    uid: m.uid,
    folder,
    date: isoDate(email.date) ?? m.internalDate ?? null,
    from: fmtAddrs(email.from as Addr),
    to: fmtAddrs(email.to as Addr[]),
    ...(email.cc && (email.cc as Addr[]).length ? { cc: fmtAddrs(email.cc as Addr[]) } : {}),
    subject: email.subject ?? "(no subject)",
    unread: isUnread(m),
    ...(m.size ? { size_kb: Math.max(1, Math.round(m.size / 1024)) } : {}),
  };
}

export async function listFolders(cfg: MailConfig) {
  return withMailbox(cfg, async (open) => (await open()).listFolders());
}

export interface SearchOptions {
  folder?: string;
  /** Check several folders in one IMAP session. Overrides `folder` when set. */
  folders?: string[];
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  before?: string;
  unread_only?: boolean;
  limit?: number;
  /** Only messages with a lower uid: the next page of older mail. */
  before_uid?: number;
  /** Count every match, even when that needs a full search. */
  exact_total?: boolean;
  /** Bypass the cache and ask the mail server. */
  fresh?: boolean;
}

function parseDay(value: string, field: string): Date {
  const d = new Date(value);
  if (isNaN(d.getTime())) throw new Error(`${field} must be a date like 2026-12-01`);
  return d;
}

/** Every filter is answered by the server; only a plain "newest mail" listing uses the tail of the folder. */
function hasFilters(opts: SearchOptions): boolean {
  return Boolean(opts.text || opts.from || opts.to || opts.subject || opts.since || opts.before || opts.unread_only || opts.before_uid);
}

function pickLimit(limit: number | undefined, fallback: number): number {
  return Math.min(Math.max(limit ?? fallback, 1), 50);
}

const newestFirst = (messages: MessageSummary[]) => messages.sort((a, b) => b.uid - a.uid);

async function summarizeAll(fetched: FetchedMessage[], folder: string, domain: string): Promise<MessageSummary[]> {
  const all = await Promise.all(fetched.map((m) => summarize(m, folder, domain)));
  return newestFirst(all.filter((s): s is MessageSummary => s !== null));
}

interface UnreadCount {
  count: number;
  exact: boolean;
}

/** What the unread UIDs say about unread mail that passes the domain filter. */
function countUnread(unseen: number[], messages: MessageSummary[], complete: boolean, domain: string): UnreadCount {
  if (!domain) return { count: unseen.length, exact: true };
  const count = messages.filter((m) => m.unread).length;
  // Unread mail older than the messages examined may or may not pass the filter.
  const oldest = messages.at(-1)?.uid ?? Infinity;
  return { count, exact: complete || unseen.every((uid) => uid >= oldest) };
}

interface ListOptions {
  limit: number;
  fresh?: boolean;
  withUnread?: boolean;
}

const enough = (index: FolderIndex, limit: number) => index.complete || index.messages.length >= limit;

/** The newest messages of a folder, from the cache, a small update to it, or the tail of the folder. */
async function listNewest(cfg: MailConfig, open: OpenMailbox, folder: string, opts: ListOptions): Promise<FolderIndex> {
  const key = cacheKey(cfg, "idx", folder);
  const cached = (await cfg.cache?.get<FolderIndex>(key)) ?? null;
  if (
    cached && !opts.fresh && enough(cached, opts.limit) && (!opts.withUnread || cached.unread) &&
    Date.now() - cached.cachedAt < FOLDER_FRESH_MS
  ) {
    return cached;
  }

  const c = await open();
  const status = await c.examine(folder);
  const usable =
    cached && !opts.fresh && enough(cached, opts.limit) && status.uidvalidity > 0 && status.uidnext > 0 &&
    cached.uidvalidity === status.uidvalidity && status.uidnext >= cached.uidnext &&
    status.uidnext - cached.uidnext <= MAX_TAIL_SCAN;
  const updated = usable ? await updateIndex(cfg, c, folder, status, cached, opts) : null;
  const index = updated ?? (await scanTail(cfg, c, folder, status, opts));

  if (cfg.cache && status.uidvalidity > 0 && status.uidnext > 0) {
    const unchanged = cached && JSON.stringify({ ...cached, cachedAt: 0 }) === JSON.stringify({ ...index, cachedAt: 0 });
    await cfg.cache.put(key, index, FOLDER_TTL_SEC, !unchanged);
  }
  return index;
}

/** Bring a cached index up to date: read flags, deletions and new mail, in one round-trip. */
async function updateIndex(
  cfg: MailConfig, c: ImapClient, folder: string, status: MailboxStatus, cached: FolderIndex, opts: ListOptions,
): Promise<FolderIndex | null> {
  const newFrom = status.uidnext > cached.uidnext ? cached.uidnext : null;
  const { flags, added, unseen } = await c.refresh(cached.messages.map((m) => m.uid), newFrom, !!opts.withUnread);
  const current = new Map(flags.map((f) => [f.uid, f]));
  const kept = cached.messages
    .filter((m) => current.has(m.uid))
    .map((m) => ({ ...m, unread: isUnread(current.get(m.uid)!) }));
  const incoming = (await summarizeAll(added, folder, cfg.domain)).filter((m) => m.uid < status.uidnext);
  const index = makeIndex(status, [...incoming, ...kept], cached.complete, unseen, cfg.domain);
  return enough(index, opts.limit) ? index : null;
}

/** Read headers from the end of the folder, and ask the server to search only if recent mail rarely matches. */
async function scanTail(
  cfg: MailConfig, c: ImapClient, folder: string, status: MailboxStatus, opts: ListOptions,
): Promise<FolderIndex> {
  const messages = new Map<number, MessageSummary>();
  let unseen: number[] | undefined = opts.withUnread ? [] : undefined;
  let end = status.exists;
  let scanned = 0;
  let oldestUid = Infinity;
  let window = cfg.domain ? Math.min(100, Math.max(50, opts.limit * 3)) : opts.limit;
  while (end > 0 && messages.size < opts.limit && scanned < MAX_TAIL_SCAN) {
    const start = Math.max(1, end - window + 1);
    const got = await c.fetchWindow(start, end, !!opts.withUnread && scanned === 0);
    if (got.unseen) unseen = got.unseen;
    for (const m of got.messages) oldestUid = Math.min(oldestUid, m.uid);
    for (const s of await summarizeAll(got.messages, folder, cfg.domain)) messages.set(s.uid, s);
    scanned += end - start + 1;
    end = start - 1;
    window = Math.min(window * 2, 200);
  }
  let complete = end === 0;
  if (!complete && messages.size < opts.limit && Number.isFinite(oldestUid)) {
    const older = oldestUid > 1 ? await c.search(["UID", `1:${oldestUid - 1}`, ...domainCriteria(cfg.domain)]) : [];
    const pick = older.slice(-(opts.limit - messages.size) * 2);
    for (const s of await summarizeAll(await c.fetchHeaders(pick), folder, cfg.domain)) messages.set(s.uid, s);
    complete = pick.length === older.length;
  }
  return makeIndex(status, newestFirst([...messages.values()]), complete, unseen, cfg.domain);
}

function makeIndex(
  status: MailboxStatus, messages: MessageSummary[], complete: boolean, unseen: number[] | undefined, domain: string,
): FolderIndex {
  return {
    uidvalidity: status.uidvalidity,
    uidnext: status.uidnext,
    exists: status.exists,
    cachedAt: Date.now(),
    messages: messages.slice(0, MAX_INDEXED),
    complete: complete && messages.length <= MAX_INDEXED,
    ...(unseen ? { unread: countUnread(unseen, messages, complete, domain) } : {}),
  };
}

export interface FolderSearchResult {
  folder: string;
  total_matches: number;
  /** Present when there are at least total_matches, but counting them all would need a full search. */
  total_is_minimum?: true;
  returned: number;
  messages: MessageSummary[];
  /** Pass as before_uid to get the next page of older mail. */
  next_before_uid?: number;
}

async function searchServer(cfg: MailConfig, open: OpenMailbox, folder: string, opts: SearchOptions, limit: number): Promise<FolderSearchResult> {
  const criteria: Arg[] = [];
  if (opts.before_uid === 1) return { folder, total_matches: 0, returned: 0, messages: [] };
  if (opts.before_uid) criteria.push("UID", `1:${opts.before_uid - 1}`);
  if (opts.since) criteria.push("SINCE", imapDate(parseDay(opts.since, "since")));
  if (opts.before) criteria.push("BEFORE", imapDate(parseDay(opts.before, "before")));
  if (opts.unread_only) criteria.push("UNSEEN");
  if (opts.from) criteria.push("FROM", { str: opts.from });
  if (opts.to) criteria.push("TO", { str: opts.to });
  if (opts.subject) criteria.push("SUBJECT", { str: opts.subject });
  if (opts.text) criteria.push("TEXT", { str: opts.text });
  criteria.push(...domainCriteria(cfg.domain));
  if (!criteria.length) criteria.push("ALL");

  const c = await open();
  await c.examine(folder);
  const uids = await c.search(criteria);
  // Fetch a few extra in case the header check drops some.
  const pick = uids.slice(-Math.min(limit * 2, 100));
  const messages = (await summarizeAll(await c.fetchHeaders(pick), folder, cfg.domain)).slice(0, limit);
  const last = messages.at(-1)?.uid;
  return {
    folder,
    total_matches: uids.length,
    returned: messages.length,
    messages,
    ...(last !== undefined && uids[0] < last ? { next_before_uid: last } : {}),
  };
}

async function searchFolder(cfg: MailConfig, open: OpenMailbox, folder: string, opts: SearchOptions, limit: number): Promise<FolderSearchResult> {
  if (hasFilters(opts) || opts.exact_total) return searchServer(cfg, open, folder, opts, limit);
  const index = await listNewest(cfg, open, folder, { limit, fresh: opts.fresh });
  const messages = index.messages.slice(0, limit);
  const more = !index.complete || index.messages.length > messages.length;
  const exact = index.complete || !cfg.domain;
  return {
    folder,
    total_matches: index.complete || cfg.domain ? index.messages.length : index.exists,
    ...(exact ? {} : { total_is_minimum: true as const }),
    returned: messages.length,
    messages,
    ...(more && messages.length ? { next_before_uid: messages.at(-1)!.uid } : {}),
  };
}

const cleanFolders = (folders: string[] | undefined) => [...new Set((folders ?? []).map((f) => f.trim()).filter(Boolean))];

export async function searchMail(cfg: MailConfig, opts: SearchOptions): Promise<Omit<FolderSearchResult, "folder"> & { folder?: string; folders?: Omit<FolderSearchResult, "messages">[] }> {
  const limit = pickLimit(opts.limit, 20);
  const folders = cleanFolders(opts.folders);
  if (folders.length > 1 && opts.before_uid) throw new Error("before_uid belongs to one folder, so use it with folder, not folders");
  return withMailbox(cfg, async (open) => {
    if (folders.length < 2) return searchFolder(cfg, open, folders[0] ?? (opts.folder || "INBOX"), opts, limit);
    const results: FolderSearchResult[] = [];
    for (const folder of folders) results.push(await searchFolder(cfg, open, folder, opts, limit));
    // UIDs from different folders can't be compared, so the merged list goes by date.
    const messages = results
      .flatMap((r) => r.messages)
      .sort((a, b) => (Date.parse(b.date ?? "") || 0) - (Date.parse(a.date ?? "") || 0))
      .slice(0, limit);
    return {
      folders: results.map(({ messages: _, ...r }) => r),
      total_matches: results.reduce((n, r) => n + r.total_matches, 0),
      ...(results.some((r) => r.total_is_minimum) ? { total_is_minimum: true as const } : {}),
      returned: messages.length,
      messages,
    };
  });
}

function byteSize(content: unknown): number {
  if (content instanceof ArrayBuffer) return content.byteLength;
  if (ArrayBuffer.isView(content)) return content.byteLength;
  if (typeof content === "string") return content.length;
  return 0;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Headers that show how a message was delivered and why it was or wasn't filed as junk. */
const DELIVERY_HEADER = /^(authentication-results|arc-authentication-results|received-spf|dkim-signature|return-path|x-mailer|user-agent|x-apple-[\w-]+|x-icloud-[\w-]+|x-proofpoint-[\w-]+|x-[\w-]*spam[\w-]*|x-[\w-]*junk[\w-]*|received)$/i;
const MAX_DELIVERY_HEADERS = 40;

function deliveryHeaders(headers: { key: string; value: string }[] | undefined) {
  const out: { name: string; value: string }[] = [];
  let received = 0;
  for (const h of headers ?? []) {
    if (!DELIVERY_HEADER.test(h.key)) continue;
    if (h.key.toLowerCase() === "received" && ++received > 6) continue;
    let value = h.value.replace(/\s+/g, " ").trim();
    // A DKIM signature is long and only its signer (d=) and selector (s=) say anything useful.
    if (h.key.toLowerCase() === "dkim-signature") {
      const d = /\bd=([^;\s]+)/i.exec(value)?.[1];
      const sel = /\bs=([^;\s]+)/i.exec(value)?.[1];
      value = `d=${d ?? "?"}; s=${sel ?? "?"}`;
    }
    out.push({ name: h.key, value: value.slice(0, 600) });
    if (out.length >= MAX_DELIVERY_HEADERS) break;
  }
  return out;
}

export interface ReadOptions {
  delivery_headers?: boolean;
  fresh?: boolean;
}

const listedAttachments = (email: Email) => (email.attachments ?? []).filter((a) => a.disposition !== "inline" || a.filename);

function assertInDomain(email: Email, uid: number, domain: string) {
  const addrs = [...addrList(email.from as Addr), ...addrList(email.to as Addr[]), ...addrList(email.cc as Addr[])];
  if (!inDomain(addrs, domain)) throw new Error(`Message ${uid} isn't to or from ${domain}, so this connector won't show it`);
}

async function parseMessage(cfg: MailConfig, folder: string, m: FetchedMessage) {
  const email = await PostalMime.parse(m.body!);
  assertInDomain(email, m.uid, cfg.domain);
  const body = email.text?.trim() || (email.html ? htmlToText(email.html) : "");
  return {
    uid: m.uid,
    folder,
    date: isoDate(email.date) ?? m.internalDate ?? null,
    from: fmtAddrs(email.from as Addr),
    to: fmtAddrs(email.to as Addr[]),
    cc: fmtAddrs(email.cc as Addr[]) || undefined,
    reply_to: fmtAddrs(email.replyTo as Addr[]) || undefined,
    subject: email.subject ?? "(no subject)",
    message_id: email.messageId,
    in_reply_to: email.inReplyTo,
    unread: isUnread(m),
    attachments: listedAttachments(email).map((a) => ({
      name: a.filename ?? "(unnamed)",
      type: a.mimeType,
      size_kb: Math.max(1, Math.round(byteSize(a.content as unknown) / 1024)),
    })),
    body: body.slice(0, MAX_BODY_CHARS),
    ...(body.length > MAX_BODY_CHARS ? { body_truncated: true } : {}),
    ...(m.size && m.size > MAX_RAW_BYTES ? { message_truncated: true } : {}),
    references: email.references,
    delivery_headers: deliveryHeaders(email.headers as { key: string; value: string }[]),
  };
}

type ParsedMessage = Awaited<ReturnType<typeof parseMessage>>;

/** Read messages from one folder, using the cache where possible. Errors are per message. */
async function loadMessages(
  cfg: MailConfig, open: OpenMailbox, folder: string, uids: number[], fresh: boolean | undefined,
): Promise<Map<number, ParsedMessage | Error>> {
  const out = new Map<number, ParsedMessage | Error>();
  const key = (uid: number) => `${cacheKey(cfg, "msg", folder)}:${uid}`;
  if (cfg.cache && !fresh) {
    const [index, ...hits] = await Promise.all([
      cfg.cache.get<FolderIndex>(cacheKey(cfg, "idx", folder)),
      ...uids.map((uid) => cfg.cache!.get<CachedMessage<ParsedMessage>>(key(uid))),
    ]);
    uids.forEach((uid, i) => {
      const hit = hits[i];
      if (!hit || Date.now() - hit.cachedAt > MESSAGE_TTL_SEC * 1000) return;
      if (index && index.uidvalidity !== hit.uidvalidity) return;
      // The body never changes, but the read flag does: prefer the newer listing's.
      const listed = index && index.cachedAt > hit.cachedAt ? index.messages.find((m) => m.uid === uid) : undefined;
      out.set(uid, listed ? { ...hit.value, unread: listed.unread } : hit.value);
    });
  }
  const missing = uids.filter((uid) => !out.has(uid));
  if (!missing.length) return out;

  const c = await open();
  const status = await c.examine(folder);
  // A few at a time keeps memory bounded when messages carry large attachments.
  for (let i = 0; i < missing.length; i += 4) {
    const batch = missing.slice(i, i + 4);
    const fetched = new Map((await c.fetchRawMany(batch, MAX_RAW_BYTES)).map((m) => [m.uid, m]));
    for (const uid of batch) {
      const m = fetched.get(uid);
      if (!m?.body) {
        out.set(uid, new Error(`No message with id ${uid} in ${folder}`));
        continue;
      }
      try {
        const value = await parseMessage(cfg, folder, m);
        out.set(uid, value);
        if (cfg.cache && status.uidvalidity > 0) {
          const entry: CachedMessage<ParsedMessage> = { uidvalidity: status.uidvalidity, cachedAt: Date.now(), value };
          // Only single reads go to KV: a batch would use up its daily writes.
          await cfg.cache.put(key(uid), entry, MESSAGE_TTL_SEC, uids.length === 1);
        }
      } catch (e) {
        out.set(uid, e instanceof Error ? e : new Error(`Message ${uid} can't be read`));
      }
    }
  }
  return out;
}

function present({ references: _, delivery_headers, ...m }: ParsedMessage, opts: { delivery_headers?: boolean; max_chars?: number } = {}) {
  const cut = opts.max_chars !== undefined && m.body.length > opts.max_chars;
  return {
    ...m,
    ...(cut ? { body: m.body.slice(0, opts.max_chars), body_truncated: true } : {}),
    ...(opts.delivery_headers ? { delivery_headers } : {}),
  };
}

async function loadOne(cfg: MailConfig, uid: number, folder: string, fresh?: boolean): Promise<ParsedMessage> {
  const m = (await withMailbox(cfg, (open) => loadMessages(cfg, open, folder, [uid], fresh))).get(uid)!;
  if (m instanceof Error) throw m;
  return m;
}

export async function readMessage(cfg: MailConfig, uid: number, folder = "INBOX", opts: ReadOptions = {}) {
  return present(await loadOne(cfg, uid, folder, opts.fresh), opts);
}

export interface BatchOptions {
  max_chars?: number;
  fresh?: boolean;
}

/** Read several messages from one folder in one sign-in. One unreadable message doesn't fail the rest. */
export async function readMessages(cfg: MailConfig, uids: number[], folder = "INBOX", opts: BatchOptions = {}) {
  const wanted = [...new Set(uids)].slice(0, 20);
  const loaded = await withMailbox(cfg, (open) => loadMessages(cfg, open, folder, wanted, opts.fresh));
  return {
    folder,
    messages: wanted.map((uid) => {
      const m = loaded.get(uid)!;
      return m instanceof Error ? { uid, error: m.message } : present(m, { max_chars: opts.max_chars ?? 4000 });
    }),
  };
}

/** The whole conversation a message belongs to, oldest first, including your own replies from Sent. */
export async function readThread(cfg: MailConfig, uid: number, folder = "INBOX", opts: BatchOptions & { limit?: number } = {}) {
  const limit = pickLimit(opts.limit, 20);
  return withMailbox(cfg, async (open) => {
    const start = (await loadMessages(cfg, open, folder, [uid], opts.fresh)).get(uid)!;
    if (start instanceof Error) throw start;
    const root = [...splitMessageIds(start.references), ...splitMessageIds(start.in_reply_to), ...splitMessageIds(start.message_id)][0];
    const found: ParsedMessage[] = [start];
    const searched = [folder];
    if (root) {
      const all = await folderList(cfg, open, opts.fresh);
      const sent = all.find((f) => hasFlag(f, "\\sent"))?.name ?? all.find((f) => f.name === cfg.send?.sentFolder)?.name;
      searched.splice(0, 1, ...cleanFolders([folder, "INBOX", sent ?? ""]));
      const id = { str: root };
      for (const name of searched) {
        const c = await open();
        await c.examine(name);
        const uids = await c.search(["OR", "HEADER", "MESSAGE-ID", id, "OR", "HEADER", "REFERENCES", id, "HEADER", "IN-REPLY-TO", id]);
        for (const m of (await loadMessages(cfg, open, name, uids.slice(-limit), opts.fresh)).values()) {
          // Messages outside the domain filter come back as errors and stay hidden.
          if (!(m instanceof Error)) found.push(m);
        }
      }
    }
    const unique = [...new Map(found.map((m) => [m.message_id ?? `${m.folder}:${m.uid}`, m])).values()]
      .sort((a, b) => (Date.parse(a.date ?? "") || 0) - (Date.parse(b.date ?? "") || 0));
    const messages = unique.slice(-limit).map((m) => present(m, { max_chars: opts.max_chars ?? 4000 }));
    return { subject: start.subject, folders_searched: searched, returned: messages.length, messages };
  });
}

const TEXT_ATTACHMENT = /^(text\/.*|application\/(json|xml|csv|ics|x-yaml|yaml|x-ndjson)|message\/.*|.*\+(json|xml))$/i;
const IMAGE_ATTACHMENT = /^image\/(png|jpeg|gif|webp)$/i;
const MAX_ATTACHMENT_RAW = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_ATTACHMENT_CHARS = 50_000;

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** The contents of a text or image attachment. `index` counts from 1 in read_message's attachment list. */
export async function readAttachment(cfg: MailConfig, uid: number, folder: string, index: number) {
  const m = await withMailbox(cfg, async (open) => {
    const c = await open();
    await c.examine(folder);
    return c.fetchRaw(uid, MAX_ATTACHMENT_RAW);
  });
  if (!m?.body) throw new Error(`No message with id ${uid} in ${folder}`);
  const email = await PostalMime.parse(m.body);
  assertInDomain(email, uid, cfg.domain);
  if (m.size && m.size > MAX_ATTACHMENT_RAW) throw new Error("This message is over 10 MB, too large to open attachments from here");
  const list = listedAttachments(email);
  const a = list[index - 1];
  if (!a) throw new Error(`Message ${uid} has ${list.length} attachment(s), so there is no number ${index}`);
  const raw = a.content as unknown;
  const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : new Uint8Array(raw as ArrayBuffer);
  const info = { uid, folder, name: a.filename ?? "(unnamed)", type: a.mimeType, size_kb: Math.max(1, Math.round(bytes.length / 1024)) };
  if (TEXT_ATTACHMENT.test(a.mimeType)) {
    const text = new TextDecoder().decode(bytes);
    return { info: { ...info, ...(text.length > MAX_ATTACHMENT_CHARS ? { truncated: true } : {}), text: text.slice(0, MAX_ATTACHMENT_CHARS) } };
  }
  if (IMAGE_ATTACHMENT.test(a.mimeType)) {
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${info.name} is ${info.size_kb} KB; images over 1 MB can't be shown here`);
    return { info, image: { data: toBase64(bytes), mimeType: a.mimeType.toLowerCase() } };
  }
  throw new Error(`${info.name} is ${a.mimeType}. Only text and image attachments can be opened here`);
}

export interface CheckInboxOptions {
  folders?: string[];
  limit?: number;
  unread_only?: boolean;
  fresh?: boolean;
}

const hasFlag = (f: { flags: string[] }, flag: string) => f.flags.some((x) => x.toLowerCase() === flag);

async function folderList(cfg: MailConfig, open: OpenMailbox, fresh?: boolean) {
  const key = cacheKey(cfg, "folders");
  const cached = fresh ? null : await cfg.cache?.get<{ name: string; flags: string[] }[]>(key);
  if (cached) return cached;
  const folders = await (await open()).listFolders();
  await cfg.cache?.put(key, folders, FOLDER_NAMES_TTL_SEC);
  return folders;
}

/** Check INBOX and the junk folder in one sign-in. */
export async function checkInbox(cfg: MailConfig, opts: CheckInboxOptions = {}) {
  const limit = pickLimit(opts.limit, 15);
  const asked = cleanFolders(opts.folders);
  return withMailbox(cfg, async (open) => {
    let folders = asked;
    if (!folders.length) {
      const all = await folderList(cfg, open, opts.fresh);
      const junk = all.find((f) => hasFlag(f, "\\junk")) ?? all.find((f) => JUNK_NAME.test(f.name));
      folders = junk ? ["INBOX", junk.name] : ["INBOX"];
    }
    const results = [];
    for (const folder of folders) {
      try {
        if (opts.unread_only) {
          const r = await searchServer(cfg, open, folder, { unread_only: true }, limit);
          results.push({ folder, unread: r.total_matches, returned: r.returned, messages: r.messages });
          continue;
        }
        const index = await listNewest(cfg, open, folder, { limit, fresh: opts.fresh, withUnread: true });
        const messages = index.messages.slice(0, limit);
        results.push({
          folder,
          unread: index.unread!.count,
          ...(index.unread!.exact ? {} : { unread_is_minimum: true }),
          returned: messages.length,
          messages,
        });
      } catch (e) {
        // The junk folder was found automatically; if it has since been renamed, look again next time.
        if (asked.length || folder === "INBOX" || !(e instanceof ImapError && e.kind === "no")) throw e;
        await cfg.cache?.drop(cacheKey(cfg, "folders"));
      }
    }
    return { folders: results };
  });
}

export interface SendOptions {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body: string;
  /** Reply to a message in the mailbox: its uid and folder from search_mail. */
  reply_to_uid?: number;
  reply_to_folder?: string;
  /** Or reply by Message-ID (as read_message returns it). */
  in_reply_to?: string;
}

const replyPrefix = (subject: string) => (/^\s*re:/i.test(subject) ? subject : `Re: ${subject}`);

export async function sendMail(cfg: MailConfig, opts: SendOptions) {
  const send = cfg.send;
  if (!send) throw new Error("Sending isn't switched on for this connector (SEND_FROM isn't set)");
  const from = parseAddress(send.fromName ? `${send.fromName} <${send.from}>` : send.from, "from");
  const to = (opts.to ?? []).map((a) => parseAddress(a, "to"));
  const cc = (opts.cc ?? []).map((a) => parseAddress(a, "cc"));
  const bcc = (opts.bcc ?? []).map((a) => parseAddress(a, "bcc"));

  let subject = opts.subject?.trim() ?? "";
  let inReplyTo = opts.in_reply_to?.trim() || undefined;
  let references: string[] = [];
  let replyingTo: { uid: number; folder: string; subject: string; from: string } | undefined;

  if (opts.reply_to_uid !== undefined) {
    const folder = opts.reply_to_folder || "INBOX";
    // Goes through the same domain filter as read_message: personal mail can't be replied to here.
    const orig = await readOriginal(cfg, opts.reply_to_uid, folder);
    if (!orig.messageId) throw new Error(`Message ${opts.reply_to_uid} has no Message-ID, so a reply can't be threaded`);
    inReplyTo = orig.messageId;
    references = [...splitMessageIds(orig.references), ...(orig.inReplyTo ? splitMessageIds(orig.inReplyTo) : [])];
    if (!subject) subject = replyPrefix(orig.subject);
    replyingTo = { uid: opts.reply_to_uid, folder, subject: orig.subject, from: orig.from };
  }
  if (!subject) throw new Error("Add a subject");

  const date = new Date();
  const base = { from, to, cc, bcc, subject, body: opts.body ?? "", inReplyTo, references, date };
  const { raw, messageId } = composeMessage(base);
  // The copy kept in Sent is the same message with the Bcc line, as mail apps keep it.
  const sentCopy = composeMessage({ ...base, messageId, bccHeader: true }).raw;
  const recipients = [...new Set([...to, ...cc, ...bcc].map((a: Address) => a.address.toLowerCase()))];

  const client = new SmtpClient({
    connector: send.smtpConnector,
    usernames: send.icloudUsernameFallback !== false
      ? smtpUsernames(cfg.username, send.smtpUsername)
      : [send.smtpUsername?.trim() || cfg.username],
    password: cfg.password,
    heloName: send.heloName?.trim() || "[127.0.0.1]",
    allowPlaintext: send.allowPlaintext,
    implicitTls: send.implicitTls,
  });
  let result: Awaited<ReturnType<SmtpClient["sendMessage"]>>;
  try {
    await client.connect();
    await client.login();
    result = await client.sendMessage(from.address, recipients, raw);
  } finally {
    await client.quit();
  }
  // The mail has gone. Saving the copy is best-effort: a failure here never un-sends it.
  let savedToSent: true | string | undefined;
  const sentFolder = send.sentFolder?.trim();
  if (sentFolder) {
    try {
      await saveSentCopy(cfg, sentFolder, sentCopy);
      savedToSent = true;
    } catch (e) {
      savedToSent = e instanceof Error ? e.message : "unknown error";
    }
  }
  return {
      sent: true,
      from: send.fromName ? `${send.fromName} <${send.from}>` : send.from,
      to: opts.to,
      ...(cc.length ? { cc: opts.cc } : {}),
      ...(bcc.length ? { bcc: opts.bcc } : {}),
      subject,
      message_id: messageId,
      ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
      ...(replyingTo ? { replying_to: replyingTo } : {}),
      accepted: result.accepted,
      ...(result.rejected.length ? { rejected: result.rejected } : {}),
      ...(savedToSent === true
        ? { saved_to: sentFolder }
        : savedToSent
          ? { saved_to: null, save_note: `Sent, but no copy was saved in ${sentFolder}: ${savedToSent.slice(0, 200)}` }
          : {}),
    };
}

async function saveSentCopy(cfg: MailConfig, folder: string, raw: string) {
  const client = new ImapClient(cfg.connector, 20000, { appendFolder: folder });
  try {
    await client.connect();
    await client.login(cfg.username, cfg.password);
    await client.appendSent(folder, new TextEncoder().encode(raw));
    await cfg.cache?.drop(cacheKey(cfg, "idx", folder));
  } finally {
    await client.logout();
  }
}

async function readOriginal(cfg: MailConfig, uid: number, folder: string) {
  try {
    const m = await loadOne(cfg, uid, folder);
    return { messageId: m.message_id, inReplyTo: m.in_reply_to, references: m.references, subject: m.subject, from: m.from };
  } catch (e) {
    if (e instanceof Error && /isn't to or from/.test(e.message)) {
      throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't reply to it`);
    }
    throw e;
  }
}
