import PostalMime from "postal-mime";
import { Address, composeMessage, parseAddress, splitMessageIds } from "./compose";
import { FOLDER_TTL_SEC, type MailCache } from "./cache";
import { Arg, Connector, FetchedMessage, ImapClient, MailboxStatus, imapDate } from "./imap";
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
  /** Short account name used as a cache key. Never a password. */
  accountId?: string;
  /** Optional header/body cache. Absent: every call talks to IMAP as version 3 did. */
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

export interface FolderSearchResult {
  folder: string;
  total_matches: number;
  total_matches_exact?: boolean;
  returned: number;
  messages: MessageSummary[];
  exists?: number;
  unread?: number;
}

const MAX_RAW_BYTES = 2 * 1024 * 1024;
const MAX_BODY_CHARS = 20000;
const TAIL_WINDOW_MIN = 50;
const TAIL_WINDOW_MAX = 100;
const SPAM_FOLDERS = ["Junk", "Junk E-mail", "Spam", "[Gmail]/Spam", "Bulk Mail", "Bulk"];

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

function accountKey(cfg: MailConfig): string {
  return (cfg.accountId || "default").toLowerCase();
}

async function withMailbox<T>(cfg: MailConfig, fn: (c: ImapClient) => Promise<T>): Promise<T> {
  const client = new ImapClient(cfg.connector);
  try {
    await client.connect();
    await client.login(cfg.username, cfg.password);
    return await fn(client);
  } finally {
    await client.logout();
  }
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
    date: email.date ? new Date(email.date).toISOString() : m.internalDate ?? null,
    from: fmtAddrs(email.from as Addr),
    to: fmtAddrs(email.to as Addr[]),
    ...(email.cc && (email.cc as Addr[]).length ? { cc: fmtAddrs(email.cc as Addr[]) } : {}),
    subject: email.subject ?? "(no subject)",
    unread: !m.flags.some((f) => f.toLowerCase() === "\\seen"),
    ...(m.size ? { size_kb: Math.max(1, Math.round(m.size / 1024)) } : {}),
  };
}

export async function listFolders(cfg: MailConfig) {
  return withMailbox(cfg, (c) => c.listFolders());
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
  /** Bypass the short-TTL cache and talk to IMAP. */
  fresh?: boolean;
}

function parseDay(value: string, field: string): Date {
  const d = new Date(value);
  if (isNaN(d.getTime())) throw new Error(`${field} must be a date like 2026-12-01`);
  return d;
}

function needsDeepSearch(opts: SearchOptions): boolean {
  return Boolean(opts.text || opts.from || opts.to || opts.subject || opts.before);
}

function matchesLocal(s: MessageSummary, opts: SearchOptions, since?: Date): boolean {
  if (opts.unread_only && !s.unread) return false;
  if (since && s.date && new Date(s.date).getTime() < since.getTime()) return false;
  return true;
}

function pickLimit(opts: SearchOptions): number {
  return Math.min(Math.max(opts.limit ?? 20, 1), 50);
}

function initialWindow(limit: number): number {
  return Math.min(TAIL_WINDOW_MAX, Math.max(TAIL_WINDOW_MIN, limit * 3));
}

async function summariesFromFetch(
  fetched: FetchedMessage[],
  folder: string,
  domain: string,
): Promise<MessageSummary[]> {
  const ordered = [...fetched].sort((a, b) => b.uid - a.uid);
  const out: MessageSummary[] = [];
  for (const f of ordered) {
    const s = await summarize(f, folder, domain);
    if (s) out.push(s);
  }
  return out;
}

function mergeSummaries(existing: MessageSummary[], incoming: MessageSummary[]): MessageSummary[] {
  const byUid = new Map<number, MessageSummary>();
  for (const m of existing) byUid.set(m.uid, m);
  for (const m of incoming) byUid.set(m.uid, m);
  return [...byUid.values()].sort((a, b) => b.uid - a.uid);
}

async function cacheFolder(
  cfg: MailConfig,
  folder: string,
  status: MailboxStatus,
  messages: MessageSummary[],
  complete: boolean,
) {
  if (!cfg.cache) return;
  const lastUid = status.uidnext > 1 ? status.uidnext - 1 : messages.reduce((n, m) => Math.max(n, m.uid), 0);
  await cfg.cache.putFolder(accountKey(cfg), folder, {
    uidvalidity: status.uidvalidity,
    uidnext: status.uidnext,
    lastUid,
    exists: status.exists,
    cachedAt: Date.now(),
    messages,
    complete,
  });
}

function filterCached(messages: MessageSummary[], opts: SearchOptions, since: Date | undefined, limit: number) {
  const filtered = messages.filter((m) => matchesLocal(m, opts, since));
  return filtered.slice(0, limit);
}

async function readCachedFolder(
  cfg: MailConfig,
  folder: string,
  opts: SearchOptions,
  since: Date | undefined,
  limit: number,
): Promise<FolderSearchResult | null> {
  if (!cfg.cache || opts.fresh) return null;
  const meta = await cfg.cache.getFolderMeta(accountKey(cfg), folder);
  if (!meta) return null;
  const index = await cfg.cache.getFolder(accountKey(cfg), folder, meta.uidvalidity);
  if (!index) return null;
  if (Date.now() - index.cachedAt > FOLDER_TTL_SEC * 1000) return null;
  const picked = filterCached(index.messages, opts, since, limit);
  if (picked.length < limit && !index.complete) return null;
  return {
    folder,
    total_matches: index.complete ? index.messages.filter((m) => matchesLocal(m, opts, since)).length : index.messages.length,
    total_matches_exact: index.complete,
    returned: picked.length,
    messages: picked,
    exists: index.exists,
    unread: picked.filter((m) => m.unread).length,
  };
}

async function tailWindowSearch(
  cfg: MailConfig,
  c: ImapClient,
  folder: string,
  opts: SearchOptions,
  since: Date | undefined,
  limit: number,
): Promise<FolderSearchResult> {
  const status = await c.examine(folder);
  if (cfg.cache && !opts.fresh) {
    const cached = await cfg.cache.getFolder(accountKey(cfg), folder, status.uidvalidity);
    if (cached && cached.uidvalidity === status.uidvalidity) {
      if (cached.uidnext === status.uidnext) {
        const picked = filterCached(cached.messages, opts, since, limit);
        if (picked.length >= limit || cached.complete) {
          await cacheFolder(cfg, folder, status, cached.messages, cached.complete);
          return {
            folder,
            total_matches: cached.complete
              ? cached.messages.filter((m) => matchesLocal(m, opts, since)).length
              : cached.messages.length,
            total_matches_exact: cached.complete,
            returned: picked.length,
            messages: picked,
            exists: status.exists,
            unread: picked.filter((m) => m.unread).length,
          };
        }
      } else if (status.uidnext > cached.uidnext && cached.lastUid > 0) {
        const delta = await c.fetchHeadersByUidRange(cached.lastUid + 1, "*");
        const incoming = await summariesFromFetch(delta, folder, cfg.domain);
        const merged = mergeSummaries(cached.messages, incoming);
        const complete = cached.complete;
        await cacheFolder(cfg, folder, status, merged, complete);
        const picked = filterCached(merged, opts, since, limit);
        if (picked.length >= limit || complete) {
          return {
            folder,
            total_matches: complete ? merged.filter((m) => matchesLocal(m, opts, since)).length : merged.length,
            total_matches_exact: complete,
            returned: picked.length,
            messages: picked,
            exists: status.exists,
            unread: picked.filter((m) => m.unread).length,
          };
        }
      }
    }
  }

  if (status.exists === 0) {
    await cacheFolder(cfg, folder, status, [], true);
    return { folder, total_matches: 0, total_matches_exact: true, returned: 0, messages: [], exists: 0, unread: 0 };
  }

  let window = initialWindow(limit);
  let seqEnd = status.exists;
  const collected: MessageSummary[] = [];
  const indexed: MessageSummary[] = [];
  const seen = new Set<number>();
  let scannedAll = false;

  while (seqEnd >= 1 && collected.length < limit) {
    const seqStart = Math.max(1, seqEnd - window + 1);
    const fetched = await c.fetchHeadersBySeq(seqStart, seqEnd);
    const summaries = await summariesFromFetch(fetched, folder, cfg.domain);
    for (const s of summaries) {
      if (seen.has(s.uid)) continue;
      seen.add(s.uid);
      indexed.push(s);
      if (matchesLocal(s, opts, since)) collected.push(s);
      if (collected.length >= limit) break;
    }
    if (seqStart === 1) {
      scannedAll = true;
      break;
    }
    seqEnd = seqStart - 1;
    window = Math.min(window * 2, 200);
  }

  await cacheFolder(cfg, folder, status, mergeSummaries([], indexed), scannedAll);

  const messages = collected.slice(0, limit);
  return {
    folder,
    total_matches: scannedAll ? collected.length : Math.max(collected.length, messages.length),
    total_matches_exact: scannedAll,
    returned: messages.length,
    messages,
    exists: status.exists,
    unread: messages.filter((m) => m.unread).length,
  };
}

async function deepSearch(
  cfg: MailConfig,
  c: ImapClient,
  folder: string,
  opts: SearchOptions,
  limit: number,
): Promise<FolderSearchResult> {
  const criteria: Arg[] = [];
  if (opts.since) criteria.push("SINCE", imapDate(parseDay(opts.since, "since")));
  if (opts.before) criteria.push("BEFORE", imapDate(parseDay(opts.before, "before")));
  if (opts.from) criteria.push("FROM", { str: opts.from });
  if (opts.to) criteria.push("TO", { str: opts.to });
  if (opts.subject) criteria.push("SUBJECT", { str: opts.subject });
  if (opts.text) criteria.push("TEXT", { str: opts.text });
  if (opts.unread_only) criteria.push("UNSEEN");
  criteria.push(...domainCriteria(cfg.domain));
  if (!criteria.length) criteria.push("ALL");

  await c.examine(folder);
  const uids = await c.search(criteria);
  const total = uids.length;
  // Newest first: highest UIDs. Fetch a few extra in case the header check drops some.
  const pick = uids.slice(-Math.min(limit * 2, 100)).reverse();
  const fetched = await c.fetchHeaders(pick);
  const byUid = new Map(fetched.map((f) => [f.uid, f]));
  const results: MessageSummary[] = [];
  for (const uid of pick) {
    const f = byUid.get(uid);
    if (!f) continue;
    const s = await summarize(f, folder, cfg.domain);
    if (s) results.push(s);
    if (results.length >= limit) break;
  }
  return { folder, total_matches: total, total_matches_exact: true, returned: results.length, messages: results };
}

async function searchFolderInSession(
  cfg: MailConfig,
  c: ImapClient,
  folder: string,
  opts: SearchOptions,
): Promise<FolderSearchResult> {
  const limit = pickLimit(opts);
  const since = opts.since ? parseDay(opts.since, "since") : undefined;
  if (needsDeepSearch(opts)) return deepSearch(cfg, c, folder, opts, limit);
  return tailWindowSearch(cfg, c, folder, opts, since, limit);
}

export async function searchMail(cfg: MailConfig, opts: SearchOptions) {
  const folders = (opts.folders?.length ? opts.folders : [opts.folder || "INBOX"]).map((f) => f.trim()).filter(Boolean);
  const unique = [...new Set(folders)];
  const limit = pickLimit(opts);
  const since = opts.since ? parseDay(opts.since, "since") : undefined;

  if (!needsDeepSearch(opts) && unique.length === 1) {
    const hit = await readCachedFolder(cfg, unique[0], opts, since, limit);
    if (hit) {
      return { folder: hit.folder, total_matches: hit.total_matches, returned: hit.returned, messages: hit.messages };
    }
  }

  return withMailbox(cfg, async (c) => {
    if (unique.length === 1) {
      const r = await searchFolderInSession(cfg, c, unique[0], opts);
      return { folder: r.folder, total_matches: r.total_matches, returned: r.returned, messages: r.messages };
    }
    const results: FolderSearchResult[] = [];
    for (const folder of unique) {
      results.push(await searchFolderInSession(cfg, c, folder, opts));
    }
    const messages = results.flatMap((r) => r.messages).sort((a, b) => b.uid - a.uid).slice(0, limit);
    return {
      folders: results.map((r) => ({
        folder: r.folder,
        total_matches: r.total_matches,
        returned: r.returned,
        messages: r.messages,
      })),
      total_matches: results.reduce((n, r) => n + r.total_matches, 0),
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

async function parseRawMessage(
  cfg: MailConfig,
  uid: number,
  folder: string,
  m: FetchedMessage,
  opts: ReadOptions,
) {
  if (!m.body) throw new Error(`No message with id ${uid} in ${folder}`);
  const email = await PostalMime.parse(m.body);
  const addrs = [...addrList(email.from as Addr), ...addrList(email.to as Addr[]), ...addrList(email.cc as Addr[])];
  if (!inDomain(addrs, cfg.domain)) {
    throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't show it`);
  }
  let body = email.text?.trim() || (email.html ? htmlToText(email.html) : "");
  const truncatedBody = body.length > MAX_BODY_CHARS;
  if (truncatedBody) body = body.slice(0, MAX_BODY_CHARS);
  return {
    uid,
    folder,
    date: email.date ? new Date(email.date).toISOString() : m.internalDate ?? null,
    from: fmtAddrs(email.from as Addr),
    to: fmtAddrs(email.to as Addr[]),
    cc: fmtAddrs(email.cc as Addr[]) || undefined,
    reply_to: fmtAddrs(email.replyTo as Addr[]) || undefined,
    subject: email.subject ?? "(no subject)",
    message_id: email.messageId,
    in_reply_to: email.inReplyTo,
    references: email.references,
    unread: !m.flags.some((f) => f.toLowerCase() === "\\seen"),
    attachments: (email.attachments ?? [])
      .filter((a) => a.disposition !== "inline" || a.filename)
      .map((a) => ({
        name: a.filename ?? "(unnamed)",
        type: a.mimeType,
        size_kb: Math.max(1, Math.round(byteSize(a.content as unknown) / 1024)),
      })),
    body,
    ...(opts.delivery_headers ? { delivery_headers: deliveryHeaders(email.headers as { key: string; value: string }[]) } : {}),
    ...(truncatedBody ? { body_truncated: true } : {}),
    ...(m.size && m.size > MAX_RAW_BYTES ? { message_truncated: true } : {}),
  };
}

export async function readMessage(cfg: MailConfig, uid: number, folder = "INBOX", opts: ReadOptions = {}) {
  const variant = opts.delivery_headers ? "delivery" : "plain";
  if (cfg.cache && !opts.fresh) {
    const meta = await cfg.cache.getFolderMeta(accountKey(cfg), folder);
    if (meta) {
      const hit = await cfg.cache.getMessage(accountKey(cfg), folder, meta.uidvalidity, uid, variant);
      if (hit) return hit as Awaited<ReturnType<typeof parseRawMessage>>;
    }
  }
  return withMailbox(cfg, async (c) => {
    const status = await c.examine(folder);
    if (cfg.cache && !opts.fresh) {
      const hit = await cfg.cache.getMessage(accountKey(cfg), folder, status.uidvalidity, uid, variant);
      if (hit) return hit as Awaited<ReturnType<typeof parseRawMessage>>;
    }
    const m = await c.fetchRaw(uid, MAX_RAW_BYTES);
    if (!m || !m.body) throw new Error(`No message with id ${uid} in ${folder}`);
    const parsed = await parseRawMessage(cfg, uid, folder, m, opts);
    if (cfg.cache) {
      await cfg.cache.putFolderMeta(accountKey(cfg), folder, status.uidvalidity, status.uidnext);
      await cfg.cache.putMessage(accountKey(cfg), folder, status.uidvalidity, uid, variant, parsed);
    }
    return parsed;
  });
}

export interface CheckInboxOptions {
  folders?: string[];
  limit?: number;
  unread_only?: boolean;
  fresh?: boolean;
}

function pickSpamFolder(names: string[]): string | undefined {
  const lower = names.map((n) => n.toLowerCase());
  for (const candidate of SPAM_FOLDERS) {
    const i = lower.indexOf(candidate.toLowerCase());
    if (i >= 0) return names[i];
  }
  return names.find((n) => /junk|spam|bulk/i.test(n));
}

/** Check INBOX and Junk (or the provider's spam folder) in one IMAP session. */
export async function checkInbox(cfg: MailConfig, opts: CheckInboxOptions = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 15, 1), 50);
  const searchOpts: SearchOptions = { limit, unread_only: opts.unread_only, fresh: opts.fresh };

  if (!opts.fresh && cfg.cache && !opts.folders) {
    const inboxHit = await readCachedFolder(cfg, "INBOX", searchOpts, undefined, limit);
    let junkHit: FolderSearchResult | null = null;
    for (const name of SPAM_FOLDERS) {
      junkHit = await readCachedFolder(cfg, name, searchOpts, undefined, limit);
      if (junkHit) break;
    }
    if (inboxHit && junkHit) {
      return {
        folders: [inboxHit, junkHit].map((r) => ({
          folder: r.folder,
          exists: r.exists ?? 0,
          unread: r.unread ?? r.messages.filter((m) => m.unread).length,
          returned: r.returned,
          messages: r.messages,
        })),
      };
    }
  }

  return withMailbox(cfg, async (c) => {
    let folders = opts.folders?.map((f) => f.trim()).filter(Boolean);
    if (!folders?.length) {
      folders = ["INBOX"];
      try {
        const listed = await c.listFolders();
        const spam = pickSpamFolder(listed.map((f) => f.name));
        if (spam && spam.toUpperCase() !== "INBOX") folders.push(spam);
      } catch {
        folders.push("Junk");
      }
    }
    const results = [];
    for (const folder of folders) {
      try {
        const r = await searchFolderInSession(cfg, c, folder, searchOpts);
        results.push({
          folder: r.folder,
          exists: r.exists ?? 0,
          unread: r.unread ?? r.messages.filter((m) => m.unread).length,
          returned: r.returned,
          messages: r.messages,
        });
      } catch (e) {
        if (opts.folders) throw e;
        // A missing Junk folder is normal on some providers; skip it.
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
  } finally {
    await client.logout();
  }
}

async function readOriginal(cfg: MailConfig, uid: number, folder: string) {
  try {
    const msg = await readMessage(cfg, uid, folder);
    return {
      messageId: msg.message_id,
      inReplyTo: msg.in_reply_to,
      references: msg.references,
      subject: msg.subject ?? "",
      from: msg.from,
    };
  } catch (e) {
    if (e instanceof Error && /isn't to or from/.test(e.message)) {
      throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't reply to it`);
    }
    throw e;
  }
}
