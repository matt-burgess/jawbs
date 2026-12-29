// Approximate per-million-token pricing (USD). Update when provider pricing changes.
// Marked APPROXIMATE — never present these as authoritative billing figures.
export const MODEL_PRICING = {
  // Claude 5.5 rates from a third-party price index (Oct 2026); Haiku is
  // its rate for prompts up to 100K tokens.
  'claude-opus-5-5':          { input:   4.00, output:  20.00 },
  'claude-sonnet-5-5':        { input:   2.00, output:  10.00 },
  'claude-haiku-5-5':         { input:   0.10, output:   0.50 },
  'claude-opus-4-7':          { input:  15.00, output:  75.00 },
  'claude-sonnet-4-6':        { input:   3.00, output:  15.00 },
  'claude-haiku-4-5-20251001':{ input:   0.80, output:   4.00 },
  // Gemini standard rates (3.8 Flash is half price until 2026-12-31).
  // Output includes thinking tokens.
  'gemini-3.8-flash':         { input:   1.50, output:   7.50 },
  'gemini-4-carbon':          { input:   4.00, output:  20.00 },
  'gemini-3.5-flash-lite':    { input:   0.30, output:   2.50 },
};

export function estimateCostUsd(model, usage) {
  if (!model || !usage) return null;
  const p = MODEL_PRICING[model];
  if (!p) return null;
  const input = (usage.input_tokens  || 0) * p.input  / 1_000_000;
  const output = (usage.output_tokens || 0) * p.output / 1_000_000;
  return input + output;
}

export function formatUsd(n) {
  if (n == null || Number.isNaN(n)) return '-';
  if (n < 0.01) return '<$0.01';
  return `$${n.toFixed(n < 1 ? 3 : 2)}`;
}
