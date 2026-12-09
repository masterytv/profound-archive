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
import { BOOTSTRAP_RESAMPLES, BOOTSTRAP_SEED, FROZEN_PLAN_COMMIT, MARGIN_C1, MARGIN_C2, REPORT_LABEL, RESEARCH_DIR, WARDELL_REFERENCE } from './config';
import type { ConfResult, Decision, RehearsalSplit } from './confirmatory';
import type { RunMeta } from './load';
import type { S7Results } from './analyse';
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

const ciPct = (i: BootInterval): string => (i.estimate === null ? 'n/a' : `${pct(i.estimate)} (${pct(i.lo)} to ${pct(i.hi)})`);
const ciPts = (i: BootInterval): string => (i.estimate === null ? 'n/a' : `${pts(i.estimate)} pts (${pts(i.lo)} to ${pts(i.hi)})`);
const ciNum = (i: BootInterval, d = 2): string => (i.estimate === null ? 'n/a' : `${num(i.estimate, d)} (${num(i.lo, d)} to ${num(i.hi, d)})`);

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

const confRow = (label: string, r: ConfResult) => [
  r.id, label, r.people, r.pairs, round6(r.nde.estimate), round6(r.nde.lo), round6(r.nde.hi), round6(r.backstory.estimate), round6(r.backstory.lo), round6(r.backstory.hi),
  round6(r.diff.estimate), round6(r.diff.lo), round6(r.diff.hi), r.margin, r.decision ?? '',
];
const CONF_HEAD = ['analysis', 'group', 'people', 'pairs', 'nde', 'nde_lo', 'nde_hi', 'backstory', 'backstory_lo', 'backstory_hi', 'diff_nde_minus_backstory', 'diff_lo', 'diff_hi', 'margin', 'decision'];

function groupRows(split: RehearsalSplit): Array<[string, ConfResult, ConfResult]> {
  return [['at or below the median set-piece share', split.below.c1, split.below.c2], ['above the median set-piece share', split.above.c1, split.above.c2]];
}

export function buildTables(r: S7Results, flow: FlowRow[]): Record<string, string> {
  const c = r.confirmatory;
  const t: Record<string, string> = {};
  t['flow.csv'] = csvText(['step', 'removed', 'remaining', 'people', 'reason'], flow.map((f) => [f.step, f.removed ?? '', f.remaining, f.people ?? '', f.reason]));
  t['confirmatory.csv'] = csvText(CONF_HEAD, [
    confRow('all people', c.c1), confRow('all people', c.c2),
    ...groupRows(c.rehearsal).flatMap(([g, a, b]) => [confRow(g, a), confRow(g, b)]),
  ]);
  t['code_shares.csv'] = csvText(['part', 'code', 'people', 'pairs', 'details', 'mean_share', 'lo', 'hi'], r.shares.map((s) => [s.part, s.key, s.people, s.pairs, s.details, round6(s.interval.estimate), round6(s.interval.lo), round6(s.interval.hi)]));
  t['relations.csv'] = csvText(['expectation', 'covariate', 'outcome', 'part', 'people', 'pairs', 'spearman_rho', 'lo', 'hi', 'valid_resamples'], r.relations.map((x) => [x.expectation, x.covariate, x.outcome, x.part, x.people, x.pairs, round6(x.rho.estimate), round6(x.rho.lo), round6(x.rho.hi), x.rho.validResamples]));
  const nb = r.newByOrigin;
  t['new_by_origin.csv'] = csvText(['measure', 'people', 'details', 'estimate', 'lo', 'hi'], [
    ['share of later-telling volunteered details that are NEW', nb.people, nb.detailsVolunteered, round6(nb.volunteered.estimate), round6(nb.volunteered.lo), round6(nb.volunteered.hi)],
    ['share of later-telling specific-question details that are NEW', nb.people, nb.detailsSpecific, round6(nb.specific.estimate), round6(nb.specific.lo), round6(nb.specific.hi)],
    ['specific minus volunteered', nb.people, '', round6(nb.diff.estimate), round6(nb.diff.lo), round6(nb.diff.hi)],
  ]);
  t['telling_codes.csv'] = csvText(['code', 'measure', 'telling_number', 'people', 'estimate_per_1000_words', 'lo', 'hi'], [
    ...r.trends.flatMap((tr) => [
      [tr.code, 'last minus first telling', '', tr.lastMinusFirst.n, round6(tr.lastMinusFirst.estimate), round6(tr.lastMinusFirst.lo), round6(tr.lastMinusFirst.hi)],
      ...tr.byOrder.map((b) => [tr.code, 'mean rate', b.order, b.interval.n, round6(b.interval.estimate), round6(b.interval.lo), round6(b.interval.hi)]),
    ]),
    ['TEMPLATE_TERM', 'share of a person\'s distinct terms first used after the first telling (proportion, not per 1000 words)', '', r.templateLater.people, round6(r.templateLater.shareFirstInLaterTelling.estimate), round6(r.templateLater.shareFirstInLaterTelling.lo), round6(r.templateLater.shareFirstInLaterTelling.hi)],
  ]);
  const ref = WARDELL_REFERENCE;
  const share = (part: 'NDE' | 'BACKSTORY', key: string) => r.shares.find((s) => s.part === part && s.key === key)!;
  t['reference_wardell.csv'] = csvText(['source', 'group', 'people', 'consistent', 'consistent_lo', 'consistent_hi', 'contradictory', 'contradictory_lo', 'contradictory_hi'], [
    [ref.citation, 'published reference (not a control)', '', ref.consistent, '', '', ref.contradictory, '', ''],
    ...(['NDE', 'BACKSTORY'] as const).map((p) => [`this study (volunteered details, owner-confirmed contradictions)`, p, share(p, 'CONSISTENT').people,
      round6(share(p, 'CONSISTENT').interval.estimate), round6(share(p, 'CONSISTENT').interval.lo), round6(share(p, 'CONSISTENT').interval.hi),
      round6(share(p, 'CONTRADICTORY_CONFIRMED').interval.estimate), round6(share(p, 'CONTRADICTORY_CONFIRMED').interval.lo), round6(share(p, 'CONTRADICTORY_CONFIRMED').interval.hi)]),
  ]);
  const ct = r.assembled.contradictions;
  t['contradiction_review.csv'] = csvText(['status', 'rows'], [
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

function confBlock(r: ConfResult, what: string, unit: string, provisional = 0): string[] {
  const hyp = r.id === 'C1' ? `H1: NDE consistency minus backstory consistency is greater than ${pts(MARGIN_C1)} points (non-inferiority, margin 5 points)` : `H2: NDE confirmed-contradiction rate minus backstory rate is at most ${pts(MARGIN_C2)} point (non-inferiority, margin 1 point)`;
  return [
    `### ${r.id}. ${what}`, '',
    hyp, '',
    mdTable(['', 'People', 'Pairs', 'NDE', 'Backstory', 'NDE minus backstory', 'Margin'], [[unit, r.people, r.pairs, ciPct(r.nde), ciPct(r.backstory), ciPts(r.diff), `${pts(r.margin)} pts`]]),
    '', `**${decisionText(r.id, r.decision)}**${provisional > 0 ? ` *Provisional: ${provisional} AI-reported contradictions have no owner ruling yet.*` : ''}`, '',
  ];
}

export function buildReport(r: S7Results, meta: ReportMeta, flow: FlowRow[]): string {
  const c = r.confirmatory;
  const a = r.assembled;
  const ct = a.contradictions;
  const L: string[] = [];
  L.push('# Retelling Study: results (S7)', '');
  L.push(`**${REPORT_LABEL}.** This is a descriptive study of how experiencers retell their story. It is not a test of whether the experiences were real, and it is not peer-reviewed.`, '');
  L.push(mdTable(['Field', 'Value'], [
    ['Frozen-plan commit', `\`${meta.frozen.commit}\` (read from ${meta.frozen.source})`],
    ['S4 run', `\`${meta.run.run_id}\`${meta.run.scope ? ` (${meta.run.scope})` : ''}`],
    ['Snapshot run / cutoff', `\`${meta.run.snapshot_run_id}\` / ${meta.run.cutoff_ts ?? 'n/a'}`],
    ['S2 run / S3 run / span rule', `\`${meta.run.s2_run_id}\` / \`${meta.run.s3_run_id}\` / ${meta.run.span_rule}`],
    ['S4 model as recorded on the run / version the API reported', `${meta.run.model ?? 'n/a'} / ${meta.run.model_version ?? 'n/a'}`],
    ['S4 prompt SHA-256', meta.run.prompt_sha256 ? `\`${meta.run.prompt_sha256}\`` : 'n/a'],
    ['Analysis code revision', meta.codeGitSha ? `\`${meta.codeGitSha}\`` : 'n/a'],
    ['Intervals', `95% percentile bootstrap, resampling people, ${meta.resamples.toLocaleString('en-US')} resamples, seed \`${meta.seed}\` (each analysis draws its own stream: seed plus the analysis name)`],
    ['Unit of analysis', 'the person: a person\'s pairs are averaged first, so a prolific teller counts once'],
  ]), '');

  L.push('## What this can and cannot show', '');
  L.push('- It can say how much of each kind of change occurred, with counts and intervals, and whether NDE details were more, equally or less stable than backstory details from the same people in the same pairs of tellings.');
  L.push('- It cannot say that stability proves an experience was real or accurate, or that change proves invention. Rehearsed accounts, mistaken memories and invented stories can all be stable.');
  L.push('- It says nothing about any named person. Results are aggregates only; no per-person score exists in any output.');
  L.push('- People interviewed more than once are a self-selected group of practised tellers, so the sample does not stand for all experiencers.', '');

  L.push('## Flow: how many pairs and people each step leaves', '');
  L.push(mdTable(['Step', 'Removed', 'Remaining', 'People', 'Reason'], flow.map((f) => [f.step, f.removed ?? '-', f.remaining, f.people ?? '-', f.reason])), '');
  const rw = a.rows;
  L.push(`Alignment rows of the aligned pairs (final attempt, primary check): ${rw.rowsTotal}. Not valid: ${rw.rowsInvalid}; detail missing or without an NDE or backstory part: ${rw.rowsMissingDetail}; the other telling did not cover that part (left out of the rates): ${rw.rowsNotCovered}; the two details belong to different parts (in neither part): ${rw.rowsMixedPart}; kept: ${rw.rowsKept} (NDE ${rw.rowsByPart.NDE}, backstory ${rw.rowsByPart.BACKSTORY}). Of the kept rows, ${rw.rowsNotVolunteered} hold a detail given after a specific question or of unclear origin and are outside the volunteered-only scores.`, '');
  L.push(`Tellings with no measurable experiencer word count (skipped by the length results): ${a.tellingsWithoutWords} of ${a.tellingsTotal}.`, '');

  L.push('## Confirmatory results', '');
  L.push('Only these two results are confirmatory (PREREGISTRATION.md). Only details the experiencer volunteered are used. Each person\'s difference is averaged over their pairs; the figure is the mean across people. Both results are reported whichever way they come out.', '');
  L.push(...confBlock(c.c1, 'Consistency: is the NDE part at least as stable as the ordinary part?', 'consistency'));
  L.push(...confBlock(c.c2, 'Contradictions confirmed by hand: rarer or equally rare in the NDE part?', 'confirmed contradiction rate', ct.unreviewed));
  L.push(`Contradiction review (PROTOCOL 8b): the AI reported ${ct.aiReported} CONTRADICTORY rows among the kept rows; the owner confirmed ${ct.confirmed}, rejected ${ct.rejected}, could not tell on ${ct.cannotTell}, and ${ct.unreviewed} have no ruling yet. Only confirmed contradictions are counted in C2. ${ct.inVolunteeredScore} of the AI-reported rows are in the volunteered-only score.`, '');
  if (ct.unreviewed > 0) L.push(`**C2 is provisional: ${ct.unreviewed} AI-reported contradictions have no owner ruling yet and are counted as not confirmed.**`, '');
  L.push('Scores are proportions of the details in a pair (for two-detail codes this is the Dice coefficient of PROTOCOL 6f). Differences are in percentage points.', '');

  const rs = c.rehearsal;
  L.push('### Rival explanation: heavy rehearsal', '');
  L.push('The NDE part may be more stable simply because it is the part people rehearse most. C1 and C2 again, separately for people at or below and above the median set-piece share (words in passages of 12 or more words repeated almost word for word, over the person\'s experiencer words). These are the same two measures shown by group, not extra tests.', '');
  L.push(rs.median === null ? 'The median set-piece share could not be computed (no person with a known share).' : `Median set-piece share among the people in C1 and C2: ${pct(rs.median)}. People with an unknown share: ${rs.unknown}.`, '');
  L.push(mdTable(['Group', 'People', 'C1 difference (pts)', 'C1 reading', 'C2 difference (pts)', 'C2 reading'],
    groupRows(rs).map(([g, x, y]) => [g, x.people, ciPts(x.diff), decisionText('C1', x.decision), ciPts(y.diff), decisionText('C2', y.decision)])), '');
  const lc = [rs.below.c1.decision, rs.above.c1.decision], lk = [rs.below.c2.decision, rs.above.c2.decision];
  L.push(lc[0] !== lc[1] || lk[0] !== lk[1]
    ? 'The reading differs between the two rehearsal groups. If the NDE advantage appears only among heavy rehearsers, that is what these rows show.'
    : 'The reading is the same in both rehearsal groups.', '');

  L.push('## Exploratory results', '');
  L.push('Everything below is exploratory: no claim of statistical confirmation. The expectations (E1 to E7) were written down before the data was coded (PREREGISTRATION.md); this report does not grade them.', '');

  L.push('### E1. Share of each kind of change (mean across people)', '');
  L.push(mdTable(['Part', 'Code', 'People', 'Pairs', 'Details', 'Mean share (95% interval)'],
    r.shares.map((s) => [s.part, s.key, s.people, s.pairs, s.details, ciPct(s.interval)])), '');
  L.push('CONTRADICTORY is split: "confirmed" is what the owner confirmed; "not confirmed" is AI-reported and rejected, undecided or not yet ruled on.', '');

  L.push('### E2, E4, E6 and other relations (Spearman rank correlation across people)', '');
  L.push('Each person contributes one value per variable (the mean over their pairs). The code shares use volunteered details of both parts unless a part is named. "Years between" uses upload dates (an upper bound on the recording date); the "stated" rows use only pairs where both tellings have a stated recording date.', '');
  L.push(mdTable(['Expectation', 'Variable', 'Outcome', 'Part', 'People', 'Pairs', 'rho (95% interval)'],
    r.relations.map((x) => [x.expectation, x.covariate, x.outcome, x.part, x.people, x.pairs, x.rho.estimate === null ? 'n/a' : ciNum(x.rho)])), '');

  const nb = r.newByOrigin;
  L.push('### E3. NEW details after specific questions, against volunteered speech', '');
  L.push('Among the details of the later telling, the share that are NEW (not in the earlier telling), for details the person volunteered and for details given after a specific question. Both parts pooled; the difference is within people who have both.', '');
  L.push(mdTable(['Measure', 'People', 'Details', 'Estimate (95% interval)'], [
    ['volunteered details that are NEW', nb.people, nb.detailsVolunteered, ciPct(nb.volunteered)],
    ['specific-question details that are NEW', nb.people, nb.detailsSpecific, ciPct(nb.specific)],
    ['specific minus volunteered', nb.people, '', ciPts(nb.diff)],
  ]), '');

  L.push('### E5. Meaning, certainty and template terms over the tellings', '');
  L.push('Rates are mentions per 1,000 experiencer words. MEANING, CERTAINTY and TEMPLATE_TERM are coded per telling, not per detail, and are not limited to volunteered speech.', '');
  L.push(mdTable(['Code', 'Last minus first telling (people with 2 or more tellings)', 'People'], r.trends.map((tr) => [tr.code, ciNum(tr.lastMinusFirst), tr.lastMinusFirst.n])), '');
  for (const tr of r.trends) {
    L.push(`${tr.code} by telling number: ${tr.byOrder.map((b) => `#${b.order}: ${ciNum(b.interval)} (n=${b.interval.n})`).join('; ') || 'n/a'}`, '');
  }
  L.push(`Template terms first used in a later telling: ${ciPct(r.templateLater.shareFirstInLaterTelling)} of a person's distinct terms (people with at least one term: ${r.templateLater.people}).`, '');

  L.push('### Published ordinary-memory reference (not a control)', '');
  L.push(`${WARDELL_REFERENCE.citation}: ${pct(WARDELL_REFERENCE.consistent)} of details consistent and ${pct(WARDELL_REFERENCE.contradictory)} contradictory; ${WARDELL_REFERENCE.note}. Shown for orientation only.`, '');
  const sh = (p: 'NDE' | 'BACKSTORY', k: string) => r.shares.find((s) => s.part === p && s.key === k)!;
  L.push(mdTable(['Group', 'People', 'Consistent (95% interval)', 'Contradictory, owner-confirmed (95% interval)'], [
    ['Wardell et al. 2025 (reference)', '-', pct(WARDELL_REFERENCE.consistent), pct(WARDELL_REFERENCE.contradictory)],
    ['This study, NDE', sh('NDE', 'CONSISTENT').people, ciPct(sh('NDE', 'CONSISTENT').interval), ciPct(sh('NDE', 'CONTRADICTORY_CONFIRMED').interval)],
    ['This study, backstory', sh('BACKSTORY', 'CONSISTENT').people, ciPct(sh('BACKSTORY', 'CONSISTENT').interval), ciPct(sh('BACKSTORY', 'CONTRADICTORY_CONFIRMED').interval)],
  ]), '');

  L.push('## Not computed in this report', '');
  L.push('- **E7, text similarity (S5).** TODO: the S5 sentence-embedding similarity scores and their correlation with the S4 consistency scores. No rt_* table holds S5 scores yet, so there is nothing to read; this section is added when S5 stores its output.');
  L.push('- **AI-generated transcript score, sanity check (PROTOCOL 9).** TODO: the within and between-person comparison of the existing AI NDE Scale totals with a transcript-length control. Those totals are in `nde_analysis`, which is not an rt_* table; S7 reads rt_* only, so it is not built. When it is, it will be called an "AI-generated transcript score", not an NDE Scale score.', '');

  L.push('## Accuracy of the hand checks', '');
  L.push('Every hand-check figure, with its n and Wilson 95% interval, is published next to these results in `accuracy.md` (PROTOCOL 12), including any figure that missed the thresholds of PROTOCOL 8a. It is not produced by S7.', '');
  L.push('---', `*${REPORT_LABEL}. Frozen plan: \`${meta.frozen.commit}\`.*`, '');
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
