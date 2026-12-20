import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callGemini, normalizeGeminiUsage } from '../lib/geminiClient.js';

const reply = (body) => async (_url, init) => { reply.sent = JSON.parse(init.body); return new Response(JSON.stringify(body), { status: 200 }); };

test('leaves room for thinking and bills thought tokens as output', async () => {
  globalThis.fetch = reply({ candidates: [{ content: { parts: [{ text: '{}' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 300 } });
  const out = await callGemini({ apiKey: 'k', model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }], maxTokens: 1200 });
  assert.ok(reply.sent.generationConfig.maxOutputTokens > 1200);
  assert.deepEqual(normalizeGeminiUsage(out), { input_tokens: 10, output_tokens: 305 });
});

test('an empty answer is an error, not a blank result', async () => {
  globalThis.fetch = reply({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] });
  await assert.rejects(callGemini({ apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }] }), /whole output limit/);
});
