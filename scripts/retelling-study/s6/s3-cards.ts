/**
 * S3 cards for a blind check of S3 runs side by side (owner's request 2026-12-09, after the split pilot): the section 8a s3_detail sample
 * (100 valid detail rows of each telling's final attempt, any origin, seed rt-mark8a-s3-v1, 60 words of context; exactly as
 * s6/build-pilot-marking.ts draws it) from EACH named S3 run, mixed in one seeded order under opaque card ids, so the marker cannot tell which
 * run a card came from. READ-ONLY on the database; no model call. Writes, under out/ (gitignored: transcript words):
 *
 *   <out>/cards.json   what the marker sees: card id, the detail line, the quote with its context, the AI's origin
 *   <out>/key.json     card id -> run and rt_details id (never shown to the marker)
 *
 *   npx tsx scripts/retelling-study/s6/s3-cards.ts --runs rt-s3x-pilot-20261209,rt-s3-pilot-20261209-v2 --out out/s3-cards-split-v1
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { fetchRun } from '../lib/engine';
import { compareStr, seedRank } from '../lib/hash';
import { assertNotElementsRun, chunk } from '../lib/stage-common';
import { fetchVerifiedTranscripts, readSnapshot } from '../lib/snapshot';
import { createRtServiceClient, selectAllKeyset, type Db } from '../lib/supabase';
import { SAMPLE_SIZES, SEEDS } from './pilot-config';
import { rankSample } from './sampling';
import { buildView, quoteContext, type TextView } from './text-view';

export const CARD_ORDER_SEED = 'rt-s3-cards-order-v1';

interface Row {
  id: number; video_id: string; attempt: number; row_kind: string; telling_code: string | null; segment_type: string | null; origin: string | null;
  detail_text: string | null; quote: string | null; quote_norm_offset: number | null; valid: boolean;
}
const COLS = 'id, video_id, attempt, row_kind, telling_code, segment_type, origin, detail_text, quote, quote_norm_offset, valid';

/** The builder's rule (s6/build-pilot-marking.ts finalAttempt): rows of each telling's highest attempt. */
function finalAttempt<T extends { attempt: number; video_id: string }>(rows: readonly T[]): T[] {
  const top = new Map<string, number>();
  for (const r of rows) top.set(r.video_id, Math.max(top.get(r.video_id) ?? 0, r.attempt));
  return rows.filter((r) => r.attempt === top.get(r.video_id));
}

export interface Card { card: string; detail_text: string; before: string; quote: string; after: string; located: boolean; ai_origin: string }
export interface KeyEntry { card: string; run_id: string; detail_id: number; video_id: string; origin: string; segment_type: string }

export async function buildCards(db: Db, runIds: readonly string[], n = SAMPLE_SIZES.s3): Promise<{ cards: Card[]; key: KeyEntry[]; report: string[] }> {
  const drawn: Array<{ run: string; r: Row }> = [];
  const report: string[] = [];
  let snapshotRunId: string | null = null;
  for (const id of runIds) {
    const run = await fetchRun(db, id);
    if (!run || run.stage !== 'S3' || run.status !== 'completed') throw new CliError(`${id} is not a completed S3 run`);
    assertNotElementsRun(run, 's3-cards');
    const snap = String(run.params.snapshot_run_id);
    if (snapshotRunId !== null && snap !== snapshotRunId) throw new CliError('the runs use different snapshots');
    snapshotRunId = snap;
    const videos = (run.params.plan as { people: Array<{ videos: string[] }> }).people.flatMap((p) => p.videos);
    const rows: Row[] = [];
    for (const ids of chunk(videos, 100)) rows.push(...await selectAllKeyset<Row & Record<string, unknown>>(db, 'rt_details', COLS, 'id', (q) => q.eq('run_id', id).in('video_id', ids as string[])));
    const pool = finalAttempt(rows).filter((r) => r.row_kind === 'detail' && r.valid && r.telling_code === null && r.detail_text !== null && r.quote !== null && r.segment_type !== null);
    const pick = rankSample(pool, (d) => String(d.id), SEEDS.s3, n);
    report.push(`${id}: pool ${pool.length} valid details, drew ${pick.length}`);
    for (const r of pick) drawn.push({ run: id, r });
  }
  const snapshot = await readSnapshot(db, snapshotRunId!);
  const byId = new Map(snapshot.map((s) => [s.video_id, s]));
  const need = [...new Set(drawn.map((d) => d.r.video_id))].sort(compareStr);
  const views = new Map<string, TextView>();
  for (const page of chunk(need, 20)) for await (const ts of fetchVerifiedTranscripts(db, page.map((v) => byId.get(v)!), { pageSize: 20 })) for (const t of ts) views.set(t.videoId, buildView(t.text));
  const ordered = drawn
    .map((d) => ({ d, rank: seedRank(CARD_ORDER_SEED, `${d.run}|${d.r.id}`) }))
    .sort((a, b) => compareStr(a.rank, b.rank));
  const cards: Card[] = [];
  const key: KeyEntry[] = [];
  ordered.forEach(({ d }, i) => {
    const card = `c${String(i + 1).padStart(3, '0')}`;
    const q = quoteContext(views.get(d.r.video_id)!, d.r.quote, d.r.quote_norm_offset, 60);
    cards.push({ card, detail_text: d.r.detail_text!, before: q.before, quote: q.quote, after: q.after, located: q.located, ai_origin: d.r.origin ?? 'UNCLEAR' });
    key.push({ card, run_id: d.run, detail_id: d.r.id, video_id: d.r.video_id, origin: d.r.origin ?? 'UNCLEAR', segment_type: d.r.segment_type! });
  });
  report.push(`${cards.length} cards; quote not located: ${cards.filter((c) => !c.located).length}`);
  return { cards, key, report };
}

const OPTIONS: Record<string, OptDef> = {
  runs: { type: 'string', help: 'comma-separated completed S3 runs (each gives its own s3_detail sample)' },
  out: { type: 'string', help: 'output folder under scripts/retelling-study/out/ (gitignored)' },
};

export async function main(argv: string[]): Promise<void> {
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { console.log(helpText('s6/s3-cards.ts', 'Blind S3 cards from one or more S3 runs (read-only).', OPTIONS)); return; }
  const runs = (str(parsed.values.runs) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const out = str(parsed.values.out);
  if (runs.length === 0 || !out) throw new CliError('--runs and --out are required');
  const dir = path.resolve(path.join(__dirname, '..'), out);
  if (!dir.startsWith(path.join(__dirname, '..', 'out') + path.sep)) throw new CliError('--out must be under scripts/retelling-study/out/ (gitignored)');
  const r = await buildCards(createRtServiceClient(), runs);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'cards.json'), JSON.stringify(r.cards, null, 1));
  writeFileSync(path.join(dir, 'key.json'), JSON.stringify(r.key, null, 1));
  for (const l of r.report) console.log(l);
  console.log(`wrote ${dir}/cards.json and key.json`);
}

if (isDirectRun('s6/s3-cards') || isDirectRun('s6\\s3-cards')) runCli(main);
