// Provider-agnostic AI dispatcher. Every cloud call goes through
// callAI() — the router reads the active provider from storage,
// invokes the right client, and returns a normalized result:
//
//   { provider, text, usage: { input_tokens, output_tokens }, model, raw }
//
// Legacy callers that need the raw Anthropic-style response object
// can read result.raw. usage is always shaped { input_tokens,
// output_tokens } across providers so cost tracking doesn't branch.

import { callAnthropic, extractText as extractAnthropicText } from './anthropic.js';
import { callOpenAI, extractOpenAIText, normalizeOpenAIUsage } from './openaiClient.js';
import { callGemini, extractGeminiText, normalizeGeminiUsage } from './geminiClient.js';
import { getCloudProvider, getProviderKey, getProviderModel } from './store.js';
import { providerInfo, modelsListUrl, parseModelList } from './models.js';
import { friendlyAiError } from './fetchRetry.js';

// Resolve the key for whichever provider is currently active.
export async function getActiveCloudKey() {
  return getProviderKey(await getCloudProvider());
}

// The key always comes from the active provider; callers never pass one,
// so an Anthropic key can't be sent to OpenAI or Gemini.
export async function callAI({ model, system, messages, maxTokens = 4096 }) {
  const provider = await getCloudProvider();
  const key = await getActiveCloudKey();
  const info = providerInfo(provider);
  // Callers pass Anthropic per-feature models; other providers run the
  // user's chosen model for every feature.
  const resolvedModel = info.api === 'anthropic' ? (model || info.main) : await getProviderModel(provider);

  if (info.api === 'openai') {
    const raw = await callOpenAI({ apiKey: key, base: info.base, label: info.label, model: resolvedModel, system, messages, maxTokens });
    return { provider, text: extractOpenAIText(raw), usage: normalizeOpenAIUsage(raw), model: resolvedModel, raw };
  }
  if (info.api === 'gemini') {
    const raw = await callGemini({ apiKey: key, model: resolvedModel, system, messages, maxTokens });
    return { provider, text: extractGeminiText(raw), usage: normalizeGeminiUsage(raw), model: resolvedModel, raw };
  }
  const raw = await callAnthropic({ apiKey: key, model: resolvedModel, system, messages, maxTokens });
  // Anthropic already returns input_tokens/output_tokens.
  return { provider, text: extractAnthropicText(raw), usage: raw?.usage || null, model: resolvedModel, raw };
}

export function providerLabel(provider) {
  return providerInfo(provider).label;
}

// The models this account can use, for the picker. Throws on a bad key.
export async function listProviderModels(provider) {
  const info = providerInfo(provider);
  const key = await getProviderKey(provider);
  if (!key) throw new Error(`Add your ${info.label} key first.`);
  const headers = info.api === 'anthropic'
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }
    : info.api === 'gemini' ? { 'x-goog-api-key': key }
    : { Authorization: `Bearer ${key}`, Accept: provider === 'github' ? 'application/vnd.github+json' : 'application/json' };
  const res = await fetch(modelsListUrl(provider), { headers, signal: AbortSignal.timeout(20000) });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(friendlyAiError(res.status, JSON.stringify(body || '')) || `${info.label} returned ${res.status} listing models.`);
  return parseModelList(provider, body);
}
