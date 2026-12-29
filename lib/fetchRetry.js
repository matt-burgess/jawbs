// Cloud LLM fetch: a 2-minute timeout and one retry when the provider is
// rate-limiting, overloaded or erroring (429 / 529 / 5xx). Shared by the
// Anthropic, OpenAI and Gemini clients.

export const RETRY_STATUSES = new Set([429, 500, 502, 503, 504, 529]);

export class TimeoutError extends Error {
  constructor(seconds) {
    super(`The AI provider didn't answer within ${seconds} seconds. Try again.`);
    this.name = 'TimeoutError';
  }
}

export async function fetchWithRetry(url, init, { timeoutMs = 120000, retryDelayMs = 2000, fetchImpl = fetch } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      if (e?.name === 'TimeoutError') throw new TimeoutError(Math.round(timeoutMs / 1000));
      throw e;
    }
    if (attempt > 0 || !RETRY_STATUSES.has(res.status)) return res;
    await new Promise((r) => setTimeout(r, retryDelayMs));
  }
}

// Plain-language version of a provider error. Returns null when the
// error has no better wording (the caller keeps the original).
export function friendlyAiError(status, detail = '') {
  if (status === 401 || status === 403) return 'Your API key was rejected. Check it in Settings → AI.';
  // Anthropic reports an empty balance as a 400 with this wording.
  if (status === 402 || /credit balance|insufficient_quota/i.test(detail)) return 'Your AI account is out of credit. Add billing with your provider, then try again.';
  if (status === 429) {
    // Gemini names the exhausted quota, e.g. GenerateRequestsPerDayPerProjectPerModel-FreeTier.
    const free = /free_?tier/i.test(detail);
    if (/PerDay/i.test(detail)) return `You've used today's ${free ? 'free ' : ''}Gemini allowance. It resets at midnight Pacific time. To keep going now, pick a different Gemini model in Settings → AI (each model has its own allowance)${free ? ', or turn on billing in Google AI Studio' : ''}.`;
    if (free) return "Gemini's free tier allows only a few requests a minute. Wait a minute and try again.";
    return 'The AI provider is rate-limiting you. Wait a minute and try again.';
  }
  if (status === 529 || (status >= 500 && status < 600)) return 'The AI provider is having trouble right now. Try again in a minute.';
  return null;
}
