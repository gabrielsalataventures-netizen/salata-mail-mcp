import PostalMime from "postal-mime";
import { Address, ComposeAttachment, composeMessage, decodeBase64, parseAddress, splitMessageIds } from "./compose";
import { decodePartBytes, extractAttachmentContent } from "./extract";
import { annotateFolders, findRoleFolder, structureHasAttachment, validateFolderName, validateUid } from "./folders";
import { Arg, Connector, FetchedMessage, ImapClient, imapDate } from "./imap";
import { attachmentParts, parseBodyStructure } from "./mime";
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
const MAX_ATTACH_RAW_BYTES = 12 * 1024 * 1024;
const MAX_BODY_CHARS = 20000;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_BATCH_READ = 20;
export const MAX_ORGANIZE = 100;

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
export function domainCriteria(domain: string): Arg[] {
  if (!domain) return [];
  const d = { str: "@" + domain };
  return ["OR", "OR", "TO", d, "CC", d, "FROM", d];
}

export function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function headerBytes(body: Uint8Array): Uint8Array {
  const header = new Uint8Array(body.length + 2);
  header.set(body);
  header.set([13, 10], body.length);
  return header;
}

export async function parseHeaderEmail(body: Uint8Array) {
  return PostalMime.parse(headerBytes(body));
}

export function addressesOf(email: { from?: unknown; to?: unknown; cc?: unknown }): string[] {
  return [...addrList(email.from as Addr), ...addrList(email.to as Addr[]), ...addrList(email.cc as Addr[])];
}

export function visibleToDomain(addrs: string[], domain: string): boolean {
  return inDomain(addrs, domain);
}

export async function withMailbox<T>(cfg: MailConfig, fn: (c: ImapClient) => Promise<T>): Promise<T> {
  const client = new ImapClient(cfg.connector);
  try {
    await client.connect();
    await client.login(cfg.username, cfg.password);
    return await fn(client);
  } finally {
    await client.logout();
  }
}

export async function withWriteMailbox<T>(cfg: MailConfig, fn: (c: ImapClient) => Promise<T>): Promise<T> {
  const client = new ImapClient(cfg.connector, 20000, { write: true });
  try {
    await client.connect();
    await client.login(cfg.username, cfg.password);
    return await fn(client);
  } finally {
    await client.logout();
  }
}

export async function loadSpecialFolders(c: ImapClient) {
  return annotateFolders(await c.listFolders());
}

export { findRoleFolder };

async function summarize(m: FetchedMessage, folder: string, domain: string): Promise<MessageSummary | null> {
  if (!m.body) return null;
  // A header block plus a blank line parses as a message with an empty body.
  const email = await parseHeaderEmail(m.body);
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
  return withMailbox(cfg, async (c) => {
    const folders = annotateFolders(await c.listFolders());
    const counts = await c.statusMany(folders.map((f) => f.name));
    for (const f of folders) {
      const st = counts.get(f.name);
      if (!st) continue;
      f.messages = st.messages;
      f.unread = st.unseen;
    }
    return folders;
  });
}

export interface SearchOptions {
  folder?: string;
  text?: string;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  since?: string;
  before?: string;
  unread_only?: boolean;
  read_status?: "read" | "unread";
  flagged?: boolean;
  starred?: boolean;
  has_attachment?: boolean;
  message_id?: string;
  limit?: number;
  offset?: number;
}

function parseDay(value: string, field: string): Date {
  const d = new Date(value);
  if (isNaN(d.getTime())) throw new Error(`${field} must be a date like 2026-12-01`);
  return d;
}

export async function searchMail(cfg: MailConfig, opts: SearchOptions) {
  const folder = validateFolderName(opts.folder || "INBOX");
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const offset = Math.max(opts.offset ?? 0, 0);
  const criteria: Arg[] = [];
  if (opts.since) criteria.push("SINCE", imapDate(parseDay(opts.since, "since")));
  if (opts.before) criteria.push("BEFORE", imapDate(parseDay(opts.before, "before")));
  if (opts.from) criteria.push("FROM", { str: opts.from });
  if (opts.to) criteria.push("TO", { str: opts.to });
  if (opts.cc) criteria.push("CC", { str: opts.cc });
  if (opts.bcc) criteria.push("BCC", { str: opts.bcc });
  if (opts.subject) criteria.push("SUBJECT", { str: opts.subject });
  if (opts.text) criteria.push("TEXT", { str: opts.text });
  if (opts.message_id) criteria.push("HEADER", "Message-ID", { str: opts.message_id.replace(/^<|>$/g, "") });
  const unread = opts.unread_only || opts.read_status === "unread";
  const readOnly = opts.read_status === "read";
  if (unread) criteria.push("UNSEEN");
  if (readOnly) criteria.push("SEEN");
  if (opts.flagged || opts.starred) criteria.push("FLAGGED");
  criteria.push(...domainCriteria(cfg.domain));
  if (!criteria.length) criteria.push("ALL");

  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    let uids = await c.search(criteria);
    if (opts.has_attachment !== undefined) {
      const structs = await c.fetchStructures(uids);
      const withAtt = new Set(structs.filter((s) => structureHasAttachment(s.structure)).map((s) => s.uid));
      uids = uids.filter((u) => (opts.has_attachment ? withAtt.has(u) : !withAtt.has(u)));
    }
    const total = uids.length;
    // Newest first: highest UIDs. Fetch a few extra in case the header check drops some.
    const newest = uids.slice().reverse();
    const window = newest.slice(offset, offset + Math.min(limit * 2, 100));
    const fetched = await c.fetchHeaders(window);
    const byUid = new Map(fetched.map((f) => [f.uid, f]));
    const results: MessageSummary[] = [];
    let consumed = 0;
    for (const uid of window) {
      consumed++;
      const f = byUid.get(uid);
      if (!f) continue;
      const s = await summarize(f, folder, cfg.domain);
      if (s) results.push(s);
      if (results.length >= limit) break;
    }
    const next = offset + consumed;
    return {
      folder,
      total_matches: total,
      returned: results.length,
      offset,
      ...(next < newest.length ? { next_offset: next } : {}),
      messages: results,
    };
  });
}

function byteSize(content: unknown): number {
  if (content instanceof ArrayBuffer) return content.byteLength;
  if (ArrayBuffer.isView(content)) return content.byteLength;
  if (typeof content === "string") return content.length;
  return 0;
}

export function htmlToText(html: string): string {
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
  include_html?: boolean;
  /** Body characters to return. Default 20000, max 200000. */
  max_chars?: number;
}

function attachmentList(email: Awaited<ReturnType<typeof PostalMime.parse>>) {
  return (email.attachments ?? [])
    .filter((a) => a.disposition !== "inline" || a.filename)
    .map((a, index) => ({
      index,
      id: String(index),
      name: a.filename ?? "(unnamed)",
      type: a.mimeType,
      size_kb: Math.max(1, Math.round(byteSize(a.content as unknown) / 1024)),
    }));
}

async function parseVisible(cfg: MailConfig, m: FetchedMessage, uid: number, folder: string, opts: ReadOptions = {}) {
  if (!m.body) throw new Error(`No message with id ${uid} in ${folder}`);
  const email = await PostalMime.parse(m.body);
  const addrs = [...addrList(email.from as Addr), ...addrList(email.to as Addr[]), ...addrList(email.cc as Addr[])];
  if (!inDomain(addrs, cfg.domain)) {
    throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't show it`);
  }
  let body = email.text?.trim() || (email.html ? htmlToText(email.html) : "");
  const maxChars = Math.min(Math.max(opts.max_chars ?? MAX_BODY_CHARS, 1), 200000);
  const truncatedBody = body.length > maxChars;
  if (truncatedBody) body = body.slice(0, maxChars);
  return {
    uid,
    folder,
    date: email.date ? new Date(email.date).toISOString() : m.internalDate ?? null,
    from: fmtAddrs(email.from as Addr),
    to: fmtAddrs(email.to as Addr[]),
    cc: fmtAddrs(email.cc as Addr[]) || undefined,
    bcc: fmtAddrs(email.bcc as Addr[]) || undefined,
    reply_to: fmtAddrs(email.replyTo as Addr[]) || undefined,
    subject: email.subject ?? "(no subject)",
    message_id: email.messageId,
    in_reply_to: email.inReplyTo,
    references: email.references,
    unread: !m.flags.some((f) => f.toLowerCase() === "\\seen"),
    flagged: m.flags.some((f) => f.toLowerCase() === "\\flagged"),
    flags: m.flags,
    attachments: attachmentList(email),
    body,
    ...(opts.include_html && email.html ? { html_body: email.html } : {}),
    ...(opts.delivery_headers ? { delivery_headers: deliveryHeaders(email.headers as { key: string; value: string }[]) } : {}),
    ...(truncatedBody ? { body_truncated: true } : {}),
    ...(m.size && m.size > MAX_RAW_BYTES ? { message_truncated: true } : {}),
  };
}

/** Refuse missing or domain-filtered messages before a mutating tool changes them. */
export async function assertUidsVisible(cfg: MailConfig, c: ImapClient, uids: number[], folder: string) {
  const fetched = await c.fetchHeaders(uids);
  const byUid = new Map(fetched.map((f) => [f.uid, f]));
  for (const uid of uids) {
    const m = byUid.get(uid);
    if (!m?.body) throw new Error(`No message with id ${uid} in ${folder}`);
    const email = await parseHeaderEmail(m.body);
    if (!inDomain(addressesOf(email), cfg.domain)) {
      throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't change it`);
    }
  }
}

export async function readMessage(cfg: MailConfig, uid: number, folder = "INBOX", opts: ReadOptions = {}) {
  validateUid(uid);
  folder = validateFolderName(folder);
  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    const m = await c.fetchRaw(uid, MAX_RAW_BYTES);
    if (!m || !m.body) throw new Error(`No message with id ${uid} in ${folder}`);
    return parseVisible(cfg, m, uid, folder, opts);
  });
}

export async function readMessages(
  cfg: MailConfig,
  uids: number[],
  folder = "INBOX",
  opts: ReadOptions = {},
) {
  folder = validateFolderName(folder);
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const uid of uids) {
    validateUid(uid);
    if (seen.has(uid)) continue;
    seen.add(uid);
    unique.push(uid);
  }
  const omitted = unique.slice(MAX_BATCH_READ);
  const take = unique.slice(0, MAX_BATCH_READ);
  return withMailbox(cfg, (c) => readMessagesOnClient(cfg, c, take, folder, opts, omitted));
}

export async function readMessagesOnClient(
  cfg: MailConfig,
  c: ImapClient,
  uids: number[],
  folder: string,
  opts: ReadOptions = {},
  omitted: number[] = [],
) {
  await c.examine(folder);
  const fetched = await c.fetchRawMany(uids, MAX_RAW_BYTES);
  const byUid = new Map(fetched.map((f) => [f.uid, f]));
  const messages: Awaited<ReturnType<typeof parseVisible>>[] = [];
  const errors: { uid: number; error: string }[] = [];
  for (const uid of uids) {
    try {
      const m = byUid.get(uid);
      if (!m || !m.body) throw new Error(`No message with id ${uid} in ${folder}`);
      messages.push(await parseVisible(cfg, m, uid, folder, opts));
    } catch (e) {
      errors.push({ uid, error: e instanceof Error ? e.message : "Couldn't read this message" });
    }
  }
  return {
    folder,
    returned: messages.length,
    messages,
    ...(errors.length ? { errors } : {}),
    ...(omitted.length ? { omitted_uids: omitted } : {}),
  };
}

function attachmentBytes(content: unknown): Uint8Array {
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (ArrayBuffer.isView(content)) return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  if (typeof content === "string") return new TextEncoder().encode(content);
  return new Uint8Array();
}

function pickAttachment<T extends { name?: string; filename?: string | null }>(
  atts: T[],
  which: { index?: number; filename?: string; attachment_id?: string },
  nameOf: (a: T) => string,
): { found: T; index: number } {
  const id = which.attachment_id?.trim();
  let index = which.index;
  if (index === undefined && id && /^\d+$/.test(id)) index = Number(id);
  if (index !== undefined) {
    const found = atts[index];
    if (!found) throw new Error("No attachment matched that index or filename");
    return { found, index };
  }
  const filename = which.filename || (id && !/^\d+$/.test(id) ? id : undefined);
  if (!filename) throw new Error("Pass attachment index, attachment_id, or filename");
  const matches = atts
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => nameOf(a) === filename);
  if (matches.length > 1) throw new Error(`More than one attachment is named "${filename}". Pass index instead.`);
  if (!matches.length) throw new Error("No attachment matched that index or filename");
  return { found: matches[0].a, index: matches[0].i };
}

async function attachmentPayload(
  uid: number,
  folder: string,
  index: number,
  name: string,
  type: string,
  bytes: Uint8Array,
  charset?: string,
) {
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Attachment is larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`);
  }
  const extracted = await extractAttachmentContent(bytes, type, name, charset);
  return {
    uid,
    folder,
    index,
    id: String(index),
    name,
    type,
    size: bytes.byteLength,
    content_base64: bytesToB64(bytes),
    ...extracted,
  };
}

async function readAttachmentFromPart(
  cfg: MailConfig,
  c: ImapClient,
  uid: number,
  folder: string,
  which: { index?: number; filename?: string; attachment_id?: string },
) {
  const headers = await c.fetchHeaders([uid]);
  const headerMsg = headers.find((f) => f.uid === uid);
  if (!headerMsg?.body) throw new Error(`No message with id ${uid} in ${folder}`);
  const headerEmail = await parseHeaderEmail(headerMsg.body);
  if (!inDomain(addressesOf(headerEmail), cfg.domain)) {
    throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't show it`);
  }
  const structs = await c.fetchStructures([uid]);
  const structure = structs.find((s) => s.uid === uid)?.structure;
  if (!structure) throw new Error("BODYSTRUCTURE missing");
  const parts = attachmentParts(parseBodyStructure(structure));
  const picked = pickAttachment(parts, which, (a) => a.name);
  const encodedCap = Math.min(MAX_ATTACH_RAW_BYTES, Math.ceil(MAX_ATTACHMENT_BYTES * 1.4) + 4096);
  if (picked.found.size > encodedCap) {
    throw new Error(`Attachment is larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`);
  }
  const fetched = await c.fetchBodyPart(uid, picked.found.part, encodedCap);
  if (!fetched?.body) throw new Error("Couldn't fetch that attachment part");
  if (fetched.body.byteLength >= encodedCap && picked.found.size > encodedCap) {
    throw new Error(`Attachment is larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`);
  }
  const bytes = decodePartBytes(fetched.body, picked.found.encoding);
  return attachmentPayload(uid, folder, picked.index, picked.found.name, picked.found.type, bytes);
}

async function readAttachmentFromRaw(
  cfg: MailConfig,
  c: ImapClient,
  uid: number,
  folder: string,
  which: { index?: number; filename?: string; attachment_id?: string },
) {
  const m = await c.fetchRaw(uid, MAX_ATTACH_RAW_BYTES);
  if (!m || !m.body) throw new Error(`No message with id ${uid} in ${folder}`);
  const email = await PostalMime.parse(m.body);
  const addrs = [...addrList(email.from as Addr), ...addrList(email.to as Addr[]), ...addrList(email.cc as Addr[])];
  if (!inDomain(addrs, cfg.domain)) {
    throw new Error(`Message ${uid} isn't to or from ${cfg.domain}, so this connector won't show it`);
  }
  const atts = (email.attachments ?? []).filter((a) => a.disposition !== "inline" || a.filename);
  const picked = pickAttachment(atts, which, (a) => a.filename ?? "(unnamed)");
  const bytes = attachmentBytes(picked.found.content as unknown);
  const name = picked.found.filename ?? "(unnamed)";
  const type = picked.found.mimeType || "application/octet-stream";
  return attachmentPayload(uid, folder, picked.index, name, type, bytes);
}

export async function readAttachment(
  cfg: MailConfig,
  uid: number,
  folder: string,
  which: { index?: number; filename?: string; attachment_id?: string },
) {
  validateUid(uid);
  folder = validateFolderName(folder);
  if (which.index === undefined && !which.filename && !which.attachment_id) {
    throw new Error("Pass attachment index, attachment_id, or filename");
  }
  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    try {
      return await readAttachmentFromPart(cfg, c, uid, folder, which);
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      if (/isn't to or from|No message with id|No attachment matched|More than one attachment|larger than|Pass attachment/.test(message)) {
        throw e;
      }
      return readAttachmentFromRaw(cfg, c, uid, folder, which);
    }
  });
}

export interface AttachmentInput {
  filename?: string;
  content_base64: string;
  content_type?: string;
  inline?: boolean;
}

export interface SendOptions {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body: string;
  html_body?: string;
  attachments?: AttachmentInput[];
  /** Reply to a message in the mailbox: its uid and folder from search_mail. */
  reply_to_uid?: number;
  reply_to_folder?: string;
  /** Or reply by Message-ID (as read_message returns it). */
  in_reply_to?: string;
}

export function parseAttachments(list: AttachmentInput[] | undefined): ComposeAttachment[] {
  if (!list?.length) return [];
  return list.map((a, i) => ({
    filename: a.filename,
    content: decodeBase64(a.content_base64, `attachments[${i}].content_base64`),
    mimeType: a.content_type,
    inline: a.inline,
  }));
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
    const orig = await readOriginalHeaders(cfg, opts.reply_to_uid, folder);
    if (!orig.messageId) throw new Error(`Message ${opts.reply_to_uid} has no Message-ID, so a reply can't be threaded`);
    inReplyTo = orig.messageId;
    references = [...splitMessageIds(orig.references), ...(orig.inReplyTo ? splitMessageIds(orig.inReplyTo) : [])];
    if (!subject) subject = replyPrefix(orig.subject);
    replyingTo = { uid: opts.reply_to_uid, folder, subject: orig.subject, from: orig.from };
  }
  if (!subject) throw new Error("Add a subject");

  const date = new Date();
  const attachments = parseAttachments(opts.attachments);
  const base = {
    from,
    to,
    cc,
    bcc,
    subject,
    body: opts.body ?? "",
    htmlBody: opts.html_body,
    attachments,
    inReplyTo,
    references,
    date,
  };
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
      ...(opts.html_body ? { html: true } : {}),
      ...(attachments.length ? { attachments: attachments.map((a) => a.filename ?? "(unnamed)") } : {}),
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

export async function readOriginalHeaders(cfg: MailConfig, uid: number, folder: string) {
  validateUid(uid);
  folder = validateFolderName(folder);
  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    const fetched = await c.fetchHeaders([uid]);
    const m = fetched.find((f) => f.uid === uid);
    if (!m?.body) throw new Error(`No message with id ${uid} in ${folder}`);
    const email = await parseHeaderEmail(m.body);
    if (!inDomain(addressesOf(email), cfg.domain)) {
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

export async function readOriginal(cfg: MailConfig, uid: number, folder: string) {
  validateUid(uid);
  folder = validateFolderName(folder);
  return withMailbox(cfg, async (c) => {
    await c.examine(folder);
    const m = await c.fetchRaw(uid, MAX_ATTACH_RAW_BYTES);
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
      to: fmtAddrs(email.to as Addr[]),
      cc: fmtAddrs(email.cc as Addr[]) || undefined,
      date: email.date ? new Date(email.date).toISOString() : m.internalDate ?? null,
      text: email.text?.trim() || (email.html ? htmlToText(email.html) : ""),
      html: email.html,
      attachments: (email.attachments ?? [])
        .filter((a) => a.disposition !== "inline" || a.filename)
        .map((a) => ({
          filename: a.filename ?? "(unnamed)",
          mimeType: a.mimeType,
          content: attachmentBytes(a.content as unknown),
        })),
    };
  });
}

const fwdPrefix = (subject: string) => (/^\s*fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`);

export async function forwardMessage(
  cfg: MailConfig,
  opts: {
    uid: number;
    folder?: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    comment?: string;
    html_body?: string;
    attachments?: string[];
    include_attachments?: boolean;
  },
) {
  const folder = opts.folder || "INBOX";
  const orig = await readOriginal(cfg, opts.uid, folder);
  const names = opts.attachments ?? (opts.include_attachments ? orig.attachments.map((a) => a.filename) : []);
  const picked: ComposeAttachment[] = [];
  for (const name of names) {
    const matches = orig.attachments.filter((a) => a.filename === name);
    if (!matches.length) throw new Error(`The original has no attachment named "${name}"`);
    if (matches.length > 1) throw new Error(`More than one attachment is named "${name}"`);
    picked.push({ filename: matches[0].filename, content: matches[0].content, mimeType: matches[0].mimeType });
  }
  const quoted =
    `\n\n---------- Forwarded message ----------\n` +
    `From: ${orig.from}\n` +
    `Date: ${orig.date ?? ""}\n` +
    `Subject: ${orig.subject}\n` +
    `To: ${orig.to}\n` +
    (orig.cc ? `Cc: ${orig.cc}\n` : "") +
    `\n${orig.text}`;
  const body = `${opts.comment?.trim() ? opts.comment.trim() + quoted : quoted.trimStart()}`;
  let html_body = opts.html_body;
  if (html_body || orig.html) {
    const note = html_body ?? (opts.comment ? `<p>${escapeHtml(opts.comment)}</p>` : "");
    const originalHtml = orig.html || `<pre>${escapeHtml(orig.text)}</pre>`;
    html_body =
      `${note}<hr><p><b>---------- Forwarded message ----------</b><br>` +
      `From: ${escapeHtml(orig.from)}<br>Date: ${escapeHtml(orig.date ?? "")}<br>` +
      `Subject: ${escapeHtml(orig.subject)}<br>To: ${escapeHtml(orig.to)}</p>${originalHtml}`;
  }
  return sendMail(cfg, {
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    subject: fwdPrefix(orig.subject || "(no subject)"),
    body,
    html_body,
    attachments: picked.map((a) => ({
      filename: a.filename,
      content_base64: bytesToB64(a.content),
      content_type: a.mimeType,
    })),
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export async function getProfile(cfg: MailConfig, account: { id: string; label: string; email: string }) {
  const folders = await listFolders(cfg);
  const inbox = folders.find((f) => f.role === "inbox" || f.name.toUpperCase() === "INBOX");
  return {
    account: account.id,
    label: account.label,
    email: account.email,
    display_name: cfg.send?.fromName,
    sends_from: cfg.send?.from,
    messages: inbox?.messages,
    unread: inbox?.unread,
    folders: folders.length,
  };
}

export function listSendAs(cfg: MailConfig, account: { email: string }) {
  const primary = cfg.send?.from || account.email;
  const aliases = [...new Set([primary, account.email].filter(Boolean))];
  return {
    send_as: aliases.map((email, i) => ({
      email,
      display_name: i === 0 ? cfg.send?.fromName : undefined,
      is_primary: i === 0,
      verification_status: "accepted",
    })),
  };
}
