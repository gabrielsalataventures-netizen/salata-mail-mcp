/**
 * Special-use folder detection for IMAP accounts.
 *
 * Prefers RFC 6154 LIST flags (\Sent, \Drafts, \Trash, \Junk, \Archive, \All),
 * then well-known names used by iCloud, Gmail, Fastmail, Yahoo and generic IMAP.
 */

export type FolderRole = "inbox" | "sent" | "drafts" | "trash" | "junk" | "archive" | "all";

export interface FolderInfo {
  name: string;
  flags: string[];
  role?: FolderRole;
  messages?: number;
  unread?: number;
}

const FLAG_ROLE: Record<string, FolderRole> = {
  "\\inbox": "inbox",
  "\\sent": "sent",
  "\\drafts": "drafts",
  "\\trash": "trash",
  "\\junk": "junk",
  "\\archive": "archive",
  "\\all": "all",
  "\\allmail": "all",
};

const FALLBACKS: Record<FolderRole, string[]> = {
  inbox: ["INBOX"],
  sent: ["Sent Messages", "[Gmail]/Sent Mail", "Sent", "Sent Items", "INBOX.Sent", "INBOX/Sent"],
  drafts: ["Drafts", "[Gmail]/Drafts", "INBOX.Drafts", "INBOX/Drafts"],
  trash: ["Deleted Messages", "[Gmail]/Trash", "Trash", "Deleted", "Deleted Items", "INBOX.Trash", "INBOX/Trash"],
  junk: ["Junk", "[Gmail]/Spam", "Spam", "Junk E-mail", "Junk Email", "INBOX.Junk", "INBOX/Junk", "Bulk Mail"],
  archive: ["Archive", "Archives", "[Gmail]/All Mail", "INBOX.Archive"],
  all: ["[Gmail]/All Mail", "All Mail", "All"],
};

export function roleFromFlags(flags: string[]): FolderRole | undefined {
  for (const f of flags) {
    const role = FLAG_ROLE[f.toLowerCase()];
    if (role) return role;
  }
  return undefined;
}

function namesEqual(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function detectRole(name: string, flags: string[], allNames: string[]): FolderRole | undefined {
  if (namesEqual(name, "INBOX")) return "inbox";
  const fromFlags = roleFromFlags(flags);
  if (fromFlags) return fromFlags;
  for (const role of Object.keys(FALLBACKS) as FolderRole[]) {
    if (role === "inbox") continue;
    for (const candidate of FALLBACKS[role]) {
      if (namesEqual(name, candidate) && allNames.some((n) => namesEqual(n, candidate))) return role;
    }
  }
  return undefined;
}

export function annotateFolders(folders: { name: string; flags: string[] }[]): FolderInfo[] {
  const names = folders.map((f) => f.name);
  return folders.map((f) => ({
    name: f.name,
    flags: f.flags,
    ...(detectRole(f.name, f.flags, names) ? { role: detectRole(f.name, f.flags, names) } : {}),
  }));
}

export function findRoleFolder(folders: FolderInfo[], role: FolderRole): string | undefined {
  const hit = folders.find((f) => f.role === role);
  if (hit) return hit.name;
  const names = folders.map((f) => f.name);
  for (const candidate of FALLBACKS[role]) {
    const found = names.find((n) => namesEqual(n, candidate));
    if (found) return found;
  }
  if (role === "archive") return findRoleFolder(folders, "all");
  return undefined;
}

const PROTECTED_ROLES = new Set<FolderRole>(["inbox", "sent", "drafts", "trash", "junk", "archive", "all"]);

export function isProtectedFolder(folder: FolderInfo): boolean {
  if (folder.name.toUpperCase() === "INBOX") return true;
  if (folder.role && PROTECTED_ROLES.has(folder.role)) return true;
  const n = folder.name.toLowerCase();
  return (
    n === "sent messages" ||
    n === "drafts" ||
    n === "deleted messages" ||
    n === "junk" ||
    n === "spam" ||
    n === "archive" ||
    n === "[gmail]/sent mail" ||
    n === "[gmail]/drafts" ||
    n === "[gmail]/trash" ||
    n === "[gmail]/spam" ||
    n === "[gmail]/all mail" ||
    n === "[gmail]/starred" ||
    n === "[gmail]/important"
  );
}

export function validateFolderName(name: string, field = "folder"): string {
  const s = name.trim();
  if (!s) throw new Error(`${field} can't be empty`);
  if (s.length > 200) throw new Error(`${field} is longer than 200 characters`);
  if (/[\r\n\u0000]/.test(s)) throw new Error(`${field} can't contain line breaks`);
  if (/[\x00-\x1f]/.test(s)) throw new Error(`${field} contains invalid characters`);
  return s;
}

export function validateUid(uid: number, field = "uid"): number {
  if (!Number.isInteger(uid) || uid < 1 || uid > 0xffffffff) throw new Error(`${field} must be a positive message id`);
  return uid;
}

export function uniqueUids(uid: number | undefined, uids: number[] | undefined, max: number): number[] {
  const raw = [...(uids ?? []), ...(uid !== undefined ? [uid] : [])];
  if (!raw.length) throw new Error("Pass uid or uids");
  const out: number[] = [];
  const seen = new Set<number>();
  for (const n of raw) {
    validateUid(n);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  if (out.length > max) throw new Error(`At most ${max} messages in one call`);
  return out;
}

export function structureHasAttachment(structure: string): boolean {
  return /"attachment"/i.test(structure) || /\("filename"/i.test(structure) || /\("name"\s+"/i.test(structure);
}
