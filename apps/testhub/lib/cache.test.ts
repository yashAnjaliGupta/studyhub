import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cachedJson,
  invalidateSummaries,
  PAPERS_SUMMARY_KEY,
  QBANK_SUMMARY_KEY,
} from './cache.ts';
import { redis } from './redis.ts';

function makeFakeStore(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    map,
    async get(k: string) {
      return map.get(k) ?? null;
    },
    async set(k: string, v: string) {
      map.set(k, v);
      return 'OK';
    },
    async del(...keys: string[]) {
      let count = 0;
      for (const k of keys) {
        if (map.delete(k)) count++;
      }
      return count;
    },
  };
}

describe('cachedJson', () => {
  it('returns miss on first load and hit on second load', async () => {
    const store = makeFakeStore();
    let loads = 0;
    const load = async () => {
      loads++;
      return { count: 42 };
    };

    const first = await cachedJson('test:k1', 600, load, store);
    assert.deepEqual(first, { value: { count: 42 }, cache: 'miss' });
    assert.equal(loads, 1);

    const second = await cachedJson('test:k1', 600, load, store);
    assert.deepEqual(second, { value: { count: 42 }, cache: 'hit' });
    assert.equal(loads, 1);
  });

  it('returns bypass when store.get throws', async () => {
    const badStore = {
      async get() {
        throw new Error('redis down');
      },
      async set() {
        return 'OK';
      },
    };
    const res = await cachedJson('test:k2', 600, async () => ({ ok: true }), badStore);
    assert.deepEqual(res, { value: { ok: true }, cache: 'bypass' });
  });

  it('reloads when cached value is corrupt JSON', async () => {
    const store = makeFakeStore({ 'test:k3': '{not-json' });
    let loads = 0;
    const res = await cachedJson(
      'test:k3',
      600,
      async () => {
        loads++;
        return { fresh: true };
      },
      store
    );
    assert.equal(loads, 1);
    assert.deepEqual(res.value, { fresh: true });
    assert.equal(res.cache, 'miss');
    assert.equal(store.map.get('test:k3'), JSON.stringify({ fresh: true }));
  });
});

describe('invalidateSummaries', () => {
  it('deletes both summary keys and swallows store errors', async () => {
    const store = makeFakeStore({
      [PAPERS_SUMMARY_KEY]: '1',
      [QBANK_SUMMARY_KEY]: '2',
      'other:key': '3',
    });
    await invalidateSummaries(store);
    assert.equal(store.map.has(PAPERS_SUMMARY_KEY), false);
    assert.equal(store.map.has(QBANK_SUMMARY_KEY), false);
    assert.equal(store.map.get('other:key'), '3');

    const throwingStore = {
      async del() {
        throw new Error('boom');
      },
    };
    await assert.doesNotReject(() => invalidateSummaries(throwingStore));
  });
});

describe('redis Upstash POST body', () => {
  it('sends SET and DEL as JSON command arrays in POST body without values in URL', async () => {
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const prevFetch = globalThis.fetch;

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'secret-token';
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ result: 2 }), { status: 200 });
    }) as typeof fetch;

    try {
      await redis.set('my:key', '{"big":"payload"}', 'EX', 600);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://upstash.example.test');
      assert.equal(calls[0].init?.method, 'POST');
      assert.deepEqual(
        JSON.parse(String(calls[0].init?.body)),
        ['SET', 'my:key', '{"big":"payload"}', 'EX', 600]
      );

      await redis.del(PAPERS_SUMMARY_KEY, QBANK_SUMMARY_KEY);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].url, 'https://upstash.example.test');
      assert.equal(calls[1].init?.method, 'POST');
      assert.deepEqual(
        JSON.parse(String(calls[1].init?.body)),
        ['DEL', PAPERS_SUMMARY_KEY, QBANK_SUMMARY_KEY]
      );
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }
  });
});
