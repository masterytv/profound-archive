/**
 * Duplicate-recording rule (PROTOCOL section 4.2, replaced 2026-12-07 after duplicate-check round 2, see section 13).
 *
 * Two tellings by the same person are the SAME RECORDING when, on the tokens of each transcript (lib/text.ts
 * dupTokens) with the first DUP_SKIP_WORDS tokens skipped, the in-order matching blocks of at least DUP_MIN_BLOCK
 * tokens (difflib SequenceMatcher, no junk, autojunk off; lib/difflib.ts) cover at least DUP_COVERAGE_MIN of the
 * SHORTER skipped sequence AND at least one matching block is at least DUP_LONG_RUN_MIN tokens long. The earliest
 * upload is kept.
 *
 * LOSSLESS PRE-FILTER. Running difflib on every same-person pair is slow (it is quadratic in the worst case), so
 * pairs are first screened with a condition that is NECESSARY for the rule, never merely likely:
 *
 *   The rule needs a matching block of length >= L (L = DUP_LONG_RUN_MIN). A matching block is a stretch where
 *   a'[i..i+k) equals b'[j..j+k) token for token (a', b' are the skipped sequences). A stretch of k >= L tokens
 *   contains k - n + 1 word n-grams (n = 8) at consecutive positions i, i+1, ..., i+k-n of a', and every one of them
 *   also occurs in b' (at j, j+1, ...). So, if G(b') is the set of n-grams of b', then a' must have at least
 *   L - n + 1 CONSECUTIVE positions whose n-gram is in G(b'). For L = 50 and n = 8 that is 43 consecutive hits.
 *   If a pair has no such run it has no block of length >= L, so the rule fails; skipping it loses nothing.
 *   (The weaker statement "the two share at least one 8-gram" is implied by this one.) When L < n the argument
 *   gives nothing and the pre-filter lets every pair through.
 *
 * Pairs that pass the pre-filter get the full difflib alignment; the S1 log and CSVs report their coverage and
 * longest run (pairs that fail it cannot be same recordings and are not scored).
 */
import { compareStr } from './hash';
import { matchingBlocks, type Block } from './difflib';
import { DUP_COVERAGE_MIN, DUP_LONG_RUN_MIN, DUP_MIN_BLOCK, DUP_PREFILTER_NGRAM, DUP_SKIP_WORDS } from './config';

export interface DupRule {
  skipWords: number;
  minBlock: number;
  coverageMin: number;
  longRunMin: number;
}

export const DEFAULT_DUP_RULE: DupRule = {
  skipWords: DUP_SKIP_WORDS, minBlock: DUP_MIN_BLOCK, coverageMin: DUP_COVERAGE_MIN, longRunMin: DUP_LONG_RUN_MIN,
};

export interface DupCandidate {
  video_id: string;
  /** Upload time (ms since epoch); the earliest upload is kept. */
  date_ms: number;
  /** dupTokens() of the WHOLE transcript (the first skipWords are skipped here). */
  tokens: readonly string[];
}

/** Full alignment result of two skipped sequences. */
export interface Alignment {
  /** matched tokens in blocks of >= minBlock, divided by the length of the shorter skipped sequence (0 when that is 0) */
  coverage: number;
  /** longest matching block, in tokens (0 when there is none of size >= minBlock) */
  longestRun: number;
  matched: number;
  /** length of the shorter skipped sequence */
  shorter: number;
  /** the blocks of size >= minBlock, in order (indices into the SKIPPED sequences) */
  blocks: Block[];
}

export function isSameRecording(m: Pick<Alignment, 'coverage' | 'longestRun'>, rule: DupRule = DEFAULT_DUP_RULE): boolean {
  return m.coverage >= rule.coverageMin && m.longestRun >= rule.longRunMin;
}

/** Aligns two already-skipped token sequences with difflib semantics and applies minBlock. */
export function alignSkipped<T>(a: ArrayLike<T>, b: ArrayLike<T>, minBlock: number): Alignment {
  const blocks = matchingBlocks(a, b).filter((x) => x.size >= minBlock);
  const matched = blocks.reduce((n, x) => n + x.size, 0);
  const shorter = Math.min(a.length, b.length);
  return { coverage: shorter === 0 ? 0 : matched / shorter, longestRun: blocks.reduce((m, x) => Math.max(m, x.size), 0), matched, shorter, blocks };
}

/** Skips the first skipWords tokens and aligns (convenience for tests and the scratch scripts' TypeScript twins). */
export function alignTokens(a: readonly string[], b: readonly string[], rule: DupRule = DEFAULT_DUP_RULE): Alignment {
  return alignSkipped(a.slice(rule.skipWords), b.slice(rule.skipWords), rule.minBlock);
}

// ---- prepared documents (interned ids, n-gram ids) ------------------------------------------------

export interface DupDoc {
  video_id: string;
  date_ms: number;
  /** token count of the whole transcript */
  words: number;
  /** interned ids of the skipped sequence */
  skipped: Int32Array;
  /** id of the n-gram starting at each position of `skipped` (length skipped - n + 1, or 0) */
  grams: Int32Array;
  gramSet: Set<number>;
}

/** Interns tokens and n-grams across the documents of one person. */
export function prepareDocs(cands: readonly DupCandidate[], rule: DupRule = DEFAULT_DUP_RULE): DupDoc[] {
  const tokId = new Map<string, number>();
  const gramId = new Map<string, number>();
  const n = DUP_PREFILTER_NGRAM;
  return cands.map((c) => {
    const sk = c.tokens.slice(rule.skipWords);
    const skipped = new Int32Array(sk.length);
    for (let i = 0; i < sk.length; i++) {
      let id = tokId.get(sk[i]);
      if (id === undefined) { id = tokId.size; tokId.set(sk[i], id); }
      skipped[i] = id;
    }
    const m = Math.max(0, skipped.length - n + 1);
    const grams = new Int32Array(m);
    for (let i = 0; i < m; i++) {
      const key = skipped.subarray(i, i + n).join(',');
      let id = gramId.get(key);
      if (id === undefined) { id = gramId.size; gramId.set(key, id); }
      grams[i] = id;
    }
    return { video_id: c.video_id, date_ms: c.date_ms, words: c.tokens.length, skipped, grams, gramSet: new Set(grams) };
  });
}

/**
 * The pre-filter (see the file header): true when `a` has at least floorRun - n + 1 consecutive n-gram positions
 * that occur in `b`. Necessary for a matching block of length >= floorRun; symmetric in the sense that it can
 * only be false when no such block exists in either direction.
 */
export function prefilterPasses(a: DupDoc, b: DupDoc, floorRun: number = DUP_LONG_RUN_MIN): boolean {
  if (floorRun < DUP_PREFILTER_NGRAM) return true; // a block shorter than one n-gram proves nothing
  const need = floorRun - DUP_PREFILTER_NGRAM + 1;
  let run = 0;
  for (let i = 0; i < a.grams.length; i++) {
    if (b.gramSet.has(a.grams[i])) { if (++run >= need) return true; } else run = 0;
  }
  return false;
}

export interface ScoredPair {
  person_code: string;
  /** Earlier upload first (ties by video id). */
  a: string;
  b: string;
  coverage: number;
  longest_run: number;
  /** token counts of the WHOLE transcripts */
  words_a: number;
  words_b: number;
  same: boolean;
}

export interface DupRemoval {
  kept: string;
  removed: string;
  coverage: number;
  longest_run: number;
  words_kept: number;
  words_removed: number;
}

export interface PersonDupResult {
  kept: string[];
  removals: DupRemoval[];
  /** EVERY pair (earlier upload first) that passed the pre-filter, with its alignment; sorted by (a, b). */
  pairs: ScoredPair[];
}

/**
 * Within ONE person's videos, taken in upload order (ties by video id): a video is removed when it is the same
 * recording as an already-kept video; the kept video with the highest coverage is logged (earliest kept wins a
 * tie). Comparing only against kept videos means a chain A~B, B~C with A !~ C keeps A and C, and the earliest
 * upload of every cluster always survives. The alignment is always run with the earlier upload as sequence a.
 *
 * `prefilterFloor` (default: the rule's longRunMin) lowers the pre-filter's run length for reporting purposes
 * (dup-borderline.ts); it never changes who is removed because `same` still applies the rule.
 */
export function dedupPerson(
  videos: readonly DupCandidate[],
  rule: DupRule = DEFAULT_DUP_RULE,
  opts: { personCode?: string; prefilterFloor?: number } = {},
): PersonDupResult {
  const ordered = [...videos].sort((x, y) => x.date_ms - y.date_ms || compareStr(x.video_id, y.video_id));
  const docs = prepareDocs(ordered, rule);
  const floor = opts.prefilterFloor ?? rule.longRunMin;
  const personCode = opts.personCode ?? '';
  const table = new Map<number, Map<number, ScoredPair>>();
  const pairs: ScoredPair[] = [];
  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      if (!prefilterPasses(docs[i], docs[j], floor)) continue;
      const al = alignSkipped(docs[i].skipped, docs[j].skipped, rule.minBlock);
      const p: ScoredPair = {
        person_code: personCode, a: docs[i].video_id, b: docs[j].video_id, coverage: al.coverage, longest_run: al.longestRun,
        words_a: docs[i].words, words_b: docs[j].words, same: isSameRecording(al, rule),
      };
      pairs.push(p);
      let row = table.get(j);
      if (!row) { row = new Map(); table.set(j, row); }
      row.set(i, p);
    }
  }
  const kept: number[] = [];
  const removals: DupRemoval[] = [];
  for (let j = 0; j < docs.length; j++) {
    let best: ScoredPair | null = null;
    let bestIdx = -1;
    for (const i of kept) {
      const p = table.get(j)?.get(i);
      if (p && p.same && (best === null || p.coverage > best.coverage)) { best = p; bestIdx = i; }
    }
    if (best) removals.push({ kept: docs[bestIdx].video_id, removed: docs[j].video_id, coverage: best.coverage, longest_run: best.longest_run, words_kept: docs[bestIdx].words, words_removed: docs[j].words });
    else kept.push(j);
  }
  pairs.sort((x, y) => compareStr(x.a, y.a) || compareStr(x.b, y.b));
  return { kept: kept.map((i) => docs[i].video_id), removals, pairs };
}
