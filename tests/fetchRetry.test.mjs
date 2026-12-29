import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithRetry, friendlyAiError, TimeoutError } from '../lib/fetchRetry.js';

const stub = (...statuses) => {
  const calls = [];
  return { calls, fetchImpl: async (url) => { calls.push(url); return { status: statuses[calls.length - 1] }; } };
};

test('retries once on 529, then returns', async () => {
  const s = stub(529, 200);
  const res = await fetchWithRetry('u', {}, { fetchImpl: s.fetchImpl, retryDelayMs: 0 });
  assert.equal(res.status, 200);
  assert.equal(s.calls.length, 2);
});

test('does not retry twice', async () => {
  const s = stub(429, 429, 200);
  const res = await fetchWithRetry('u', {}, { fetchImpl: s.fetchImpl, retryDelayMs: 0 });
  assert.equal(res.status, 429);
  assert.equal(s.calls.length, 2);
});

test('does not retry 400 or 401', async () => {
  for (const code of [400, 401]) {
    const s = stub(code);
    await fetchWithRetry('u', {}, { fetchImpl: s.fetchImpl, retryDelayMs: 0 });
    assert.equal(s.calls.length, 1);
  }
});

test('timeout becomes a TimeoutError', async () => {
  const fetchImpl = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  // Node unrefs AbortSignal.timeout's timer; hold the loop open meanwhile.
  const keepAlive = setTimeout(() => {}, 1000);
  await assert.rejects(fetchWithRetry('u', {}, { fetchImpl, timeoutMs: 10 }), TimeoutError);
  clearTimeout(keepAlive);
});

test('friendlyAiError maps the common statuses', () => {
  assert.match(friendlyAiError(401), /key was rejected/);
  assert.match(friendlyAiError(402), /credit/);
  assert.match(friendlyAiError(400, 'Your credit balance is too low'), /credit/);
  assert.match(friendlyAiError(429), /rate-limiting/);
  assert.match(friendlyAiError(503), /trouble/);
  assert.equal(friendlyAiError(400), null);
  const day = friendlyAiError(429, 'Quota exceeded for metric: generate_content_free_tier_requests [{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]');
  assert.match(day, /today's free Gemini allowance.*midnight Pacific.*billing/);
  assert.match(friendlyAiError(429, '[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"}]'), /free tier allows only a few requests a minute/);
});
