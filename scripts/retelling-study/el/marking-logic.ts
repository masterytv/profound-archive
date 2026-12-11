/**
 * Pilot checks E1 to E4 of the elements study (ELEMENTS-DESIGN.md section 4): the samples (fixed seeds), the items a marker sees, the key
 * that is kept apart, and the scoring. Pure: no database, no transcripts. Thresholds and sizes are in el/checklist.ts CHECKS.
 *
 *   E1 precision   described answers (quote verified), stratified by element: "do these words, said by the experiencer, describe this element?"
 *   E2 recall      not_described answers, weighted to the elements that are described often: "is this element described anywhere in the telling?"
 *                  BLIND: the item carries no answer of the model.
 *   E3 asked       the E1 items again, after E1, with the model's `asked`: "is asked right?"
 *   E4 frame       F01 (cause) and F02 (age) of every usable telling: "what cause / what age does the experiencer say?" BLIND.
 */
import { compareStr, seedRank } from '../lib/hash';
import { allocateStrata, rankSample, secondCheckerIds } from '../s6/sampling';
import { CAUSES, CHECKS, ELEMENT_BY_CODE, NDE_ELEMENT_CODES, NOT_SAID } from './checklist';
import { scoreCheck, markerAgreement, type CheckScore } from './analyze-logic';
import type { FinalAnswer } from './logic';

export const FORMAT = 'rt-elements-marking-v1';
export const CHECK_IDS = ['E1', 'E2', 'E3', 'E4'] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export interface Cell {
  video_id: string;
  person_code: string;
  code: string;
  status: string;
  asked: boolean;
  quote: string | null;
  value: string | null;
}
export const cellId = (c: Pick<Cell, 'video_id' | 'code'>): string => `${c.video_id}|${c.code}`;

/** Every NDE-element cell of the usable tellings whose answer is valid (a described one has its quote verified). F01 and F02 are not here (E4). */
export function cellsOf(answers: ReadonlyArray<{ person_code: string; answer: FinalAnswer }>): Cell[] {
  const out: Cell[] = [];
  for (const { person_code, answer } of answers) {
    if (!answer.ok) continue;
    for (const code of NDE_ELEMENT_CODES) {
      const e = answer.elements.get(code);
      if (!e || !e.valid) continue;
      out.push({ video_id: answer.video_id, person_code, code, status: e.status, asked: e.asked, quote: e.quote, value: e.value });
    }
  }
  return out;
}

/**
 * Splits `total` slots over the codes in proportion to their weights, never above a code's cap (the cells it has); what a capped code cannot
 * take is shared by the others. Largest remainder; ties go to the code earlier in `order`. Fewer than `total` only when the caps run out.
 */
export function allocateWeighted(weights: Readonly<Record<string, number>>, caps: Readonly<Record<string, number>>, total: number, order: readonly string[]): Record<string, number> {
  const take: Record<string, number> = Object.fromEntries(order.map((c) => [c, 0]));
  let active = order.filter((c) => (caps[c] ?? 0) > 0 && (weights[c] ?? 0) > 0);
  if (active.length === 0) active = order.filter((c) => (caps[c] ?? 0) > 0);        // no weight anywhere: equal weights
  const w = (c: string) => ((weights[c] ?? 0) > 0 ? weights[c] : 1);
  let left = total;
  while (left > 0 && active.length > 0) {
    const sum = active.reduce((s, c) => s + w(c), 0);
    const quota = active.map((c, i) => ({ c, i, q: (left * w(c)) / sum }));
    const capped = quota.filter((x) => x.q >= caps[x.c] - take[x.c] - 1e-9);
    if (capped.length > 0) {
      for (const x of capped) { left -= caps[x.c] - take[x.c]; take[x.c] = caps[x.c]; }
      active = active.filter((c) => !capped.some((x) => x.c === c));
      continue;
    }
    const floors = quota.map((x) => ({ ...x, f: Math.floor(x.q + 1e-9) }));
    for (const x of floors) { take[x.c] += x.f; left -= x.f; }
    const byRemainder = [...floors].sort((a, b) => (b.q - b.f) - (a.q - a.f) || a.i - b.i);
    for (const x of byRemainder) { if (left <= 0) break; if (take[x.c] < caps[x.c]) { take[x.c]++; left--; } }
    break;
  }
  return take;
}

export interface Sample { cells: Cell[]; allocation: Record<string, number> }

/** E1: described answers, stratified by element (each element first gets min(count, minPerElement), the rest in proportion to what is left). */
export function sampleE1(cells: ReadonlyArray<Cell>, n: number = CHECKS.E1.n, minPerElement: number = CHECKS.E1.minPerElement, seed: string = CHECKS.E1.seed): Sample {
  const described = cells.filter((c) => c.status === 'described');
  const by = groupBy(described, (c) => c.code);
  const counts = Object.fromEntries(NDE_ELEMENT_CODES.map((c) => [c, by.get(c)?.length ?? 0]));
  const alloc = allocateStrata(counts, n, minPerElement, NDE_ELEMENT_CODES);
  const out: Cell[] = [];
  for (const code of NDE_ELEMENT_CODES) out.push(...rankSample(by.get(code) ?? [], cellId, `${seed}|${code}`, alloc.take[code]));
  return { cells: out, allocation: alloc.take };
}

/** E2: not_described answers, weighted to common elements (an element's weight is the share of usable tellings that describe it). */
export function sampleE2(cells: ReadonlyArray<Cell>, n: number = CHECKS.E2.n, seed: string = CHECKS.E2.seed): Sample {
  const tellings = new Set(cells.map((c) => c.video_id)).size;
  const by = groupBy(cells.filter((c) => c.status === 'not_described'), (c) => c.code);
  const rate = (code: string) => (tellings === 0 ? 0 : cells.filter((c) => c.code === code && c.status === 'described').length / tellings);
  const weights = Object.fromEntries(NDE_ELEMENT_CODES.map((c) => [c, rate(c)]));
  const caps = Object.fromEntries(NDE_ELEMENT_CODES.map((c) => [c, by.get(c)?.length ?? 0]));
  const alloc = allocateWeighted(weights, caps, n, NDE_ELEMENT_CODES);
  const out: Cell[] = [];
  for (const code of NDE_ELEMENT_CODES) out.push(...rankSample(by.get(code) ?? [], cellId, `${seed}|${code}`, alloc[code]));
  return { cells: out, allocation: alloc };
}

function groupBy<T>(xs: readonly T[], f: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) (m.get(f(x)) ?? m.set(f(x), []).get(f(x))!).push(x);
  return m;
}

// ---- items and key ------------------------------------------------------------------------------------------------------

/** Opaque, order-free reference of a telling in the item files: T001, T002, ... in the seeded order of the video ids. */
export function tellingRefs(videoIds: readonly string[], seed: string = CHECKS.orderSeed): Map<string, string> {
  const ids = [...new Set(videoIds)].sort((a, b) => compareStr(seedRank(seed, 'telling', a), seedRank(seed, 'telling', b)) || compareStr(a, b));
  return new Map(ids.map((v, i) => [v, `T${String(i + 1).padStart(3, '0')}`]));
}

export interface MarkItem {
  id: string;
  check: CheckId;
  telling: string;
  code: string | null;
  element?: string;
  counts?: string;
  question: string;
  answers: string[];
  /** E1 and E3 only: the experiencer words the model gave for the element. */
  quote?: string;
  /** E3 only: the model's `asked`. */
  model_asked?: boolean;
  /** The owner (second checker) also marks this item. */
  second_checker: boolean;
}

export interface KeyEntry {
  check: CheckId;
  video_id: string;
  person_code: string;
  code: string | null;
  model: { status?: string; asked?: boolean; quote?: string | null; value?: string | null; f01?: string | null; f02?: string | null };
}

export interface MarkingSet {
  format: typeof FORMAT;
  items: MarkItem[];
  /** Items shown only after the marker has finished E1 (E3 shows the model's `asked`). */
  itemsAfter: MarkItem[];
  key: Record<string, KeyEntry>;
  allocation: { E1: Record<string, number>; E2: Record<string, number> };
  sizes: Record<CheckId, number>;
  seeds: Record<string, string>;
}

const Q = {
  E1: 'Do these words, said by the experiencer, describe this element?',
  E2: 'Is this element described anywhere in this telling by the experiencer? (search the whole text)',
  E3: 'The model says the experiencer brought this up only in answer to a question that names it (asked = true) / on their own (asked = false). Is that right?',
  E4: 'What does the experiencer say brought the experience on (F01), and how old were they at the time (F02)?',
};
const ANS = { E1: ['yes', 'no', 'cannot_tell'], E2: ['yes', 'no', 'cannot_tell'], E3: ['right', 'wrong', 'cannot_tell'], E4: ['cause + age'] };

/**
 * Builds the items and the key. `answers`: the usable tellings' final answers. E1/E2 draw from valid NDE-element cells; E3 reuses the E1 cells;
 * E4 covers every usable telling. Deterministic under the seeds in CHECKS.
 */
export function buildMarkingSet(answers: ReadonlyArray<{ person_code: string; answer: FinalAnswer }>): MarkingSet {
  const cells = cellsOf(answers);
  const e1 = sampleE1(cells), e2 = sampleE2(cells);
  const usable = answers.filter((a) => a.answer.ok).map((a) => ({ person_code: a.person_code, answer: a.answer as Extract<FinalAnswer, { ok: true }> }));
  const refs = tellingRefs([...e1.cells, ...e2.cells].map((c) => c.video_id).concat(usable.map((u) => u.answer.video_id)));
  const items: MarkItem[] = [], itemsAfter: MarkItem[] = [];
  const key: Record<string, KeyEntry> = {};
  const defOf = (code: string) => ELEMENT_BY_CODE.get(code)!;
  const number = (check: CheckId, i: number) => `${check}-${String(i + 1).padStart(3, '0')}`;
  const shuffled = <T>(xs: readonly T[], idOf: (t: T) => string, seed: string) => rankSample(xs, idOf, seed, xs.length);

  const e1Order = shuffled(e1.cells, cellId, `${CHECKS.orderSeed}|E1`);
  const e1Ids = new Map(e1Order.map((c, i) => [cellId(c), number('E1', i)]));
  const e1Second = secondCheckerIds([...e1Ids.values()], CHECKS.secondSeed, 'E1');
  e1Order.forEach((c) => {
    const id = e1Ids.get(cellId(c))!;
    items.push({ id, check: 'E1', telling: refs.get(c.video_id)!, code: c.code, element: defOf(c.code).label, counts: defOf(c.code).counts, question: Q.E1, answers: ANS.E1, quote: c.quote ?? '', second_checker: e1Second.has(id) });
    key[id] = { check: 'E1', video_id: c.video_id, person_code: c.person_code, code: c.code, model: { status: c.status, asked: c.asked, quote: c.quote } };
  });
  const e2Order = shuffled(e2.cells, cellId, `${CHECKS.orderSeed}|E2`);
  const e2Ids = e2Order.map((c, i) => number('E2', i));
  const e2Second = secondCheckerIds(e2Ids, CHECKS.secondSeed, 'E2');
  e2Order.forEach((c, i) => {
    const id = e2Ids[i];
    items.push({ id, check: 'E2', telling: refs.get(c.video_id)!, code: c.code, element: defOf(c.code).label, counts: defOf(c.code).counts, question: Q.E2, answers: ANS.E2, second_checker: e2Second.has(id) });
    key[id] = { check: 'E2', video_id: c.video_id, person_code: c.person_code, code: c.code, model: { status: c.status } };
  });
  // E3: the same cells as E1, in their own order, after E1 (they show the model's `asked`)
  const e3Order = shuffled(e1.cells, cellId, `${CHECKS.orderSeed}|E3`);
  const e3Ids = e3Order.map((c, i) => number('E3', i));
  const e3Second = secondCheckerIds(e3Ids, CHECKS.secondSeed, 'E3');
  e3Order.forEach((c, i) => {
    const id = e3Ids[i];
    itemsAfter.push({ id, check: 'E3', telling: refs.get(c.video_id)!, code: c.code, element: defOf(c.code).label, counts: defOf(c.code).counts, question: Q.E3, answers: ANS.E3, quote: c.quote ?? '', model_asked: c.asked, second_checker: e3Second.has(id) });
    key[id] = { check: 'E3', video_id: c.video_id, person_code: c.person_code, code: c.code, model: { status: c.status, asked: c.asked, quote: c.quote } };
  });
  const e4Order = shuffled(usable, (u) => u.answer.video_id, `${CHECKS.orderSeed}|E4`);
  const e4Ids = e4Order.map((u, i) => number('E4', i));
  const e4Second = secondCheckerIds(e4Ids, CHECKS.secondSeed, 'E4');
  e4Order.forEach((u, i) => {
    const id = e4Ids[i];
    items.push({ id, check: 'E4', telling: refs.get(u.answer.video_id)!, code: null, question: Q.E4, answers: ANS.E4, second_checker: e4Second.has(id) });
    const f1 = u.answer.elements.get('F01'), f2 = u.answer.elements.get('F02');
    key[id] = { check: 'E4', video_id: u.answer.video_id, person_code: u.person_code, code: null, model: { f01: f1 && f1.valid ? f1.value : null, f02: f2 && f2.valid ? f2.value : null } };
  });
  return {
    format: FORMAT, items, itemsAfter, key,
    allocation: { E1: e1.allocation, E2: e2.allocation },
    sizes: { E1: e1.cells.length, E2: e2.cells.length, E3: e1.cells.length, E4: e4Order.length },
    seeds: { E1: CHECKS.E1.seed, E2: CHECKS.E2.seed, order: CHECKS.orderSeed, second: CHECKS.secondSeed },
  };
}

// ---- scoring -----------------------------------------------------------------------------------------------------------------

export interface Mark {
  item: string;
  marker_id: string;
  /** 'ai_marker' marks every item; 'owner' is the second checker (20%). */
  marker_role: 'ai_marker' | 'owner';
  answer: string;
  /** E4: the marker's own reading of the two fields. */
  fields?: { f01?: string | null; f02?: string | null };
}

export interface CheckResult { check: CheckId; label: string; score: CheckScore; cannotTell: number; unmarked: number }

const sameAge = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? NOT_SAID).trim().toLowerCase() === (b ?? NOT_SAID).trim().toLowerCase();
const sameCause = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? NOT_SAID).trim().toLowerCase() === (b ?? NOT_SAID).trim().toLowerCase();

/** Did the marker confirm the model's answer for this item? null = cannot tell / not marked. For E4 the unit is a FIELD (two per telling). */
export function confirmations(check: CheckId, itemId: string, entry: KeyEntry, mark: Mark | undefined): Array<boolean | null> {
  if (!mark) return check === 'E4' ? [null, null] : [null];
  if (check === 'E4') return [mark.fields && 'f01' in mark.fields ? sameCause(entry.model.f01, mark.fields.f01) : null, mark.fields && 'f02' in mark.fields ? sameAge(entry.model.f02, mark.fields.f02) : null];
  if (mark.answer === 'cannot_tell') return [null];
  if (check === 'E1') return [mark.answer === 'yes'];
  if (check === 'E2') return [mark.answer === 'no'];       // the model said "not described": the marker agrees when it finds nothing
  return [mark.answer === 'right'];                         // E3
}

/** Scores every check against the key from the primary marker's marks; the second checker's overlap gives the agreement. */
export function scoreMarks(set: Pick<MarkingSet, 'key' | 'items' | 'itemsAfter'>, marks: ReadonlyArray<Mark>, primaryRole: Mark['marker_role'] = 'ai_marker'): { results: CheckResult[]; agreement: Record<CheckId, ReturnType<typeof markerAgreement>> } {
  const byRole = (role: Mark['marker_role']) => new Map(marks.filter((m) => m.marker_role === role).map((m) => [m.item, m]));
  const primary = byRole(primaryRole), owner = byRole(primaryRole === 'ai_marker' ? 'owner' : 'ai_marker');
  const results: CheckResult[] = [];
  const agreement = {} as Record<CheckId, ReturnType<typeof markerAgreement>>;
  for (const check of CHECK_IDS) {
    const ids = Object.keys(set.key).filter((id) => set.key[id].check === check).sort();
    const confirmed: boolean[] = [];
    let cannotTell = 0, unmarked = 0;
    const pairs: Array<readonly [string, string]> = [];
    for (const id of ids) {
      const cs = confirmations(check, id, set.key[id], primary.get(id));
      for (const c of cs) { if (c === null) { if (primary.get(id)) cannotTell++; else unmarked++; } else confirmed.push(c); }
      const o = owner.get(id), p = primary.get(id);
      if (o && p) {
        const oc = confirmations(check, id, set.key[id], o), pc = confirmations(check, id, set.key[id], p);
        oc.forEach((x, i) => { if (x !== null && pc[i] !== null) pairs.push([String(pc[i]), String(x)]); });
      }
    }
    results.push({ check, label: CHECKS[check].label, score: scoreCheck(confirmed, CHECKS[check].threshold), cannotTell, unmarked });
    agreement[check] = markerAgreement(pairs);
  }
  return { results, agreement };
}

export { CAUSES };

// ---- element-level contradiction candidates (for a person to review; never counted before that) ------------------------------

export interface CandidateRow {
  pair_kind: string;
  video_id_a: string;
  video_id_b: string;
  item: string;
  value_a: string;
  value_b: string;
  quote_a: string;
  quote_b: string;
}

/** The pairs behind the counts of analyze-logic contradictionCandidates, with the quotes, for the review file (out/, gitignored; it holds quotes). */
export function candidateRows(pairs: ReadonlyArray<{ kind: string; earlier: { video_id: string; answer: FinalAnswer | null }; later: { video_id: string; answer: FinalAnswer | null } }>): CandidateRow[] {
  const out: CandidateRow[] = [];
  for (const p of pairs) {
    const a = p.earlier.answer, b = p.later.answer;
    if (!a || !b || !a.ok || !b.ok) continue;
    const push = (item: string, va: string, vb: string, qa: string | null, qb: string | null) => out.push({ pair_kind: p.kind, video_id_a: p.earlier.video_id, video_id_b: p.later.video_id, item, value_a: va, value_b: vb, quote_a: qa ?? '', quote_b: qb ?? '' });
    for (const f of ['F01', 'F02']) {
      const x = a.elements.get(f), y = b.elements.get(f);
      if (x && y && x.valid && y.valid && x.status === 'described' && y.status === 'described' && x.value !== y.value) push(f, x.value ?? '', y.value ?? '', x.quote, y.quote);
    }
    const g = (r: typeof a, c: string) => r.elements.get(c);
    const st = (e: ReturnType<typeof g>) => (e && e.valid && e.status !== 'unclear' ? e.status : null);
    const [a9, a10, b9, b10] = [st(g(a, 'X09')), st(g(a, 'X10')), st(g(b, 'X09')), st(g(b, 'X10'))];
    if (a9 && a10 && b9 && b10) {
      if (a9 === 'described' && a10 === 'not_described' && b9 === 'not_described' && b10 === 'described') push('X09/X10', 'sent back', 'chose', g(a, 'X09')!.quote, g(b, 'X10')!.quote);
      if (a9 === 'not_described' && a10 === 'described' && b9 === 'described' && b10 === 'not_described') push('X09/X10', 'chose', 'sent back', g(a, 'X10')!.quote, g(b, 'X09')!.quote);
    }
  }
  return out;
}
