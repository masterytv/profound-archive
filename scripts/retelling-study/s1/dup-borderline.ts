/**
 * Duplicate-threshold check (PROTOCOL section 4.2): "checked by hand on 30 borderline pairs before
 * freezing". Scores EVERY same-person video pair in the snapshot (Jaccard on word 8-gram sets) and writes
 * the 30 pairs closest to the 0.50 threshold: the 15 highest scores below it and the 15 lowest at or above
 * it, to scripts/retelling-study/out/dup_borderline_pairs.csv (gitignored).
 *
 * The file has video ids, titles, upload dates, the score and a short shared excerpt. It contains
 * transcript-derived text and titles, so it stays in out/ and is for the owner's eyes only. Read-only on
 * the database; no model calls.
 */
import { DEFAULT_S0_RUN_ID, DUP_BORDERLINE_PER_SIDE, DUP_JACCARD_THRESHOLD, DUP_NGRAM, SNAPSHOT_SEED } from '../lib/config';
import { helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { csvText } from '../lib/csv';
import { highContainmentPairs, scoreAllPairs, type ScoredPair as AllScores } from '../lib/dedup';
import { compareStr } from '../lib/hash';
import { effectiveDateMs, type SnapshotRow } from '../lib/snapshot';
import { createRtServiceClient, type Db } from '../lib/supabase';
import { ngramSet, sharedExcerpt, tokensOf } from '../lib/text';
import { loadSnapshot, makeTextLoader, writeOut, OUT_DIR } from './load';
import { highContainmentCsv, type HighContainmentEntry } from './pipeline';
import type { Env } from '../lib/env';

const OPTIONS: Record<string, OptDef> = {
  'from-db-preview': { type: 'boolean', help: 'compute the S0 eligibility read-only instead of reading rt_snapshot' },
  'snapshot-run': { type: 'string', help: `frozen S0 run to read (default ${DEFAULT_S0_RUN_ID})` },
  'snapshot-seed': { type: 'string', help: `person-code seed, preview only (default ${SNAPSHOT_SEED})` },
};

/** A scored same-person pair; `score` is the Jaccard similarity (the frozen rule's score). */
export interface ScoredPair extends AllScores {
  score: number;
}

/**
 * The `perSide` pairs just below `threshold` (highest scores under it) and the `perSide` pairs at or above
 * it (lowest scores). Ties are ordered by video ids, so the choice is deterministic.
 */
export function pickBorderline<T extends { score: number; a: string; b: string }>(
  pairs: readonly T[],
  threshold: number = DUP_JACCARD_THRESHOLD,
  perSide: number = DUP_BORDERLINE_PER_SIDE,
): { below: T[]; atOrAbove: T[] } {
  const tie = (x: T, y: T) => compareStr(x.a, y.a) || compareStr(x.b, y.b);
  const below = pairs.filter((p) => p.score < threshold).sort((x, y) => y.score - x.score || tie(x, y)).slice(0, perSide);
  const atOrAbove = pairs.filter((p) => p.score >= threshold).sort((x, y) => x.score - y.score || tie(x, y)).slice(0, perSide);
  return { below, atOrAbove };
}

/** All pairs of one person's videos with Jaccard and containment. `texts` must hold every video's transcript. */
export function scorePersonPairs(videos: readonly SnapshotRow[], texts: ReadonlyMap<string, string>): ScoredPair[] {
  const cands = videos.map((r) => ({
    video_id: r.video_id, date_ms: effectiveDateMs(r), person_code: r.person_code, grams: ngramSet(tokensOf(texts.get(r.video_id) ?? ''), DUP_NGRAM),
  }));
  return scoreAllPairs(cands).map((p) => ({ ...p, score: p.jaccard }));
}

export interface Deps { db?: Db; log?: (l: string) => void; env?: Env; outDir?: string }

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s1/dup-borderline.ts', 'Write the 30 same-person video pairs closest to the 0.50 duplicate threshold.', OPTIONS)); return; }
  const db = deps.db ?? createRtServiceClient(deps.env);
  const snap = await loadSnapshot(db, {
    fromDbPreview: parsed.values['from-db-preview'] === true, snapshotRun: str(parsed.values['snapshot-run']), snapshotSeed: str(parsed.values['snapshot-seed']), env: deps.env, log,
  });
  const load = makeTextLoader(db, snap);
  const byPerson = new Map<string, SnapshotRow[]>();
  for (const r of snap.rows) {
    if (r.person_key.startsWith('anon:')) continue;
    const l = byPerson.get(r.person_key);
    if (l) l.push(r); else byPerson.set(r.person_key, [r]);
  }
  const people = [...byPerson.values()].filter((v) => v.length >= 2).sort((a, b) => compareStr(a[0].person_code, b[0].person_code));
  log(`scoring all same-person pairs for ${people.length} people`);
  const all: ScoredPair[] = [];
  let batch: SnapshotRow[][] = [];
  let n = 0;
  const flush = async () => {
    if (!batch.length) return;
    const texts = await load(batch.flat().map((r) => r.video_id));
    for (const v of batch) all.push(...scorePersonPairs(v, texts));
    batch = []; n = 0;
  };
  for (const v of people) {
    if (n > 0 && n + v.length > 40) await flush();
    batch.push(v); n += v.length;
  }
  await flush();
  const meta = new Map(snap.rows.map((r) => [r.video_id, r]));
  const above = all.filter((p) => p.score >= DUP_JACCARD_THRESHOLD).length;
  log(`scored ${all.length} pairs; ${above} at or above ${DUP_JACCARD_THRESHOLD}`);

  const high: HighContainmentEntry[] = highContainmentPairs(all, DUP_JACCARD_THRESHOLD).map((p) => {
    const ra = meta.get(p.a)!, rb = meta.get(p.b)!;
    return { ...p, upload_a: ra.upload_date, upload_b: rb.upload_date, words_a: ra.word_count, words_b: rb.word_count };
  });
  const highOut = writeOut('dup_borderline_high_containment_pairs.csv', highContainmentCsv(high), deps.outDir ?? OUT_DIR);
  log(`${high.length} same-person pairs have Jaccard < ${DUP_JACCARD_THRESHOLD} but containment >= 0.5 (kept by the frozen rule); listed in ${highOut.file}`);
  const { below, atOrAbove } = pickBorderline(all);
  if (below.length < DUP_BORDERLINE_PER_SIDE || atOrAbove.length < DUP_BORDERLINE_PER_SIDE) log(`WARNING: only ${below.length} pairs below and ${atOrAbove.length} at or above the threshold exist`);
  const chosen = [...below.map((p) => ({ p, side: 'below' })), ...atOrAbove.map((p) => ({ p, side: 'at_or_above' }))];
  const texts = await load([...new Set(chosen.flatMap(({ p }) => [p.a, p.b]))]);
  const rows = chosen.map(({ p, side }) => {
    const ra = meta.get(p.a)!;
    const rb = meta.get(p.b)!;
    return [
      side, p.score.toFixed(4), p.containment.toFixed(4), p.a, p.b, `${p.a}|${p.b}`, p.person_code, ra.title ?? '', rb.title ?? '', ra.upload_date ?? '', rb.upload_date ?? '', p.nGramsA, p.nGramsB,
      sharedExcerpt(tokensOf(texts.get(p.a) ?? ''), tokensOf(texts.get(p.b) ?? ''), DUP_NGRAM, 30),
    ];
  });
  const out = writeOut('dup_borderline_pairs.csv', csvText(
    ['side', 'jaccard', 'containment', 'video_id_a', 'video_id_b', 'target_id', 'person_code', 'title_a', 'title_b', 'upload_date_a', 'upload_date_b', 'ngrams_a', 'ngrams_b', 'shared_excerpt'],
    rows,
  ), deps.outDir ?? OUT_DIR);
  log(`wrote ${out.file}: ${below.length} pairs below ${DUP_JACCARD_THRESHOLD} (scores ${below.length ? `${below[below.length - 1].score.toFixed(3)} to ${below[0].score.toFixed(3)}` : 'n/a'}), ${atOrAbove.length} at or above (${atOrAbove.length ? `${atOrAbove[0].score.toFixed(3)} to ${atOrAbove[atOrAbove.length - 1].score.toFixed(3)}` : 'n/a'})`);
  log('The file holds titles and transcript excerpts: keep it in out/ (gitignored). Nothing was written to the database.');
}

if (isDirectRun('s1/dup-borderline') || isDirectRun('s1\\dup-borderline')) runCli(main);
