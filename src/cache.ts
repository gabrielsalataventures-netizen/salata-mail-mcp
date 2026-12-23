/**
 * Optional mail cache: recent message summaries per folder, folder names, and
 * parsed messages. It holds mail content, so treat its storage as private. It
 * never holds passwords or sign-in tokens.
 *
 * Two layers: memory in the running Worker (free, lost when it restarts) and
 * Cloudflare KV. KV's daily write allowance is shared with OAuth sign-in, so
 * KV is only written when something changed.
 */

export interface CacheStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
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
  exists: number;
  /** When the mail server last confirmed this index. */
  cachedAt: number;
  /** The newest messages that pass the domain filter, newest first, with no gaps. */
  messages: CachedSummary[];
  /** True when no older message passes the filter. */
  complete: boolean;
  /** Unread messages that pass the filter; not exact when older unread mail wasn't examined. */
  unread?: { count: number; exact: boolean };
}

export interface CachedMessage<T = unknown> {
  uidvalidity: number;
  cachedAt: number;
  value: T;
}

export interface MailCache {
  get<T>(key: string): Promise<T | null>;
  /** `persist: false` updates memory only, for changes not worth a KV write. */
  put(key: string, value: unknown, ttlSec: number, persist?: boolean): Promise<void>;
  drop(key: string): Promise<void>;
}

/** A listing confirmed this recently is returned without contacting the mail server. */
export const FOLDER_FRESH_MS = 60_000;
/** Older indexes are kept this long as the starting point for a small update. */
export const FOLDER_TTL_SEC = 24 * 3600;
export const FOLDER_NAMES_TTL_SEC = 24 * 3600;
export const MESSAGE_TTL_SEC = 600;

type MemoryEntry = { value: string; exp: number };
const MEMORY_LIMIT = 200;
const workerMemory = new Map<string, MemoryEntry>();

export interface CacheOptions {
  prefix: string;
  memory?: Map<string, MemoryEntry>;
  /** Runs KV writes after the response, e.g. ctx.waitUntil. */
  defer?: (work: Promise<unknown>) => void;
}

/** Every operation is best-effort: a cache failure must never fail a mail read. */
export function createMailCache(store: CacheStore, { prefix, memory, defer }: CacheOptions): MailCache {
  const remember = (key: string, value: string, ttlSec: number) => {
    if (!memory) return;
    memory.delete(key);
    memory.set(key, { value, exp: Date.now() + ttlSec * 1000 });
    if (memory.size > MEMORY_LIMIT) memory.delete(memory.keys().next().value!);
  };
  const run = async (work: Promise<unknown>) => {
    const safe = work.catch(() => undefined);
    if (defer) defer(safe);
    else await safe;
  };
  return {
    async get<T>(key: string) {
      const k = prefix + key;
      try {
        const hit = memory?.get(k);
        if (hit && hit.exp > Date.now()) return JSON.parse(hit.value) as T;
        const raw = await store.get(k);
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        return null;
      }
    },
    async put(key, value, ttlSec, persist = true) {
      const text = JSON.stringify(value);
      remember(prefix + key, text, ttlSec);
      if (persist || !memory) await run(store.put(prefix + key, text, { expirationTtl: ttlSec }));
    },
    async drop(key) {
      memory?.delete(prefix + key);
      await run(store.delete(prefix + key));
    },
  };
}

export function resolveMailCache(
  env: { MAIL_CACHE?: CacheStore; OAUTH_KV?: CacheStore },
  defer?: CacheOptions["defer"],
): MailCache | undefined {
  const store = env.MAIL_CACHE ?? env.OAUTH_KV;
  return store && createMailCache(store, { prefix: "mail-cache:v4:", memory: workerMemory, defer });
}
