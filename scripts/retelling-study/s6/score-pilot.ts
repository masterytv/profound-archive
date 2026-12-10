/**
 * Scores the section 8a pilot gate from the owner's marks. READ-ONLY (select on the view rt_latest_marks; no write, no model call).
 * Aggregate output only: counts, proportions with Wilson 95% intervals, pass / fail against the thresholds of PROTOCOL 8a; no per-person
 * or per-item line.
 *
 *   s6/score-pilot.ts [--key out/pilot-marking/key.json] [--json <file>]
 *
 * Policy (written here before any mark exists; PROTOCOL 13 row of 2026-12-09, pending the owner's confirmation):
 *   - Gates use the CONSERVATIVE reading: "can't tell" counts as NOT correct / NOT in agreement and stays in the denominator; the figure
 *     among answered items is printed beside it. Unmarked items are not in the denominator; a gate is "pending (marked X of Y)" until every
 *     item of its sample is marked, and pass / fail is computed only then.
 *   - GATE 1, S3 quote validity: S3 item "quote real" (said in this video AND supports the detail) = yes, threshold 0.97 (point estimate).
 *   - GATE 2, speaker attribution: S2 span speaker accuracy AND S3 detail speaker accuracy must EACH reach 0.90, scored on WHO SPOKE. For S3
 *     the AI's origin label maps to a speaker (VOLUNTEERED and SPECIFIC_Q: the experiencer; INTERVIEWER: the interviewer; UNCLEAR: none, never
 *     right); right = the owner says the label is right, or says No but names an origin with the same speaker. Can't tell is not right. The
 *     pooled figure and the stricter whole-label figure (the owner's own Yes) are printed for information only, with no threshold.
 *   - S4: agreement with the owner's blind code (the stored code compared with the AI's), threshold 0.85 overall AND a Wilson lower bound of 0.80.
 *     The sample is stratified (rare codes are over-sampled), so the unweighted figure is the one PROTOCOL 8a words; a population-weighted
 *     figure (weights = code pool size / code sample size) is printed beside it with an approximate interval from the effective sample size.
 *   - Kappa between the owner and a second checker is printed when second-checker marks exist.
 *   - align-v4 (research/retelling-study/S4-LOOKUP-DESIGN.md section 3; the key names it): the two enrich checks (s3_detail marks whose key item
 *     has `check`) are left out of Gates 1 and 2 and scored on their own (head lines >= 97%, same_as links >= 95%, conservative reading);
 *     Gate 3 is NOT SCORABLE until both pass (its figures are still printed). Gate 3 is also reported split two-sided / one-sided (one_sided
 *     from the AI code) / with a supplementary side. Arm E is scored on the blind items whose mark decides arm E's answer (arm E has a row for
 *     exactly that detail pair), against the primary on the same items (exact McNemar test on the discordant items); the unscorable count is printed.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { createRtServiceClient, selectAllKeyset, type Db } from '../lib/supabase';
import { cohensKappa, confusionMatrix, wilson, type Kappa, type Proportion } from '../../book-tally/lib/stats';
import { PILOT_MARKING_DIR } from './build-pilot-marking';
import { parseKey, type Key } from './import-pilot-marks';
import { KINDS, ORIGIN_SPEAKER, THRESHOLDS, isEnrichCheck, type Kind } from './pilot-config';
import { S4V4 } from '../lib/config';

const OPTIONS: Record<string, OptDef> = {
  key: { type: 'string', help: `key.json of the build (default ${path.join(PILOT_MARKING_DIR, 'key.json')})` },
  json: { type: 'string', help: 'also write the figures as JSON to this file (aggregates only; keep it under out/)' },
};

export interface LatestMark { marker_id: string; marker_role: string; mark_kind: string; target_id: string; answer: string; fields: Record<string, unknown> | null }

export interface Metric {
  label: string;
  /** Items in the sample / items the owner marked / can't tell / unmarked. */
  items: number; marked: number; cannotTell: number; unmarked: number;
  /** Conservative reading (can't tell counts as not correct). */
  conservative: Proportion;
  /** Among answered items only. */
  answered: Proportion;
  threshold?: number;
  lowerThreshold?: number;
  pass?: boolean;
  /** A threshold applies but the owner has not marked every item: no verdict yet. */
  pending?: boolean;
  final: boolean;
}

const refByTarget = (key: Key): Map<string, string> => new Map(Object.entries(key.items).map(([ref, it]) => [`${it.kind}\u0000${it.target_id}`, ref]));

/** latest marks of one marker role -> ref -> mark (owner: one marker id only). */
export function marksOf(rows: readonly LatestMark[], key: Key, role: 'owner' | 'second_checker'): Map<string, Map<string, LatestMark>> {
  const byTarget = refByTarget(key);
  const markers = [...new Set(rows.filter((r) => r.marker_role === role).map((r) => r.marker_id))].sort();
  if (role === 'owner' && markers.length > 1) throw new CliError(`more than one owner marker id in rt_latest_marks (${markers.join(', ')}); score one owner`);
  const out = new Map<string, Map<string, LatestMark>>();
  for (const m of markers) out.set(m, new Map());
  for (const r of rows) {
    if (r.marker_role !== role) continue;
    const ref = byTarget.get(`${r.mark_kind}\u0000${r.target_id}`);
    if (ref) out.get(r.marker_id)!.set(ref, r);
  }
  return out;
}

const field = (m: LatestMark, k: string): unknown => (m.fields ?? {})[k];

export function metric(label: string, items: number, marks: ReadonlyArray<LatestMark>, isRight: (m: LatestMark) => boolean, isCannotTell: (m: LatestMark) => boolean, t: { threshold?: number; lowerThreshold?: number } = {}): Metric {
  const marked = marks.length;
  const cannotTell = marks.filter(isCannotTell).length;
  const right = marks.filter(isRight).length;
  const conservative = wilson(right, marked);
  const answered = wilson(right, marked - cannotTell);
  const m: Metric = { label, items, marked, cannotTell, unmarked: items - marked, conservative, answered, ...t, final: marked === items };
  if (t.threshold !== undefined) {
    if (!m.final) m.pending = true;   // a pass / fail on part of the sample would be read as a result
    else if (conservative.p !== null) m.pass = conservative.p >= t.threshold && (t.lowerThreshold === undefined || (conservative.lo ?? 0) >= t.lowerThreshold);
  }
  return m;
}

export interface Weighted { p: number | null; nEff: number | null; interval: Proportion | null }

/** Post-stratified estimate: sum over codes of (pool share) x (agreement in the code), and Wilson on the effective sample size (Kish). */
export function weightedAgreement(strata: ReadonlyArray<{ pool: number; n: number; agree: number }>): Weighted {
  const used = strata.filter((s) => s.n > 0 && s.pool > 0);
  const N = used.reduce((s, x) => s + x.pool, 0);
  if (used.length === 0 || N === 0) return { p: null, nEff: null, interval: null };
  const p = used.reduce((s, x) => s + (x.pool / N) * (x.agree / x.n), 0);
  const w = used.map((x) => x.pool / x.n);
  const sumW = used.reduce((s, x, i) => s + w[i] * x.n, 0);
  const sumW2 = used.reduce((s, x, i) => s + w[i] * w[i] * x.n, 0);
  const nEff = (sumW * sumW) / sumW2;
  return { p, nEff, interval: wilson(Math.round(p * nEff), Math.round(nEff)) };
}

export interface Score {
  build_id: string;
  s3Quote: Metric | null;
  /** THE gate: S2 span speaker accuracy and S3 detail speaker accuracy must each reach 90%. pooled is for information. allPass: true both pass, false one has failed (final), null pending. */
  speaker: { s2: Metric | null; s3: Metric | null; /** how many of the marked S3 details the AI labelled UNCLEAR (never right) */ s3Unclear: number; /** for information: the AI's whole origin label right (who spoke AND unprompted vs asked), no threshold */ s3Whole: Metric | null; pooled: Metric | null; allPass: boolean | null };
  extra: { s2Type: Metric | null; s3OneDetail: Metric | null };
  s4: {
    overall: Metric | null;
    /** align-v4: Gate 3 waits for both enrich checks to pass (null: not an align-v4 key; true: both passed; false: not scorable yet) */
    scorable: boolean | null;
    /** align-v4, for information beside the gate: items with a supplementary side (the other telling's passage) */
    supplementary: Metric | null;
    armE: ArmEScore | null;
    /** For information, beside the overall figure (which stays the gate): items with a detail on both sides / with one side absent. null when the key predates the flag. */
    twoSided: Metric | null; oneSided: Metric | null;
    /** One-sided rows the owner marked "the other telling does mention it: the AI missed the match" (never an agreement with the AI). */
    missedMatch: { n: number; ofOneSidedMarked: number };
    weighted: Weighted | null;
    perCode: Array<{ code: string; pool: number; sampled: number; metric: Metric }>;
    confusion: { labels: string[]; counts: number[][] } | null;
    similarSubtype: Proportion | null;
  };
  contradictionReview: { agree: Metric | null; ownerCodeWhenDisagree: Record<string, number> };
  /** align-v4 enrich checks (null: not an align-v4 key). pass: true both pass, false one failed, null pending */
  enrich: { lines: Metric | null; links: Metric | null; pass: boolean | null } | null;
  recall: { total: number; marked: number; byType: Record<string, Record<string, number>>; missedByPrimary: { confirmed: number; ofRecallOnly: number } | null };
  kappa: Array<{ checker: string; kind: string; question: string; n: number; observed: number | null; kappa: number | null }>;
  secondCheckers: number;
}

export interface ArmEScore {
  /** blind items in the key, items whose mark can score arm E, and the rest */
  items: number; scorable: number; unscorable: number;
  /** marked scorable items */
  marked: number;
  primary: Proportion; armE: Proportion;
  /** marked scorable items: both right, only the primary right, only arm E right, neither */
  both: number; primaryOnly: number; armEOnly: number; neither: number;
  /** exact two-sided McNemar test (binomial on the discordant items); null when there are none */
  mcnemarP: number | null;
}

/** Exact two-sided McNemar p-value: P(X <= min(b, c)) * 2 for X ~ Binomial(b + c, 1/2), capped at 1. Null when b + c = 0. */
export function mcnemarExact(b: number, c: number): number | null {
  const n = b + c;
  if (n === 0) return null;
  const k = Math.min(b, c);
  let term = Math.pow(0.5, n), sum = 0;   // C(n, 0) / 2^n
  for (let i = 0; i <= k; i++) { sum += term; term = (term * (n - i)) / (i + 1); }
  return Math.min(1, 2 * sum);
}

const yes = (k: string) => (m: LatestMark) => field(m, k) === 'yes';
const ct = (k: string) => (m: LatestMark) => field(m, k) === 'cannot_tell';

export function scorePilot(rows: readonly LatestMark[], key: Key): Score {
  // align-v4 enrich checks are s3_detail marks too, but never Gate 1 / 2 items
  const kindRefs = (kind: Kind) => Object.entries(key.items).filter(([, it]) => it.kind === kind && !isEnrichCheck(it.check)).map(([ref]) => ref);
  const checkRefs = (check: string) => Object.entries(key.items).filter(([, it]) => it.kind === 's3_detail' && it.check === check).map(([ref]) => ref);
  const isV4Key = Object.values(key.items).some((it) => isEnrichCheck(it.check) || it.supplementary !== undefined);
  const ownerAll = marksOf(rows, key, 'owner');
  const owner = [...ownerAll.values()][0] ?? new Map<string, LatestMark>();
  const ownerOf = (kind: Kind) => kindRefs(kind).filter((r) => owner.has(r)).map((r) => owner.get(r)!);
  const count = (kind: Kind) => kindRefs(kind).length;

  const s2Marks = ownerOf('s2_span'), s3Marks = ownerOf('s3_detail');
  const s3Quote = count('s3_detail') ? metric('S3 quote is real (supports the detail, said in the video)', count('s3_detail'), s3Marks, yes('quote_real'), ct('quote_real'), { threshold: THRESHOLDS.s3QuoteValidity }) : null;
  const sp2 = count('s2_span') ? metric('speaker right, S2 spans', count('s2_span'), s2Marks, yes('speaker_right'), ct('speaker_right'), { threshold: THRESHOLDS.speakerAttribution }) : null;
  // S3 speaker = WHO SPOKE only (the owner's definition of "is the speaker right"): the AI's origin label maps to a speaker (VOLUNTEERED and
  // SPECIFIC_Q: the experiencer; INTERVIEWER: the interviewer; UNCLEAR: none, so never right). Right when the owner says the label is right,
  // or says No but names an origin whose speaker is the label's speaker (AI "unprompted", owner "answering a question"). Can't tell is not right.
  const s3Origin = new Map<LatestMark, unknown>(kindRefs('s3_detail').filter((r) => owner.has(r)).map((r) => [owner.get(r)!, key.items[r].ai?.origin] as const));
  const s3SpeakerRight = (m: LatestMark): boolean => {
    const aiSpeaker = ORIGIN_SPEAKER[String(s3Origin.get(m))] ?? null;
    if (aiSpeaker === null) return false;
    const v = field(m, 'speaker_right');
    if (v === 'yes') return true;
    return v === 'no' && ORIGIN_SPEAKER[String(field(m, 'correct_origin'))] === aiSpeaker;
  };
  const sp3 = count('s3_detail') ? metric('speaker right, S3 details (who spoke)', count('s3_detail'), s3Marks, s3SpeakerRight, ct('speaker_right'), { threshold: THRESHOLDS.speakerAttribution }) : null;
  const sp3Whole = count('s3_detail') ? metric('S3 whole label right (who spoke AND unprompted vs asked; for information, no threshold)', count('s3_detail'), s3Marks, yes('speaker_right'), ct('speaker_right')) : null;
  const pooledItems = count('s2_span') + count('s3_detail');
  const pooledMarks = [...s2Marks, ...s3Marks];
  const spP = pooledItems ? metric('speaker right, S2 and S3 pooled (for information, no threshold)', pooledItems, pooledMarks, (m) => (s3Origin.has(m) ? s3SpeakerRight(m) : field(m, 'speaker_right') === 'yes'), ct('speaker_right')) : null;
  // the gate: both of S2 and S3 at >= 90%, each on its own
  const gateParts = [sp2, sp3].filter((x): x is Metric => x !== null);
  const speakerGate: boolean | null = gateParts.length === 0 ? null : gateParts.some((r) => r.pass === false) ? false : gateParts.every((r) => r.pass === true) ? true : null;

  // S4 blind
  const blindRefs = kindRefs('s4_change_blind');
  const blindMarks = blindRefs.filter((r) => owner.has(r)).map((r) => ({ ref: r, m: owner.get(r)!, ai: String(key.items[r].ai?.code), aiSub: (key.items[r].ai?.subtype ?? null) as string | null }));
  const agrees = (x: { m: LatestMark; ai: string }) => x.m.answer === x.ai;
  const overall = blindRefs.length ? (() => {
    const base = metric('S4 agreement with the owner\'s blind code', blindRefs.length, blindMarks.map((x) => x.m), (m) => blindMarks.find((x) => x.m === m)!.ai === m.answer, (m) => m.answer === 'cannot_tell', { threshold: THRESHOLDS.s4Agreement, lowerThreshold: THRESHOLDS.s4AgreementWilsonLower });
    return base;
  })() : null;
  // align-v4: the enrich checks gate the scoring of Gate 3
  const enrichMetric = (check: string, label: string, threshold: number) => {
    const refs = checkRefs(check);
    if (refs.length === 0) return null;
    const ms = refs.filter((r) => owner.has(r)).map((r) => owner.get(r)!);
    return metric(label, refs.length, ms, (m) => m.answer === 'correct', (m) => m.answer === 'cannot_tell', { threshold });
  };
  const enrich = isV4Key ? (() => {
    const lines = enrichMetric('enrich_line', 'align-v4 enrich check: the head\'s line says only what the speaker said', S4V4.checks.lines.threshold);
    const links = enrichMetric('enrich_link', 'align-v4 enrich check: the same_as link joins two details that state the same information', S4V4.checks.links.threshold);
    const parts = [lines, links];
    const pass = parts.some((m) => m === null || m.pass === false) ? false : parts.every((m) => m!.pass === true) ? true : null;
    return { lines, links, pass };
  })() : null;
  if (enrich && overall && enrich.pass !== true) { delete overall.pass; overall.pending = undefined; }
  const sided = (oneSided: boolean, label: string) => {
    const refs = blindRefs.filter((r) => key.items[r].one_sided === oneSided);
    if (refs.length === 0 || blindRefs.some((r) => key.items[r].one_sided === undefined)) return null;
    const ms = blindMarks.filter((x) => key.items[x.ref].one_sided === oneSided);
    return metric(label, refs.length, ms.map((x) => x.m), (m) => ms.find((x) => x.m === m)!.ai === m.answer, (m) => m.answer === 'cannot_tell');
  };
  const twoSided = blindRefs.length ? sided(false, 'S4 agreement, two-sided pairs (a detail from both tellings)') : null;
  const oneSided = blindRefs.length ? sided(true, 'S4 agreement, one-sided pairs (a side has no detail: the present side settles which telling is A or B)') : null;
  const supplementary = isV4Key && blindRefs.length ? (() => {
    const refs = blindRefs.filter((r) => key.items[r].supplementary === true);
    const ms = blindMarks.filter((x) => key.items[x.ref].supplementary === true);
    return refs.length ? metric('S4 agreement, items with a supplementary side (the other telling\'s verified passage)', refs.length, ms.map((x) => x.m), (m) => ms.find((x) => x.m === m)!.ai === m.answer, (m) => m.answer === 'cannot_tell') : null;
  })() : null;
  const armEKey = blindRefs.some((r) => key.items[r].arm_e !== undefined);
  const armE: ArmEScore | null = armEKey ? (() => {
    const scorable = blindRefs.filter((r) => key.items[r].arm_e != null);
    const marked = scorable.filter((r) => owner.has(r));
    let both = 0, primaryOnly = 0, armEOnly = 0, neither = 0;
    for (const r of marked) {
      const ans = owner.get(r)!.answer;
      const p = ans === String(key.items[r].ai?.code), e = ans === String(key.items[r].arm_e!.code);
      if (p && e) both++; else if (p) primaryOnly++; else if (e) armEOnly++; else neither++;
    }
    return {
      items: blindRefs.length, scorable: scorable.length, unscorable: blindRefs.length - scorable.length, marked: marked.length,
      primary: wilson(both + primaryOnly, marked.length), armE: wilson(both + armEOnly, marked.length), both, primaryOnly, armEOnly, neither, mcnemarP: mcnemarExact(primaryOnly, armEOnly),
    };
  })() : null;
  const missedMatch = { n: blindMarks.filter((x) => x.m.answer === 'MISSED_MATCH').length, ofOneSidedMarked: blindMarks.filter((x) => key.items[x.ref].one_sided === true).length };
  const allocation = (key as unknown as { s4_sampling?: { allocation?: { counts: Record<string, number>; take: Record<string, number> } } }).s4_sampling?.allocation;
  const codes = [...new Set(blindRefs.map((r) => String(key.items[r].ai?.code)))];
  const order = ['CONSISTENT', 'SIMILAR', 'CONTRADICTORY', 'OMITTED', 'NEW', 'OTHER', 'NOT_COVERED'];
  const perCode = order.filter((c) => codes.includes(c)).map((c) => {
    const refs = blindRefs.filter((r) => key.items[r].ai?.code === c);
    const ms = blindMarks.filter((x) => x.ai === c);
    return { code: c, pool: allocation?.counts?.[c] ?? 0, sampled: refs.length, metric: metric(`AI code ${c}`, refs.length, ms.map((x) => x.m), (m) => m.answer === c, (m) => m.answer === 'cannot_tell') };
  });
  const weighted = allocation && blindMarks.length ? weightedAgreement(perCode.map((pc) => ({ pool: pc.pool, n: pc.metric.marked, agree: blindMarks.filter((x) => x.ai === pc.code && agrees(x)).length }))) : null;
  const labels = [...new Set([...blindMarks.map((x) => x.ai), ...blindMarks.map((x) => x.m.answer)])].sort();
  const confusion = blindMarks.length ? confusionMatrix(blindMarks.map((x) => [x.ai, x.m.answer] as const), labels) : null;
  const simPairs = blindMarks.filter((x) => x.ai === 'SIMILAR' && x.m.answer === 'SIMILAR' && x.aiSub !== null);
  const similarSubtype = simPairs.length ? wilson(simPairs.filter((x) => field(x.m, 'subtype') === x.aiSub).length, simPairs.length) : null;

  // contradiction review
  const rvMarks = ownerOf('s4_contradiction_review');
  const rvAgree = count('s4_contradiction_review') ? metric('owner agrees the pair is CONTRADICTORY', count('s4_contradiction_review'), rvMarks, (m) => m.answer === 'agree', (m) => m.answer === 'cannot_tell') : null;
  const ownerCodeWhenDisagree: Record<string, number> = {};
  for (const m of rvMarks) if (m.answer === 'disagree') { const c = String(field(m, 'owner_code')); ownerCodeWhenDisagree[c] = (ownerCodeWhenDisagree[c] ?? 0) + 1; }

  // recall rulings
  const rcRefs = kindRefs('recall_ruling');
  const byType: Record<string, Record<string, number>> = {};
  for (const r of rcRefs) {
    const t = String(key.items[r].ai?.type), m = owner.get(r);
    (byType[t] ??= { total: 0 }).total++;
    if (m) byType[t][m.answer] = (byType[t][m.answer] ?? 0) + 1;
  }
  const ro = byType.recall_only;
  const missed = ro ? { confirmed: ro.recall_right ?? 0, ofRecallOnly: ro.total } : null;

  // second checker(s)
  const seconds = marksOf(rows, key, 'second_checker');
  const kappa: Score['kappa'] = [];
  const questions: Array<[Kind, string, (m: LatestMark) => string]> = [
    ['s2_span', 'speaker right', (m) => String(field(m, 'speaker_right'))], ['s2_span', 'type right', (m) => String(field(m, 'type_right'))],
    ['s3_detail', 'quote real', (m) => String(field(m, 'quote_real'))], ['s3_detail', 'speaker right', (m) => String(field(m, 'speaker_right'))], ['s3_detail', 'one detail', (m) => String(field(m, 'one_detail'))],
    ['s4_change_blind', 'change code', (m) => m.answer], ['s4_contradiction_review', 'agree / disagree', (m) => m.answer], ['recall_ruling', 'ruling', (m) => m.answer],
  ];
  for (const [checker, theirs] of seconds) {
    for (const [kind, question, val] of questions) {
      const pairs = kindRefs(kind).filter((r) => owner.has(r) && theirs.has(r)).map((r) => [val(owner.get(r)!), val(theirs.get(r)!)] as const);
      if (pairs.length === 0) continue;
      const k: Kappa = cohensKappa(pairs);
      kappa.push({ checker, kind, question, n: k.n, observed: k.observed, kappa: k.kappa });
    }
  }

  return {
    build_id: key.build_id, s3Quote,
    speaker: { s2: sp2, s3: sp3, s3Unclear: s3Marks.filter((m) => String(s3Origin.get(m)) === 'UNCLEAR').length, s3Whole: sp3Whole, pooled: spP, allPass: speakerGate },
    extra: {
      s2Type: count('s2_span') ? metric('segment type right, S2 spans (no threshold)', count('s2_span'), s2Marks, yes('type_right'), ct('type_right')) : null,
      s3OneDetail: count('s3_detail') ? metric('one detail, S3 details (no threshold)', count('s3_detail'), s3Marks, yes('one_detail'), ct('one_detail')) : null,
    },
    s4: { overall, scorable: enrich ? enrich.pass === true : null, supplementary, armE, twoSided, oneSided, missedMatch, weighted, perCode, confusion, similarSubtype },
    contradictionReview: { agree: rvAgree, ownerCodeWhenDisagree }, enrich,
    recall: { total: rcRefs.length, marked: rcRefs.filter((r) => owner.has(r)).length, byType, missedByPrimary: missed },
    kappa, secondCheckers: seconds.size,
  };
}

// ---- printing ---------------------------------------------------------------------------------------------------------------

export const pct = (x: number | null) => (x === null ? 'n/a' : `${(100 * x).toFixed(1)}%`);
export const prop = (p: Proportion) => (p.n === 0 ? 'n/a (n=0)' : `${p.k}/${p.n} = ${pct(p.p)} (Wilson 95%: ${pct(p.lo)} to ${pct(p.hi)})`);

export function metricLine(m: Metric): string[] {
  const th = `threshold ${pct(m.threshold ?? null)}${m.lowerThreshold !== undefined ? ` and Wilson lower bound ${pct(m.lowerThreshold)}` : ''}`;
  const verdict = m.pending ? `  pending (${th}; the owner has marked ${m.marked} of ${m.items})` : m.pass === undefined ? '' : `  ${m.pass ? 'PASS' : 'FAIL'} (${th})`;
  return [
    `  ${m.label}: ${prop(m.conservative)}${verdict}`,
    `      owner marked ${m.marked} of ${m.items} items (unmarked ${m.unmarked}); can't tell ${m.cannotTell}; among answered items only: ${prop(m.answered)}`,
  ];
}

const verdictWord = (m: Metric | null): string => (m === null ? 'n/a (no items in the key)' : m.pending ? 'pending' : m.pass === undefined ? 'n/a' : m.pass ? 'PASS' : 'FAIL');

export function scoreLines(s: Score): string[] {
  const L: string[] = [`PILOT GATE (PROTOCOL 8a), build ${s.build_id}. Owner marks only; the conservative reading counts "can't tell" as not correct.`];
  L.push('', 'THE GATE (definitions fixed before any mark was made, PROTOCOL 13 row 2026-12-09; a verdict appears only when the owner has marked every item)');
  L.push(`  GATE 1, quote validity (S3 details, >= ${pct(THRESHOLDS.s3QuoteValidity)}; valid = the owner marks the quote as said in this video and supporting the detail, "can't tell" counts as not valid): ${verdictWord(s.s3Quote)}${s.s3Quote?.conservative.p != null ? ` (${pct(s.s3Quote.conservative.p)})` : ''}`);
  L.push(`  GATE 2, speaker attribution (S2 spans AND S3 details, each >= ${pct(THRESHOLDS.speakerAttribution)}): ${s.speaker.allPass === null ? 'pending' : s.speaker.allPass ? 'PASS' : 'FAIL'}   [S2 spans ${verdictWord(s.speaker.s2)}${s.speaker.s2?.conservative.p != null ? ` ${pct(s.speaker.s2.conservative.p)}` : ''}; S3 details ${verdictWord(s.speaker.s3)}${s.speaker.s3?.conservative.p != null ? ` ${pct(s.speaker.s3.conservative.p)}` : ''}, of which the AI labelled ${s.speaker.s3Unclear} UNCLEAR (never right)]`);
  if (s.enrich) L.push(`  align-v4 ENRICH CHECKS, before Gate 3 (head lines >= ${pct(S4V4.checks.lines.threshold)}, same_as links >= ${pct(S4V4.checks.links.threshold)}): ${s.enrich.pass === null ? 'pending' : s.enrich.pass ? 'PASS' : 'NOT PASSED'}   [lines ${verdictWord(s.enrich.lines)}${s.enrich.lines?.conservative.p != null ? ` ${pct(s.enrich.lines.conservative.p)}` : ''}; links ${verdictWord(s.enrich.links)}${s.enrich.links?.conservative.p != null ? ` ${pct(s.enrich.links.conservative.p)}` : ''}]`);
  const gate3Word = s.s4.scorable === false ? 'NOT SCORABLE until both enrich checks pass (design section 3)' : verdictWord(s.s4.overall);
  L.push(`  GATE 3, S4 agreement, overall (>= ${pct(THRESHOLDS.s4Agreement)} and Wilson lower bound >= ${pct(THRESHOLDS.s4AgreementWilsonLower)}): ${gate3Word}${s.s4.overall?.conservative.p != null ? ` (${pct(s.s4.overall.conservative.p)})` : ''}`);
  L.push('', 'S3 quote validity');
  if (s.s3Quote) L.push(...metricLine(s.s3Quote)); else L.push('  no S3 items in the key');
  L.push('', 'Speaker attribution: the gate is S2 and S3 each >= 90%, scored on WHO SPOKE (S3: the AI label maps to a speaker; naming another origin with the same speaker is still right; unclear is never right; can\'t tell is not right). The pooled figure and the whole-label figure are for information only');
  for (const m of [s.speaker.s2, s.speaker.s3, s.speaker.pooled, s.speaker.s3Whole]) if (m) L.push(...metricLine(m));
  L.push(`  both S2 and S3 reach the threshold: ${s.speaker.allPass === null ? 'pending' : s.speaker.allPass ? 'yes' : 'NO'}`);
  L.push('', 'Other S2 / S3 questions (no threshold in PROTOCOL 8a)');
  for (const m of [s.extra.s2Type, s.extra.s3OneDetail]) if (m) L.push(...metricLine(m));
  if (s.enrich) {
    L.push('', 'align-v4 enrich checks (s3_detail marks with their own sample ids; not in Gates 1 and 2)');
    for (const m of [s.enrich.lines, s.enrich.links]) if (m) L.push(...metricLine(m)); else L.push('  a check has no items in the key: Gate 3 cannot be scored');
  }
  L.push('', 'S4 change codes, owner blind code against the AI code');
  if (s.s4.overall) {
    L.push(...metricLine(s.s4.overall));
    if (s.s4.scorable === false) L.push('  Gate 3 is NOT SCORABLE until both enrich checks pass: the figures above are shown for information only, with no verdict');
    for (const m of [s.s4.twoSided, s.s4.oneSided, s.s4.supplementary]) if (m) L.push(`  for information: ${m.label}: ${prop(m.conservative)} (owner marked ${m.marked} of ${m.items})`);
    if (s.s4.armE) {
      const a = s.s4.armE;
      L.push(`  arm E (look-up at effort high; information only): scorable on ${a.scorable} of ${a.items} blind items (unscorable ${a.unscorable}: arm E pairs the details differently or left them undecided); marked ${a.marked}`);
      L.push(`    on the same marked items: primary ${prop(a.primary)}; arm E ${prop(a.armE)}; both right ${a.both}, primary only ${a.primaryOnly}, arm E only ${a.armEOnly}, neither ${a.neither}; exact McNemar p = ${a.mcnemarP === null ? 'n/a (no discordant item)' : a.mcnemarP.toFixed(4)}`);
    }
    if (s.s4.weighted && s.s4.weighted.p !== null && s.s4.weighted.interval) L.push(`  population-weighted agreement (strata = AI codes, pool sizes from the key): ${pct(s.s4.weighted.p)}; effective n ${s.s4.weighted.nEff!.toFixed(1)}; approximate Wilson 95%: ${pct(s.s4.weighted.interval.lo)} to ${pct(s.s4.weighted.interval.hi)} (the sample over-represents rare codes, so the unweighted figure above is the one PROTOCOL 8a words)`);
    if (s.s4.missedMatch.ofOneSidedMarked > 0) L.push(`  for information: on ${s.s4.missedMatch.ofOneSidedMarked} one-sided pairs the owner marked the AI's missing match as a MISSED_MATCH ${s.s4.missedMatch.n} times (always counted as a disagreement)`);
    L.push('  per AI code (agreement = the owner gave the same code):');
    for (const pc of s.s4.perCode) L.push(`    ${pc.code.padEnd(14)} pool ${String(pc.pool).padStart(4)}, sampled ${String(pc.sampled).padStart(3)}, marked ${String(pc.metric.marked).padStart(3)}: ${prop(pc.metric.conservative)}`);
    if (s.s4.similarSubtype) L.push(`  SIMILAR subtype agreement (both coded SIMILAR): ${prop(s.s4.similarSubtype)}`);
    if (s.s4.confusion) {
      L.push('  confusion matrix (rows: AI code; columns: owner answer):', `    ${''.padEnd(14)}${s.s4.confusion.labels.map((l) => l.slice(0, 9).padStart(10)).join('')}`);
      s.s4.confusion.labels.forEach((l, i) => L.push(`    ${l.padEnd(14)}${s.s4.confusion!.counts[i].map((n) => String(n).padStart(10)).join('')}`));
    }
  } else L.push('  no S4 blind items in the key');
  L.push('', 'Every CONTRADICTORY (shown with the AI code, after the blind section)');
  if (s.contradictionReview.agree) {
    L.push(...metricLine(s.contradictionReview.agree));
    const codes = Object.entries(s.contradictionReview.ownerCodeWhenDisagree);
    if (codes.length) L.push(`  when the owner disagreed, the code they gave: ${codes.sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, n]) => `${c} ${n}`).join(', ')}`);
  } else L.push('  none in the key');
  L.push('', `Recall check rulings (${s.recall.marked} of ${s.recall.total} marked)`);
  for (const [t, v] of Object.entries(s.recall.byType).sort(([a], [b]) => (a < b ? -1 : 1))) L.push(`  ${t}: ${Object.entries(v).filter(([k]) => k !== 'total').sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none marked'} (of ${v.total})`);
  if (s.recall.missedByPrimary) L.push(`  contradictions the primary run missed, confirmed by the owner (recall-only items ruled "recall right"): ${s.recall.missedByPrimary.confirmed} of ${s.recall.missedByPrimary.ofRecallOnly}`);
  L.push('', 'Agreement between people (Cohen\'s kappa, owner against second checker)');
  if (s.kappa.length === 0) L.push('  no second-checker marks: one person did the checking (PROTOCOL 8a: the report says so).');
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
  if (parsed.help) { log(helpText('s6/score-pilot.ts', 'Score the section 8a pilot gate from the owner marks (read-only; aggregate output).', OPTIONS)); return; }
  const keyFile = str(parsed.values.key) ?? path.join(PILOT_MARKING_DIR, 'key.json');
  if (!existsSync(keyFile)) throw new CliError(`missing ${keyFile}: run s6/build-pilot-marking.ts first`);
  const key = parseKey(readFileSync(keyFile, 'utf8'));
  const rows = deps.rows ?? await readLatestMarks(deps.db ?? createRtServiceClient());
  const score = scorePilot(rows, key);
  for (const l of scoreLines(score)) log(l);
  const out = str(parsed.values.json);
  if (out) { writeFileSync(out, JSON.stringify(score, null, 2)); log(`\nwrote ${out}`); }
}

if (isDirectRun('s6/score-pilot') || isDirectRun('s6\\score-pilot')) runCli(main);
