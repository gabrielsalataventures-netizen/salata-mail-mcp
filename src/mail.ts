import PostalMime from "postal-mime";
import { Address, composeMessage, parseAddress, splitMessageIds } from "./compose";
import { Arg, Connector, FetchedMessage, ImapClient, imapDate } from "./imap";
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
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  before?: string;
  unread_only?: boolean;
  limit?: number;
}

function parseDay(value: string, field: string): Date {
  const d = new Date(value);
  if (isNaN(d.getTime())) throw new Error(`${field} must be a date like 2026-12-01`);
  return d;
}

export async function searchMail(cfg: MailConfig, opts: SearchOptions) {
  const folder = opts.folder || "INBOX";
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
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

  return withMailbox(cfg, async (c) => {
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
    return { folder, total_matches: total, returned: results.length, messages: results };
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

export async function readMessage(cfg: MailConfig, uid: number, folder = "INBOX", opts: { delivery_headers?: boolean } = {}) {
  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    const m = await c.fetchRaw(uid, MAX_RAW_BYTES);
    if (!m || !m.body) throw new Error(`No message with id ${uid} in ${folder}`);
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
      from: send.fromName ? `${send.fromName} <${from.address}>` : from.address,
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
  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    const m = await c.fetchRaw(uid, MAX_RAW_BYTES);
    if (!m || !m.body) throw new Error(`No message with id ${uid} in ${folder}`);
    const email = await PostalMime.parse(m.body);
    const addrs = [...addrList(email.from as Addr), ...addrList(email.to as Addr[]), ...addrList(email.cc as Addr[])];
    if (!inDomain(addrs, cfg.domain)) {
      throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't reply to it`);
    }
    return {
      messageId: email.messageId,
      inReplyTo: email.inReplyTo,
      references: email.references,
      subject: email.subject ?? "",
      from: fmtAddrs(email.from as Addr),
    };
  });
}
