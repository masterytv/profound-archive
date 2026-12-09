/**
 * When may S7 print a confirmatory decision? Pure.
 *
 *  - Only the full re-run is the confirmatory analysis (PROTOCOL 8b: every result comes from the full run; PROTOCOL 13, 2026-12-07 decision 1:
 *    the long run is never pooled into C1 or C2). Any other run (pilot, long run) gets NO decision and the whole output is labelled.
 *  - The preregistered analysis uses the recorded seed. A different seed is allowed, but then every output is labelled "not the preregistered
 *    analysis" and no decision is given.
 *  - C2 counts only owner-confirmed contradictions (PROTOCOL 8b). While any AI-reported contradiction has no owner ruling, C2 is PROVISIONAL and
 *    gets no decision at all. C1 is not affected.
 */
import { BOOTSTRAP_SEED } from './config';

export const NOT_CONFIRMATORY_LABEL = 'NOT the confirmatory analysis (pilot / long-run data)';
export const preregisteredSeedLabel = (seed: string): string => `not the preregistered analysis (seed ${seed})`;
export const provisionalLabel = (unreviewed: number): string => `PROVISIONAL: no decision until every contradiction has a ruling (${unreviewed} unreviewed)`;

export interface GateInput {
  /** The run is the full re-run (RunMeta.confirmatory). */
  confirmatoryRun: boolean;
  notConfirmatoryReason?: string | null;
  seed: string;
  /** AI-reported CONTRADICTORY rows with no owner ruling. */
  unreviewed: number;
}

export interface Gate {
  /** Labels that apply to the whole output (empty for the preregistered confirmatory analysis). */
  banners: string[];
  /** Why the run is not confirmatory, when it is not. */
  reason: string | null;
  /** Whether a C1 / C2 decision may be printed. */
  c1: boolean;
  c2: boolean;
  /** Printed in place of the C2 decision while contradictions are unreviewed (and only then). */
  c2Provisional: string | null;
  /** One line for CSV status columns and the CLI log. */
  status: string;
}

export function gateOf(i: GateInput): Gate {
  const banners: string[] = [];
  if (!i.confirmatoryRun) banners.push(NOT_CONFIRMATORY_LABEL);
  if (i.seed !== BOOTSTRAP_SEED) banners.push(preregisteredSeedLabel(i.seed));
  const open = banners.length === 0;
  const c2Provisional = open && i.unreviewed > 0 ? provisionalLabel(i.unreviewed) : null;
  return {
    banners, reason: i.confirmatoryRun ? null : i.notConfirmatoryReason ?? null,
    c1: open, c2: open && i.unreviewed === 0, c2Provisional,
    status: open ? (c2Provisional ?? 'preregistered analysis') : banners.join('; '),
  };
}
