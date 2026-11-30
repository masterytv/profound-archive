/**
 * Book rollup: the person-level tally the book "Three Thousand Witnesses" quotes from
 * (no API calls, no spend, reads the database and writes only files under out/).
 *
 * It does what job3/rollup.ts does, with the book's three differences:
 *   1. Every video from a channel in EXCLUDED_CHANNELS is left out (the channel was deleted from YouTube).
 *   2. It does not refuse over unmapped NDE videos or Job 1 merge conflicts; it reports how many
 *      it skipped instead. Videos with no accepted person link are simply not counted.
 *   3. Rows are gathered with a loop, not a spread, so a large run can't overflow the stack.
 *
 * It uses every completed codebook run coded with the CURRENT prompt (or only the --run ids given).
 * It writes out/coded_tally_by_item.csv (people as the unit) and out/coded_tally_per_video.csv,
 * then checks the totals against the book's numbers and says whether they match.
 *
 * Run: npx ts-node --transpile-only --project scripts/tsconfig.json scripts/book-tally/job3/book-rollup.ts
 * (run `npm ci --ignore-scripts` first if node_modules is missing).
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { readNdeVideoIds, selectAll, selectAllKeyset } from '../lib/supabase';
import { CliError, helpText, isDirectRun, makeCtx, parseCli, runCli, str, type Deps, type OptDef } from '../job1/cli';
import { toCsv } from '../job2/csv';
import { loadCodebookPrompt } from './codebook';
import { RUN_KIND } from './run-codebook';
import { tallyAll, tallyCsvRows, TALLY_HEADERS, type TallyInputRow } from './tally';

/** Channels whose videos are left out of the book's numbers. */
export const EXCLUDED_CHANNELS = ['Life After Life NDE'] as const;

/** The totals the book is written against (Nov 2026). A different result means the data or the method changed. */
export const EXPECTED = { people: 3229, videos: 5523 } as const;

const OPTIONS: Record<string, OptDef> = {
  run: { type: 'string', help: 'comma-separated codebook run ids to tally (default: every completed codebook run with the current prompt)' },
};

/** Keeps only the rows of videos that are mapped to a person and not from an excluded channel. */
export function bookRows(
  rows: Iterable<TallyInputRow>,
  personOf: ReadonlyMap<string, string>,
  excludedVideos: ReadonlySet<string>,
): TallyInputRow[] {
  const out: TallyInputRow[] = [];
  for (const r of rows) if (personOf.has(r.video_id) && !excludedVideos.has(r.video_id)) out.push(r);
  return out;
}

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const { help, values: v } = parseCli(argv, OPTIONS);
  const ctx = makeCtx(deps);
  if (help) return ctx.log(helpText('job3/book-rollup.ts', "the book's person-level tally (files only, no spend)", OPTIONS));
  const { db } = ctx;
  const cp = loadCodebookPrompt();

  const wanted = str(v.run) ? new Set(str(v.run)!.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const runs = (await selectAll<{ id: string; status: string; params: Record<string, unknown> }>(db, 'bt_runs', 'id, status, params', {
    orderBy: 'id', filter: (q) => q.eq('job', 'other'),
  })).filter((r) => r.params?.kind === RUN_KIND && r.params?.prompt_hash === cp.promptHash && (wanted ? wanted.has(r.id) : true));
  const done = runs.filter((r) => r.status === 'completed');
  if (wanted) {
    const missing = [...wanted].filter((id) => !done.some((r) => r.id === id));
    if (missing.length) throw new CliError(`not a completed codebook run with the current prompt: ${missing.join(', ')}`);
  }
  if (done.length === 0) throw new CliError('no completed codebook run with the current prompt');

  const nde = new Set(await readNdeVideoIds(db));
  const map = await selectAllKeyset<{ video_id: string; person_key: string }>(db, 'bt_effective_person_map', 'video_id, person_key', 'video_id');
  const personOf = new Map<string, string>();
  for (const m of map) if (nde.has(m.video_id)) personOf.set(m.video_id, m.person_key);

  const excludedVideos = new Set<string>();
  for (const channel of EXCLUDED_CHANNELS) {
    const vids = await selectAllKeyset<{ videoId: string }>(db, 'nde_vids', 'videoId', 'videoId', (q) => q.eq('channelName', channel));
    for (const x of vids) excludedVideos.add(x.videoId);
  }

  const raw: TallyInputRow[] = [];
  for (const r of done) {
    const page = await selectAllKeyset<TallyInputRow & Record<string, unknown>>(
      db, 'bt_coded_answers', 'id, video_id, item_key, kind, attempt, addressed, stance, quote_verified, choices, valid', 'id', (q) => q.eq('run_id', r.id),
    );
    for (const row of page) raw.push(row);
  }
  const rows = bookRows(raw, personOf, excludedVideos);
  const rawVideos = new Set(raw.map((r) => r.video_id));
  const unmapped = [...rawVideos].filter((id) => !personOf.has(id) && !excludedVideos.has(id));
  const dropped = [...rawVideos].filter((id) => excludedVideos.has(id));
  ctx.log(`runs: ${done.map((r) => r.id).join(', ')}; rows kept: ${rows.length} of ${raw.length}`);
  ctx.log(`left out: ${dropped.length} videos from ${EXCLUDED_CHANNELS.join(', ')}; ${unmapped.length} coded videos with no person link`);

  const res = tallyAll(cp.codebook, rows, personOf, 'person');
  const perVideo = tallyAll(cp.codebook, rows, personOf, 'video');
  const dir = ctx.outDir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'coded_tally_by_item.csv'), toCsv(TALLY_HEADERS, tallyCsvRows(cp.codebook, res)));
  writeFileSync(path.join(dir, 'coded_tally_per_video.csv'), toCsv(TALLY_HEADERS, tallyCsvRows(cp.codebook, perVideo)));
  ctx.log(`wrote coded_tally_by_item.csv and coded_tally_per_video.csv in ${dir}`);

  const ok = res.n_people === EXPECTED.people && res.n_videos_coded === EXPECTED.videos;
  ctx.log(`${res.n_people} people, ${res.n_videos_coded} videos: ${ok
    ? 'MATCHES the book (3,229 people, 5,523 videos)'
    : `DOES NOT MATCH the book's ${EXPECTED.people} people and ${EXPECTED.videos} videos; check before quoting any number`}`);
}

if (isDirectRun('book-rollup')) runCli((argv) => main(argv));
