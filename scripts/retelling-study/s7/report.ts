/**
 * S7 output writer: a results report in Markdown and CSV tables (PROTOCOL 12 step 3 style). AGGREGATES ONLY (PROTOCOL 11): no per-person or
 * per-pair line, no person code, no video id. Every figure carries its n and its 95% interval. The writer refuses to write a file that
 * contains an identifier of the input (person code, video id, pair id): see assertNoIdentifiers.
 *
 * Wording follows PROTOCOL 11: "changed", "added", "not mentioned".
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { csvText } from '../lib/csv';
import type { FlowRow } from '../lib/flow';
import { FlowTable } from '../lib/flow';
import { BOOTSTRAP_RESAMPLES, BOOTSTRAP_SEED, FROZEN_PLAN_COMMIT, MARGIN_C1, MARGIN_C2, MIN_PEOPLE, MIN_VALID_RESAMPLE_SHARE, REPORT_LABEL, RESEARCH_DIR, WARDELL_REFERENCE } from './config';
import type { ConfResult, Decision, RehearsalSplit } from './confirmatory';
import type { PartCount } from './assemble';
import type { RunMeta } from './load';
import type { S7Results } from './analyse';
import type { Gate } from './gate';
import type { BootInterval } from './stats';

// ---- the frozen-plan commit ------------------------------------------------------------------------------------------------

/** The commit hash after "Frozen at commit:" in a plan file's text, or null. */
export function frozenCommitIn(text: string): string | null {
  const m = /Frozen at commit:\s*`([0-9a-f]{40})`/.exec(text);
  return m ? m[1] : null;
}

/**
 * The frozen-plan commit for the report: read from PROTOCOL.md and PREREGISTRATION.md, which must agree with each other and with
 * FROZEN_PLAN_COMMIT. Falls back to the constant when the research folder is not next to the code (the report then says so).
 */
export function frozenPlanCommit(researchDir: string = RESEARCH_DIR): { commit: string; source: string } {
  const files = ['PROTOCOL.md', 'PREREGISTRATION.md'].map((f) => path.join(researchDir, f));
  if (!files.every((f) => existsSync(f))) return { commit: FROZEN_PLAN_COMMIT, source: 'constant in s7/config.ts (plan files not found next to the code)' };
  const found = files.map((f) => frozenCommitIn(readFileSync(f, 'utf8')));
  if (found.some((c) => c === null) || found[0] !== found[1]) throw new Error(`PROTOCOL.md and PREREGISTRATION.md do not carry the same "Frozen at commit" hash (${found.join(' / ')})`);
  if (found[0] !== FROZEN_PLAN_COMMIT) throw new Error(`the plan files say frozen at ${found[0]} but s7/config.ts FROZEN_PLAN_COMMIT is ${FROZEN_PLAN_COMMIT}`);
  return { commit: found[0] as string, source: 'PROTOCOL.md and PREREGISTRATION.md' };
}

// ---- formatting -----------------------------------------------------------------------------------------------------------------

const n1 = (x: number) => x.toFixed(1);
/** Proportion as a percentage. */
export const pct = (x: number | null): string => (x === null ? 'n/a' : `${n1(100 * x)}%`);
/** Difference of proportions as signed percentage points. */
export const pts = (x: number | null): string => (x === null ? 'n/a' : `${x >= 0 ? '+' : '-'}${n1(Math.abs(100 * x))}`);
const num = (x: number | null, d = 2): string => (x === null ? 'n/a' : x.toFixed(d));
const round6 = (x: number | null): number | '' => (x === null ? '' : Number(x.toFixed(6)));

/** PROTOCOL 11: a cell, group or relation with fewer than MIN_PEOPLE people is not shown. */
export const SMALL = `fewer than ${MIN_PEOPLE} people`;
export const isSmall = (people: number): boolean => people < MIN_PEOPLE;

/** An interval is shown only when at least 95% of the resamples (1,900 of 2,000) gave a defined statistic. */
export const intervalShown = (i: Pick<BootInterval, 'validResamples' | 'resamples' | 'estimate'>): boolean => i.estimate !== null && i.validResamples >= MIN_VALID_RESAMPLE_SHARE * i.resamples;
const noInterval = (i: BootInterval): string => `interval not shown: ${i.validResamples} of ${i.resamples} resamples valid`;

const ciPct = (i: BootInterval): string => (i.estimate === null ? 'n/a' : intervalShown(i) ? `${pct(i.estimate)} (${pct(i.lo)} to ${pct(i.hi)})` : `${pct(i.estimate)} (${noInterval(i)})`);
const ciPts = (i: BootInterval): string => (i.estimate === null ? 'n/a' : intervalShown(i) ? `${pts(i.estimate)} pts (${pts(i.lo)} to ${pts(i.hi)})` : `${pts(i.estimate)} pts (${noInterval(i)})`);
const ciNum = (i: BootInterval, d = 2): string => (i.estimate === null ? 'n/a' : intervalShown(i) ? `${num(i.estimate, d)} (${num(i.lo, d)} to ${num(i.hi, d)})` : `${num(i.estimate, d)} (${noInterval(i)})`);

/** CSV cells of an interval: blank when it is not shown. */
const csvCi = (i: BootInterval): Array<number | ''> => [round6(i.estimate), intervalShown(i) ? round6(i.lo) : '', intervalShown(i) ? round6(i.hi) : ''];

export function decisionText(id: 'C1' | 'C2', d: Decision | null): string {
  const h = id === 'C1' ? 'H1' : 'H2';
  const m = id === 'C1' ? `${pts(MARGIN_C1)} points` : `${pts(MARGIN_C2)} point`;
  if (d === null) return 'No decision: too few people for an interval.';
  if (id === 'C1') {
    if (d === 'supports') return `Supports ${h}: the whole 95% interval lies above ${m}.`;
    if (d === 'counts_against') return `Counts against ${h}: the whole 95% interval lies below ${m}.`;
  } else {
    if (d === 'supports') return `Supports ${h}: the whole 95% interval lies below ${m}.`;
    if (d === 'counts_against') return `Counts against ${h}: the whole 95% interval lies above ${m}.`;
  }
  return `Inconclusive: the 95% interval includes ${m}.`;
}

/**
 * What the report may say about C1 / C2 for a result: the decision, or why there is none. Order: too few people; the run or seed is not the
 * preregistered one; C2 provisional while contradictions have no ruling; otherwise the decision.
 */
export function shownDecision(id: 'C1' | 'C2', r: ConfResult, gate: Gate): { text: string; decision: Decision | null } {
  if (isSmall(r.people)) return { text: SMALL, decision: null };
  if (gate.banners.length) return { text: `No decision: ${gate.banners.join('; ')}.`, decision: null };
  if (id === 'C2' && gate.c2Provisional) return { text: gate.c2Provisional, decision: null };
  return { text: decisionText(id, r.decision), decision: r.decision };
}

const mdTable = (head: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number>>): string =>
  [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

// ---- identifiers guard ---------------------------------------------------------------------------------------------------------

export interface Identifiers { personCodes: string[]; videoIds: string[]; pairIds: string[] }

/** Throws if any text contains an identifier of the input. Ids shorter than 5 characters are not checked (they could occur inside ordinary words). */
export function assertNoIdentifiers(texts: Readonly<Record<string, string>>, ids: Identifiers): void {
  const all = [...ids.personCodes, ...ids.videoIds, ...ids.pairIds].filter((x) => x.length >= 5);
  for (const [name, text] of Object.entries(texts)) {
    for (const id of all) if (text.includes(id)) throw new Error(`output "${name}" contains an identifier from the input; aggregates only (PROTOCOL 11)`);
  }
}

// ---- tables (CSV) -----------------------------------------------------------------------------------------------------------------

const SMALL_CSV = '<5';
const peopleCell = (n: number): number | string => (isSmall(n) ? SMALL_CSV : n);

/**
 * Complementary suppression (PROTOCOL 11). The two rehearsal groups partition the people of C1 / C2, so a shown total with one shown group would give the
 * other by subtraction (12 people split 11 / 1: 12 x difference of all - 11 x difference of the large group = the small group's value). If EITHER group is
 * under MIN_PEOPLE, BOTH are hidden (people, pairs, figures, decisions), in the report and in the tables.
 */
/**
 * Complementary suppression (PROTOCOL 11). The all-people row is shown, and all people = below + above + unknown share. So if either group,
 * or a non-zero unknown count, is under the small-cell limit, the others would give it away by subtraction: both groups are then hidden
 * (figures and people counts, in the report, the table and the log) and the unknown count is shown only as "fewer than 5 people".
 */
export const rehearsalGroupsHidden = (split: RehearsalSplit): boolean =>
  isSmall(split.below.c1.people) || isSmall(split.above.c1.people) || (split.unknown > 0 && isSmall(split.unknown));

function groupRows(split: RehearsalSplit): Array<[string, ConfResult, ConfResult]> {
  return [['at or below the median set-piece share', split.below.c1, split.below.c2], ['above the median set-piece share', split.above.c1, split.above.c2]];
}

const ROW_FLOW_STEPS = (rw: S7Results['assembled']['rows']): Array<[string, PartCount | number]> => [
  ['alignment rows of the aligned pairs (final attempt)', rw.total],
  ['not valid (detail not aligned, quote not verified, ...)', rw.invalid],
  ['detail missing or without an NDE or backstory part', rw.missingDetail],
  ['the other telling did not cover that part (left out of the rates)', rw.notCovered],
  ['the two details are in different parts (in neither part)', rw.mixedPart],
  ['kept rows', rw.kept],
  ['of the kept rows: a detail after a specific question or of unclear origin (outside the volunteered-only scores)', rw.notVolunteered],
  // align-v4 only
  ...(rw.supplementary ? [['of the kept rows: a supplementary side (a fact S3 did not extract, found by the look-up; origin unclear, so outside the volunteered-only scores)', rw.supplementary] as [string, PartCount]] : []),
  ...(rw.repeats ? [['of the kept rows: a repeat that took its head\'s code (each detail counted once per code)', rw.repeats] as [string, PartCount]] : []),
];
const partCells = (v: PartCount | number): number[] => (typeof v === 'number' ? [0, 0, v] : [v.NDE, v.BACKSTORY, v.neither]);

export function buildTables(r: S7Results, flow: FlowRow[]): Record<string, string> {
  const c = r.confirmatory;
  const status = r.gate.status;
  const t: Record<string, string> = {};
  /** Every table ends with the analysis status, so that no table can be read without the label that applies to it. */
  const tbl = (head: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null>>) =>
    csvText([...head, 'analysis_status'], rows.map((row) => [...row, status]));

  t['flow.csv'] = tbl(['step', 'removed', 'remaining', 'people', 'reason'], flow.map((f) => (f.people !== null && isSmall(f.people) ? [f.step, SMALL_CSV, SMALL_CSV, SMALL_CSV, f.reason] : [f.step, f.removed ?? '', f.remaining, f.people ?? '', f.reason])));
  t['row_flow.csv'] = tbl(['step', 'nde', 'backstory', 'neither_or_unknown', 'total'], ROW_FLOW_STEPS(r.assembled.rows).map(([step, v]) => { const c3 = partCells(v); return [step, ...c3, c3[0] + c3[1] + c3[2]]; }));

  const confRow = (label: string, x: ConfResult, hide = false) => {
    const d = shownDecision(x.id, x, r.gate);
    if (hide || isSmall(x.people)) return [x.id, label, SMALL_CSV, SMALL_CSV, '', '', '', '', '', '', '', '', '', x.margin, '', SMALL];
    return [x.id, label, x.people, x.pairs, ...csvCi(x.nde), ...csvCi(x.backstory), ...csvCi(x.diff), x.margin, d.decision ?? '', d.decision ? '' : d.text];
  };
  t['confirmatory.csv'] = tbl(['analysis', 'group', 'people', 'pairs', 'nde', 'nde_lo', 'nde_hi', 'backstory', 'backstory_lo', 'backstory_hi', 'diff_nde_minus_backstory', 'diff_lo', 'diff_hi', 'margin', 'decision', 'decision_note'], [
    confRow('all people', c.c1), confRow('all people', c.c2),
    ...groupRows(c.rehearsal).flatMap(([g, a, b]) => [confRow(g, a, rehearsalGroupsHidden(c.rehearsal)), confRow(g, b, rehearsalGroupsHidden(c.rehearsal))]),
  ]);
  t['code_shares.csv'] = tbl(['part', 'code', 'people', 'pairs', 'details', 'mean_share', 'lo', 'hi'], r.shares.map((s) => (isSmall(s.people)
    ? [s.part, s.key, SMALL_CSV, SMALL_CSV, SMALL_CSV, '', '', '']
    : [s.part, s.key, s.people, s.pairs, s.details, ...csvCi(s.interval)])));
  t['relations.csv'] = tbl(['expectation', 'covariate', 'outcome', 'part', 'people', 'pairs', 'spearman_rho', 'lo', 'hi', 'valid_resamples', 'resamples'], r.relations.map((x) => (isSmall(x.people)
    ? [x.expectation, x.covariate, x.outcome, x.part, SMALL_CSV, SMALL_CSV, '', '', '', '', '']
    : [x.expectation, x.covariate, x.outcome, x.part, x.people, x.pairs, ...csvCi(x.rho), x.rho.validResamples, x.rho.resamples])));
  const nb = r.newByOrigin;
  const nbRow = (m: string, details: number | '', i: BootInterval) => (isSmall(nb.people) ? [m, SMALL_CSV, '', '', '', ''] : [m, nb.people, details, ...csvCi(i)]);
  t['new_by_origin.csv'] = tbl(['measure', 'people', 'details', 'estimate', 'lo', 'hi'], [
    nbRow('share of later-telling volunteered details that are NEW', nb.detailsVolunteered, nb.volunteered),
    nbRow('share of later-telling specific-question details that are NEW', nb.detailsSpecific, nb.specific),
    nbRow('specific minus volunteered', '', nb.diff),
  ]);
  const tcRow = (code: string, measure: string, order: number | '', i: BootInterval) => (isSmall(i.n) ? [code, measure, order, SMALL_CSV, '', '', ''] : [code, measure, order, i.n, ...csvCi(i)]);
  t['telling_codes.csv'] = tbl(['code', 'measure', 'telling_number', 'people', 'estimate_per_1000_words', 'lo', 'hi'], [
    ...r.trends.flatMap((tr) => [tcRow(tr.code, 'last minus first telling', '', tr.lastMinusFirst), ...tr.byOrder.map((b) => tcRow(tr.code, 'mean rate', b.order, b.interval))]),
    tcRow('TEMPLATE_TERM', 'share of a person\'s distinct terms first used after the first telling (proportion, not per 1000 words)', '', { ...r.templateLater.shareFirstInLaterTelling, n: r.templateLater.people }),
  ]);
  const ref = WARDELL_REFERENCE;
  const share = (part: 'NDE' | 'BACKSTORY', key: string) => r.shares.find((s) => s.part === part && s.key === key)!;
  t['reference_wardell.csv'] = tbl(['source', 'group', 'people', 'consistent', 'consistent_lo', 'consistent_hi', 'contradictory', 'contradictory_lo', 'contradictory_hi'], [
    [ref.citation, 'published reference (not a control)', '', ref.consistent, '', '', ref.contradictory, '', ''],
    ...(['NDE', 'BACKSTORY'] as const).map((p) => (isSmall(share(p, 'CONSISTENT').people)
      ? ['this study (volunteered details, owner-confirmed contradictions)', p, SMALL_CSV, '', '', '', '', '', '']
      : ['this study (volunteered details, owner-confirmed contradictions)', p, share(p, 'CONSISTENT').people, ...csvCi(share(p, 'CONSISTENT').interval), ...csvCi(share(p, 'CONTRADICTORY_CONFIRMED').interval)])),
  ]);
  if (r.sensitivityRepeatsAsOther) {
    const s = r.sensitivityRepeatsAsOther;
    t['sensitivity_repeats_as_other.csv'] = tbl(['measure', 'part', 'code', 'people', 'pairs', 'details', 'estimate', 'lo', 'hi'], [
      ...[s.c1, s.c2].map((x) => (isSmall(x.people) ? [x.id, 'NDE minus BACKSTORY', '', SMALL_CSV, SMALL_CSV, '', '', '', ''] : [x.id, 'NDE minus BACKSTORY', '', x.people, x.pairs, '', ...csvCi(x.diff)])),
      ...s.shares.map((x) => (isSmall(x.people) ? ['share', x.part, x.key, SMALL_CSV, SMALL_CSV, SMALL_CSV, '', '', ''] : ['share', x.part, x.key, x.people, x.pairs, x.details, ...csvCi(x.interval)])),
    ]);
  }
  const ct = r.assembled.contradictions;
  t['contradiction_review.csv'] = tbl(['status', 'rows'], [
    ['AI-reported CONTRADICTORY (kept rows, all origins)', ct.aiReported], ['confirmed by the owner', ct.confirmed], ['rejected by the owner', ct.rejected],
    ['owner: can\'t tell (not counted)', ct.cannotTell], ['no owner ruling yet (not counted)', ct.unreviewed], ['of the AI-reported rows, in the volunteered-only score', ct.inVolunteeredScore],
  ]);
  return t;
}

// ---- flow -------------------------------------------------------------------------------------------------------------------------

export function buildFlow(r: S7Results): FlowRow[] {
  const a = r.assembled;
  const p = a.sameEvent.pairs;
  const f = new FlowTable();
  f.start('pairs planned in the S4 run', p.total, 'consecutive pairs and each first-to-last pair of the people left after S2 and S3', a.sameEvent.people.total);
  f.step('same event judged yes, with a valid alignment', p.aligned, `removed: judged no ${p.no}, unclear ${p.unclear}, evidence unverified ${p.unverified}, no usable answer ${p.no_answer + p.no_api_answer + p.not_retried_allowance + p.not_retried_cap}, yes but no valid row ${p.yes - p.aligned}`, a.sameEvent.people.withAlignedPair);
  const pairsUsed = r.usable.pairs;
  f.step('pairs with volunteered details in both NDE and BACKSTORY', pairsUsed, 'removed: a pair with no volunteered detail in one of the two parts has no within-pair difference', r.usable.people);
  return f.rows;
}

// ---- the report -------------------------------------------------------------------------------------------------------------------

export interface ReportMeta {
  run: RunMeta;
  frozen: { commit: string; source: string };
  codeGitSha: string | null;
  seed: string;
  resamples: number;
}

export function defaultMeta(run: RunMeta, codeGitSha: string | null, seed: string = BOOTSTRAP_SEED, resamples: number = BOOTSTRAP_RESAMPLES): ReportMeta {
  return { run, frozen: frozenPlanCommit(), codeGitSha, seed, resamples };
}

function confBlock(id: 'C1' | 'C2', r: ConfResult, what: string, unit: string, gate: Gate): string[] {
  const hyp = id === 'C1' ? `H1: NDE consistency minus backstory consistency is greater than ${pts(MARGIN_C1)} points (non-inferiority, margin 5 points)` : `H2: NDE confirmed-contradiction rate minus backstory rate is at most ${pts(MARGIN_C2)} point (non-inferiority, margin 1 point)`;
  const d = shownDecision(id, r, gate);
  const row = isSmall(r.people) ? [unit, SMALL, '-', '-', '-', '-', `${pts(r.margin)} pts`] : [unit, r.people, r.pairs, ciPct(r.nde), ciPct(r.backstory), ciPts(r.diff), `${pts(r.margin)} pts`];
  return [`### ${id}. ${what}`, '', hyp, '', mdTable(['', 'People', 'Pairs', 'NDE', 'Backstory', 'NDE minus backstory', 'Margin'], [row]), '', `**${d.text}**`, ''];
}

export function buildReport(r: S7Results, meta: ReportMeta, flow: FlowRow[]): string {
  const c = r.confirmatory;
  const a = r.assembled;
  const ct = a.contradictions;
  const g = r.gate;
  const L: string[] = [];
  L.push('# Retelling Study: results (S7)', '');
  for (const b of g.banners) L.push(`**${b}**`, '');
  if (g.reason) L.push(`Why: ${g.reason}. Only the full re-run is the confirmatory analysis (PROTOCOL 8b); the long run is never pooled into C1 or C2 (PROTOCOL 13, 2026-12-07). The figures below are descriptive, and no confirmatory decision is given.`, '');
  L.push(`**${REPORT_LABEL}.** This is a descriptive study of how experiencers retell their story. It is not a test of whether the experiences were real, and it is not peer-reviewed.`, '');
  L.push(mdTable(['Field', 'Value'], [
    ['Analysis status', g.status],
    ['Frozen-plan commit', `\`${meta.frozen.commit}\` (read from ${meta.frozen.source})`],
    ['S4 run', `\`${meta.run.run_id}\`${meta.run.scope ? ` (${meta.run.scope})` : ''}`],
    ['Snapshot run / cutoff', `\`${meta.run.snapshot_run_id}\` / ${meta.run.cutoff_ts ?? 'n/a'}`],
    ['S2 run / S3 run / span rule', `\`${meta.run.s2_run_id}\` / \`${meta.run.s3_run_id}\` / ${meta.run.span_rule}`],
    ['S4 model as recorded on the run / version the API reported', `${meta.run.model ?? 'n/a'} / ${meta.run.model_version ?? 'n/a'}`],
    ...(meta.run.answered_in_session ? [['S4 steps answered in session (Claude Code, not the Batch API; PROTOCOL §13 2026-12-11)', Object.entries(meta.run.answered_in_session).map(([s, x]) => `${s} \`${x.run}\` (${x.model ?? 'model not recorded'})`).join('; ')]] : []),
    ['S4 prompt SHA-256', meta.run.prompt_sha256 ? `\`${meta.run.prompt_sha256}\`` : 'n/a'],
    ['Analysis code revision', meta.codeGitSha ? `\`${meta.codeGitSha}\`` : 'n/a'],
    ['Intervals', `95% percentile bootstrap, resampling people, ${meta.resamples.toLocaleString('en-US')} resamples, seed \`${meta.seed}\` (each analysis draws its own stream: seed plus the analysis name). An interval is shown only when at least ${Math.round(MIN_VALID_RESAMPLE_SHARE * meta.resamples).toLocaleString('en-US')} resamples gave a defined statistic`],
    ['Small cells', `any cell, group or relation with ${SMALL} is not shown (PROTOCOL 11)`],
    ['Unit of analysis', 'the person: a person\'s pairs are averaged first, so a prolific teller counts once'],
  ]), '');

  L.push('## What this can and cannot show', '');
  L.push('- It can say how much of each kind of change occurred, with counts and intervals, and whether NDE details were more, equally or less stable than backstory details from the same people in the same pairs of tellings.');
  L.push('- It cannot say that stability proves an experience was real or accurate, or that change proves invention. Rehearsed accounts, mistaken memories and invented stories can all be stable.');
  L.push('- It says nothing about any named person. Results are aggregates only; no per-person score exists in any output.');
  L.push('- People interviewed more than once are a self-selected group of practised tellers, so the sample does not stand for all experiencers.', '');

  L.push('## Flow: how many pairs and people each step leaves', '');
  L.push(mdTable(['Step', 'Removed', 'Remaining', 'People', 'Reason'], flow.map((f) => (f.people !== null && isSmall(f.people) ? [f.step, '-', '-', SMALL, f.reason] : [f.step, f.removed ?? '-', f.remaining, f.people ?? '-', f.reason]))), '');
  L.push('Alignment rows of the aligned pairs, by the part of the story they belong to (final attempt, primary check; counts of rows, not people):', '');
  L.push(mdTable(['Step', 'NDE', 'Backstory', 'Neither or unknown', 'Total'], ROW_FLOW_STEPS(a.rows).map(([step, v]) => { const c3 = partCells(v); return [step, ...c3, c3[0] + c3[1] + c3[2]]; })), '');
  L.push(`Tellings with no measurable experiencer word count (skipped by the length results): ${a.tellingsWithoutWords} of ${a.tellingsTotal}.`, '');
  L.push(`Tellings with no upload date, dated from their ingestion time instead (nde_vids.created_at; the date is later than the real upload): ${a.tellingsDatedFromIngestion} of ${a.tellingsTotal}; aligned pairs in which either telling is dated that way: ${a.pairsDatedFromIngestion}. Their years-between-tellings are approximate.`, '');
  L.push(`People with an unknown number of videos in the frozen snapshot (left out of the videos-in-snapshot results): ${a.peopleWithoutSnapshotCount}.`, '');

  L.push('## Confirmatory results', '');
  L.push('Only these two results are confirmatory (PREREGISTRATION.md). Only details the experiencer volunteered are used. Each person\'s difference is averaged over their pairs; the figure is the mean across people. Both results are reported whichever way they come out.', '');
  L.push(...confBlock('C1', c.c1, 'Consistency: is the NDE part at least as stable as the ordinary part?', 'consistency', g));
  L.push(...confBlock('C2', c.c2, 'Contradictions confirmed by hand: rarer or equally rare in the NDE part?', 'confirmed contradiction rate', g));
  L.push(`Contradiction review (PROTOCOL 8b): the AI reported ${ct.aiReported} CONTRADICTORY rows among the kept rows; the owner confirmed ${ct.confirmed}, rejected ${ct.rejected}, could not tell on ${ct.cannotTell}, and ${ct.unreviewed} have no ruling yet. Only confirmed contradictions are counted in C2. ${ct.inVolunteeredScore} of the AI-reported rows are in the volunteered-only score.`, '');
  if (ct.unreviewed > 0) L.push(`**C2 is provisional: ${ct.unreviewed} AI-reported contradictions have no owner ruling yet and are counted as not confirmed. No C2 decision is given until every contradiction has a ruling.**`, '');
  if (ct.v3) {
    L.push(`align-v3: ${ct.v3.items} step-2 / step-3 contradictions went to the owner's review with step 4's answer. Confirmed although step 4 recoded the pair (counted as CONTRADICTORY): ${ct.v3.confirmedRecoded}; confirmed although step 4 unpaired the details (counted as one CONTRADICTORY row): ${ct.v3.confirmedUnpaired}; confirmed but one detail is now in another pair (left as composed): ${ct.v3.confirmedNotApplicable}; recoded or unpaired and not yet ruled on: ${ct.v3.unreviewedRecoded}.`, '');
    if (ct.v3.unreviewedRecoded > 0) L.push(`**C2 is provisional while ${ct.v3.unreviewedRecoded} contradictions that step 4 recoded or unpaired have no owner ruling.**`, '');
  }
  L.push('Scores are proportions of the details in a pair (for two-detail codes this is the Dice coefficient of PROTOCOL 6f). Differences are in percentage points.', '');

  const rs = c.rehearsal;
  L.push('### Rival explanation: heavy rehearsal', '');
  L.push('The NDE part may be more stable simply because it is the part people rehearse most. C1 and C2 again, separately for people at or below and above the median set-piece share (words in passages of 12 or more words repeated almost word for word, over the person\'s experiencer words). These are the same two measures shown by group, not extra tests.', '');
  L.push(rs.median === null || isSmall(c.c1.people) ? 'The median set-piece share is not shown.' : `Median set-piece share among the people in C1 and C2: ${pct(rs.median)}. People with an unknown share: ${rs.unknown === 0 ? 0 : isSmall(rs.unknown) ? SMALL : rs.unknown}.`, '');
  const hideGroups = rehearsalGroupsHidden(rs);
  const tiny = (x: ConfResult) => hideGroups || isSmall(x.people);
  const grp = (x: ConfResult, id: 'C1' | 'C2') => (tiny(x) ? [SMALL, '-'] : [ciPts(x.diff), shownDecision(id, x, g).text]);
  L.push(mdTable(['Group', 'People', 'C1 difference (pts)', 'C1 reading', 'C2 difference (pts)', 'C2 reading'],
    groupRows(rs).map(([name, x, y]) => [name, tiny(x) ? SMALL : x.people, ...grp(x, 'C1'), ...grp(y, 'C2')])), '');
  if (hideGroups) L.push(`Both groups are hidden because one of the groups, or the people with an unknown share, is ${SMALL}: showing the others would give it away by subtraction from the all-people row (PROTOCOL 11).`, '');
  const readings = groupRows(rs).map(([, x, y]) => [tiny(x) ? null : shownDecision('C1', x, g).decision, tiny(y) ? null : shownDecision('C2', y, g).decision]);
  if (readings.some((rd) => rd[0] === null && rd[1] === null)) L.push('A group is too small to be shown, or no decision is given, so the two groups cannot be compared here.', '');
  else L.push(readings[0][0] !== readings[1][0] || readings[0][1] !== readings[1][1]
    ? 'The reading differs between the two rehearsal groups. If the NDE advantage appears only among heavy rehearsers, that is what these rows show.'
    : 'The reading is the same in both rehearsal groups.', '');

  L.push('## Exploratory results', '');
  L.push('Everything below is exploratory: no claim of statistical confirmation. The expectations (E1 to E7) were written down before the data was coded (PREREGISTRATION.md); this report does not grade them.', '');

  L.push('### E1. Share of each kind of change (mean across people)', '');
  L.push(mdTable(['Part', 'Code', 'People', 'Pairs', 'Details', 'Mean share (95% interval)'],
    r.shares.map((s) => (isSmall(s.people) ? [s.part, s.key, SMALL, '-', '-', '-'] : [s.part, s.key, s.people, s.pairs, s.details, ciPct(s.interval)]))), '');
  L.push('CONTRADICTORY is split: "confirmed" is what the owner confirmed; "not confirmed" is AI-reported and rejected, undecided or not yet ruled on.', '');

  L.push('### E2, E4, E6 and other relations (Spearman rank correlation across people)', '');
  L.push('Each person contributes one value per variable (the mean over their pairs). The code shares use volunteered details of both parts unless a part is named. "Years between" uses upload dates (an upper bound on the recording date); the "stated" rows use only pairs where both tellings have a stated recording date. "Videos in snapshot" is the person\'s number of videos in the frozen snapshot (before de-duplication; one recording posted on several channels counts more than once) (PROTOCOL 4.6); it is a count of videos, not of tellings, and not the capped number coded. A correlation across people is undefined in a resample where a variable is constant; the number of valid resamples is shown, and the interval is not shown when fewer than 95% of them are valid.', '');
  L.push(mdTable(['Expectation', 'Variable', 'Outcome', 'Part', 'People', 'Pairs', 'rho (95% interval)', 'Valid resamples'],
    r.relations.map((x) => (isSmall(x.people) ? [x.expectation, x.covariate, x.outcome, x.part, SMALL, '-', '-', '-'] : [x.expectation, x.covariate, x.outcome, x.part, x.people, x.pairs, x.rho.estimate === null ? 'n/a' : ciNum(x.rho), `${x.rho.validResamples} of ${x.rho.resamples}`]))), '');

  const nb = r.newByOrigin;
  L.push('### E3. NEW details after specific questions, against volunteered speech', '');
  L.push('Among the details of the later telling, the share that are NEW (not in the earlier telling), for details the person volunteered and for details given after a specific question. Both parts pooled; the difference is within people who have both.', '');
  L.push(isSmall(nb.people) ? `Not shown: ${SMALL} have both rates.` : mdTable(['Measure', 'People', 'Details', 'Estimate (95% interval)'], [
    ['volunteered details that are NEW', nb.people, nb.detailsVolunteered, ciPct(nb.volunteered)],
    ['specific-question details that are NEW', nb.people, nb.detailsSpecific, ciPct(nb.specific)],
    ['specific minus volunteered', nb.people, '', ciPts(nb.diff)],
  ]), '');

  L.push('### E5. Meaning, certainty and template terms over the tellings', '');
  L.push('Rates are mentions per 1,000 experiencer words. MEANING, CERTAINTY and TEMPLATE_TERM are coded per telling, not per detail, and are not limited to volunteered speech.', '');
  L.push(mdTable(['Code', 'Last minus first telling (people with 2 or more tellings)', 'People'], r.trends.map((tr) => (isSmall(tr.lastMinusFirst.n) ? [tr.code, '-', SMALL] : [tr.code, ciNum(tr.lastMinusFirst), tr.lastMinusFirst.n]))), '');
  for (const tr of r.trends) {
    L.push(`${tr.code} by telling number: ${tr.byOrder.map((b) => (isSmall(b.interval.n) ? `#${b.order}: ${SMALL}` : `#${b.order}: ${ciNum(b.interval)} (n=${b.interval.n})`)).join('; ') || 'n/a'}`, '');
  }
  L.push(isSmall(r.templateLater.people)
    ? `Template terms first used in a later telling: ${SMALL} have a template term.`
    : `Template terms first used in a later telling: ${ciPct(r.templateLater.shareFirstInLaterTelling)} of a person's distinct terms (people with at least one term: ${r.templateLater.people}).`, '');

  L.push('### Published ordinary-memory reference (not a control)', '');
  L.push(`${WARDELL_REFERENCE.citation}: ${pct(WARDELL_REFERENCE.consistent)} of details consistent and ${pct(WARDELL_REFERENCE.contradictory)} contradictory; ${WARDELL_REFERENCE.note}. Shown for orientation only.`, '');
  const sh = (p: 'NDE' | 'BACKSTORY', k: string) => r.shares.find((s) => s.part === p && s.key === k)!;
  const own = (p: 'NDE' | 'BACKSTORY', label: string) => (isSmall(sh(p, 'CONSISTENT').people) ? [label, SMALL, '-', '-'] : [label, sh(p, 'CONSISTENT').people, ciPct(sh(p, 'CONSISTENT').interval), ciPct(sh(p, 'CONTRADICTORY_CONFIRMED').interval)]);
  L.push(mdTable(['Group', 'People', 'Consistent (95% interval)', 'Contradictory, owner-confirmed (95% interval)'], [
    ['Wardell et al. 2025 (reference)', '-', pct(WARDELL_REFERENCE.consistent), pct(WARDELL_REFERENCE.contradictory)],
    own('NDE', 'This study, NDE'), own('BACKSTORY', 'This study, backstory'),
  ]), '');

  L.push('## Not computed in this report', '');
  L.push('- **E7, text similarity (S5).** TODO: the S5 sentence-embedding similarity scores and their correlation with the S4 consistency scores. No rt_* table holds S5 scores yet, so there is nothing to read; this section is added when S5 stores its output.');
  L.push('- **AI-generated transcript score, sanity check (PROTOCOL 9).** TODO: the within and between-person comparison of the existing AI NDE Scale totals with a transcript-length control. Those totals are in `nde_analysis`, which is not an rt_* table; S7 reads rt_* only, so it is not built. When it is, it will be called an "AI-generated transcript score", not an NDE Scale score.', '');

  L.push('## Accuracy of the hand checks', '');
  L.push('Every hand-check figure, with its n and Wilson 95% interval, is published next to these results in `accuracy.md` (PROTOCOL 12), including any figure that missed the thresholds of PROTOCOL 8a. It is not produced by S7.', '');
  L.push('---', `*${REPORT_LABEL}. Frozen plan: \`${meta.frozen.commit}\`. Status: ${g.status}.*`, '');
  return L.join('\n');
}

// ---- writing -----------------------------------------------------------------------------------------------------------------------

export interface WrittenOutputs { dir: string; files: string[] }

/**
 * Builds and writes REPORT.md and tables/*.csv under `<outDir>/<run id>/`. Refuses to write anything containing an identifier of the input.
 * Pure given its arguments apart from the file writes.
 */
export function writeOutputs(r: S7Results, meta: ReportMeta, outDir: string, ids: Identifiers): WrittenOutputs {
  const flow = buildFlow(r);
  const tables = buildTables(r, flow);
  const report = buildReport(r, meta, flow);
  const texts: Record<string, string> = { 'REPORT.md': report };
  for (const [name, csv] of Object.entries(tables)) texts[path.join('tables', name)] = csv;
  assertNoIdentifiers(texts, ids);
  const dir = path.join(outDir, meta.run.run_id);
  mkdirSync(path.join(dir, 'tables'), { recursive: true });
  const files: string[] = [];
  for (const [name, text] of Object.entries(texts).sort(([x], [y]) => (x < y ? -1 : 1))) {
    writeFileSync(path.join(dir, name), text);
    files.push(path.join(dir, name));
  }
  return { dir, files };
}
