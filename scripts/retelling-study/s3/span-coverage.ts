/**
 * Read-only: how much of each telling's transcript the S2 segments cover under the legacy and the tiled span rule, and how
 * often each tiled-rule branch fires (TiledStats). Reproduces the figures in PROTOCOL section 13 (2026-12-08, tiled span rule)
 * and the README. No API call and no database write.
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/s3/span-coverage.ts [--s4-run <id>]
 *
 * The tellings are those of the S4 run's pair plan (default: the S4 pilot, 98 tellings); segments come from that plan's S2 run.
 */
import { fetchRun } from '../lib/engine';
import { prepareTranscript } from '../lib/quotes';
import { fetchVerifiedTranscripts, readSnapshot } from '../lib/snapshot';
import { createRtServiceClient } from '../lib/supabase';
import { SPAN_RULE_LEGACY, SPAN_RULE_TILED } from '../lib/config';
import { readS2SegmentsFor, segInfos, tiledSpans, type TiledStats } from './stage';

function coverage(spans: ReadonlyArray<{ start: number; endExcl: number }>, len: number): number {
  let covered = 0, pos = 0;
  for (const s of [...spans].sort((a, b) => a.start - b.start)) { covered += Math.max(0, s.endExcl - Math.max(s.start, pos)); pos = Math.max(pos, s.endExcl); }
  return len === 0 ? 0 : covered / len;
}

async function main(): Promise<void> {
  const i = process.argv.indexOf('--s4-run');
  const s4RunId = i > 0 ? process.argv[i + 1] : 'rt-s4-pilot-20261207';
  const db = createRtServiceClient();
  const run = await fetchRun(db, s4RunId);
  if (!run) throw new Error(`run ${s4RunId} not found`);
  const plan = run.params.plan as { pairs: { a: string; b: string }[]; s2_run_id: string };
  const vids = [...new Set(plan.pairs.flatMap((p) => [p.a, p.b]))].sort();
  const snap = new Map((await readSnapshot(db, String(run.params.snapshot_run_id))).map((s) => [s.video_id, s]));
  const texts = new Map<string, string>();
  for (let k = 0; k < vids.length; k += 20) {
    for await (const page of fetchVerifiedTranscripts(db, vids.slice(k, k + 20).map((v) => snap.get(v)!), { pageSize: 20 })) for (const t of page) texts.set(t.videoId, t.text);
  }
  const segs = await readS2SegmentsFor(db, plan as never, vids);
  const legacy: number[] = [], tiled: number[] = [];
  let lenAll = 0, legacyCovered = 0, tiledCovered = 0;
  const sum: TiledStats = { spans: 0, behindCursor: 0, notAfterPrevious: 0, collisionDropped: 0, cutAtVerifiedEnd: 0, cutAtRowStart: 0, keptTiledBoundary: 0 };
  for (const v of vids) {
    const len = prepareTranscript(texts.get(v) ?? '').normalized.length;
    const rows = segs.get(v) ?? [];
    const cl = coverage(segInfos(rows, SPAN_RULE_LEGACY), len);
    const t = tiledSpans(rows, len);
    const ct = coverage(t.spans, len);
    legacy.push(cl); tiled.push(ct); lenAll += len; legacyCovered += cl * len; tiledCovered += ct * len;
    for (const k of Object.keys(sum) as (keyof TiledStats)[]) sum[k] += t.stats[k];
  }
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const describe = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return `mean ${pct(s.reduce((a, b) => a + b, 0) / s.length)}, median ${pct(s[Math.floor((s.length - 1) / 2)])}, lowest ${pct(s[0])}`;
  };
  console.log(`tellings: ${vids.length} (S4 run ${s4RunId}, S2 run ${plan.s2_run_id})`);
  console.log(`${SPAN_RULE_LEGACY}: covered per telling ${describe(legacy)}; pooled characters in no span ${pct(1 - legacyCovered / lenAll)}`);
  console.log(`${SPAN_RULE_TILED}: covered per telling ${describe(tiled)}; pooled characters in no span ${pct(1 - tiledCovered / lenAll)}`);
  console.log(`${SPAN_RULE_TILED} branch counts: ${JSON.stringify(sum)}`);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
