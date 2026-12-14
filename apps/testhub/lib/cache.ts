import { redis } from './redis.ts';

export const PAPERS_SUMMARY_KEY = 'testhub:papers:summary:v1';
export const QBANK_SUMMARY_KEY = 'testhub:qbank:summary:v1';
export const SUMMARY_TTL_SECONDS = 600;

export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
}

export interface DeleteStore {
  del(...keys: string[]): Promise<unknown>;
}

export async function cachedJson<T>(
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>,
  store: CacheStore = redis
): Promise<{ value: T; cache: 'hit' | 'miss' | 'bypass' }> {
  let storeFailed = false;
  try {
    const raw = await store.get(key);
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as T;
        return { value: parsed, cache: 'hit' };
      } catch {
        // Corrupt cached payload — fall through to reload and overwrite.
      }
    }
  } catch {
    storeFailed = true;
  }

  const value = await load();

  if (storeFailed) {
    return { value, cache: 'bypass' };
  }

  try {
    await store.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    return { value, cache: 'miss' };
  } catch {
    return { value, cache: 'bypass' };
  }
}

export async function invalidateSummaries(store: DeleteStore = redis): Promise<void> {
  try {
    await store.del(PAPERS_SUMMARY_KEY, QBANK_SUMMARY_KEY);
  } catch {
    // Cache invalidation must never break callers.
  }
}
