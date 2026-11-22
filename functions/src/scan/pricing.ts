/**
 * The models a scan can use and what they cost, so every call's cost is stored with the scan (docs/receipt-scanning.md).
 * Prices are US dollars per million tokens, from Anthropic's price list as of 2026-11; Haiku 5.5's are for prompts
 * up to 100K tokens, which a receipt never comes near. The Message Batches API bills half. src/lib/receipt-scan.ts
 * keeps a copy for the app's estimates: change both together.
 */

export const SCAN_MODELS = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
} as const;

export type ScanModelKey = keyof typeof SCAN_MODELS;
/** 'auto': Haiku first, Sonnet again only when Haiku's reading looks wrong (needsEscalation). */
export type ScanModelChoice = ScanModelKey | 'auto';
export type ScanMode = 'live' | 'batch';

/** Dollars per million tokens: input, output. */
const PRICES: Record<string, { input: number; output: number }> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  // A declined live Sonnet request can be served by its fallback (server-side fallbacks), billed at its own rates.
  'claude-sonnet-5': { input: 2, output: 10 },
};

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** A call's cost in millionths of a dollar (µ$), to 3 decimals. Unknown models count at Sonnet's prices, never as free. */
export function costMicros(model: string, usage: TokenUsage, batch: boolean): number {
  const price = PRICES[model] ?? PRICES['claude-sonnet-5-5'];
  const input = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  const micros = input * price.input + usage.output_tokens * price.output;
  return Math.round((batch ? micros / 2 : micros) * 1000) / 1000;
}

/** One call to a model for a scan, as stored on it (`calls`) and logged. */
export interface ScanCall {
  model: string;
  batch: boolean;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  at: number;
}

export function scanCall(model: string, usage: TokenUsage, batch: boolean, at = Date.now()): ScanCall {
  return {
    model,
    batch,
    inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    costMicros: costMicros(model, usage, batch),
    at,
  };
}
