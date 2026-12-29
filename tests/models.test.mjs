import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelList, modelsListUrl, PROVIDERS } from '../lib/models.js';

test('model lists from each provider shape become chat model ids', () => {
  assert.deepEqual(parseModelList('openai', { data: [{ id: 'gpt-5.4' }, { id: 'text-embedding-3-small' }, { id: 'whisper-1' }] }), ['gpt-5.4']);
  assert.deepEqual(parseModelList('github', [{ id: 'openai/gpt-4.1' }, { id: 'meta/llama-4' }]), ['meta/llama-4', 'openai/gpt-4.1']);
  assert.deepEqual(parseModelList('gemini', { models: [
    { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
  ] }), ['gemini-3.8-flash']);
  assert.deepEqual(parseModelList('anthropic', null), []);
});

test('every provider has a key page, a default model and a model list', () => {
  for (const [id, p] of Object.entries(PROVIDERS)) {
    assert.ok(p.keyUrl && p.main && p.label, id);
    assert.match(modelsListUrl(id), /^https:\/\//, id);
    if (p.api === 'openai') assert.match(p.base, /^https:\/\//, id);
  }
});
