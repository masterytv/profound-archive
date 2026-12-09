/**
 * Scores the section 8b full-run audit from the owner's marks. READ-ONLY (select on the view rt_latest_marks; no write, no model call).
 * Aggregate output only: counts, proportions with n and Wilson 95% intervals; no per-person or per-item line. These are the full-run accuracy
 * figures PROTOCOL 8b says are published. There is NO pass / fail here: 8b sets no threshold (the thresholds of 8a were for the pilot).
 *
 *   s8b/score-audit.ts [--key out/audit-8b/key.json] [--json <file>]
 *
 * Policy (the same as the pilot's, written down in PROTOCOL 13 before any audit mark was made):
 *   - "Can't tell" counts as NOT correct / NOT in agreement and stays in the denominator; the figure among answered items is printed beside it.
 *     Unmarked items are not in the denominator, and a figure is labelled PARTIAL until the owner has marked every item of its sample.
 *   - The 100 details and the 200 change codes are SIMPLE random samples, so each proportion estimates the accuracy over the whole run directly (no
 *     weights). Any subset of the 200 (one AI code, two-sided pairs, rows that enter the rates) is itself a simple random sample of that subset
 *     of the run, so its figure is valid too, but a rare code has a small n and a wide interval: read the interval, not the point.
 *   - Detail speaker = WHO SPOKE, as in the pilot (the AI's origin label maps to a speaker; UNCLEAR is never right; "more than one person" is never right).
 *   - Change code agreement = the owner's blind code (stored labelling) equals the AI's code.
 *   - The contradiction review is a census: how many of EVERY AI-reported CONTRADICTORY the owner confirms (agree), disagrees with, or cannot tell.
 *     Only confirmed ones count in the analysis (s7). The confirmed share is the share of AI-reported contradictions that are real, not a recall.
 *   - Cohen's kappa between the owner and a second checker is printed when second-checker marks exist.
 * The Wilson interval treats rows as independent; rows of one person or pair are clustered, so the interval is a little too narrow. The README says so.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { createRtServiceClient, selectAllKeyset, type Db } from '../lib/supabase';
import { cohensKappa, confusionMatrix, wilson, type Kappa, type Proportion } from '../../book-tally/lib/stats';
import { parseKey, type Key } from '../s6/import-pilot-marks';
import { marksOf, metric, metricLine, pct, prop, type LatestMark, type Metric } from '../s6/score-pilot';
import { ORIGIN_SPEAKER } from '../s6/pilot-config';
import { AUDIT_PROFILE, KINDS, type AuditKind } from './audit-config';
import { AUDIT_DIR, CODE_ORDER } from './build-audit';

const OPTIONS: Record<string, OptDef> = {
  key: { type: 'string', help: `key.json of the build (default ${path.join(AUDIT_DIR, 'key.json')})` },
  json: { type: 'string', help: 'also write the figures as JSON to this file (aggregates only; keep it under out/)' },
};

const field = (m: LatestMark, k: string): unknown => (m.fields ?? {})[k];
const yes = (k: string) => (m: LatestMark) => field(m, k) === 'yes';
const ct = (k: string) => (m: LatestMark) => field(m, k) === 'cannot_tell';

export interface AuditScore {
  build_id: string;
  /** every item of every section marked by the owner (the figures are final only then) */
  complete: boolean;
  details: {
    pool: number | null;
    quote: Metric; speaker: Metric; /** the AI's whole origin label right (who spoke AND unprompted vs asked), for information */ whole: Metric; oneDetail: Metric;
    /** every question answered yes (the strictest reading) */ allRight: Metric;
    /** how many of the marked details the AI labelled UNCLEAR (never right on the speaker question) */ unclear: number;
  } | null;
  changes: {
    pool: number | null;
    /** agreement over the whole sample: the full-run accuracy of the change code */
    overall: Metric;
    /** the rows that enter the rates (every AI code except NOT_COVERED, which PROTOCOL 6d leaves out) */ ratesOnly: Metric | null;
    twoSided: Metric | null; oneSided: Metric | null;
    missedMatch: { n: number; ofOneSidedMarked: number };
    perCode: Array<{ code: string; pool: number; sampled: number; metric: Metric }>;
    confusion: { labels: string[]; counts: number[][] } | null;
    similarSubtype: Proportion | null;
  } | null;
  contradictions: { total: number; ruled: number; confirmed: Metric; disagreed: number; cannotTell: number; notRuled: number; alsoBlind: number; ownerCodeWhenDisagree: Record<string, number> } | null;
  kappa: Array<{ checker: string; kind: string; question: string; n: number; observed: number | null; kappa: number | null }>;
  secondCheckers: number;
}

export function scoreAudit(rows: readonly LatestMark[], key: Key): AuditScore {
  const kindRefs = (kind: AuditKind) => Object.entries(key.items).filter(([, it]) => it.kind === kind).map(([ref]) => ref);
  const ownerAll = marksOf(rows, key, 'owner');
  const owner = [...ownerAll.values()][0] ?? new Map<string, LatestMark>();
  const ownerOf = (kind: AuditKind) => kindRefs(kind).filter((r) => owner.has(r)).map((r) => owner.get(r)!);
  const count = (kind: AuditKind) => kindRefs(kind).length;
  const pools = (key as unknown as { pools?: Record<string, number> }).pools ?? {};
  const samplingOf = (key as unknown as { sampling?: { pool_counts_by_code?: Record<string, number> } }).sampling;

  // ---- details
  const detailRefs = kindRefs('audit_detail');
  const dMarks = ownerOf('audit_detail');
  const originOf = new Map<LatestMark, unknown>(detailRefs.filter((r) => owner.has(r)).map((r) => [owner.get(r)!, key.items[r].ai?.origin] as const));
  const speakerRight = (m: LatestMark): boolean => {
    const aiSpeaker = ORIGIN_SPEAKER[String(originOf.get(m))] ?? null;
    if (aiSpeaker === null) return false;
    const v = field(m, 'speaker_right');
    if (v === 'yes') return true;
    return v === 'no' && ORIGIN_SPEAKER[String(field(m, 'correct_origin'))] === aiSpeaker;       // "more than one person" (MIXED) maps to nothing: never right
  };
  const details: AuditScore['details'] = detailRefs.length ? {
    pool: pools.details ?? null,
    quote: metric('quote is real (said in the video and supports the detail)', detailRefs.length, dMarks, yes('quote_real'), ct('quote_real')),
    speaker: metric('speaker right (who spoke)', detailRefs.length, dMarks, speakerRight, ct('speaker_right')),
    whole: metric('whole origin label right (who spoke AND unprompted vs asked; for information)', detailRefs.length, dMarks, yes('speaker_right'), ct('speaker_right')),
    oneDetail: metric('one single fact', detailRefs.length, dMarks, yes('one_detail'), ct('one_detail')),
    allRight: metric('every question answered yes (strictest reading)', detailRefs.length, dMarks, (m) => m.answer === 'correct', (m) => m.answer === 'cannot_tell'),
    unclear: dMarks.filter((m) => String(originOf.get(m)) === 'UNCLEAR').length,
  } : null;

  // ---- change codes
  const blindRefs = kindRefs('audit_change');
  const blindMarks = blindRefs.filter((r) => owner.has(r)).map((r) => ({ ref: r, m: owner.get(r)!, ai: String(key.items[r].ai?.code), aiSub: (key.items[r].ai?.subtype ?? null) as string | null }));
  const byMark = new Map(blindMarks.map((x) => [x.m, x] as const));
  const agree = (m: LatestMark) => byMark.get(m)!.ai === m.answer;
  const cannot = (m: LatestMark) => m.answer === 'cannot_tell';
  const subset = (refs: string[], label: string): Metric | null => {
    if (refs.length === 0) return null;
    const set = new Set(refs);
    return metric(label, refs.length, blindMarks.filter((x) => set.has(x.ref)).map((x) => x.m), agree, cannot);
  };
  const changes: AuditScore['changes'] = blindRefs.length ? (() => {
    const flagged = blindRefs.every((r) => key.items[r].one_sided !== undefined);
    const labels = [...new Set([...blindMarks.map((x) => x.ai), ...blindMarks.map((x) => x.m.answer)])].sort();
    const simPairs = blindMarks.filter((x) => x.ai === 'SIMILAR' && x.m.answer === 'SIMILAR' && x.aiSub !== null);
    const codesIn = [...new Set(blindRefs.map((r) => String(key.items[r].ai?.code)))];
    return {
      pool: pools.coded_rows ?? null,
      overall: metric('change-code agreement with the owner\'s blind code (whole sample)', blindRefs.length, blindMarks.map((x) => x.m), agree, cannot),
      ratesOnly: subset(blindRefs.filter((r) => key.items[r].ai?.code !== 'NOT_COVERED'), 'agreement, rows that enter the rates (every AI code except NOT_COVERED)'),
      twoSided: flagged ? subset(blindRefs.filter((r) => key.items[r].one_sided === false), 'agreement, two-sided pairs (a detail from both tellings)') : null,
      oneSided: flagged ? subset(blindRefs.filter((r) => key.items[r].one_sided === true), 'agreement, one-sided pairs (a side has no detail)') : null,
      missedMatch: { n: blindMarks.filter((x) => x.m.answer === 'MISSED_MATCH').length, ofOneSidedMarked: blindMarks.filter((x) => key.items[x.ref].one_sided === true).length },
      perCode: CODE_ORDER.filter((c) => codesIn.includes(c)).map((c) => {
        const refs = blindRefs.filter((r) => key.items[r].ai?.code === c);
        const ms = blindMarks.filter((x) => x.ai === c).map((x) => x.m);
        return { code: c, pool: samplingOf?.pool_counts_by_code?.[c] ?? 0, sampled: refs.length, metric: metric(`AI code ${c}`, refs.length, ms, (m) => m.answer === c, cannot) };
      }),
      confusion: blindMarks.length ? confusionMatrix(blindMarks.map((x) => [x.ai, x.m.answer] as const), labels) : null,
      similarSubtype: simPairs.length ? wilson(simPairs.filter((x) => field(x.m, 'subtype') === x.aiSub).length, simPairs.length) : null,
    };
  })() : null;

  // ---- the contradiction census
  const rvRefs = kindRefs('s4_contradiction_review');
  const rvMarks = ownerOf('s4_contradiction_review');
  const ownerCodeWhenDisagree: Record<string, number> = {};
  for (const m of rvMarks) if (m.answer === 'disagree') { const c = String(field(m, 'owner_code')); ownerCodeWhenDisagree[c] = (ownerCodeWhenDisagree[c] ?? 0) + 1; }
  const contradictions: AuditScore['contradictions'] = rvRefs.length ? {
    total: rvRefs.length, ruled: rvMarks.length,
    confirmed: metric('owner confirms the AI-reported CONTRADICTORY (agrees the two details cannot both be true)', rvRefs.length, rvMarks, (m) => m.answer === 'agree', (m) => m.answer === 'cannot_tell'),
    disagreed: rvMarks.filter((m) => m.answer === 'disagree').length, cannotTell: rvMarks.filter((m) => m.answer === 'cannot_tell').length, notRuled: rvRefs.length - rvMarks.length,
    alsoBlind: rvRefs.filter((r) => (key.items[r] as { also_in_blind_sample?: boolean }).also_in_blind_sample === true).length, ownerCodeWhenDisagree,
  } : null;

  // ---- second checker(s)
  const seconds = marksOf(rows, key, 'second_checker');
  const kappa: AuditScore['kappa'] = [];
  const questions: Array<[AuditKind, string, (m: LatestMark) => string]> = [
    ['audit_detail', 'quote real', (m) => String(field(m, 'quote_real'))], ['audit_detail', 'speaker right', (m) => String(field(m, 'speaker_right'))], ['audit_detail', 'one detail', (m) => String(field(m, 'one_detail'))],
    ['audit_change', 'change code', (m) => m.answer], ['s4_contradiction_review', 'agree / disagree', (m) => m.answer],
  ];
  for (const [checker, theirs] of seconds) {
    for (const [kind, question, val] of questions) {
      const pairs = kindRefs(kind).filter((r) => owner.has(r) && theirs.has(r)).map((r) => [val(owner.get(r)!), val(theirs.get(r)!)] as const);
      if (pairs.length === 0) continue;
      const k: Kappa = cohensKappa(pairs);
      kappa.push({ checker, kind, question, n: k.n, observed: k.observed, kappa: k.kappa });
    }
  }

  const sections: Array<[number, number]> = [[detailRefs.length, dMarks.length], [blindRefs.length, blindMarks.length], [rvRefs.length, rvMarks.length]];
  return { build_id: key.build_id, complete: sections.every(([n, d]) => n === d), details, changes, contradictions, kappa, secondCheckers: seconds.size };
}

// ---- printing ---------------------------------------------------------------------------------------------------------------

/** One metric as "label: k/n = p (Wilson 95%: lo to hi)" with a PARTIAL tag while items are unmarked. */
function figure(m: Metric): string[] {
  const partial = m.unmarked > 0 ? `  PARTIAL (the owner has marked ${m.marked} of ${m.items})` : '';
  return [`  ${m.label}: ${prop(m.conservative)}${partial}`, ...metricLine(m).slice(1)];
}

export function scoreLines(s: AuditScore): string[] {
  const L: string[] = [`FULL-RUN AUDIT (PROTOCOL 8b), build ${s.build_id}. Owner marks only; the conservative reading counts "can't tell" as not correct. No threshold applies: these are the figures to publish, each with n and a Wilson 95% interval.`];
  if (!s.complete) L.push('  NOT FINAL: the owner has not marked every item, so the figures below are PARTIAL and must not be published.');
  L.push('', `Details: accuracy of the extracted details${s.details?.pool != null ? ` (a simple random sample from a pool of ${s.details.pool} valid details)` : ''}`);
  if (s.details) {
    for (const m of [s.details.quote, s.details.speaker, s.details.oneDetail, s.details.allRight, s.details.whole]) L.push(...figure(m));
    L.push(`  of the marked details the AI labelled ${s.details.unclear} UNCLEAR (never right on the speaker question)`);
  } else L.push('  no details in the key');
  L.push('', `Change codes: owner's blind code against the AI code${s.changes?.pool != null ? ` (a simple random sample, no stratification, from a pool of ${s.changes.pool} valid coded rows)` : ''}`);
  if (s.changes) {
    L.push(...figure(s.changes.overall));
    for (const m of [s.changes.ratesOnly, s.changes.twoSided, s.changes.oneSided]) if (m) L.push(`  for information: ${m.label}: ${prop(m.conservative)} (owner marked ${m.marked} of ${m.items})`);
    if (s.changes.missedMatch.ofOneSidedMarked > 0) L.push(`  on ${s.changes.missedMatch.ofOneSidedMarked} one-sided pairs the owner marked the AI's missing match as a MISSED_MATCH ${s.changes.missedMatch.n} times (always counted as a disagreement)`);
    L.push('  per AI code (agreement = the owner gave the same code; small n means a wide interval):');
    for (const pc of s.changes.perCode) L.push(`    ${pc.code.padEnd(14)} pool ${String(pc.pool).padStart(6)}, sampled ${String(pc.sampled).padStart(3)}, marked ${String(pc.metric.marked).padStart(3)}: ${prop(pc.metric.conservative)}`);
    if (s.changes.similarSubtype) L.push(`  SIMILAR subtype agreement (both coded SIMILAR): ${prop(s.changes.similarSubtype)}`);
    if (s.changes.confusion) {
      L.push('  confusion matrix (rows: AI code; columns: owner answer):', `    ${''.padEnd(14)}${s.changes.confusion.labels.map((l) => l.slice(0, 9).padStart(10)).join('')}`);
      s.changes.confusion.labels.forEach((l, i) => L.push(`    ${l.padEnd(14)}${s.changes!.confusion!.counts[i].map((n) => String(n).padStart(10)).join('')}`));
    }
  } else L.push('  no change codes in the key');
  L.push('', 'Every AI-reported CONTRADICTORY (a census, shown with the AI code after the blind section; only the ones the owner confirms are counted in the analysis)');
  if (s.contradictions) {
    const c = s.contradictions;
    L.push(`  ${c.total} AI-reported; ruled ${c.ruled}; not ruled yet ${c.notRuled}; confirmed (agree) ${c.confirmed.conservative.k}; disagreed ${c.disagreed}; can't tell ${c.cannotTell}; also in the blind 200: ${c.alsoBlind}`);
    L.push(...figure(c.confirmed));
    const codes = Object.entries(c.ownerCodeWhenDisagree);
    if (codes.length) L.push(`  when the owner disagreed, the code they gave: ${codes.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    if (c.notRuled > 0) L.push(`  ${c.notRuled} not ruled yet: the analysis counts them as not confirmed`);
  } else L.push('  none in the key');
  L.push('', 'Agreement between people (Cohen\'s kappa, owner against second checker)');
  if (s.kappa.length === 0) L.push('  no second-checker marks: one person did the checking (the report says so).');
  for (const k of s.kappa) L.push(`  ${k.checker}, ${k.kind}, ${k.question}: n ${k.n}, observed agreement ${pct(k.observed)}, kappa ${k.kappa === null ? 'n/a' : k.kappa.toFixed(3)}`);
  return L;
}

export interface Deps { db?: Db; log?: (line: string) => void; rows?: LatestMark[] }

export async function readLatestMarks(db: Db): Promise<LatestMark[]> {
  return selectAllKeyset<LatestMark & Record<string, unknown>>(db, 'rt_latest_marks', 'mark_id, marker_id, marker_role, mark_kind, target_id, answer, fields', 'mark_id', (q) => q.in('mark_kind', [...KINDS]));
}

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText('s8b/score-audit.ts', 'Score the section 8b audit from the owner marks (read-only; aggregate output).', OPTIONS)); return; }
  const keyFile = str(parsed.values.key) ?? path.join(AUDIT_DIR, 'key.json');
  if (!existsSync(keyFile)) throw new CliError(`missing ${keyFile}: run s8b/build-audit.ts first`);
  const key = parseKey(readFileSync(keyFile, 'utf8'), AUDIT_PROFILE);
  const rows = deps.rows ?? await readLatestMarks(deps.db ?? createRtServiceClient());
  const score = scoreAudit(rows, key);
  for (const l of scoreLines(score)) log(l);
  const out = str(parsed.values.json);
  if (out) { writeFileSync(out, JSON.stringify(score, null, 2)); log(`\nwrote ${out}`); }
}

if (isDirectRun('s8b/score-audit') || isDirectRun('s8b\\score-audit')) runCli(main);
