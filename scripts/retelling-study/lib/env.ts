/**
 * Environment access for the retelling-study pipeline.
 *
 * Secrets are read by NAME and never logged. The API key and Supabase config use the same rules as
 * the book-tally pipeline (re-exported, not copied). Model ids come ONLY from RT_MODEL_SEGMENT and
 * RT_MODEL_ALIGN (and the optional RT_MODEL_RECALL for the §8a recall check); there is no default, and no model id is written anywhere in this code.
 */
import { CUTOFF_TS } from './config';
import {
  createAnthropicClient, getAnthropicKey, getSupabaseConfig, readEnv, requireEnv,
  type Env,
} from '../../book-tally/lib/env';

export { createAnthropicClient, getAnthropicKey, getSupabaseConfig, readEnv, requireEnv };
export type { Env };

export interface Models {
  /** S2 and S3 (PROTOCOL section 7). */
  segment: string;
  /** S4 (PROTOCOL section 7). */
  align: string;
}

/** Throws a clear error naming the variable when either is missing. Only call when a model is about to be used. */
export function getModels(env: Env = process.env): Models {
  return { segment: requireEnv('RT_MODEL_SEGMENT', env), align: requireEnv('RT_MODEL_ALIGN', env) };
}

/**
 * The cutoff is the constant in lib/config.ts (PROTOCOL section 3). RT_CUTOFF_TS is optional and has no
 * default; it is NOT an override. If it is set and does not name the same instant as the constant,
 * this throws, so a stray environment variable can never move the frozen cutoff.
 */
export function getCutoffTs(env: Env = process.env): string {
  const fromEnv = readEnv('RT_CUTOFF_TS', env);
  if (fromEnv !== undefined) {
    const a = Date.parse(fromEnv);
    const b = Date.parse(CUTOFF_TS);
    if (!Number.isFinite(a) || a !== b) {
      throw new Error(`RT_CUTOFF_TS is set but differs from the frozen CUTOFF_TS in lib/config.ts (PROTOCOL section 3); unset it`);
    }
  }
  return CUTOFF_TS;
}
