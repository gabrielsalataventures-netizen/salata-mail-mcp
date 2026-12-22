/**
 * Optional mail cache. Folder header indexes and parsed message bodies are
 * stored; credentials, passwords and OAuth tokens never are.
 *
 * Cloudflare KV is used when a MAIL_CACHE binding exists. If it doesn't, the
 * existing OAUTH_KV namespace is reused with a dedicated `mail-cache:v4:`
 * prefix. If neither binding is present the Worker still runs, just without
 * caching.
 */

export interface CacheStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface CachedSummary {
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

export interface FolderIndex {
  uidvalidity: number;
  uidnext: number;
  lastUid: number;
  exists: number;
  cachedAt: number;
  /** Domain-filtered summaries, newest UID first. */
  messages: CachedSummary[];
  /** True when every message in the folder has been summarised. */
  complete: boolean;
}

export interface MailCache {
  getFolder(account: string, folder: string, uidvalidity: number): Promise<FolderIndex | null>;
  putFolder(account: string, folder: string, index: FolderIndex): Promise<void>;
  getFolderMeta(account: string, folder: string): Promise<{ uidvalidity: number; uidnext: number } | null>;
  putFolderMeta(account: string, folder: string, uidvalidity: number, uidnext: number): Promise<void>;
  getMessage(account: string, folder: string, uidvalidity: number, uid: number, variant: string): Promise<unknown | null>;
  putMessage(account: string, folder: string, uidvalidity: number, uid: number, variant: string, value: unknown): Promise<void>;
}

/** Cloudflare KV requires expirationTtl of at least 60 seconds. */
export const FOLDER_TTL_SEC = 60;
export const MESSAGE_TTL_SEC = 300;
export const META_TTL_SEC = 300;

const SECRET_KEY = /pass(word)?|secret|token|credential|authorization/i;

function assertNoSecrets(value: unknown, path = "cache") {
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(k)) throw new Error(`Refusing to cache secret field ${path}.${k}`);
    assertNoSecrets(v, `${path}.${k}`);
  }
}

function folderKey(prefix: string, account: string, folder: string, uidvalidity: number) {
  return `${prefix}idx:${account}:${folder}:${uidvalidity}`;
}
function metaKey(prefix: string, account: string, folder: string) {
  return `${prefix}meta:${account}:${folder}`;
}
function messageKey(prefix: string, account: string, folder: string, uidvalidity: number, uid: number, variant: string) {
  return `${prefix}msg:${account}:${folder}:${uidvalidity}:${uid}:${variant}`;
}

async function readJson<T>(store: CacheStore, key: string): Promise<T | null> {
  try {
    const raw = await store.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeJson(store: CacheStore, key: string, value: unknown, ttl: number) {
  assertNoSecrets(value);
  try {
    await store.put(key, JSON.stringify(value), { expirationTtl: ttl });
  } catch {
    /* Cache writes are best-effort: a KV failure must never fail a mail read. */
  }
}

export function createKvMailCache(store: CacheStore, prefix = "mail-cache:v4:"): MailCache {
  return {
    async getFolder(account, folder, uidvalidity) {
      return readJson<FolderIndex>(store, folderKey(prefix, account, folder, uidvalidity));
    },
    async putFolder(account, folder, index) {
      await writeJson(store, folderKey(prefix, account, folder, index.uidvalidity), index, FOLDER_TTL_SEC);
      await writeJson(
        store,
        metaKey(prefix, account, folder),
        { uidvalidity: index.uidvalidity, uidnext: index.uidnext },
        META_TTL_SEC,
      );
    },
    async getFolderMeta(account, folder) {
      return readJson<{ uidvalidity: number; uidnext: number }>(store, metaKey(prefix, account, folder));
    },
    async putFolderMeta(account, folder, uidvalidity, uidnext) {
      await writeJson(store, metaKey(prefix, account, folder), { uidvalidity, uidnext }, META_TTL_SEC);
    },
    async getMessage(account, folder, uidvalidity, uid, variant) {
      return readJson(store, messageKey(prefix, account, folder, uidvalidity, uid, variant));
    },
    async putMessage(account, folder, uidvalidity, uid, variant, value) {
      await writeJson(store, messageKey(prefix, account, folder, uidvalidity, uid, variant), value, MESSAGE_TTL_SEC);
    },
  };
}

/** In-memory cache for tests. Honours the same TTL rules without Cloudflare. */
export function createMemoryMailCache(now: () => number = () => Date.now()): MailCache & { store: Map<string, { value: string; exp: number }> } {
  const store = new Map<string, { value: string; exp: number }>();
  const kv: CacheStore = {
    async get(key) {
      const hit = store.get(key);
      if (!hit) return null;
      if (hit.exp && hit.exp <= now()) {
        store.delete(key);
        return null;
      }
      return hit.value;
    },
    async put(key, value, options) {
      const ttl = options?.expirationTtl ?? 0;
      store.set(key, { value, exp: ttl ? now() + ttl * 1000 : 0 });
    },
  };
  return Object.assign(createKvMailCache(kv, "mem:"), { store });
}

export function resolveMailCache(env: { MAIL_CACHE?: CacheStore; OAUTH_KV?: CacheStore }): MailCache | undefined {
  if (env.MAIL_CACHE) return createKvMailCache(env.MAIL_CACHE, "v4:");
  if (env.OAUTH_KV) return createKvMailCache(env.OAUTH_KV, "mail-cache:v4:");
  return undefined;
}

export const noopMailCache: MailCache = {
  async getFolder() {
    return null;
  },
  async putFolder() {},
  async getFolderMeta() {
    return null;
  },
  async putFolderMeta() {},
  async getMessage() {
    return null;
  },
  async putMessage() {},
};
