// Model registry — Anthropic-native IDs plus the currently-selected
// default per non-Anthropic provider. Only one model per provider gets
// used in the shipped MVP; power users can extend PROVIDER_DEFAULTS
// or override per-feature in a later patch.

export const MODEL_IDS = {
  opus: 'claude-opus-4-7',
  sonnet: 'claude-sonnet-4-6',
  haiku: 'claude-haiku-4-5-20251001',
};

export const DEFAULT_MODELS = {
  fit: MODEL_IDS.sonnet,
  comp: MODEL_IDS.sonnet,
  questionPrep: MODEL_IDS.sonnet,
  coverLetter: MODEL_IDS.opus,
  resume: MODEL_IDS.opus,
  diagnostic: MODEL_IDS.haiku,
};

// Per-provider defaults. `main` handles every feature; `fast` runs
// the connectivity diagnostic where a cheap round-trip is fine.
export const PROVIDER_DEFAULTS = {
  anthropic: {
    main: MODEL_IDS.sonnet,
    fast: MODEL_IDS.haiku,
  },
  openai: {
    main: 'gpt-4o',
    fast: 'gpt-4o-mini',
  },
  // gemini-2.5-pro/-flash shut down 2026-12-01 (Google reroutes them).
  gemini: {
    main: 'gemini-3.8-flash',
    fast: 'gemini-3.5-flash-lite',
  },
};

// Settings → AI offers these for Gemini; the choice runs every feature.
export const GEMINI_MODELS = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (recommended)' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (strongest, about 3x the cost)' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (cheapest, weaker writing)' },
];

export function defaultModelForProvider(provider) {
  const set = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.anthropic;
  return set.main;
}

export function defaultDiagnosticModelForProvider(provider) {
  const set = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.anthropic;
  return set.fast;
}
