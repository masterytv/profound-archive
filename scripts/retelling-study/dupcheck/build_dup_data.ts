/**
 * Round 1 pair selection and blind-marking data for the duplicate-threshold check (PROTOCOL section 4.2 and 13).
 * READ-ONLY on the database (the guarded client only allows select on nde_vids). Needs NEXT_PUBLIC_SUPABASE_URL
 * and SUPABASE_SERVICE_ROLE_KEY in the environment.
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/dupcheck/build_dup_data.ts [out.json]
 *
 * Inputs (WORK/inputs/, frozen copies of what the Jaccard-rule S1 code wrote): dup_borderline_pairs.csv (30 pairs
 * next to the old 0.50 threshold) and dup_high_containment_pairs.csv (pairs with containment >= 0.5 that the old rule
 * kept). Selection: all 30 borderline pairs plus 10 high-containment pairs with containment >= 0.8 and 10 below it,
 * drawn with seed 'rt-dupcheck-v1' (sha256 ranking), shuffled with the same seed, second checker = a seeded 10.
 * Outputs: out.json (default WORK/round1/dup_data.json: the page data, with each video's opening ~130 words; it holds
 * transcript text and stays out of git) and WORK/round1/dup_check_key.csv (which set each pair came from and its old
 * scores: the answer key, never shown to the marker).
 */
import { createHash } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { createRtServiceClient } from '../lib/supabase';
import { OUT, WORK } from './paths';

const INPUTS = path.join(WORK, 'inputs');
const csv = (f: string): Array<Record<string, string>> => {
  const [h, ...rows] = readFileSync(path.join(INPUTS, f), 'utf8').trim().split('\n');
  const H = h.split(',');
  return rows.map((r) => {
    const v: string[] = [];
    let cur = '', q = false;
    for (const ch of r) { if (ch === '"') q = !q; else if (ch === ',' && !q) { v.push(cur); cur = ''; } else cur += ch; }
    v.push(cur);
    return Object.fromEntries(H.map((k, i) => [k, v[i]]));
  });
};
const rank = (seed: string, s: string) => createHash('sha256').update(seed + '|' + s).digest('hex');
interface Pair { a: string; b: string; set: string; jac: number; con: number }

async function main() {
  const outJson = process.argv[2] ?? path.join(WORK, 'round1', 'dup_data.json');
  mkdirSync(path.dirname(outJson), { recursive: true });
  const border: Pair[] = csv('dup_borderline_pairs.csv').map((x) => ({ a: x.video_id_a, b: x.video_id_b, set: 'borderline', jac: +x.jaccard, con: +x.containment }));
  const high: Pair[] = csv('dup_high_containment_pairs.csv').map((x) => ({ a: x.video_id_a, b: x.video_id_b, set: 'high_containment', jac: +x.jaccard, con: +x.containment }));
  const SEED = 'rt-dupcheck-v1';
  const pick = (arr: Pair[], n: number) => arr.sort((p, q) => (rank(SEED, p.a + '|' + p.b) < rank(SEED, q.a + '|' + q.b) ? -1 : 1)).slice(0, n);
  const hc = [...pick(high.filter((x) => x.con >= 0.8), 10), ...pick(high.filter((x) => x.con < 0.8), 10)];
  const seen = new Set(border.map((x) => x.a + '|' + x.b));
  const pairs = [...border, ...hc.filter((x) => !seen.has(x.a + '|' + x.b))];
  pairs.sort((p, q) => (rank(SEED + ':order', p.a + '|' + p.b) < rank(SEED + ':order', q.a + '|' + q.b) ? -1 : 1));
  const db = createRtServiceClient();
  const ids = [...new Set(pairs.flatMap((p) => [p.a, p.b]))];
  const vids: Record<string, { id: string; title: string; channel: string; date: string | null; duration: unknown; words: number; open: string }> = {};
  for (let i = 0; i < ids.length; i += 20) {
    const { data, error } = await db.from('nde_vids').select('videoId,title,channelName,date,duration,subtitles_punctuated,subtitles_cleaned,subtitles').in('videoId', ids.slice(i, i + 20));
    if (error) throw error;
    for (const v of (data ?? []) as unknown as Array<Record<string, string | null>>) {
      const t = (v.subtitles_punctuated || v.subtitles_cleaned || v.subtitles || '').replace(/\s+/g, ' ').trim();
      vids[v.videoId as string] = { id: v.videoId as string, title: v.title as string, channel: v.channelName as string, date: v.date ? v.date.slice(0, 10) : null, duration: v.duration, words: t.split(' ').length, open: t.split(' ').slice(0, 130).join(' ') };
    }
  }
  const missing = ids.filter((i) => !vids[i]);
  if (missing.length) throw new Error('missing ' + missing);
  const pub = pairs.map((p, i) => ({ n: i + 1, target: p.a + '|' + p.b, a: vids[p.a], b: vids[p.b] }));
  // second checker: a fixed 20% (10 pairs), seeded
  const second = [...pub].sort((p, q) => (rank(SEED + ':second', p.target) < rank(SEED + ':second', q.target) ? -1 : 1)).slice(0, 10).map((p) => p.target);
  writeFileSync(outJson, JSON.stringify({ seed: SEED, pairs: pub, second }));
  // private key (sets and scores) kept out of the page
  writeFileSync(path.join(WORK, 'round1', 'dup_check_key.csv'), 'n,target,set,jaccard,containment\n' + pairs.map((p, i) => [i + 1, p.a + '|' + p.b, p.set, p.jac, p.con].join(',')).join('\n') + '\n');
  console.log('pairs', pub.length, 'borderline', border.length, 'high', hc.length, 'videos', ids.length, 'second', second.length, '(inputs from', INPUTS + ', outputs under', WORK + ', S1 out dir', OUT + ')');
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
