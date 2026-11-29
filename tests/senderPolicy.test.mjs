import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { allowedFromSender, CONTENT_SCRIPT_MESSAGES } from '../lib/senderPolicy.js';

const page = { url: 'https://boards.greenhouse.io/acme/jobs/1', tab: { id: 1 } };

test('content scripts are limited to the allow-list', () => {
  assert.equal(allowedFromSender('draft-application-answer', page), true);
  assert.equal(allowedFromSender('list-jobs', page), false);
  assert.equal(allowedFromSender('ask-llm', page), false);
  assert.equal(allowedFromSender('import-all', page), false);
});

test('extension pages and the side panel are not limited', () => {
  assert.equal(allowedFromSender('list-jobs', { url: 'chrome-extension://abc/archive/archive.html' }), true);
  assert.equal(allowedFromSender('import-all', {}), true);
});

// Fails when a content script starts sending a type nobody allowed,
// which would otherwise surface as a silently broken feature.
test('every message type a content script sends is allowed', () => {
  const sent = new Set();
  for (const f of readdirSync(new URL('../content/', import.meta.url))) {
    const src = readFileSync(new URL(`../content/${f}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(/sendMessage\(\{\s*type:\s*'([a-z-]+)'/g)) sent.add(m[1]);
  }
  const missing = [...sent].filter((t) => !CONTENT_SCRIPT_MESSAGES.has(t));
  assert.deepEqual(missing, []);
  assert.ok(sent.size >= 15, `found only ${sent.size} message types; the scan regex may be stale`);
});
