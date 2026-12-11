/**
 * Fixed-window rate limiter.
 * Uses Upstash Redis when UPSTASH_REDIS_REST_URL/TOKEN are set, so limits hold across instances.
 * Without Upstash (local dev) it falls back to per-process memory.
 */

type MemoryEntry = { count: number; resetAt: number };

const globalForRateLimit = globalThis as unknown as {
  studyHubRateLimitStore: Map<string, MemoryEntry> | undefined;
};

const memoryStore: Map<string, MemoryEntry> =
  globalForRateLimit.studyHubRateLimitStore ?? new Map<string, MemoryEntry>();
globalForRateLimit.studyHubRateLimitStore = memoryStore;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

async function upstashCommand(command: (string | number)[]): Promise<unknown> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return undefined;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Upstash ${command[0]} failed with ${res.status}`);
  const data = (await res.json()) as { result?: unknown };
  return data.result;
}

function memoryHit(key: string, windowSec: number): { count: number; ttlSec: number } {
  const now = Date.now();
  const existing = memoryStore.get(key);
  if (!existing || existing.resetAt <= now) {
    const entry = { count: 1, resetAt: now + windowSec * 1000 };
    memoryStore.set(key, entry);
    return { count: 1, ttlSec: windowSec };
  }
  existing.count += 1;
  return { count: existing.count, ttlSec: Math.ceil((existing.resetAt - now) / 1000) };
}

/**
 * Counts one hit for `key` and reports whether it is within `limit` hits per `windowSec`.
 */
export async function rateLimit(key: string, limit: number, windowSec: number): Promise<RateLimitResult> {
  const fullKey = `rl:${key}`;
  let count: number;
  let ttlSec = windowSec;

  try {
    const result = await upstashCommand(["INCR", fullKey]);
    if (result === undefined) {
      ({ count, ttlSec } = memoryHit(fullKey, windowSec));
    } else {
      count = Number(result);
      if (count === 1) {
        await upstashCommand(["EXPIRE", fullKey, windowSec]);
      } else {
        const ttl = Number(await upstashCommand(["TTL", fullKey]));
        if (ttl < 0) await upstashCommand(["EXPIRE", fullKey, windowSec]);
        else ttlSec = ttl;
      }
    }
  } catch (err) {
    console.warn("[RateLimit] Redis unavailable, using in-memory limiter:", (err as Error)?.message);
    ({ count, ttlSec } = memoryHit(fullKey, windowSec));
  }

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfterSec: count <= limit ? 0 : ttlSec,
  };
}

/** Clears the counter for `key` (e.g. after a new OTP is issued). */
export async function resetRateLimit(key: string): Promise<void> {
  const fullKey = `rl:${key}`;
  memoryStore.delete(fullKey);
  try {
    await upstashCommand(["DEL", fullKey]);
  } catch {
    // best effort
  }
}

/** Best-effort client IP from proxy headers. */
export function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

/** Standard 429 response. */
export function tooManyRequests(retryAfterSec: number, message = "Too many requests. Please try again later."): Response {
  return new Response(JSON.stringify({ error: message, retryAfterSec }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(Math.max(1, retryAfterSec)) },
  });
}
