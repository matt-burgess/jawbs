// Model registry: Anthropic per-feature defaults, and every provider
// Jawbs can call with its default model.

export const MODEL_IDS = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
};

export const DEFAULT_MODELS = {
  fit: MODEL_IDS.sonnet,
  comp: MODEL_IDS.sonnet,
  questionPrep: MODEL_IDS.sonnet,
  coverLetter: MODEL_IDS.opus,
  resume: MODEL_IDS.opus,
  diagnostic: MODEL_IDS.haiku,
};

// Every provider Jawbs can call. `api` picks the client: Anthropic,
// Gemini, or OpenAI-style chat completions at `base`. `main` is the
// default model (Anthropic uses the per-feature models above instead).
// `listUrl` returns the account's models for
// the picker. `origin` marks a host without browser CORS: Jawbs asks
// for permission to it when the key is tested.
export const PROVIDERS = {
  anthropic: {
    label: 'Anthropic Claude', api: 'anthropic', main: MODEL_IDS.sonnet,
    keyHint: 'sk-ant-…', keyUrl: 'https://console.anthropic.com/settings/keys',
    listUrl: 'https://api.anthropic.com/v1/models?limit=100',
  },
  openai: {
    label: 'OpenAI', api: 'openai', base: 'https://api.openai.com/v1', main: 'gpt-5.4',
    keyHint: 'sk-…', keyUrl: 'https://platform.openai.com/api-keys',
  },
  // gemini-2.5-pro/-flash shut down 2026-12-01 (Google reroutes them).
  gemini: {
    label: 'Google Gemini', api: 'gemini', main: 'gemini-3.8-flash',
    keyHint: 'AIza…', keyUrl: 'https://aistudio.google.com/apikey',
    listUrl: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
  },
  openrouter: {
    label: 'OpenRouter', api: 'openai', base: 'https://openrouter.ai/api/v1', main: 'openrouter/free',
    keyHint: 'sk-or-…', keyUrl: 'https://openrouter.ai/settings/keys',
  },
  github: {
    label: 'GitHub Models', api: 'openai', base: 'https://models.github.ai/inference', main: 'openai/gpt-4.1',
    keyHint: 'github_pat_…', keyUrl: 'https://github.com/settings/personal-access-tokens/new',
    listUrl: 'https://models.github.ai/catalog/models', origin: 'https://models.github.ai/*',
  },
  groq: {
    label: 'Groq', api: 'openai', base: 'https://api.groq.com/openai/v1', main: 'llama-3.3-70b-versatile',
    keyHint: 'gsk_…', keyUrl: 'https://console.groq.com/keys',
  },
};
export const providerInfo = (id) => PROVIDERS[id] || PROVIDERS.anthropic;
export const modelsListUrl = (id) => providerInfo(id).listUrl || `${providerInfo(id).base}/models`;

// Model ids from any provider's list response, chat models only.
export function parseModelList(provider, body) {
  const arr = Array.isArray(body) ? body : body?.data || body?.models || [];
  return arr
    .filter((m) => provider !== 'gemini' || (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.id || m.name || '').replace(/^models\//, ''))
    .filter((id) => id && !/embed|whisper|tts|dall-e|moderation|image|audio|transcribe|guard/i.test(id))
    .sort();
}

export function defaultModelForProvider(provider) {
  return providerInfo(provider).main;
}
