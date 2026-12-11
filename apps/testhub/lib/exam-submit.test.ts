// Run: node --experimental-strip-types --test apps/testhub/lib/exam-submit.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submitExam } from './exam-submit.ts';

const noSleep = async () => {};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('returns ok with the server body on success', async () => {
  const res = await submitExam({ a: 1 }, { fetchImpl: async () => json(200, { success: true, attemptId: 'x' }), sleep: noSleep });
  assert.equal(res.ok, true);
  assert.equal(res.data.attemptId, 'x');
});

test('retries network errors and 5xx, then succeeds', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) throw new TypeError('Failed to fetch');
    if (calls === 2) return json(503, { error: 'db down', retryable: true });
    return json(200, { success: true });
  };
  const res = await submitExam({}, { fetchImpl, sleep: noSleep });
  assert.equal(res.ok, true);
  assert.equal(calls, 3);
});

test('gives up after the attempt limit with the server message', async () => {
  let calls = 0;
  const res = await submitExam({}, {
    attempts: 3,
    fetchImpl: async () => { calls++; return json(503, { error: 'Could not save your submission.' }); },
    sleep: noSleep,
  });
  assert.equal(res.ok, false);
  assert.equal(calls, 3);
  assert.equal(res.error, 'Could not save your submission.');
  assert.equal(res.retryable, true);
});

test('does not retry client errors like 401 or 400', async () => {
  let calls = 0;
  const res = await submitExam({}, {
    fetchImpl: async () => { calls++; return json(401, { error: 'Please sign in to submit your exam.' }); },
    sleep: noSleep,
  });
  assert.equal(calls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
  assert.equal(res.retryable, false);
});

test('a 200 whose body says success:false is not treated as saved', async () => {
  const res = await submitExam({}, { fetchImpl: async () => json(200, { success: false, error: 'nope' }), sleep: noSleep });
  assert.equal(res.ok, false);
});
