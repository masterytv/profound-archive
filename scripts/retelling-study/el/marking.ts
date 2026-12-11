/**
 * NDE elements study, the pilot marking sets E1 to E4 (ELEMENTS-DESIGN.md section 4), and their scoring. READ-ONLY on the database, no API call.
 *
 *   npx tsx scripts/retelling-study/el/marking.ts --build --run-id rt-el-pilot-20261211
 *       writes, under scripts/retelling-study/out/el/<run id>/marking/ (gitignored: it holds transcript text and quotes):
 *         items.json         E1, E2, E4 items. E2 and E4 are BLIND (no answer of the model); E1 shows the model's quote only.
 *         items-after.json   E3 items (they show the model's `asked`): shown only after the marker has finished E1, E2 and E4.
 *         transcripts.json   the text the model was shown for each telling (T001 -> text), so the marker can search it.
 *         key.json           the model's answers, video ids and person codes, sampling allocation. KEEP APART: never give it to a marker.
 *         contradiction-candidates.csv   element-level contradiction candidates with their quotes, for a person to review (video ids; never published)
 *   npx tsx scripts/retelling-study/el/marking.ts --score --run-id rt-el-pilot-20261211 --marks <marks.json>
 *       marks.json: [{ "item": "E1-001", "marker_id": "...", "marker_role": "ai_marker" | "owner", "answer": "yes", "fields": { "f01": "...", "f02": "..." } }, ...]
 *       prints, per check, the share of the model's answers the marker confirmed (Wilson 95%), against the threshold, and the AI marker / owner agreement.
 *
 * Deterministic: the same database state gives byte-identical files (fixed seeds in el/checklist.ts CHECKS; no timestamps).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { chunk } from '../lib/stage-common';
import { fetchVerifiedTranscripts } from '../lib/snapshot';
import { createRtServiceClient, type Db } from '../lib/supabase';
import { readS2SegmentsFor } from '../s3/stage';
import { buildPairs } from './analyze-logic';
import { EL_OUT_ROOT } from './analyze';
import { CHECKS } from './checklist';
import { loadRun, tellingsOf } from './load';
import { CHECK_IDS, buildMarkingSet, candidateRows, scoreMarks, tellingRefs, type CheckId, type Mark, type MarkingSet } from './marking-logic';
import { shownInput } from './stage';

const SCRIPT = 'el/marking.ts';
const OPTIONS: Record<string, OptDef> = {
  build: { type: 'boolean', help: 'build the marking sets (items, key, transcripts) under out/el/<run id>/marking/' },
  score: { type: 'boolean', help: 'score a marks file against the key' },
  'run-id': { type: 'string', help: 'the completed elements run (required)' },
  marks: { type: 'string', help: '--score: the marks file (JSON array)' },
  out: { type: 'string', help: 'output folder (default scripts/retelling-study/out/el/<run id>/marking)' },
  'no-transcripts': { type: 'boolean', help: '--build: leave transcripts.json out' },
};

const csv = (rows: Array<Record<string, string>>): string => {
  if (rows.length === 0) return 'pair_kind,video_id_a,video_id_b,item,value_a,value_b,quote_a,quote_b\n';
  const head = Object.keys(rows[0]);
  const cell = (s: string) => `"${s.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
  return [head.join(','), ...rows.map((r) => head.map((h) => cell(r[h])).join(','))].join('\n') + '\n';
};

export async function main(argv: string[], deps: { db?: Db; log?: (l: string) => void } = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText(SCRIPT, 'NDE elements study: pilot checks E1 to E4, marking sets and scoring (read-only).', OPTIONS)); return; }
  const v = parsed.values;
  const runId = str(v['run-id']);
  if (!runId) throw new CliError('--run-id <elements run> is required');
  if ((v.build === true) === (v.score === true)) throw new CliError('give exactly one of --build, --score');
  const out = str(v.out) ?? path.join(EL_OUT_ROOT, runId, 'marking');

  if (v.score === true) {
    const marksFile = str(v.marks);
    if (!marksFile) throw new CliError('--score needs --marks <file>');
    const set = ['key.json', 'items.json', 'items-after.json'].map((f) => JSON.parse(readFileSync(path.join(out, f), 'utf8')));
    const marks = JSON.parse(readFileSync(marksFile, 'utf8')) as Mark[];
    const { results, agreement } = scoreMarks({ key: set[0].key, items: set[1].items, itemsAfter: set[2].items }, marks);
    for (const r of results) {
      const p = r.score.proportion;
      log(`${r.check} ${r.label}: ${r.score.agree}/${r.score.n} confirmed${p.p === null ? '' : ` = ${(p.p * 100).toFixed(1)}% (Wilson 95% ${((p.lo ?? 0) * 100).toFixed(1)} to ${((p.hi ?? 0) * 100).toFixed(1)})`}; threshold ${(r.score.threshold * 100).toFixed(0)}%: ${r.score.passes === null ? 'not scored' : r.score.passes ? 'PASSES' : 'FAILS'}; cannot tell ${r.cannotTell}, not marked ${r.unmarked}`);
      const a = agreement[r.check];
      log(`   AI marker vs owner on the ${a.n} item(s) both marked: agreement ${a.agreement === null ? 'n/a' : (a.agreement * 100).toFixed(1) + '%'}, kappa ${a.kappa === null ? 'n/a' : a.kappa.toFixed(3)}`);
    }
    return;
  }

  const db = deps.db ?? createRtServiceClient();
  const loaded = await loadRun(db, runId, { log });
  const tellings = tellingsOf(loaded, new Map());
  const answers = tellings.map((t) => ({ person_code: t.person_code, answer: t.answer! }));
  const set: MarkingSet = buildMarkingSet(answers);
  mkdirSync(out, { recursive: true });
  const meta = { format: set.format, run_id: runId, seeds: set.seeds, checks: Object.fromEntries(CHECK_IDS.map((c) => [c, CHECKS[c]])) };
  writeFileSync(path.join(out, 'items.json'), JSON.stringify({ ...meta, items: set.items.filter((i) => i.check !== 'E3'), second_checker_ids: set.items.filter((i) => i.second_checker).map((i) => i.id) }, null, 2) + '\n');
  writeFileSync(path.join(out, 'items-after.json'), JSON.stringify({ ...meta, items: set.itemsAfter, second_checker_ids: set.itemsAfter.filter((i) => i.second_checker).map((i) => i.id) }, null, 2) + '\n');
  writeFileSync(path.join(out, 'key.json'), JSON.stringify({ ...meta, allocation: set.allocation, sizes: set.sizes, key: set.key }, null, 2) + '\n');
  log(`marking sets for ${runId}: E1 ${set.sizes.E1}, E2 ${set.sizes.E2}, E3 ${set.sizes.E3}, E4 ${set.sizes.E4} items (second checker: 20% of each)`);
  const cand = candidateRows(buildPairs(tellings));
  writeFileSync(path.join(out, 'contradiction-candidates.csv'), csv(cand as unknown as Array<Record<string, string>>));
  log(`element-level contradiction candidates written for review: ${cand.length}`);
  if (v['no-transcripts'] !== true) {
    const refs = tellingRefs([...Object.values(set.key).map((k) => k.video_id)]);
    const wanted = [...refs.keys()];
    const byId = new Map(loaded.snapshot.map((r) => [r.video_id, r]));
    const texts: Record<string, string> = {};
    for (const page of chunk(wanted, 20)) {
      const segs = loaded.plan.s2_run_id ? await readS2SegmentsFor(loaded.db, { s2_run_id: loaded.plan.s2_run_id }, page.filter((x) => loaded.plan.s2_videos.includes(x))) : new Map();
      for await (const ts of fetchVerifiedTranscripts(loaded.db, page.map((x) => byId.get(x)!), { pageSize: 20 })) {
        for (const t of ts) texts[refs.get(t.videoId)!] = shownInput(loaded.plan, t.videoId, t.text, segs).shown;
      }
    }
    writeFileSync(path.join(out, 'transcripts.json'), JSON.stringify(Object.fromEntries(Object.entries(texts).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2) + '\n');
    log(`transcripts.json: ${Object.keys(texts).length} tellings (the text the model was shown)`);
  }
  log(`written under ${out} (gitignored). Give the marker items.json and transcripts.json; items-after.json only after E1, E2 and E4 are done; NEVER key.json.`);
}

if (isDirectRun('el/marking') || isDirectRun('el\\marking')) runCli(main);
export type { CheckId };
