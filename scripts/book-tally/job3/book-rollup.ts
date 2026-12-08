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
 * --codebook picks the codebook (default codebook-v1): only that codebook's runs are tallied (a run
 * counts when its prompt hash equals the hash of the prompt for the items it coded, so a --items subset
 * run of v2 is included), read from that codebook's table. Output files carry the codebook's suffix
 * ('' for v1, '_v2' for codebook-v2), so v1's files are never overwritten.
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
import { PROMPTS_DIR } from '../lib/prompts';
import { assertKnownVersion, CODEBOOK_DIR, CODEBOOK_VERSION, codedTable, EXCLUDED_CHANNELS, loadCodebookPrompt, outputSuffix } from './codebook';
import { RUN_KIND } from './run-codebook';
import { tallyAll, tallyCsvRows, TALLY_HEADERS, type TallyInputRow } from './tally';

export { EXCLUDED_CHANNELS };

/** The totals the book is written against (Nov 2026). A different result means the data or the method changed. */
export const EXPECTED = { people: 3229, videos: 5523 } as const;

const OPTIONS: Record<string, OptDef> = {
  codebook: { type: 'string', help: `codebook to tally (default ${CODEBOOK_VERSION}; codebook-v2 writes coded_tally_*_v2.csv)` },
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
  let version: string;
  try { version = assertKnownVersion(str(v.codebook) ?? CODEBOOK_VERSION); } catch (e) { throw new CliError((e as Error).message); }
  const cp = loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version });
  const table = codedTable(version);
  const suffix = outputSuffix(version);
  // A run of this codebook counts when its hash is the hash of the prompt for the items it coded (all items, or its --items subset).
  const hashByItems = new Map<string, string>();
  const expectedHash = (items: unknown): string => {
    const keys = Array.isArray(items) && items.length ? (items as string[]) : null;
    const k = keys ? keys.join(',') : '';
    if (!hashByItems.has(k)) {
      let h = cp.promptHash;
      if (keys) { try { h = loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version, items: keys }).promptHash; } catch { h = ''; } } // unknown keys: never matches
      hashByItems.set(k, h);
    }
    return hashByItems.get(k)!;
  };

  const wanted = str(v.run) ? new Set(str(v.run)!.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const runs = (await selectAll<{ id: string; status: string; params: Record<string, unknown> }>(db, 'bt_runs', 'id, status, params', {
    orderBy: 'id', filter: (q) => q.eq('job', 'other'),
  })).filter((r) => r.params?.kind === RUN_KIND && r.params?.prompt_hash === expectedHash(r.params?.items) && (wanted ? wanted.has(r.id) : true));
  const done = runs.filter((r) => r.status === 'completed');
  if (wanted) {
    const missing = [...wanted].filter((id) => !done.some((r) => r.id === id));
    if (missing.length) throw new CliError(`not a completed ${version} run with the current prompt: ${missing.join(', ')}`);
  }
  if (done.length === 0) throw new CliError(`no completed ${version} run with the current prompt`);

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
      db, table, 'id, video_id, item_key, kind, attempt, addressed, stance, quote_verified, choices, valid', 'id', (q) => q.eq('run_id', r.id),
    );
    for (const row of page) raw.push(row);
  }
  const rows = bookRows(raw, personOf, excludedVideos);
  const rawVideos = new Set(raw.map((r) => r.video_id));
  const unmapped = [...rawVideos].filter((id) => !personOf.has(id) && !excludedVideos.has(id));
  const dropped = [...rawVideos].filter((id) => excludedVideos.has(id));
  ctx.log(`codebook ${version}; table ${table}`);
  ctx.log(`runs: ${done.map((r) => r.id).join(', ')}; rows kept: ${rows.length} of ${raw.length}`);
  ctx.log(`left out: ${dropped.length} videos from ${EXCLUDED_CHANNELS.join(', ')}; ${unmapped.length} coded videos with no person link`);

  const itemNotes = runScopeNotes(cp.codebook, done, version);
  const res = tallyAll(cp.codebook, rows, personOf, 'person');
  const perVideo = tallyAll(cp.codebook, rows, personOf, 'video');
  const dir = ctx.outDir;
  mkdirSync(dir, { recursive: true });
  const byItem = `coded_tally_by_item${suffix}.csv`, byVideo = `coded_tally_per_video${suffix}.csv`;
  writeFileSync(path.join(dir, byItem), toCsv(TALLY_HEADERS, tallyCsvRows(cp.codebook, res, itemNotes)));
  writeFileSync(path.join(dir, byVideo), toCsv(TALLY_HEADERS, tallyCsvRows(cp.codebook, perVideo, itemNotes)));
  ctx.log(`wrote ${byItem} and ${byVideo} in ${dir}`);

  const ok = res.n_people === EXPECTED.people && res.n_videos_coded === EXPECTED.videos;
  if (version !== CODEBOOK_VERSION) {
    ctx.log(`${res.n_people} people, ${res.n_videos_coded} videos coded by the ${version} runs. The ${EXPECTED.people}/${EXPECTED.videos} check applies to ${CODEBOOK_VERSION} only: ${version} is scoped (some items cover only some videos) and leaves out ${EXCLUDED_CHANNELS.join(', ')}. Read each item's pct_addressed against its scope in the note column.`);
    return;
  }
  ctx.log(`${res.n_people} people, ${res.n_videos_coded} videos: ${ok
    ? 'MATCHES the book (3,229 people, 5,523 videos)'
    : `DOES NOT MATCH the book's ${EXPECTED.people} people and ${EXPECTED.videos} videos; check before quoting any number`}`);
}

/**
 * Per item: the runs that fed it and their scope, for the CSV note column, so a scoped item's
 * pct_addressed is visibly a share of that subset. Empty for the full v1 runs (v1's files stay as they were).
 */
export function runScopeNotes(
  cb: { facts: Array<{ key: string }>; items: Array<{ key: string }> },
  runs: ReadonlyArray<{ id: string; params: Record<string, unknown> }>,
  version: string,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const it of [...cb.facts, ...cb.items]) {
    const parts: string[] = [];
    let scoped = false;
    for (const r of runs) {
      const items = Array.isArray(r.params?.items) && (r.params.items as string[]).length ? (r.params.items as string[]) : null;
      if (items && !items.includes(it.key)) continue;
      const onlyAddr = Array.isArray(r.params?.only_addressed) && (r.params.only_addressed as string[]).length ? (r.params.only_addressed as string[]) : null;
      if (items || onlyAddr) scoped = true;
      parts.push(`${r.id} (${[items ? `items ${items.join(',')}` : 'all items', onlyAddr ? `only videos where v1 ${onlyAddr.join('/')} is addressed` : 'all videos'].join('; ')})`);
    }
    if (parts.length && (scoped || version !== CODEBOOK_VERSION)) {
      out.set(it.key, `fed by runs: ${parts.join('; ')}${scoped ? '; pct_addressed is a share of the people/videos in those runs only, not of everyone' : ''}`);
    }
  }
  return out;
}

if (isDirectRun('book-rollup')) runCli((argv) => main(argv));
