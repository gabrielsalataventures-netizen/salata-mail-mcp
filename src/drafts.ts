/**
 * Drafts live in the account's Drafts folder. IMAP has no draft ids, so the
 * draft uid is the id. Updating a draft appends a new message and deletes the old one.
 */
import PostalMime from "postal-mime";
import { composeMessage, parseAddress, splitMessageIds } from "./compose";
import { findRoleFolder, validateUid } from "./folders";
import { ImapClient } from "./imap";
import {
  MailConfig,
  addressesOf,
  bytesToB64,
  domainCriteria,
  htmlToText,
  loadSpecialFolders,
  parseAttachments,
  parseHeaderEmail,
  readOriginalHeaders,
  visibleToDomain,
  withMailbox,
  withWriteMailbox,
  type AttachmentInput,
} from "./mail";
import { SmtpClient, smtpUsernames } from "./smtp";

export interface DraftInput {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  html_body?: string;
  attachments?: AttachmentInput[];
  reply_to_uid?: number;
  reply_to_folder?: string;
  in_reply_to?: string;
}

async function resolveDraftsFolder(c: ImapClient, createIfMissing = false): Promise<string> {
  const existing = findRoleFolder(await loadSpecialFolders(c), "drafts");
  if (existing) return existing;
  if (!createIfMissing) throw new Error('No Drafts folder found. Create a folder named "Drafts" or use a provider that has one.');
  await c.createFolder("Drafts");
  return "Drafts";
}

function asList(v: string[] | undefined): string[] {
  return v ?? [];
}

async function threading(cfg: MailConfig, opts: DraftInput & { references?: string[] }) {
  let subject = opts.subject?.trim() ?? "";
  let inReplyTo = opts.in_reply_to?.trim() || undefined;
  let references: string[] = opts.references ?? [];
  if (opts.reply_to_uid !== undefined) {
    const orig = await readOriginalHeaders(cfg, opts.reply_to_uid, opts.reply_to_folder || "INBOX");
    if (!orig.messageId) throw new Error(`Message ${opts.reply_to_uid} has no Message-ID, so a reply can't be threaded`);
    inReplyTo = orig.messageId;
    references = [...splitMessageIds(orig.references), ...(orig.inReplyTo ? splitMessageIds(orig.inReplyTo) : [])];
    if (!subject) subject = /^\s*re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`;
  }
  return { subject, inReplyTo, references };
}

function requireSend(cfg: MailConfig) {
  if (!cfg.send) throw new Error("Sending isn't switched on for this connector (SEND_FROM isn't set)");
  return cfg.send;
}

async function buildDraftRaw(cfg: MailConfig, opts: DraftInput & { references?: string[] }, keep?: { messageId?: string }) {
  const send = requireSend(cfg);
  const from = parseAddress(send.fromName ? `${send.fromName} <${send.from}>` : send.from, "from");
  const to = asList(opts.to).map((a) => parseAddress(a, "to"));
  const cc = asList(opts.cc).map((a) => parseAddress(a, "cc"));
  const bcc = asList(opts.bcc).map((a) => parseAddress(a, "bcc"));
  const thread = await threading(cfg, opts);
  const attachments = parseAttachments(opts.attachments);
  return composeMessage({
    from,
    to,
    cc,
    bcc,
    subject: thread.subject,
    body: opts.body ?? "",
    htmlBody: opts.html_body,
    attachments,
    inReplyTo: thread.inReplyTo,
    references: thread.references,
    messageId: keep?.messageId,
    draft: true,
  });
}

async function appendDraft(c: ImapClient, folder: string, raw: string, messageId: string): Promise<number> {
  const bytes = new TextEncoder().encode(raw);
  let appended: number | null = null;
  try {
    appended = await c.append(folder, bytes, ["\\Draft", "\\Seen"]);
  } catch {
    appended = await c.append(folder, bytes, ["\\Seen"]);
  }
  if (appended) return appended;
  await c.examine(folder);
  const found = await c.search(["HEADER", "Message-ID", { str: messageId.replace(/^<|>$/g, "") }]);
  if (!found.length) throw new Error("The draft was saved but its id couldn't be read back");
  return found[found.length - 1];
}

export async function createDraft(cfg: MailConfig, opts: DraftInput & { references?: string[] }) {
  const { raw, messageId } = await buildDraftRaw(cfg, opts);
  return withWriteMailbox(cfg, async (c) => {
    const folder = await resolveDraftsFolder(c, true);
    const uid = await appendDraft(c, folder, raw, messageId);
    return { draft_id: String(uid), uid, folder, message_id: messageId };
  });
}

async function fetchDraft(c: ImapClient, cfg: MailConfig, uid: number, folder: string) {
  await c.examine(folder);
  const m = await c.fetchRaw(uid, 12 * 1024 * 1024);
  if (!m || !m.body) throw new Error(`No draft with id ${uid} in ${folder}`);
  const email = await PostalMime.parse(m.body);
  if (!visibleToDomain(addressesOf(email), cfg.domain)) {
    throw new Error(`Draft ${uid} isn't to or from ${cfg.domain}, so this connector won't show it`);
  }
  return { m, email, raw: m.body };
}

function addrStrings(list: { name?: string; address?: string }[] | undefined): string[] {
  return (list ?? []).map((a) => (a.name && a.address ? `${a.name} <${a.address}>` : a.address || "")).filter(Boolean);
}

function draftBody(email: Awaited<ReturnType<typeof PostalMime.parse>>): string {
  return email.text?.trim() || (email.html ? htmlToText(email.html) : "");
}

function attachmentInputs(email: Awaited<ReturnType<typeof PostalMime.parse>>): AttachmentInput[] {
  return (email.attachments ?? [])
    .filter((a) => a.disposition !== "inline" || a.filename)
    .map((a) => {
      const bytes =
        a.content instanceof ArrayBuffer
          ? new Uint8Array(a.content)
          : ArrayBuffer.isView(a.content)
            ? new Uint8Array(a.content.buffer, a.content.byteOffset, a.content.byteLength)
            : new TextEncoder().encode(String(a.content ?? ""));
      return { filename: a.filename ?? undefined, content_base64: bytesToB64(bytes), content_type: a.mimeType };
    });
}

function draftView(
  uid: number,
  folder: string,
  m: { flags: string[] },
  email: Awaited<ReturnType<typeof PostalMime.parse>>,
) {
  return {
    draft_id: String(uid),
    uid,
    folder,
    to: addrStrings(email.to as { name?: string; address?: string }[]),
    cc: addrStrings(email.cc as { name?: string; address?: string }[]),
    bcc: addrStrings(email.bcc as { name?: string; address?: string }[]),
    subject: email.subject ?? "",
    body: draftBody(email),
    html_body: email.html || undefined,
    message_id: email.messageId,
    in_reply_to: email.inReplyTo,
    references: splitMessageIds(email.references),
    attachments: (email.attachments ?? [])
      .filter((a) => a.disposition !== "inline" || a.filename)
      .map((a, index) => ({ index, name: a.filename ?? "(unnamed)", type: a.mimeType })),
    unread: !m.flags.some((f) => f.toLowerCase() === "\\seen"),
  };
}

async function readDraftFull(cfg: MailConfig, draftId: string | number) {
  const uid = validateUid(Number(draftId), "draft_id");
  return withMailbox(cfg, async (c) => {
    const folder = await resolveDraftsFolder(c);
    const { m, email } = await fetchDraft(c, cfg, uid, folder);
    return draftView(uid, folder, m, email);
  });
}

export async function getDraft(cfg: MailConfig, draftId: string | number, opts: { maxChars?: number } = {}) {
  const draft = await readDraftFull(cfg, draftId);
  const max = Math.min(Math.max(opts.maxChars ?? 50000, 1), 200000);
  const truncated = draft.body.length > max;
  return {
    ...draft,
    body: truncated ? draft.body.slice(0, max) : draft.body,
    ...(truncated ? { body_truncated: true } : {}),
  };
}

export async function listDrafts(cfg: MailConfig, opts: { maxResults?: number; pageToken?: string; query?: string } = {}) {
  const limit = Math.min(Math.max(opts.maxResults ?? 10, 1), 25);
  const offset = opts.pageToken ? Number(opts.pageToken) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw new Error("page_token must be a next_page_token from a previous list_drafts call");
  return withMailbox(cfg, async (c) => {
    const folder = await resolveDraftsFolder(c);
    await c.examine(folder);
    const criteria = [
      ...(opts.query?.trim() ? (["TEXT", { str: opts.query.trim() }] as const) : (["ALL"] as const)),
      ...domainCriteria(cfg.domain),
    ];
    const uids = (await c.search([...criteria])).slice().reverse();
    const slice = uids.slice(offset, offset + limit);
    const fetched = await c.fetchHeaders(slice);
    const byUid = new Map(fetched.map((f) => [f.uid, f]));
    const drafts = [];
    for (const uid of slice) {
      const f = byUid.get(uid);
      if (!f?.body) continue;
      const email = await parseHeaderEmail(f.body);
      if (!visibleToDomain(addressesOf(email), cfg.domain)) continue;
      drafts.push({
        draft_id: String(uid),
        uid,
        folder,
        to: email.to ? (Array.isArray(email.to) ? email.to : [email.to]).map((a: { address?: string }) => a.address).filter(Boolean).join(", ") : "",
        subject: email.subject ?? "",
        date: email.date ? new Date(email.date).toISOString() : f.internalDate ?? null,
      });
    }
    const next = offset + slice.length;
    return {
      folder,
      drafts,
      returned: drafts.length,
      ...(next < uids.length ? { next_page_token: String(next) } : {}),
    };
  });
}

export async function updateDraft(cfg: MailConfig, draftId: string | number, patch: DraftInput) {
  const uid = validateUid(Number(draftId), "draft_id");
  return withWriteMailbox(cfg, async (c) => {
    const folder = await resolveDraftsFolder(c);
    await c.select(folder);
    const { email, m } = await fetchDraft(c, cfg, uid, folder);
    const current = draftView(uid, folder, m, email);
    const merged: DraftInput & { references?: string[] } = {
      to: patch.to ?? current.to,
      cc: patch.cc ?? current.cc,
      bcc: patch.bcc ?? current.bcc,
      subject: patch.subject ?? current.subject,
      body: patch.body ?? current.body,
      html_body: patch.html_body ?? current.html_body,
      reply_to_uid: patch.reply_to_uid,
      reply_to_folder: patch.reply_to_folder,
      in_reply_to: patch.in_reply_to ?? current.in_reply_to,
      references: patch.reply_to_uid !== undefined || patch.in_reply_to ? undefined : current.references,
      attachments: patch.attachments ?? attachmentInputs(email),
    };
    if (patch.cc && patch.cc.length === 1 && patch.cc[0] === "") merged.cc = [];
    if (patch.bcc && patch.bcc.length === 1 && patch.bcc[0] === "") merged.bcc = [];
    const built = await buildDraftRaw(cfg, merged);
    const newUid = await appendDraft(c, folder, built.raw, built.messageId);
    await c.select(folder);
    await c.uidStore([uid], "+FLAGS", ["\\Deleted"]);
    await c.expungeUids([uid]);
    return { draft_id: String(newUid), uid: newUid, folder, message_id: built.messageId, replaced_uid: uid };
  });
}

export async function deleteDraft(cfg: MailConfig, draftId: string | number) {
  const uid = validateUid(Number(draftId), "draft_id");
  return withWriteMailbox(cfg, async (c) => {
    const folder = await resolveDraftsFolder(c);
    await c.select(folder);
    const fetched = await c.fetchHeaders([uid]);
    const m = fetched.find((f) => f.uid === uid);
    if (!m?.body) throw new Error(`No draft with id ${uid} in ${folder}`);
    const email = await parseHeaderEmail(m.body);
    if (!visibleToDomain(addressesOf(email), cfg.domain)) {
      throw new Error(`Draft ${uid} isn't to or from ${cfg.domain}, so this connector won't change it`);
    }
    await c.uidStore([uid], "+FLAGS", ["\\Deleted"]);
    await c.expungeUids([uid]);
    return { deleted: true, draft_id: String(uid), uid, folder };
  });
}

export async function sendDraft(cfg: MailConfig, draftId: string | number) {
  const send = requireSend(cfg);
  const uid = validateUid(Number(draftId), "draft_id");
  const loaded = await withWriteMailbox(cfg, async (c) => {
    const folder = await resolveDraftsFolder(c);
    const { email, m } = await fetchDraft(c, cfg, uid, folder);
    return { folder, email, draft: draftView(uid, folder, m, email), attachments: attachmentInputs(email) };
  });
  const draft = loaded.draft;
  if (!draft.to.length) throw new Error("This draft has no recipients in to");
  const attachments = loaded.attachments.length ? loaded.attachments : undefined;
  const rebuilt = await buildDraftRaw(
    cfg,
    {
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject,
      body: draft.body,
      html_body: draft.html_body,
      in_reply_to: draft.in_reply_to,
      references: draft.references,
      attachments,
    },
    { messageId: draft.message_id },
  );
  const from = parseAddress(send.fromName ? `${send.fromName} <${send.from}>` : send.from, "from");
  const recipients = [...draft.to, ...draft.cc, ...draft.bcc].map((a) => parseAddress(a).address.toLowerCase());
  const client = new SmtpClient({
    connector: send.smtpConnector,
    usernames: send.icloudUsernameFallback !== false ? smtpUsernames(cfg.username, send.smtpUsername) : [send.smtpUsername?.trim() || cfg.username],
    password: cfg.password,
    heloName: send.heloName?.trim() || "[127.0.0.1]",
    allowPlaintext: send.allowPlaintext,
    implicitTls: send.implicitTls,
  });
  let result: Awaited<ReturnType<SmtpClient["sendMessage"]>>;
  try {
    await client.connect();
    await client.login();
    result = await client.sendMessage(from.address, [...new Set(recipients)], rebuilt.raw);
  } finally {
    await client.quit();
  }
  const sentFolder = send.sentFolder?.trim();
  await withWriteMailbox(cfg, async (c) => {
    if (sentFolder) {
      try {
        const copy = composeMessage({
          from,
          to: draft.to.map((a) => parseAddress(a, "to")),
          cc: draft.cc.map((a) => parseAddress(a, "cc")),
          bcc: draft.bcc.map((a) => parseAddress(a, "bcc")),
          subject: draft.subject,
          body: draft.body,
          htmlBody: draft.html_body,
          attachments: attachments ? parseAttachments(attachments) : undefined,
          inReplyTo: draft.in_reply_to,
          references: draft.references,
          messageId: rebuilt.messageId,
          bccHeader: true,
          draft: true,
        });
        await c.append(sentFolder, new TextEncoder().encode(copy.raw), ["\\Seen"]);
      } catch {
        /* best-effort Sent copy */
      }
    }
    await c.select(loaded.folder);
    await c.uidStore([uid], "+FLAGS", ["\\Deleted"]);
    await c.expungeUids([uid]);
  });
  return {
    sent: true,
    draft_id: String(uid),
    message_id: rebuilt.messageId,
    accepted: result.accepted,
    ...(result.rejected.length ? { rejected: result.rejected } : {}),
  };
}
