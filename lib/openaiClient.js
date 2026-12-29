// OpenAI-style Chat Completions client: OpenAI itself plus the
// compatible providers (OpenRouter, GitHub Models, Groq), which differ
// only in `base`. Response gets converted to a common shape at the
// router layer.

import { fetchWithRetry, friendlyAiError, TimeoutError } from './fetchRetry.js';

export class OpenAIError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'OpenAIError';
    this.status = status;
    this.body = body;
  }
}

export async function callOpenAI({ apiKey, base = 'https://api.openai.com/v1', label = 'OpenAI', model, system, messages, maxTokens = 4096 }) {
  if (!apiKey) {
    throw new OpenAIError(`${label} API key is not configured. Open Settings → AI.`);
  }

  // Prepend the system prompt as a system role message — OpenAI's chat
  // format keeps system content inline with the message array.
  const oaMessages = [];
  if (system) oaMessages.push({ role: 'system', content: system });
  for (const m of messages) {
    const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    // Anthropic uses 'assistant' and 'user' — same names OpenAI uses.
    oaMessages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content });
  }

  let res;
  try {
    res = await fetchWithRetry(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: oaMessages,
        // OpenAI's current models take max_completion_tokens; the
        // compatible providers take max_tokens.
        ...(base.includes('api.openai.com') ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      }),
    });
  } catch (e) {
    if (e instanceof TimeoutError) throw e;
    throw new OpenAIError(`Network error reaching ${new URL(base).host}. Original: ${e.message}`);
  }

  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }

  if (!res.ok) {
    const detail = body?.error?.message || (typeof body === 'string' ? body : JSON.stringify(body));
    throw new OpenAIError(friendlyAiError(res.status, detail) || `${label} API ${res.status}: ${detail}`, { status: res.status, body });
  }

  return body;
}

export function extractOpenAIText(response) {
  return String(response?.choices?.[0]?.message?.content || '').trim();
}

// Normalize usage counts to the same shape callers use for Anthropic —
// { input_tokens, output_tokens } — so cost tracking doesn't branch.
export function normalizeOpenAIUsage(response) {
  const u = response?.usage;
  if (!u) return null;
  return {
    input_tokens: u.prompt_tokens ?? 0,
    output_tokens: u.completion_tokens ?? 0,
  };
}
