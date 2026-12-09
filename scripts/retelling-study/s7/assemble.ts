/**
 * Turns what the loader read (raw rt_* rows) into the S7 model. Pure: no database, no files, so every rule can be tested on small fixtures.
 *
 * Rules, in order (each leaves a count for the flow table):
 *  1. The same-event rule of S4 (s4/flow.ts sameEventFlow, the code PROTOCOL 13 says S7 must apply before any rate): only pairs judged
 *     "same event: yes" with at least one valid alignment row are aligned pairs; the other pairs are excluded and counted.
 *  2. Rows of an aligned pair: the valid rows of the pair's highest attempt (check_role 'primary' only: the recall check is a pilot
 *     instrument, PROTOCOL 8a, and is not part of C1 / C2). Invalid rows are counted and dropped.
 *  3. A row needs its details; a detail id that is not among the loaded details is an error row, counted and dropped.
 *  4. NOT_COVERED rows are dropped (PROTOCOL 6d: left out of the rates).
 *  5. A row's part comes from its details (segment_type); a row whose two details differ in part is MIXED and counted.
 *  6. Contradictions: each CONTRADICTORY row carries the owner's ruling (rt_marks s4_contradiction_review, latest owner mark), and only
 *     'confirmed' counts (PROTOCOL 8b).
 *  A person is anyone with at least one aligned pair.
 */
import { extractStatedDate, type StatedDate } from '../lib/dates';
import { judgementOf, sameEventFlow, type FlowRow, type SameEventFlow } from '../s4/flow';
import { DAYS_PER_YEAR } from './config';
import { RATE_CODES, TELLING_CODES, byKey, type AlignedRow, type PairData, type PersonData, type RateCode, type Ruling, type TellingCode, type TellingData } from './model';

export interface RawAlignment {
  id: number;
  pair_id: string;
  person_code: string;
  pair_kind: 'consecutive' | 'first_last';
  video_id_a: string;
  video_id_b: string;
  attempt: number;
  detail_id_a: number | null;
  detail_id_b: number | null;
  change_code: string | null;
  covered: boolean | null;
  valid: boolean;
  error: string | null;
}

export interface RawDetail {
  id: number;
  video_id: string;
  attempt: number;
  row_kind: string;
  telling_code?: string | null;
  segment_type: string | null;
  origin: string | null;
  term?: string | null;
  quote: string | null;
  valid: boolean;
}

export interface RawSnapshotRow {
  video_id: string;
  upload_date: string | null;
  created_at_source: string;
  title: string | null;
  description: string | null;
}

export interface RawPlan {
  people: Array<{ person_code: string; videos: string[] }>;
  pairs: Array<{ pair_id: string; person_code: string; a: string; b: string; kind: 'consecutive' | 'first_last' }>;
}

export interface RawS7Data {
  plan: RawPlan;
  /** check_role 'primary' alignment rows of the S4 run, every attempt. */
  alignments: RawAlignment[];
  /** rt_details of every video of the plan (every attempt). */
  details: RawDetail[];
  snapshot: RawSnapshotRow[];
  /** Owner marks of kind s4_contradiction_review: alignment id -> answer. */
  reviews: ReadonlyMap<number, string>;
  /** Experiencer word count per video (S2 spans, PROTOCOL 4.4); absent / null when it could not be measured. */
  experiencerWords: ReadonlyMap<string, number | null>;
}

export interface RowFlow {
  /** Primary rows of aligned pairs in their final attempt, valid or not. */
  rowsTotal: number;
  rowsInvalid: number;
  /** A detail id that was not loaded, or a detail with no NDE / BACKSTORY part (cannot happen for S4 rows; counted so that it would show). */
  rowsMissingDetail: number;
  rowsNotCovered: number;
  rowsMixedPart: number;
  /** Rows entering the analysis (any origin): valid, covered, one part. */
  rowsKept: number;
  /** Of the kept rows: left out of the volunteered-only score because a detail came after a specific question or is unclear (counted per row, once, over both parts). */
  rowsNotVolunteered: number;
  rowsByPart: { NDE: number; BACKSTORY: number };
}

export interface ContradictionFlow {
  /** AI-reported CONTRADICTORY rows among the kept rows, all origins. */
  aiReported: number;
  confirmed: number;
  rejected: number;
  cannotTell: number;
  unreviewed: number;
  /** Of the AI-reported rows, those that are in the volunteered-only score (both details volunteered). */
  inVolunteeredScore: number;
}

export interface Assembled {
  persons: PersonData[];
  sameEvent: SameEventFlow;
  rows: RowFlow;
  contradictions: ContradictionFlow;
  /** Tellings with no measurable experiencer word count (length-based results skip them). */
  tellingsWithoutWords: number;
  tellingsTotal: number;
}

export const RULING_OF_ANSWER: Readonly<Record<string, Ruling>> = { agree: 'confirmed', disagree: 'rejected', cannot_tell: 'cannot_tell' };

export function rulingOf(answer: string | undefined): Ruling {
  if (answer === undefined) return 'unreviewed';
  const r = RULING_OF_ANSWER[answer];
  if (!r) throw new Error(`unknown owner ruling "${answer}" on a contradiction review (expected agree, disagree or cannot_tell)`);
  return r;
}

/** Midpoint of the period a stated date names ("YYYY" -> 2 July, "YYYY-MM" -> the 16th, a full date -> that day), as UTC milliseconds. */
export function statedMs(d: Pick<StatedDate, 'date' | 'precision'>): number {
  const [y, m, day] = d.date.split('-').map(Number);
  if (d.precision === 'year') return Date.UTC(y, 6, 2);
  if (d.precision === 'month') return Date.UTC(y, m - 1, 16);
  return Date.UTC(y, m - 1, day);
}

const yearsBetween = (a: number, b: number): number => Math.abs(b - a) / (DAYS_PER_YEAR * 86400000);

/** Normalised TEMPLATE_TERM: lower case, letters and digits only, single spaces. */
export const normTerm = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const finalAttempt = <T extends { attempt: number }>(rows: readonly T[]): T[] => {
  if (rows.length === 0) return [];
  const top = Math.max(...rows.map((r) => r.attempt));
  return rows.filter((r) => r.attempt === top);
};

export function assemble(raw: RawS7Data): Assembled {
  const detailById = new Map(raw.details.map((d) => [d.id, d]));
  const detailsByVideo = new Map<string, RawDetail[]>();
  for (const d of raw.details) (detailsByVideo.get(d.video_id) ?? detailsByVideo.set(d.video_id, []).get(d.video_id)!).push(d);
  const snap = new Map(raw.snapshot.map((s) => [s.video_id, s]));

  // 1. the same-event rule
  const flowRows: FlowRow[] = raw.alignments.map((r) => ({ pair_id: r.pair_id, person_code: r.person_code, attempt: r.attempt, valid: r.valid, error: r.error }));
  const sameEvent = sameEventFlow(raw.plan.pairs.map((p) => ({ pair_id: p.pair_id, person_code: p.person_code })), flowRows);
  const aligned = new Set(sameEvent.alignedPairIds);

  const rowsByPair = new Map<string, RawAlignment[]>();
  for (const r of raw.alignments) (rowsByPair.get(r.pair_id) ?? rowsByPair.set(r.pair_id, []).get(r.pair_id)!).push(r);

  const rows: RowFlow = { rowsTotal: 0, rowsInvalid: 0, rowsMissingDetail: 0, rowsNotCovered: 0, rowsMixedPart: 0, rowsKept: 0, rowsNotVolunteered: 0, rowsByPart: { NDE: 0, BACKSTORY: 0 } };
  const contra: ContradictionFlow = { aiReported: 0, confirmed: 0, rejected: 0, cannotTell: 0, unreviewed: 0, inVolunteeredScore: 0 };

  const dateMsOf = (v: string): number | null => { const s = snap.get(v); return s ? Date.parse(s.upload_date ?? s.created_at_source) : null; };
  const statedOf = (v: string): number | null => {
    const s = snap.get(v);
    if (!s) return null;
    const d = extractStatedDate(s.title, s.description, s.upload_date);
    return d && d.kind === 'stated' ? statedMs(d) : null;
  };
  const wordsOf = (v: string): number | null => raw.experiencerWords.get(v) ?? null;

  const pairsOfPerson = new Map<string, PairData[]>();
  for (const pl of raw.plan.pairs) {
    if (!aligned.has(pl.pair_id)) continue;
    // the pair's final attempt (the highest over all its rows, as s4/flow.ts pairStates reads it), without the judgement rows
    const mine = finalAttempt(rowsByPair.get(pl.pair_id) ?? []).filter((r) => judgementOf(r.error) === null);
    const aligned_: AlignedRow[] = [];
    for (const r of mine) {
      rows.rowsTotal++;
      if (!r.valid || r.change_code === null) { rows.rowsInvalid++; continue; }
      if (!(RATE_CODES as readonly string[]).includes(r.change_code) && r.change_code !== 'NOT_COVERED') { rows.rowsInvalid++; continue; }
      if (r.change_code === 'NOT_COVERED') { rows.rowsNotCovered++; continue; }
      const da = r.detail_id_a === null ? null : detailById.get(r.detail_id_a) ?? null;
      const db = r.detail_id_b === null ? null : detailById.get(r.detail_id_b) ?? null;
      if ((r.detail_id_a !== null && !da) || (r.detail_id_b !== null && !db)) { rows.rowsMissingDetail++; continue; }
      const types = [da?.segment_type, db?.segment_type].filter((x): x is string => !!x);
      const partOf = (t: string | null | undefined) => (t === 'NDE' || t === 'BACKSTORY' ? t : null);
      const pa = da ? partOf(da.segment_type) : undefined, pb = db ? partOf(db.segment_type) : undefined;
      if (types.length === 0 || pa === null || pb === null) { rows.rowsMissingDetail++; continue; }
      let part: AlignedRow['part'];
      if (pa && pb && pa !== pb) part = 'MIXED'; else part = (pa ?? pb) as 'NDE' | 'BACKSTORY';
      const code = r.change_code as RateCode;
      let ruling: Ruling | null = null;
      const row: AlignedRow = { code, hasA: da !== null, hasB: db !== null, part, originA: da?.origin ?? null, originB: db?.origin ?? null, ruling };
      if (part === 'MIXED') { rows.rowsMixedPart++; }
      else { rows.rowsKept++; rows.rowsByPart[part]++; }
      if (code === 'CONTRADICTORY') {
        ruling = rulingOf(raw.reviews.get(r.id));
        row.ruling = ruling;
        if (part !== 'MIXED') {
          contra.aiReported++;
          if (ruling === 'confirmed') contra.confirmed++; else if (ruling === 'rejected') contra.rejected++; else if (ruling === 'cannot_tell') contra.cannotTell++; else contra.unreviewed++;
        }
      }
      aligned_.push(row);
    }
    // rows not volunteered-only, counted once per row (both parts)
    for (const r of aligned_) {
      if (r.part === 'MIXED') continue;
      const vol = (!r.hasA || r.originA === 'VOLUNTEERED') && (!r.hasB || r.originB === 'VOLUNTEERED');
      if (!vol) rows.rowsNotVolunteered++;
      else if (r.code === 'CONTRADICTORY') contra.inVolunteeredScore++;
    }
    const dA = dateMsOf(pl.a), dB = dateMsOf(pl.b), sA = statedOf(pl.a), sB = statedOf(pl.b);
    const wa = wordsOf(pl.a), wb = wordsOf(pl.b);
    const pair: PairData = {
      kind: pl.kind, rows: aligned_,
      yearsAll: dA !== null && dB !== null && Number.isFinite(dA) && Number.isFinite(dB) ? yearsBetween(dA, dB) : null,
      yearsStated: sA !== null && sB !== null ? yearsBetween(sA, sB) : null,
      lengthDiffWords: wa !== null && wb !== null ? Math.abs(wb - wa) : null,
    };
    (pairsOfPerson.get(pl.person_code) ?? pairsOfPerson.set(pl.person_code, []).get(pl.person_code)!).push(pair);
  }

  // persons: anyone with an aligned pair
  let tellingsWithoutWords = 0, tellingsTotal = 0;
  const persons: PersonData[] = [];
  for (const pp of raw.plan.people) {
    const pairs = pairsOfPerson.get(pp.person_code);
    if (!pairs || pairs.length === 0) continue;
    const ordered = [...pp.videos].sort((x, y) => {
      const dx = dateMsOf(x) ?? 0, dy = dateMsOf(y) ?? 0;
      return dx - dy || (x < y ? -1 : x > y ? 1 : 0);
    });
    const tellings: TellingData[] = ordered.map((v, order) => {
      const ds = finalAttempt(detailsByVideo.get(v) ?? []).filter((d) => d.row_kind === 'telling_code' && d.valid);
      const counts = { MEANING: 0, CERTAINTY: 0, TEMPLATE_TERM: 0 } as Record<TellingCode, number>;
      const terms: string[] = [];
      let setPieceWords = 0;
      for (const d of ds) {
        const c = d.telling_code;
        if (c === 'SET_PIECE') setPieceWords += (d.quote ?? '').trim() === '' ? 0 : (d.quote ?? '').trim().split(/\s+/).length;
        else if ((TELLING_CODES as readonly string[]).includes(c ?? '')) {
          counts[c as TellingCode]++;
          if (c === 'TEMPLATE_TERM' && d.term) { const t = normTerm(d.term); if (t) terms.push(t); }
        }
      }
      tellingsTotal++;
      const w = wordsOf(v);
      if (w === null) tellingsWithoutWords++;
      return { order, experiencerWords: w, counts, terms, setPieceWords };
    });
    const known = tellings.filter((t) => t.experiencerWords !== null && t.experiencerWords > 0);
    const wordsSum = known.reduce((s, t) => s + (t.experiencerWords as number), 0);
    persons.push({
      key: pp.person_code, nTellings: pp.videos.length,
      setPieceShare: wordsSum > 0 ? known.reduce((s, t) => s + t.setPieceWords, 0) / wordsSum : null,
      pairs, tellings,
    });
  }
  return { persons: byKey(persons), sameEvent, rows, contradictions: contra, tellingsWithoutWords, tellingsTotal };
}
