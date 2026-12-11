/**
 * Prices and cost arithmetic for the paid stages (S2, S3, S4).
 *
 * Prices come ONLY from the app's price table (src/lib/ai/pricing.ts, USD per million tokens, standard rates,
 * as CLAUDE.md requires). That table's own note: batch calls bill at 50%, "halve at the call site", which is
 * done here. If the table has no row for the configured model the estimate REFUSES (PriceMissingError); it never
 * guesses and never falls back to another model's price.
 *
 * Model ids are never written in this code: they are read from RT_MODEL_SEGMENT / RT_MODEL_ALIGN (lib/env.ts).
 */
import { CACHE_READ_FACTOR, CACHE_WRITE_FACTOR, MODEL_PRICES, normalizeModelKey, type ModelPrice } from '../../../src/lib/ai/pricing';
import { usageToCounts, type UsageLike } from '../../book-tally/lib/cost';

export type { UsageLike };

/** Every Message Batches request is billed at half the standard rate. */
export const BATCH_DISCOUNT = 0.5;

export class PriceMissingError extends Error {
  constructor(public readonly model: string) {
    super(
      `no price row for model "${model}" in src/lib/ai/pricing.ts (MODEL_PRICES); refusing to estimate. ` +
      'Add the row (and check it against the live pricing page), then re-run the estimate.',
    );
    this.name = 'PriceMissingError';
  }
}

/** Exact id first, then the dated-snapshot / provider-prefix normalisation, as the app's cost code does. */
export function priceFor(model: string, table: Record<string, ModelPrice> = MODEL_PRICES): ModelPrice {
  const p = table[model] ?? table[normalizeModelKey(model)];
  if (!p || !Number.isFinite(p.inputPerM) || !Number.isFinite(p.outputPerM)) throw new PriceMissingError(model);
  return p;
}

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
}

/** USD for ONE request at batch rates. */
export function requestCostUsd(price: ModelPrice, t: TokenCounts): number {
  const usd =
    (t.inputTokens * price.inputPerM +
      (t.cacheWriteTokens ?? 0) * price.inputPerM * CACHE_WRITE_FACTOR +
      (t.cacheReadTokens ?? 0) * (price.cachedInputPerM ?? price.inputPerM * CACHE_READ_FACTOR) +
      t.outputTokens * price.outputPerM) / 1_000_000;
  return usd * (1 - BATCH_DISCOUNT);
}

/** Actual cost of one response from the API usage object (batch rates). */
export function usageCostUsd(model: string, usage: UsageLike, table?: Record<string, ModelPrice>): number {
  const c = usageToCounts(usage);
  return requestCostUsd(priceFor(model, table), {
    inputTokens: c.inputTokens,
    outputTokens: c.outputTokens,
    cacheWriteTokens: (c.cacheWrite5mTokens ?? 0) + (c.cacheWrite1hTokens ?? 0),
    cacheReadTokens: c.cacheReadTokens ?? 0,
  });
}

export interface UsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export function emptyTotals(): UsageTotals {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

export function addUsageTotals(totals: UsageTotals, model: string, usage: UsageLike, table?: Record<string, ModelPrice>): UsageTotals {
  const c = usageToCounts(usage);
  totals.requests += 1;
  totals.inputTokens += c.inputTokens;
  totals.outputTokens += c.outputTokens;
  totals.cacheReadTokens += c.cacheReadTokens ?? 0;
  totals.cacheWriteTokens += (c.cacheWrite5mTokens ?? 0) + (c.cacheWrite1hTokens ?? 0);
  totals.costUsd += usageCostUsd(model, usage, table);
  return totals;
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(n < 1 ? 4 : 2)}`;
}
