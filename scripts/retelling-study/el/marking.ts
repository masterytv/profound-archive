/**
 * NDE elements study, the pilot marking sets E1 to E4 (ELEMENTS-DESIGN.md section 4), and their scoring. READ-ONLY on the database, no API call.
 *
 *   npx tsx scripts/retelling-study/el/marking.ts --build --run-id rt-el-pilot-20261211 [--s2-run rt-s2-pilot-20261207]
 *       writes, under scripts/retelling-study/out/el/<run id>/marking/ (gitignored: it holds transcript text and quotes):
 *         items.json         E1, E2, E4 items. E2 and E4 are BLIND (no answer of the model); E1 shows the model's quote only.
 *         items-after.json   E3 items (they show the model's `asked`): shown only after the marker has finished E1, E2 and E4.
 *         transcripts.json   the WHOLE transcript of each telling (T001 -> text), the experiencer's passages (S2 spans) between << and >>, so the marker
 *                            sees what S2 cut and what the interviewer asked. Without an S2 run the text is unmarked (the marker judges who speaks).
 *         key.json           the model's answers, video ids and person codes, sampling allocation. KEEP APART: never give it to a marker.
 *         contradiction-candidates.csv   element-level contradiction candidates with their quotes, for a person to review (video ids; never published)
 *   npx tsx scripts/retelling-study/el/marking.ts --score --run-id rt-el-pilot-20261211 --marks <marks.json>
 *       marks.json: [{ "item": "E1-001", "marker_id": "...", "marker_role": "ai_marker" | "owner", "answer": "yes", "fields": { "f01": "...", "f02": "..." } }, ...]
 *       prints, per check, the share of the model's answers the marker confirmed (Wilson 95%), against the threshold, and the AI marker / owner agreement.
 *
 * Deterministic: the same database state gives byte-identical files (fixed seeds in el/checklist.ts CHECKS; no timestamps).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { chunk } from '../lib/stage-common';
import { spanRuleOfRun } from '../lib/config';
import { fetchRun } from '../lib/engine';
import { prepareTranscript, verifyQuote } from '../lib/quotes';
import { fetchVerifiedTranscripts } from '../lib/snapshot';
import { createRtServiceClient, type Db } from '../lib/supabase';
import { readS2SegmentsFor } from '../s3/stage';
import { buildView, quoteContext } from '../s6/text-view';
import { experiencerSpans } from '../s4/stage';
import { mergeSpans, verifyQuoteInSpans, type Span } from '../s4/logic';
import { buildPairs } from './analyze-logic';
import { EL_OUT_ROOT } from './analyze';
import { CHECKS } from './checklist';
import { loadRun, tellingsOf } from './load';
import { CHECK_IDS, MarksError, buildMarkingSet, candidateRows, markedTranscript, scoreMarks, tellingRefs, type CheckId, type Mark, type MarkItem, type MarkingSet } from './marking-logic';
import { underOut } from './out-path';

const SCRIPT = 'el/marking.ts';
const OPTIONS: Record<string, OptDef> = {
  build: { type: 'boolean', help: 'build the marking sets (items, key, transcripts) under out/el/<run id>/marking/' },
  score: { type: 'boolean', help: 'score a marks file against the key' },
  'run-id': { type: 'string', help: 'the completed elements run (required)' },
  marks: { type: 'string', help: '--score: the marks file (JSON array)' },
  'allow-incomplete': { type: 'boolean', help: '--build: build from a run that is not completed (requests still unanswered are left out of the sets; say so in any report)' },
  's2-run': { type: 'string', help: '--build: a completed S2 run whose experiencer spans are marked in transcripts.json (default: the run the plan used, if any; none: the text is unmarked)' },
  out: { type: 'string', help: 'output folder, inside scripts/retelling-study/out/ only (default out/el/<run id>/marking)' },
  'no-transcripts': { type: 'boolean', help: '--build: leave transcripts.json out (and the quote context of the items)' },
};

const csv = (rows: Array<Record<string, string>>): string => {
  if (rows.length === 0) return 'pair_kind,video_id_a,video_id_b,item,value_a,value_b,quote_a,quote_b\n';
  const head = Object.keys(rows[0]);
  const cell = (s: string) => `"${s.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
  return [head.join(','), ...rows.map((r) => head.map((h) => cell(r[h])).join(','))].join('\n') + '\n';
};

/** What the marker is told about each check: neutral labels (nothing says which answer the model gave, or that E2 items are "not described" ones). */
const NEUTRAL = {
  E1: 'Does the quote show the element?',
  E2: 'Is the element in the telling?',
  E3: 'Is the "asked" flag right?',
  E4: 'Cause and age',
} as const;
const neutralChecks = (ids: readonly CheckId[]) => Object.fromEntries(ids.map((c) => [c, { label: NEUTRAL[c] }]));

export async function main(argv: string[], deps: { db?: Db; log?: (l: string) => void } = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText(SCRIPT, 'NDE elements study: pilot checks E1 to E4, marking sets and scoring (read-only).', OPTIONS)); return; }
  const v = parsed.values;
  const runId = str(v['run-id']);
  if (!runId) throw new CliError('--run-id <elements run> is required');
  if ((v.build === true) === (v.score === true)) throw new CliError('give exactly one of --build, --score');
  const out = underOut(str(v.out) ?? path.join(EL_OUT_ROOT, runId, 'marking'));

  if (v.score === true) {
    const marksFile = str(v.marks);
    if (!marksFile) throw new CliError('--score needs --marks <file>');
    const set = ['key.json', 'items.json', 'items-after.json'].map((f) => JSON.parse(readFileSync(path.join(out, f), 'utf8')));
    const marks = JSON.parse(readFileSync(marksFile, 'utf8')) as Mark[];
    let scored;
    try { scored = scoreMarks({ key: set[0].key, items: set[1].items, itemsAfter: set[2].items }, marks); } catch (e) { if (e instanceof MarksError) throw new CliError(e.message); throw e; }
    const { results, agreement, leakage } = scored;
    for (const r of results) {
      const p = r.score.proportion;
      log(`${r.check} ${r.label}: ${r.score.agree}/${r.score.n} confirmed${p.p === null ? '' : ` = ${(p.p * 100).toFixed(1)}% (Wilson 95% ${((p.lo ?? 0) * 100).toFixed(1)} to ${((p.hi ?? 0) * 100).toFixed(1)})`}; threshold ${(r.score.threshold * 100).toFixed(0)}%: ${r.score.passes === null ? 'not scored' : r.score.passes ? 'PASSES' : 'FAILS'}; cannot tell ${r.cannotTell}, not marked ${r.unmarked}`);
      if (r.decoys) log(`   E2 decoys (described cells, not in the score): the marker found the element in ${r.decoys.found} of ${r.decoys.n} marked${r.decoys.n > 0 && r.decoys.found === 0 ? ' (none: the marker may be answering "no" to everything)' : ''}`);
      const a = agreement[r.check];
      log(`   AI marker vs owner on the ${a.n} ${r.check === 'E4' ? 'field reading(s) (their own readings)' : 'item(s)'} both marked: agreement ${a.agreement === null ? 'n/a' : (a.agreement * 100).toFixed(1) + '%'}, kappa ${a.kappa === null ? 'n/a' : a.kappa.toFixed(3)}`);
    }
    if (leakage) log(`E1 quotes outside the experiencer's S2 spans (mechanical, host or interviewer words): ${leakage.outside} of ${leakage.n}`);
    return;
  }

  const db = deps.db ?? createRtServiceClient();
  const loaded = await loadRun(db, runId, { allowIncomplete: v['allow-incomplete'] === true, log });
  const s2Id = str(v['s2-run']) ?? loaded.plan.s2_run_id;
  // the S2 run whose spans are marked must be the elements run's own world: same snapshot and mode, and the span rule is the S2 run's own
  let spanRule = loaded.plan.span_rule;
  if (s2Id) {
    const s2 = await fetchRun(db, s2Id);
    if (!s2 || s2.stage !== 'S2' || s2.status !== 'completed') throw new CliError(`${s2Id} is not a completed S2 run`);
    const snap = String(loaded.run.params.snapshot_run_id), mode = String(loaded.run.params.mode);
    if (String(s2.params.snapshot_run_id) !== snap) throw new CliError(`S2 run ${s2Id} used snapshot ${String(s2.params.snapshot_run_id)}, but ${runId} used snapshot ${snap}: its spans do not belong to this run's transcripts`);
    if (String(s2.params.mode) !== mode) throw new CliError(`S2 run ${s2Id} is mode ${String(s2.params.mode)}, but ${runId} is mode ${mode}`);
    // the S2 run's own recorded rule wins; an S2 run that records none (the S2 stage does not) leaves the rule the elements run was planned with
    if (s2.params.span_rule !== undefined && s2.params.span_rule !== null) {
      try { spanRule = spanRuleOfRun(s2.params); } catch (e) { throw new CliError(`S2 run ${s2Id}: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }
  const tellings = tellingsOf(loaded, new Map());
  const answers = tellings.map((t) => ({ person_code: t.person_code, answer: t.answer! }));
  const set: MarkingSet = buildMarkingSet(answers);
  mkdirSync(out, { recursive: true });

  // the whole transcripts, experiencer passages marked; the quote context of E1 / E3 items; the mechanical "quote inside the experiencer's spans" flag of the key
  const refs = tellingRefs([...Object.values(set.key).map((k) => k.video_id)]);
  const transcripts: Record<string, string> = {};
  if (v['no-transcripts'] !== true) {
    const wanted = [...refs.keys()];
    const byId = new Map(loaded.snapshot.map((r) => [r.video_id, r]));
    const keyOf = (video: string) => Object.entries(set.key).filter(([, k]) => k.video_id === video && (k.check === 'E1' || k.check === 'E3'));
    let marked = 0, unmarked = 0;
    for (const page of chunk(wanted, 20)) {
      const segs = s2Id ? await readS2SegmentsFor(db, { s2_run_id: s2Id }, page) : new Map();
      for await (const ts of fetchVerifiedTranscripts(db, page.map((x) => byId.get(x)!), { pageSize: 20 })) {
        for (const t of ts) {
          const rows = segs.get(t.videoId) ?? [];
          const spans: Span[] | null = rows.length > 0 ? mergeSpans(experiencerSpans(rows, spanRule, t.text)) : null;
          transcripts[refs.get(t.videoId)!] = markedTranscript(t.text, spans);
          if (spans && spans.length > 0) marked++; else unmarked++;
          const view = buildView(t.text), nt = prepareTranscript(t.text);
          for (const [id, k] of keyOf(t.videoId)) {
            const q = k.model.quote ?? '';
            k.in_experiencer_span = spans && spans.length > 0 ? (verifyQuoteInSpans(q, nt, spans).verified ? true : verifyQuote(q, nt).verified ? false : null) : null;
            const c = quoteContext(view, q, null, 60);
            for (const item of [...set.items, ...set.itemsAfter] as MarkItem[]) if (item.id === id && c.located) { item.before = c.before; item.after = c.after; }
          }
        }
      }
    }
    log(`transcripts: ${marked} with the experiencer's passages marked (S2 run ${s2Id ?? '-'}, span rule ${s2Id ? spanRule : '-'}), ${unmarked} unmarked (no S2 segments: the marker judges who is speaking)`);
  }
  const meta = { format: set.format, run_id: runId };                  // the seeds are in key.json only (a seed name such as the decoy one must not reach the marker)
  const keyMeta = { ...meta, seeds: set.seeds };
  const sec = (items: MarkItem[]) => items.filter((i) => i.second_checker).map((i) => i.id);
  writeFileSync(path.join(out, 'items.json'), JSON.stringify({ ...meta, checks: neutralChecks(['E1', 'E2', 'E4']), items: set.items, second_checker_ids: sec(set.items) }, null, 2) + '\n');
  writeFileSync(path.join(out, 'items-after.json'), JSON.stringify({ ...meta, checks: neutralChecks(['E3']), items: set.itemsAfter, second_checker_ids: sec(set.itemsAfter) }, null, 2) + '\n');
  writeFileSync(path.join(out, 'key.json'), JSON.stringify({ ...keyMeta, checks: Object.fromEntries(CHECK_IDS.map((c) => [c, CHECKS[c]])), allocation: set.allocation, sizes: set.sizes, decoys: set.decoys, key: set.key }, null, 2) + '\n');
  log(`marking sets for ${runId}: E1 ${set.sizes.E1}, E2 ${set.sizes.E2} (${set.decoys} of them decoys), E3 ${set.sizes.E3}, E4 ${set.sizes.E4} items (second checker: ${CHECKS.secondCheckerShare * 100}% of each)`);
  if (set.decoys < CHECKS.E2.decoys) log(`NOTE: only ${set.decoys} of the ${CHECKS.E2.decoys} wanted E2 decoys could be drawn (too few described cells outside the E1 sample); the E2 set has ${set.decoys}`);
  const cand = candidateRows(buildPairs(tellings));
  writeFileSync(path.join(out, 'contradiction-candidates.csv'), csv(cand as unknown as Array<Record<string, string>>));
  log(`element-level contradiction candidates written for review: ${cand.length}`);
  if (v['no-transcripts'] !== true) {
    writeFileSync(path.join(out, 'transcripts.json'), JSON.stringify(Object.fromEntries(Object.entries(transcripts).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2) + '\n');
    log(`transcripts.json: ${Object.keys(transcripts).length} whole tellings (experiencer passages between << and >>)`);
  }
  log(`written under ${out} (gitignored). Give the marker items.json and transcripts.json; items-after.json only after E1, E2 and E4 are done; NEVER key.json.`);
}

if (isDirectRun('el/marking') || isDirectRun('el\\marking')) runCli(main);
export type { CheckId };
