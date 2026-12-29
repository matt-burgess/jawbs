// Google Gemini API client — uses the v1beta generateContent endpoint.
// Key travels in the x-goog-api-key header, not the querystring, so it
// stays out of URL logs. Response shape
// differs significantly from Anthropic's; the aiRouter normalizes both.

import { fetchWithRetry, friendlyAiError, TimeoutError } from './fetchRetry.js';

export class GeminiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'GeminiError';
    this.status = status;
    this.body = body;
  }
}

const THINKING_HEADROOM = 8192;

export async function callGemini({ apiKey, model, system, messages, maxTokens = 4096 }) {
  if (!apiKey) {
    throw new GeminiError('Gemini API key is not configured. Open Settings → AI → Gemini key.');
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  // Gemini uses 'user' and 'model' roles. Every Anthropic-style user
  // message becomes a Gemini user turn; every assistant becomes model.
  const contents = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }],
  }));

  // Gemini's thinking tokens count against maxOutputTokens. Callers size
  // maxTokens for the answer alone (Fit asks for 1200), so without the
  // headroom the model can think through the whole budget and return
  // nothing. Billing is per token used, so the higher cap costs nothing.
  const body = {
    contents,
    generationConfig: { maxOutputTokens: maxTokens + THINKING_HEADROOM },
  };
  if (system) {
    body.systemInstruction = { parts: [{ text: system }] };
  }

  let res;
  try {
    res = await fetchWithRetry(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (e instanceof TimeoutError) throw e;
    throw new GeminiError(`Network error reaching generativelanguage.googleapis.com. Original: ${e.message}`);
  }

  const text = await res.text();
  let out;
  try { out = JSON.parse(text); } catch { out = text; }

  if (!res.ok) {
    const detail = out?.error?.message || (typeof out === 'string' ? out : JSON.stringify(out));
    const quota = JSON.stringify(out?.error?.details || '');
    throw new GeminiError(friendlyAiError(res.status, `${detail} ${quota}`) || `Gemini API ${res.status}: ${detail}`, { status: res.status, body: out });
  }

  // A 200 with no text: blocked, or the output limit ran out mid-thought.
  if (!extractGeminiText(out)) {
    const reason = out?.candidates?.[0]?.finishReason || out?.promptFeedback?.blockReason || 'no reason given';
    throw new GeminiError(reason === 'MAX_TOKENS'
      ? 'Gemini used its whole output limit before answering. Try again, or pick a different Gemini model in Settings → AI.'
      : `Gemini returned no text (${reason}).`, { status: res.status, body: out });
  }
  return out;
}

export function extractGeminiText(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => p?.text || '').join('').trim();
}

// Normalize Gemini's usageMetadata to the same { input_tokens,
// output_tokens } shape callers use for Anthropic.
export function normalizeGeminiUsage(response) {
  const u = response?.usageMetadata;
  if (!u) return null;
  return {
    input_tokens: u.promptTokenCount ?? 0,
    // Thinking is billed as output.
    output_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
  };
}
