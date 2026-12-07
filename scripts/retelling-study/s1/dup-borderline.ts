/**
 * Duplicate-threshold check (PROTOCOL section 4.2 and section 13): lists the same-person video pairs that sit
 * close to the two thresholds of the duplicate rule (coverage >= 0.27 of the shorter transcript AND a matching
 * block of >= 50 words, first 500 words skipped), for the by-hand check. Scores every pair of tellings with at
 * least 1,000 words (the pre-filter is run with a lower floor than the rule so pairs whose longest run is just
 * under 50 words are scored too) and writes, per group, the DUP_BORDERLINE_PER_GROUP pairs nearest to the cut:
 *   coverage_below       longest run >= 50, coverage just under 0.27 (highest first)
 *   coverage_at_or_above longest run >= 50, coverage just at or over 0.27 (lowest first)
 *   run_below            coverage >= 0.27, longest run just under 50 (longest first)
 *                        LIMITS: the pre-filter floor DUP_BORDERLINE_RUN_FLOOR (30 words; lib/dedup.ts needs
 *                        30 - 8 + 1 = 23 consecutive shared 8-grams) keeps every pair whose longest run is 30
 *                        words or more (difflib's longest block is the longest common substring), so no pair with
 *                        a run of 30-49 is lost by it. Pairs with a longest run under 30 pass only by chance, so
 *                        narrated readings (runs of 22-24 words) practically never appear here. And the group
 *                        shows only the DUP_BORDERLINE_PER_GROUP (10) longest runs under 50, so pairs with runs
 *                        of 30 or more can also be cut by that cap.
 *   run_at_or_above      coverage >= 0.27, longest run just at or over 50 (shortest first)
 * to scripts/retelling-study/out/dup_borderline_pairs.csv (gitignored). A pair appears once, in the first group
 * that takes it.
 *
 * The file has video ids, titles, upload dates, coverage, longest run and a short excerpt of the longest shared
 * run. It contains transcript-derived text and titles, so it stays in out/ and is for the owner's eyes only.
 * Read-only on the database; no model calls.
 */
import {
  DEFAULT_S0_RUN_ID, DUP_BORDERLINE_PER_GROUP, DUP_BORDERLINE_RUN_FLOOR, MIN_TELLING_WORDS, SNAPSHOT_SEED,
} from '../lib/config';
import { helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { csvText } from '../lib/csv';
import { alignTokens, DEFAULT_DUP_RULE, dedupPerson, type DupRule, type ScoredPair } from '../lib/dedup';
import { compareStr } from '../lib/hash';
import { effectiveDateMs, type SnapshotRow } from '../lib/snapshot';
import { createRtServiceClient, type Db } from '../lib/supabase';
import { dupTokens } from '../lib/text';
import { loadSnapshot, makeTextLoader, writeOut, OUT_DIR } from './load';
import type { Env } from '../lib/env';

const OPTIONS: Record<string, OptDef> = {
  'from-db-preview': { type: 'boolean', help: 'compute the S0 eligibility read-only instead of reading rt_snapshot' },
  'snapshot-run': { type: 'string', help: `frozen S0 run to read (default ${DEFAULT_S0_RUN_ID})` },
  'snapshot-seed': { type: 'string', help: `person-code seed, preview only (default ${SNAPSHOT_SEED})` },
};

export const BORDERLINE_GROUPS = ['coverage_below', 'coverage_at_or_above', 'run_below', 'run_at_or_above'] as const;
export type BorderlineGroup = (typeof BORDERLINE_GROUPS)[number];

/**
 * The `perGroup` pairs nearest each threshold (see the file header). Ties are ordered by video ids, so the
 * choice is deterministic. A pair already taken by an earlier group is skipped by later groups.
 */
export function pickBorderline<T extends { coverage: number; longest_run: number; a: string; b: string }>(
  pairs: readonly T[],
  rule: DupRule = DEFAULT_DUP_RULE,
  perGroup: number = DUP_BORDERLINE_PER_GROUP,
): Array<{ group: BorderlineGroup; pair: T }> {
  const tie = (x: T, y: T) => compareStr(x.a, y.a) || compareStr(x.b, y.b);
  const longOk = (p: T) => p.longest_run >= rule.longRunMin;
  const covOk = (p: T) => p.coverage >= rule.coverageMin;
  const spec: Array<[BorderlineGroup, (p: T) => boolean, (x: T, y: T) => number]> = [
    ['coverage_below', (p) => longOk(p) && !covOk(p), (x, y) => y.coverage - x.coverage],
    ['coverage_at_or_above', (p) => longOk(p) && covOk(p), (x, y) => x.coverage - y.coverage],
    ['run_below', (p) => covOk(p) && !longOk(p), (x, y) => y.longest_run - x.longest_run],
    ['run_at_or_above', (p) => covOk(p) && longOk(p), (x, y) => x.longest_run - y.longest_run],
  ];
  const taken = new Set<string>();
  const out: Array<{ group: BorderlineGroup; pair: T }> = [];
  for (const [group, keep, order] of spec) {
    const chosen = pairs.filter((p) => keep(p) && !taken.has(`${p.a}|${p.b}`)).sort((x, y) => order(x, y) || tie(x, y)).slice(0, perGroup);
    for (const pair of chosen) { taken.add(`${pair.a}|${pair.b}`); out.push({ group, pair }); }
  }
  return out;
}

/**
 * Every pair of one person's videos that passes the pre-filter (floor = DUP_BORDERLINE_RUN_FLOOR), among
 * videos with at least `minWords` tokens. `texts` must hold every video's transcript.
 */
export function scorePersonPairs(videos: readonly SnapshotRow[], texts: ReadonlyMap<string, string>, rule: DupRule = DEFAULT_DUP_RULE, minWords: number = MIN_TELLING_WORDS): ScoredPair[] {
  const cands = videos
    .map((r) => {
      const text = texts.get(r.video_id);
      if (text === undefined) throw new Error(`transcript not returned for ${r.video_id}`);   // like the pipeline: never treat a missing transcript as empty
      return { video_id: r.video_id, date_ms: effectiveDateMs(r), tokens: dupTokens(text) };
    })
    .filter((c) => c.tokens.length >= minWords);
  return dedupPerson(cands, rule, { personCode: videos[0].person_code, prefilterFloor: Math.min(DUP_BORDERLINE_RUN_FLOOR, rule.longRunMin) }).pairs;
}

/** The longest shared run of two transcripts as text, capped at maxWords. */
export function longestRunExcerpt(textA: string, textB: string, rule: DupRule = DEFAULT_DUP_RULE, maxWords = 30): string {
  const ta = dupTokens(textA);
  const al = alignTokens(ta, dupTokens(textB), rule);
  const best = al.blocks.reduce<{ i: number; j: number; size: number } | null>((m, x) => (m === null || x.size > m.size ? x : m), null);
  return best ? ta.slice(rule.skipWords + best.i, rule.skipWords + best.i + Math.min(best.size, maxWords)).join(' ') : '';
}

export interface Deps { db?: Db; log?: (l: string) => void; env?: Env; outDir?: string }

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s1/dup-borderline.ts', 'List the same-person video pairs nearest the two thresholds of the duplicate rule (coverage 0.27, 50-word run).', OPTIONS)); return; }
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
  const same = all.filter((p) => p.same).length;
  log(`${all.length} same-person pairs passed the pre-filter (floor ${DUP_BORDERLINE_RUN_FLOOR} words); ${same} are the same recording under the rule`);

  const chosen = pickBorderline(all);
  const counts = BORDERLINE_GROUPS.map((g) => `${g}: ${chosen.filter((c) => c.group === g).length}`).join(', ');
  if (BORDERLINE_GROUPS.some((g) => chosen.filter((c) => c.group === g).length < DUP_BORDERLINE_PER_GROUP)) log(`WARNING: fewer than ${DUP_BORDERLINE_PER_GROUP} pairs in some group (${counts})`);
  const texts = await load([...new Set(chosen.flatMap(({ pair }) => [pair.a, pair.b]))]);
  const rows = chosen.map(({ group, pair: p }) => {
    const ra = meta.get(p.a)!;
    const rb = meta.get(p.b)!;
    return [
      group, p.coverage.toFixed(4), p.longest_run, p.a, p.b, `${p.a}|${p.b}`, p.person_code, ra.title ?? '', rb.title ?? '', ra.upload_date ?? '', rb.upload_date ?? '', p.words_a, p.words_b, p.same,
      longestRunExcerpt(texts.get(p.a) ?? '', texts.get(p.b) ?? ''),
    ];
  });
  const out = writeOut('dup_borderline_pairs.csv', csvText(
    ['group', 'coverage', 'longest_run', 'video_id_a', 'video_id_b', 'target_id', 'person_code', 'title_a', 'title_b', 'upload_date_a', 'upload_date_b', 'words_a', 'words_b', 'same_recording', 'shared_excerpt'],
    rows,
  ), deps.outDir ?? OUT_DIR);
  log(`wrote ${out.file}: ${counts}`);
  log('The file holds titles and transcript excerpts: keep it in out/ (gitignored). Nothing was written to the database.');
}

if (isDirectRun('s1/dup-borderline') || isDirectRun('s1\\dup-borderline')) runCli(main);
