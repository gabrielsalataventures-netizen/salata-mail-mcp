/**
 * Flag, move, archive, trash and spam operations over IMAP.
 * UIDs are folder-specific, so every call names the folder the ids came from.
 */
import { findRoleFolder, isProtectedFolder, uniqueUids, validateFolderName } from "./folders";
import { MAX_ORGANIZE, MailConfig, assertUidsVisible, listFolders, loadSpecialFolders, withWriteMailbox } from "./mail";
import { getThreadIndex } from "./threads";

export interface OrganizeTarget {
  uid?: number;
  uids?: number[];
  folder?: string;
}

async function apply(
  cfg: MailConfig,
  target: OrganizeTarget,
  fn: (uids: number[], folder: string, c: Parameters<Parameters<typeof withWriteMailbox>[1]>[0]) => Promise<void>,
) {
  const folder = validateFolderName(target.folder || "INBOX");
  const uids = uniqueUids(target.uid, target.uids, MAX_ORGANIZE);
  await withWriteMailbox(cfg, async (c) => {
    await c.select(folder);
    await assertUidsVisible(cfg, c, uids, folder);
    await fn(uids, folder, c);
  });
  return { folder, uids, changed: uids.length };
}

export async function markRead(cfg: MailConfig, target: OrganizeTarget) {
  return apply(cfg, target, (uids, _f, c) => c.uidStore(uids, "+FLAGS", ["\\Seen"]));
}

export async function markUnread(cfg: MailConfig, target: OrganizeTarget) {
  return apply(cfg, target, (uids, _f, c) => c.uidStore(uids, "-FLAGS", ["\\Seen"]));
}

export async function starMessage(cfg: MailConfig, target: OrganizeTarget) {
  return apply(cfg, target, (uids, _f, c) => c.uidStore(uids, "+FLAGS", ["\\Flagged"]));
}

export async function unstarMessage(cfg: MailConfig, target: OrganizeTarget) {
  return apply(cfg, target, (uids, _f, c) => c.uidStore(uids, "-FLAGS", ["\\Flagged"]));
}

async function moveTo(cfg: MailConfig, target: OrganizeTarget, dest: string) {
  const destination = validateFolderName(dest, "destination");
  const result = await apply(cfg, target, async (uids, folder, c) => {
    if (folder.toLowerCase() === destination.toLowerCase()) return;
    await c.uidMove(uids, destination);
  });
  return { ...result, destination };
}

export async function moveMessages(cfg: MailConfig, target: OrganizeTarget & { destination: string }) {
  return moveTo(cfg, target, target.destination);
}

async function roleMove(cfg: MailConfig, target: OrganizeTarget, role: "archive" | "trash" | "junk", fallback: string) {
  const folder = validateFolderName(target.folder || "INBOX");
  const uids = uniqueUids(target.uid, target.uids, MAX_ORGANIZE);
  const dest = await withWriteMailbox(cfg, async (c) => {
    const found = findRoleFolder(await loadSpecialFolders(c), role);
    const destination = found ?? fallback;
    if (!found) await c.createFolder(destination);
    if (folder.toLowerCase() === destination.toLowerCase()) return destination;
    await c.select(folder);
    await assertUidsVisible(cfg, c, uids, folder);
    await c.uidMove(uids, destination);
    return destination;
  });
  return { folder, uids, changed: uids.length, destination: dest };
}

export async function archiveMessages(cfg: MailConfig, target: OrganizeTarget) {
  return roleMove(cfg, target, "archive", "Archive");
}

export async function trashMessages(cfg: MailConfig, target: OrganizeTarget) {
  return roleMove(cfg, target, "trash", "Trash");
}

export async function markSpam(cfg: MailConfig, target: OrganizeTarget) {
  return roleMove(cfg, target, "junk", "Junk");
}

async function restoreFrom(cfg: MailConfig, target: OrganizeTarget, role: "trash" | "junk", destFolder?: string) {
  const destination = validateFolderName(destFolder || "INBOX", "destination");
  return withWriteMailbox(cfg, async (c) => {
    const folders = await loadSpecialFolders(c);
    const source = validateFolderName(target.folder || findRoleFolder(folders, role) || (role === "trash" ? "Trash" : "Junk"));
    const uids = uniqueUids(target.uid, target.uids, MAX_ORGANIZE);
    if (source.toLowerCase() !== destination.toLowerCase()) {
      await c.select(source);
      await assertUidsVisible(cfg, c, uids, source);
      await c.uidMove(uids, destination);
    }
    return { folder: source, uids, changed: uids.length, destination };
  });
}

export async function untrashMessages(cfg: MailConfig, target: OrganizeTarget & { destination?: string }) {
  return restoreFrom(cfg, target, "trash", target.destination);
}

export async function unmarkSpam(cfg: MailConfig, target: OrganizeTarget & { destination?: string }) {
  return restoreFrom(cfg, target, "junk", target.destination);
}

const SYSTEM_LABELS: Record<string, { add?: "seen" | "unseen" | "flag" | "unflag" | "inbox" | "trash" | "spam" | "archive" }> = {
  UNREAD: { add: "unseen" },
  SEEN: { add: "seen" },
  STARRED: { add: "flag" },
  FLAGGED: { add: "flag" },
  INBOX: { add: "inbox" },
  TRASH: { add: "trash" },
  SPAM: { add: "spam" },
  JUNK: { add: "spam" },
};

export async function updateLabels(
  cfg: MailConfig,
  target: OrganizeTarget & { add_label_ids?: string[]; remove_label_ids?: string[] },
) {
  const add = (target.add_label_ids ?? []).map((s) => s.trim()).filter(Boolean);
  const remove = (target.remove_label_ids ?? []).map((s) => s.trim()).filter(Boolean);
  if (!add.length && !remove.length) throw new Error("Pass add_label_ids and/or remove_label_ids");
  for (const id of [...add, ...remove]) {
    if (/[\r\n\u0000]/.test(id) || id.length > 200) throw new Error("A label id isn't valid");
  }
  if (add.some((id) => id.toUpperCase() === "TRASH" || id.toUpperCase() === "SPAM")) {
    throw new Error("Use trash_messages or mark_spam to move mail to Trash or Junk");
  }

  const folder = validateFolderName(target.folder || "INBOX");
  const uids = uniqueUids(target.uid, target.uids, MAX_ORGANIZE);

  await withWriteMailbox(cfg, async (c) => {
    await c.select(folder);
    await assertUidsVisible(cfg, c, uids, folder);
    const gmail = c.capabilities.has("X-GM-EXT-1");
    if (remove.some((id) => id.toUpperCase() === "UNREAD") || add.some((id) => id.toUpperCase() === "SEEN")) {
      await c.uidStore(uids, "+FLAGS", ["\\Seen"]);
    }
    if (add.some((id) => id.toUpperCase() === "UNREAD") || remove.some((id) => id.toUpperCase() === "SEEN")) {
      await c.uidStore(uids, "-FLAGS", ["\\Seen"]);
    }
    if (add.some((id) => ["STARRED", "FLAGGED"].includes(id.toUpperCase()))) {
      await c.uidStore(uids, "+FLAGS", ["\\Flagged"]);
    }
    if (remove.some((id) => ["STARRED", "FLAGGED"].includes(id.toUpperCase()))) {
      await c.uidStore(uids, "-FLAGS", ["\\Flagged"]);
    }
    const userAdd = add.filter((id) => !SYSTEM_LABELS[id.toUpperCase()] && !["DRAFT", "SENT", "IMPORTANT"].includes(id.toUpperCase()));
    const userRemove = remove.filter((id) => !SYSTEM_LABELS[id.toUpperCase()] && !["DRAFT", "SENT", "IMPORTANT"].includes(id.toUpperCase()));
    if (gmail && (userAdd.length || userRemove.length || remove.some((id) => id.toUpperCase() === "INBOX") || add.some((id) => id.toUpperCase() === "INBOX"))) {
      if (userAdd.length) await c.uidStore(uids, "+X-GM-LABELS", userAdd.map(quoteLabel));
      if (userRemove.length) await c.uidStore(uids, "-X-GM-LABELS", userRemove.map(quoteLabel));
      if (remove.some((id) => id.toUpperCase() === "INBOX")) await c.uidStore(uids, "-X-GM-LABELS", ["\\\\Inbox"]);
      if (add.some((id) => id.toUpperCase() === "INBOX")) await c.uidStore(uids, "+X-GM-LABELS", ["\\\\Inbox"]);
    } else {
      if (userAdd.length) await c.uidStore(uids, "+FLAGS", userAdd.map(keyword));
      if (userRemove.length) await c.uidStore(uids, "-FLAGS", userRemove.map(keyword));
      if (remove.some((id) => id.toUpperCase() === "INBOX") && folder.toUpperCase() === "INBOX") {
        const archive = findRoleFolder(await loadSpecialFolders(c), "archive") ?? "Archive";
        await c.uidMove(uids, archive);
      }
      if (add.some((id) => id.toUpperCase() === "INBOX") && folder.toUpperCase() !== "INBOX") {
        await c.uidMove(uids, "INBOX");
      }
    }
  });

  return { folder, uids, added: add, removed: remove, changed: uids.length };
}

function keyword(label: string): string {
  const k = label.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!k) throw new Error(`Label "${label}" can't be stored as an IMAP keyword`);
  return k;
}

function quoteLabel(label: string): string {
  if (/[\r\n\u0000"\\]/.test(label)) throw new Error("A label id isn't valid");
  return `"${label}"`;
}

export async function createFolder(cfg: MailConfig, name: string) {
  const folder = validateFolderName(name, "name");
  await withWriteMailbox(cfg, (c) => c.createFolder(folder));
  return { created: true, folder };
}

export async function renameFolder(cfg: MailConfig, name: string, newName: string) {
  const from = validateFolderName(name, "name");
  const to = validateFolderName(newName, "new_name");
  await withWriteMailbox(cfg, async (c) => {
    const folders = await loadSpecialFolders(c);
    const info = folders.find((f) => f.name.toLowerCase() === from.toLowerCase()) ?? { name: from, flags: [] };
    if (isProtectedFolder(info)) throw new Error(`"${from}" is a system folder and can't be renamed`);
    await c.renameFolder(from, to);
  });
  return { renamed: true, from, to };
}

export async function deleteFolder(cfg: MailConfig, name: string) {
  const folder = validateFolderName(name, "name");
  await withWriteMailbox(cfg, async (c) => {
    const folders = await loadSpecialFolders(c);
    const info = folders.find((f) => f.name.toLowerCase() === folder.toLowerCase()) ?? { name: folder, flags: [] };
    if (isProtectedFolder(info)) throw new Error(`"${folder}" is a system folder and can't be deleted`);
    await c.deleteFolder(folder);
  });
  return { deleted: true, folder };
}

async function applyToThread(
  cfg: MailConfig,
  opts: { thread_id?: string; uid?: number; folder?: string },
  move: (cfg: MailConfig, target: OrganizeTarget) => Promise<unknown>,
) {
  const thread = await getThreadIndex(cfg, opts);
  const byFolder = new Map<string, number[]>();
  for (const msg of thread.messages) {
    const list = byFolder.get(msg.folder) ?? [];
    list.push(msg.uid);
    byFolder.set(msg.folder, list);
  }
  const results = [];
  for (const [folder, uids] of byFolder) {
    results.push(await move(cfg, { folder, uids }));
  }
  return { thread_id: thread.thread_id, message_count: thread.messages.length, results };
}

export async function trashThread(cfg: MailConfig, opts: { thread_id?: string; uid?: number; folder?: string }) {
  return applyToThread(cfg, opts, trashMessages);
}

export async function markThreadSpam(cfg: MailConfig, opts: { thread_id?: string; uid?: number; folder?: string }) {
  return applyToThread(cfg, opts, markSpam);
}

export async function listLabels(cfg: MailConfig) {
  const folders = await listFolders(cfg);
  const system = [
    { id: "INBOX", name: "INBOX", type: "system" },
    { id: "UNREAD", name: "UNREAD", type: "system" },
    { id: "STARRED", name: "STARRED", type: "system" },
    { id: "SENT", name: "SENT", type: "system" },
    { id: "DRAFT", name: "DRAFT", type: "system" },
    { id: "TRASH", name: "TRASH", type: "system" },
    { id: "SPAM", name: "SPAM", type: "system" },
  ];
  const user = folders
    .filter((f) => !isProtectedFolder(f))
    .map((f) => ({ id: f.name, name: f.name, type: "user" as const, messages: f.messages, unread: f.unread }));
  return { labels: [...system, ...user] };
}
