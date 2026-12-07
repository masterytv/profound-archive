/**
 * The same-event flow of S4 (PROTOCOL 13, 2026-12-07 decision 1; PROTOCOL 5: "at least two tellings of the same NDE event").
 *
 * Every parsed answer has ONE judgement row (valid = false, error 'same_event_yes' | 'same_event_no' | 'same_event_unclear', or
 * 'same_event_evidence_unverified' when the evidence quotes of the verdict did not verify: then the verdict is not used).
 * Pairs judged no or unclear are excluded from C1/C2 and counted here; a person with no ALIGNED pair (same event yes and at
 * least one valid alignment row) drops out. A pair whose answer failed (no judgement row at all) is 'no_answer' and counts
 * as not aligned. Pure; the caller supplies the rows (S7 must apply the same rule before any rate is computed).
 */
import { selectAllKeyset, type Db } from '../lib/supabase';
import { chunk } from '../lib/stage-common';

export type PairVerdict = 'yes' | 'no' | 'unclear' | 'unverified' | 'not_retried_allowance' | 'not_retried_cap' | 'no_answer';

export interface FlowRow { pair_id: string; person_code: string; attempt: number; valid: boolean; error: string | null }

/** `attempts`: how many different attempts of the pair have stored rows (what the model actually answered). */
export interface PairState { person_code: string; verdict: PairVerdict; validRows: number; attempts: number }

export function judgementOf(error: string | null): PairVerdict | null {
  return error === 'same_event_yes' ? 'yes' : error === 'same_event_no' ? 'no' : error === 'same_event_unclear' ? 'unclear' : error === 'same_event_evidence_unverified' ? 'unverified'
    : error === 'retry_allowance_exhausted' ? 'not_retried_allowance' : error === 'retry_refused_by_cap' ? 'not_retried_cap' : null;
}

/** The state of each pair in `pairIds`, from the rows of its highest attempt. */
export function pairStates(pairs: ReadonlyArray<{ pair_id: string; person_code: string }>, rows: ReadonlyArray<FlowRow>): Map<string, PairState> {
  const top = new Map<string, number>();
  for (const r of rows) top.set(r.pair_id, Math.max(top.get(r.pair_id) ?? 0, r.attempt));
  const out = new Map<string, PairState>(pairs.map((p) => [p.pair_id, { person_code: p.person_code, verdict: 'no_answer' as PairVerdict, validRows: 0, attempts: 0 }]));
  const seen = new Map<string, Set<number>>();
  for (const r of rows) (seen.get(r.pair_id) ?? seen.set(r.pair_id, new Set()).get(r.pair_id)!).add(r.attempt);
  for (const [id, a] of seen) { const s = out.get(id); if (s) s.attempts = a.size; }
  for (const r of rows) {
    const s = out.get(r.pair_id);
    if (!s || r.attempt !== top.get(r.pair_id)) continue;
    const j = judgementOf(r.error);
    // a "not retried" marker is final and wins over the unverified judgement row it follows
    if (j && !(s.verdict.startsWith('not_retried') && !j.startsWith('not_retried'))) s.verdict = j;
    else if (!j && r.valid) s.validRows++;
  }
  return out;
}

export interface SameEventFlow {
  pairs: { total: number; yes: number; no: number; unclear: number; unverified: number; not_retried_allowance: number; not_retried_cap: number; no_answer: number; aligned: number };
  /** Pairs left unverified, by the number of attempts they actually had (how many different attempts stored an answer). */
  unverifiedAttempts: Record<number, number>;
  people: { total: number; withAlignedPair: number; dropped: number };
  /** pair ids that count toward C1/C2 (same event yes with at least one valid alignment). */
  alignedPairIds: string[];
  droppedPeople: string[];
}

export function sameEventFlow(pairs: ReadonlyArray<{ pair_id: string; person_code: string }>, rows: ReadonlyArray<FlowRow>): SameEventFlow {
  const states = pairStates(pairs, rows);
  const f: SameEventFlow = { pairs: { total: pairs.length, yes: 0, no: 0, unclear: 0, unverified: 0, not_retried_allowance: 0, not_retried_cap: 0, no_answer: 0, aligned: 0 }, unverifiedAttempts: {}, people: { total: 0, withAlignedPair: 0, dropped: 0 }, alignedPairIds: [], droppedPeople: [] };
  const people = new Map<string, boolean>();
  for (const [id, s] of states) {
    f.pairs[s.verdict]++;
    if (s.verdict === 'unverified') f.unverifiedAttempts[s.attempts] = (f.unverifiedAttempts[s.attempts] ?? 0) + 1;
    const aligned = s.verdict === 'yes' && s.validRows > 0;
    if (aligned) { f.pairs.aligned++; f.alignedPairIds.push(id); }
    people.set(s.person_code, (people.get(s.person_code) ?? false) || aligned);
  }
  f.alignedPairIds.sort();
  for (const [code, ok] of [...people].sort(([a], [b]) => (a < b ? -1 : 1))) { if (ok) f.people.withAlignedPair++; else f.droppedPeople.push(code); }
  f.people.total = people.size;
  f.people.dropped = f.droppedPeople.length;
  return f;
}

/** Printable flow lines (counts only; person codes stay out of logs). */
export function sameEventFlowLines(f: SameEventFlow): string[] {
  return [
    `SAME-EVENT FLOW: ${f.pairs.total} pairs: same event yes ${f.pairs.yes} (aligned ${f.pairs.aligned}), no ${f.pairs.no}, unclear ${f.pairs.unclear}, no usable answer ${f.pairs.no_answer}`,
    `  same-event evidence unverified: ${f.pairs.unverified} pairs (the verdict's quotes were not found in the experiencer's segments; excluded, counted as neither yes, no nor unclear)` +
      (f.pairs.unverified ? `; ${Object.entries(f.unverifiedAttempts).map(([n, c]) => `unverified after ${n} attempt${n === '1' ? '' : 's'}: ${c}`).join(', ')}` : ''),
    `  not retried: retry allowance used: ${f.pairs.not_retried_allowance} pairs; not retried: retry refused by the cap: ${f.pairs.not_retried_cap} pairs (excluded, counted as neither yes, no nor unclear)`,
    `  excluded from C1/C2: ${f.pairs.total - f.pairs.aligned} pairs; people with at least one aligned pair: ${f.people.withAlignedPair} of ${f.people.total}; dropped (no aligned pair): ${f.people.dropped}`,
  ];
}

export async function readSameEventFlow(db: Db, runId: string, pairs: ReadonlyArray<{ pair_id: string; person_code: string }>, role: 'primary' | 'recall_check' = 'primary'): Promise<SameEventFlow> {
  const rows: FlowRow[] = [];
  for (const ids of chunk(pairs.map((p) => p.pair_id), 50)) {
    rows.push(...await selectAllKeyset<FlowRow & Record<string, unknown>>(db, 'rt_alignments', 'id, pair_id, person_code, attempt, valid, error', 'id', (q) => q.eq('run_id', runId).eq('check_role', role).in('pair_id', ids as string[])));
  }
  return sameEventFlow(pairs, rows);
}
