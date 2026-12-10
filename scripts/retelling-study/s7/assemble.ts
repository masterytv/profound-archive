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
 *     'confirmed' counts (PROTOCOL 8b). An align-v3 run (s4/v3-review.ts): rulings are keyed by the detail pair, and a step-2 / step-3
 *     CONTRADICTORY that step 4 recoded (SIMILAR / CONSISTENT) or unpaired counts as a CONTRADICTORY row when the owner CONFIRMED it (its
 *     composed row, or its two one-sided rows, are replaced); one the owner did not confirm stays as composed. Before rule 1 applies to rows.
 *  A person is anyone with at least one aligned pair.
 */
import { INCOMPLETE_MARKER_SUFFIX } from '../lib/config';
import { extractStatedDate, type StatedDate } from '../lib/dates';
import { tokensOf } from '../lib/text';
import { judgementOf, sameEventFlow, type FlowRow, type SameEventFlow } from '../s4/flow';
import { detailKey, headPair, withContradictions, withContradictionsV4 } from '../s4/v3-review';
import type { StoredReviewItem } from '../s4/v3-logic';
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
  /** Owner marks of kind s4_contradiction_review: alignment id -> answer (align-v1 / v2 runs). */
  reviews: ReadonlyMap<number, string>;
  /** align-v3 composed run: its recorded review items, and the owner's answers keyed by detail pair (detailKey). */
  v3?: {
    items: ReadonlyArray<StoredReviewItem>; reviews: ReadonlyMap<string, string>;
    /** align-v4 composed run: repeat detail id -> head detail id (a repeat takes its head's code and ruling), and the supplementary detail ids */
    repeats?: ReadonlyMap<number, number>; supplementary?: ReadonlySet<number>;
  };
  /** Experiencer word count per video (S2 spans, PROTOCOL 4.4); absent / null when it could not be measured. */
  experiencerWords: ReadonlyMap<string, number | null>;
  /**
   * PROTOCOL 4.6: each person's number of videos in the frozen snapshot (before de-duplication; one recording posted on several channels counts more than once) (raw rt_snapshot rows per person code, before duplicates,
   * the language check, the 1,000-word minimum and the cap of 4). A person absent from the map has an unknown count.
   */
  snapshotVideos: ReadonlyMap<string, number>;
}

/** Rows by the part they belong to; `neither` = no detail could be read for the row, or its two details are in different parts. */
export interface PartCount { NDE: number; BACKSTORY: number; neither: number }

export interface RowFlow {
  /** Primary rows of aligned pairs in their final attempt (judgement rows excluded), valid or not. */
  total: PartCount;
  /** Not valid (detail_not_aligned, a quote that did not verify, ...), by the part of the details they name when those are loaded. */
  invalid: PartCount;
  /** A detail id that was not loaded, or a detail with no NDE / BACKSTORY part (cannot happen for S4 rows; counted so that it would show). */
  missingDetail: PartCount;
  /** The other telling did not cover that part of the story (left out of the rates, PROTOCOL 6d). */
  notCovered: PartCount;
  /** The two details belong to different parts: in neither part. */
  mixedPart: number;
  /** Rows entering the analysis (any origin): valid, covered, one part. */
  kept: PartCount;
  /** Of the kept rows: left out of the volunteered-only score because a detail came after a specific question or is unclear. */
  notVolunteered: PartCount;
  /** align-v4 only: of the kept rows, those with a supplementary side (origin UNCLEAR, so outside the volunteered-only scores), and repeats. */
  supplementary?: PartCount;
  repeats?: PartCount;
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
  /** align-v3 only: the review items of the aligned pairs, and what the owner's rulings did with the ones step 4 recoded or unpaired. */
  v3?: {
    items: number;
    /** confirmed by the owner although step 4 recoded the pair to SIMILAR / CONSISTENT: counted as CONTRADICTORY rows */
    confirmedRecoded: number;
    /** confirmed although step 4 unpaired the details: their two one-sided rows replaced by one CONTRADICTORY row */
    confirmedUnpaired: number;
    /** confirmed, but one of the details is now in another pair: left as composed, counted */
    confirmedNotApplicable: number;
    /** recoded or unpaired by step 4 and without an owner ruling (they keep C2 provisional, as unreviewed rows do) */
    unreviewedRecoded: number;
  };
}

export interface Assembled {
  persons: PersonData[];
  sameEvent: SameEventFlow;
  rows: RowFlow;
  contradictions: ContradictionFlow;
  /** Tellings with no measurable experiencer word count (length-based results skip them). */
  tellingsWithoutWords: number;
  tellingsTotal: number;
  /** Tellings with no upload date, dated from ingestion time (nde_vids.created_at) instead; and aligned pairs in which either telling is. */
  tellingsDatedFromIngestion: number;
  pairsDatedFromIngestion: number;
  /** People whose number of videos in the frozen snapshot is unknown (left out of the videos-in-snapshot results). */
  peopleWithoutSnapshotCount: number;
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

  const zero = (): PartCount => ({ NDE: 0, BACKSTORY: 0, neither: 0 });
  const rows: RowFlow = { total: zero(), invalid: zero(), missingDetail: zero(), notCovered: zero(), mixedPart: 0, kept: zero(), notVolunteered: zero() };
  const contra: ContradictionFlow = { aiReported: 0, confirmed: 0, rejected: 0, cannotTell: 0, unreviewed: 0, inVolunteeredScore: 0 };
  const v3 = raw.v3;
  const v3ByPair = new Map<string, StoredReviewItem[]>();
  for (const it of v3?.items ?? []) (v3ByPair.get(it.pair_id) ?? v3ByPair.set(it.pair_id, []).get(it.pair_id)!).push(it);
  const repeats = v3?.repeats ?? null;
  const v3Ruling = (a0: number | null, b0: number | null): Ruling => { const [a, b] = headPair(a0, b0, repeats); return rulingOf(a === null || b === null ? undefined : v3!.reviews.get(detailKey(a, b))); };
  if (repeats) { rows.supplementary = zero(); rows.repeats = zero(); }
  if (v3) contra.v3 = { items: 0, confirmedRecoded: 0, confirmedUnpaired: 0, confirmedNotApplicable: 0, unreviewedRecoded: 0 };

  const dateMsOf = (v: string): number | null => { const s = snap.get(v); return s ? Date.parse(s.upload_date ?? s.created_at_source) : null; };
  /** A telling with no upload date is dated from its ingestion time (nde_vids.created_at): a later date than the real upload, so it is labelled and counted. */
  const fromIngestion = (v: string): boolean => { const s = snap.get(v); return !!s && s.upload_date === null; };
  const statedOf = (v: string): number | null => {
    const s = snap.get(v);
    if (!s) return null;
    const d = extractStatedDate(s.title, s.description, s.upload_date);
    return d && d.kind === 'stated' ? statedMs(d) : null;
  };
  const wordsOf = (v: string): number | null => raw.experiencerWords.get(v) ?? null;

  let pairsDatedFromIngestion = 0;
  const pairsOfPerson = new Map<string, PairData[]>();
  for (const pl of raw.plan.pairs) {
    if (!aligned.has(pl.pair_id)) continue;
    // the pair's final attempt (the highest over all its rows, as s4/flow.ts pairStates reads it), without the judgement rows
    // (and without the marker of an incomplete align-v2 answer that was not retried: a marker, not an alignment row)
    let mine = finalAttempt(rowsByPair.get(pl.pair_id) ?? []).filter((r) => judgementOf(r.error) === null && !(r.error ?? '').endsWith(INCOMPLETE_MARKER_SUFFIX));
    if (v3 && contra.v3) {
      // an owner-confirmed contradiction counts whatever step 4 made of it
      const items = v3ByPair.get(pl.pair_id) ?? [];
      contra.v3.items += items.length;
      contra.v3.unreviewedRecoded += items.filter((it) => it.result !== 'CONTRADICTORY' && v3Ruling(it.detail_id_a, it.detail_id_b) === 'unreviewed').length;
      const pick = (it: StoredReviewItem) => it.result !== 'CONTRADICTORY' && v3Ruling(it.detail_id_a, it.detail_id_b) === 'confirmed';
      const w = repeats ? withContradictionsV4(mine, items, pick, repeats) : withContradictions(mine, items, pick);
      mine = w.rows;
      contra.v3.confirmedRecoded += w.recoded;
      contra.v3.confirmedUnpaired += w.rejoined;
      contra.v3.confirmedNotApplicable += w.notApplicable.length;
    }
    const aligned_: AlignedRow[] = [];
    for (const r of mine) {
      const da = r.detail_id_a === null ? null : detailById.get(r.detail_id_a) ?? null;
      const db = r.detail_id_b === null ? null : detailById.get(r.detail_id_b) ?? null;
      // the part of the details the row names, when they are loaded (also for invalid rows, so that they can be counted by part)
      const partOf = (t: string | null | undefined) => (t === 'NDE' || t === 'BACKSTORY' ? t : null);
      const pa = da ? partOf(da.segment_type) : undefined, pb = db ? partOf(db.segment_type) : undefined;
      const idsLoaded = (r.detail_id_a === null || da !== null) && (r.detail_id_b === null || db !== null);
      const readable = idsLoaded && pa !== null && pb !== null && (pa !== undefined || pb !== undefined);
      let part: AlignedRow['part'] | null = null;
      if (readable) part = pa && pb && pa !== pb ? 'MIXED' : ((pa ?? pb) as 'NDE' | 'BACKSTORY');
      const bucket: keyof PartCount = part === 'NDE' || part === 'BACKSTORY' ? part : 'neither';
      rows.total[bucket]++;
      if (!r.valid || r.change_code === null) { rows.invalid[bucket]++; continue; }
      if (!(RATE_CODES as readonly string[]).includes(r.change_code) && r.change_code !== 'NOT_COVERED') { rows.invalid[bucket]++; continue; }
      if (r.change_code === 'NOT_COVERED') { rows.notCovered[bucket]++; continue; }
      if (part === null) { rows.missingDetail[bucket]++; continue; }
      const code = r.change_code as RateCode;
      let ruling: Ruling | null = null;
      const row: AlignedRow = { code, hasA: da !== null, hasB: db !== null, part, originA: da?.origin ?? null, originB: db?.origin ?? null, ruling };
      if (repeats) {
        const repeat = r.detail_id_a !== null && repeats.has(r.detail_id_a) ? 'a' : r.detail_id_b !== null && repeats.has(r.detail_id_b) ? 'b' : null;
        const supp = [r.detail_id_a, r.detail_id_b].some((x) => x !== null && v3!.supplementary!.has(x));
        row.v4 = { idA: r.detail_id_a, idB: r.detail_id_b, repeat, supplementary: supp };
        if (part !== 'MIXED') { if (supp) rows.supplementary![part]++; if (repeat) rows.repeats![part]++; }
      }
      if (part === 'MIXED') { rows.mixedPart++; }
      else { rows.kept[part]++; }
      if (code === 'CONTRADICTORY') {
        ruling = v3 ? v3Ruling(r.detail_id_a, r.detail_id_b) : rulingOf(raw.reviews.get(r.id));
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
      if (!vol) rows.notVolunteered[r.part]++;
      else if (r.code === 'CONTRADICTORY') contra.inVolunteeredScore++;
    }
    const dA = dateMsOf(pl.a), dB = dateMsOf(pl.b), sA = statedOf(pl.a), sB = statedOf(pl.b);
    const wa = wordsOf(pl.a), wb = wordsOf(pl.b);
    const pair: PairData = {
      kind: pl.kind, rows: aligned_,
      yearsAll: dA !== null && dB !== null && Number.isFinite(dA) && Number.isFinite(dB) ? yearsBetween(dA, dB) : null,
      yearsStated: sA !== null && sB !== null ? yearsBetween(sA, sB) : null,
      lengthDiffWords: wa !== null && wb !== null ? Math.abs(wb - wa) : null,
      datedFromIngestion: fromIngestion(pl.a) || fromIngestion(pl.b),
    };
    if (pair.datedFromIngestion) pairsDatedFromIngestion++;
    (pairsOfPerson.get(pl.person_code) ?? pairsOfPerson.set(pl.person_code, []).get(pl.person_code)!).push(pair);
  }

  // persons: anyone with an aligned pair
  let tellingsWithoutWords = 0, tellingsTotal = 0, tellingsDatedFromIngestion = 0, peopleWithoutSnapshotCount = 0;
  const persons: PersonData[] = [];
  for (const pp of raw.plan.people) {
    const pairs = pairsOfPerson.get(pp.person_code);
    if (!pairs || pairs.length === 0) continue;
    const ordered = [...pp.videos].sort((x, y) => {
      const dx = dateMsOf(x) ?? 0, dy = dateMsOf(y) ?? 0;
      return dx - dy || (x < y ? -1 : x > y ? 1 : 0);
    });
    const tellings: TellingData[] = ordered.map((v, order) => {
      // The model's rows carry the attempt that produced them; SET_PIECE rows are made by code and are always stored as attempt 1 (s3/logic.ts
      // setPieceDetailRows), also when the telling's S3 answer was retried. So the final attempt is taken over the MODEL's rows only, and every
      // valid SET_PIECE row of the telling is kept. (The long run's reused tellings: s4/stage.ts readS3DetailsFor already swaps in the long
      // run's own SET_PIECE rows, so no telling has SET_PIECE rows from two runs.)
      const all = detailsByVideo.get(v) ?? [];
      const ds = [
        ...finalAttempt(all.filter((d) => d.telling_code !== 'SET_PIECE')),
        ...all.filter((d) => d.telling_code === 'SET_PIECE'),
      ].filter((d) => d.row_kind === 'telling_code' && d.valid);
      const counts = { MEANING: 0, CERTAINTY: 0, TEMPLATE_TERM: 0 } as Record<TellingCode, number>;
      const terms: string[] = [];
      let setPieceWords = 0;
      for (const d of ds) {
        const c = d.telling_code;
        if (c === 'SET_PIECE') setPieceWords += tokensOf(d.quote ?? '').length;
        else if ((TELLING_CODES as readonly string[]).includes(c ?? '')) {
          counts[c as TellingCode]++;
          if (c === 'TEMPLATE_TERM' && d.term) { const t = normTerm(d.term); if (t) terms.push(t); }
        }
      }
      tellingsTotal++;
      const w = wordsOf(v);
      if (w === null) tellingsWithoutWords++;
      const ing = fromIngestion(v);
      if (ing) tellingsDatedFromIngestion++;
      return { order, experiencerWords: w, counts, terms, setPieceWords, dateSource: ing ? 'ingestion' : 'upload' };
    });
    const known = tellings.filter((t) => t.experiencerWords !== null && t.experiencerWords > 0);
    const wordsSum = known.reduce((s, t) => s + (t.experiencerWords as number), 0);
    const snapCount = raw.snapshotVideos.get(pp.person_code) ?? null;
    if (snapCount === null) peopleWithoutSnapshotCount++;
    persons.push({
      key: pp.person_code, snapshotVideos: snapCount,
      setPieceShare: wordsSum > 0 ? known.reduce((s, t) => s + t.setPieceWords, 0) / wordsSum : null,
      pairs, tellings,
    });
  }
  return { persons: byKey(persons), sameEvent, rows, contradictions: contra, tellingsWithoutWords, tellingsTotal, tellingsDatedFromIngestion, pairsDatedFromIngestion, peopleWithoutSnapshotCount };
}
