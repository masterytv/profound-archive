/**
 * S3 model test (research/retelling-study/S3-MODEL-TEST.md, owner's narrowed version of 2026-12-09): the passages of the owner's
 * finished v2 S3 cards are given to three cheap models with the extract-v2 unit rule, and the owner marks every line blind.
 *
 * Everything here is pure (no network, no database, no file system). Transcript text only ever lives under out/ (gitignored).
 * Model ids come from env (MT_MODEL_ANTHROPIC, MT_MODEL_OPENAI, MT_MODEL_GEMINI, MT_MODEL_GEMINI_B); none is written in this code.
 */
import { canonicalJson, compareStr, seedRank, sha256Hex } from '../lib/hash';
import { priceFor } from '../lib/model';
import { normalize } from '../lib/quotes';

export const MT_FORMAT = 'rt-model-test-v1';
export const MT_KEY_FORMAT = 'rt-model-test-key-v1';
export const MT_COLLECTION = 'mtmarks';
export const MT_PROMPT_VERSION = 'mt-extract-v1';
/** Seeds: the order of the passages on the page, and the order of the lines inside each passage. */
export const MT_SEEDS = { passages: 'rt-mt-passages-v1', lines: 'rt-mt-lines-v1', sets: 'rt-mt-sets-v1' } as const;
/** The v2 marking build whose owner S3 marks pick the passages. */
export const MT_SOURCE_BUILD = 'b93b95e16aa2ffdd';
export const MT_MAX_TOKENS = 8000;

/** gemini_b: a second Gemini model (the owner asked for both 3.1 and 3.5 Flash-Lite), called the same way as gemini. */
export type Arm = 'anthropic' | 'openai' | 'gemini' | 'gemini_b';
export const ARMS: readonly Arm[] = ['anthropic', 'openai', 'gemini', 'gemini_b'];
export const ARM_ENV: Record<Arm, string> = { anthropic: 'MT_MODEL_ANTHROPIC', openai: 'MT_MODEL_OPENAI', gemini: 'MT_MODEL_GEMINI', gemini_b: 'MT_MODEL_GEMINI_B' };

/**
 * Standard (not batch: the calls are synchronous) USD cost from the shared price table (src/lib/ai/pricing.ts, via lib/model.ts
 * priceFor), which holds the rows read on the providers' pages on 2026-12-09. A model without a row cannot be estimated or run.
 * Output includes reasoning / thinking tokens on all three providers.
 */
export function priceOf(model: string): { input: number; output: number } {
  const p = priceFor(model);
  return { input: p.inputPerM, output: p.outputPerM };
}
export const costUsd = (model: string, input: number, output: number): number => { const p = priceOf(model); return (input * p.input + output * p.output) / 1e6; };

// ---- the prompt ----------------------------------------------------------------------------------------------------------------

/** The output: the details of the marked words. Plain enough for all three providers' structured output (strict mode included). */
export const MT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['details'],
  properties: {
    details: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['detail_text', 'quote'],
        properties: { detail_text: { type: 'string' }, quote: { type: 'string' } },
      },
    },
  },
} as const;

/**
 * The extract-v2 text the test reuses word for word: the detail_text field rule, and the unit rule with its made-up examples
 * (from "Make one detail" to "...than this rule gives."). Throws when the markers are not found, so a changed prompt is noticed.
 */
export function unitRuleOf(extractV2: string): { detailText: string; unit: string } {
  const d0 = extractV2.indexOf('- detail_text:');
  const d1 = extractV2.indexOf('\n', d0);
  const u0 = extractV2.indexOf('Make one detail for one piece of information.');
  const endMark = 'Do not lean toward listing more or fewer details than this rule gives.';
  const u1 = extractV2.indexOf(endMark);
  if (d0 < 0 || u0 < 0 || u1 < 0 || u1 < u0) throw new Error('extract-v2.md no longer has the detail_text rule or the unit rule where the model test expects them');
  return { detailText: extractV2.slice(d0 + 2, d1).trim(), unit: extractV2.slice(u0, u1 + endMark.length).trim() };
}

export function systemPrompt(extractV2: string): string {
  const { detailText, unit } = unitRuleOf(extractV2);
  return [
    'You are a careful research assistant working on an academic study of how people retell the same near-death experience (NDE). This step is detail extraction. Accuracy and traceability matter more than coverage: every quote you give will be checked against the text word for word by code. Do not use your own beliefs or what is typical in NDE accounts.',
    '',
    'You will receive a short passage from an auto-generated transcript (no speaker labels, imperfect punctuation): some words before, the MARKED WORDS, and some words after. List the details stated in the MARKED WORDS only. Use the words before and after only to understand them; do not list details that are only in the words before or after. A question asked by an interviewer is not a detail.',
    '',
    'A detail is one piece of information, as in the Autobiographical Interview (Levine et al. 2002): an event, place, time, perception, emotion or thought. For each detail give:',
    `- ${detailText}`,
    '- quote: copied exactly, character for character, from the MARKED WORDS: the words that state this detail. It may be short. No ellipses, no paraphrase, no corrections of caption errors, no added punctuation.',
    '',
    unit,
    '',
    'If the marked words state no detail, return an empty list. Return only the JSON object.',
  ].join('\n');
}

export interface Passage { ref: string; video_id: string; before: string; quote: string; after: string }

export function userMessage(p: Passage): string {
  return `WORDS BEFORE:\n${p.before}\n\nMARKED WORDS:\n${p.quote}\n\nWORDS AFTER:\n${p.after}`;
}

// ---- the passages ------------------------------------------------------------------------------------------------------------

interface S3Item { ref: string; kind: string; video_id: string; ctx?: { before?: string; quote?: string; after?: string; located?: boolean } }

/** The owner's complete s3_detail marks on MT_SOURCE_BUILD in an export (refs only; the answers are read by the scorer, not here). */
export function ownerS3Refs(exportLines: readonly unknown[]): string[] {
  const refs = new Set<string>();
  for (const o of exportLines) {
    const d = (o as { data?: Record<string, unknown> })?.data;
    if (d && d.kind === 's3_detail' && d.build_id === MT_SOURCE_BUILD && d.marker_role === 'owner' && d.complete === true && typeof d.ref === 'string') refs.add(d.ref);
  }
  return [...refs].sort(compareStr);
}

/** The passages of `refs`, from the marking page's items.json (the words the card showed). Throws on a ref without located words. */
export function passagesOf(items: { build_id?: string; items: unknown[] }, refs: readonly string[]): Passage[] {
  if (items.build_id !== MT_SOURCE_BUILD) throw new Error(`items.json is build ${String(items.build_id)}, not ${MT_SOURCE_BUILD}`);
  const byRef = new Map((items.items as S3Item[]).filter((i) => i.kind === 's3_detail').map((i) => [i.ref, i]));
  return refs.map((ref) => {
    const i = byRef.get(ref);
    if (!i) throw new Error(`${ref} is not an S3 card of build ${MT_SOURCE_BUILD}`);
    if (!i.ctx?.located || !i.ctx.quote) throw new Error(`${ref}: its words were not located in the transcript`);
    return { ref, video_id: i.video_id, before: i.ctx.before ?? '', quote: i.ctx.quote, after: i.ctx.after ?? '' };
  });
}

// ---- the answers -------------------------------------------------------------------------------------------------------------

export interface Line { detail_text: string; quote: string; quote_valid: boolean }
export interface Parsed { ok: true; lines: Line[] }
export interface Failed { ok: false; error: string }

/** Parses one model answer. A quote counts as valid when, normalized, it is a non-empty part of the normalized marked words. */
export function parseAnswer(text: string, p: Passage): Parsed | Failed {
  let j: unknown;
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { j = JSON.parse(t); } catch { return { ok: false, error: 'not JSON' }; }
  const ds = (j as { details?: unknown })?.details;
  if (!Array.isArray(ds)) return { ok: false, error: 'no details list' };
  const marked = ` ${normalize(p.quote)} `;
  const lines: Line[] = [];
  for (const d of ds) {
    const x = d as { detail_text?: unknown; quote?: unknown };
    if (typeof x.detail_text !== 'string' || typeof x.quote !== 'string' || x.detail_text.trim() === '') return { ok: false, error: 'a detail without detail_text or quote' };
    const q = normalize(x.quote);
    lines.push({ detail_text: x.detail_text.trim(), quote: x.quote, quote_valid: q !== '' && marked.includes(` ${q} `) });
  }
  return { ok: true, lines };
}

export interface Raw { ref: string; arm: Arm; model: string; prompt_sha256: string; text: string; input_tokens: number; output_tokens: number; cost_usd: number; error?: string }

/** Rough input tokens of one request (characters / 3.5, as the study's --dry-run estimate), for the estimate only. */
export const approxTokens = (s: string): number => Math.ceil(s.length / 3.5);

export interface Estimate { requests: number; expectedUsd: number; worstUsd: number; perArm: Array<{ arm: Arm; model: string; requests: number; expectedUsd: number; worstUsd: number }> }

/** Expected: each answer uses `expectedOutput` tokens (reasoning included); worst: every answer at MT_MAX_TOKENS. */
export function estimate(system: string, passages: readonly Passage[], models: Record<Arm, string>, todo: (arm: Arm, ref: string) => boolean, expectedOutput = 2000): Estimate {
  const perArm = ARMS.map((arm) => {
    const ps = passages.filter((p) => todo(arm, p.ref));
    const input = ps.reduce((s, p) => s + approxTokens(system) + approxTokens(userMessage(p)) + approxTokens(JSON.stringify(MT_SCHEMA)), 0);
    return {
      arm, model: models[arm], requests: ps.length,
      expectedUsd: costUsd(models[arm], input, ps.length * expectedOutput),
      worstUsd: costUsd(models[arm], input, ps.length * MT_MAX_TOKENS),
    };
  });
  return { requests: perArm.reduce((s, a) => s + a.requests, 0), expectedUsd: perArm.reduce((s, a) => s + a.expectedUsd, 0), worstUsd: perArm.reduce((s, a) => s + a.worstUsd, 0), perArm };
}

// ---- the marking page data ---------------------------------------------------------------------------------------------------

export interface PageLine { id: string; text: string }
/** A set: every line one model gave for the passage (models that gave the very same lines share one set); labelled A, B, ... in a seeded order. */
export interface PageSet { id: string; label: string; lines: string[] }
export interface PageItem { ref: string; n: number; before: string; quote: string; after: string; lines: PageLine[]; sets: PageSet[] }
export interface KeyLine { id: string; ref: string; text: string; arms: Arm[]; quote_valid: Partial<Record<Arm, boolean>> }

/** One line per distinct normalized text in a passage (lines that read the same are marked once and count for every arm that gave them). */
export function buildPage(passages: readonly Passage[], raws: readonly Raw[], models: Record<Arm, string>): { items: Record<string, unknown>; key: Record<string, unknown>; report: string[] } {
  const report: string[] = [];
  const order = [...passages].sort((a, b) => compareStr(seedRank(MT_SEEDS.passages, a.ref), seedRank(MT_SEEDS.passages, b.ref)) || compareStr(a.ref, b.ref));
  const keyLines: KeyLine[] = [];
  const pageItems: PageItem[] = [];
  const failed: string[] = [];
  const keySets: Record<string, Arm[]> = {};
  order.forEach((p, idx) => {
    const byText = new Map<string, KeyLine>();
    const armKeys = new Map<Arm, Set<string>>();
    for (const arm of ARMS) {
      const r = raws.find((x) => x.arm === arm && x.ref === p.ref && x.model === models[arm] && !x.error);
      if (!r) { failed.push(`${arm} ${p.ref}: no answer`); continue; }
      const a = parseAnswer(r.text, p);
      if (!a.ok) { failed.push(`${arm} ${p.ref}: ${a.error}`); continue; }
      armKeys.set(arm, new Set());
      for (const l of a.lines) {
        const k = normalize(l.detail_text);
        armKeys.get(arm)!.add(k);
        const kl = byText.get(k) ?? { id: '', ref: p.ref, text: l.detail_text, arms: [], quote_valid: {} };
        if (!kl.arms.includes(arm)) kl.arms.push(arm);
        kl.quote_valid[arm] = (kl.quote_valid[arm] ?? true) && l.quote_valid;
        byText.set(k, kl);
      }
    }
    const ls = [...byText.values()].sort((a, b) => compareStr(seedRank(MT_SEEDS.lines, p.ref, normalize(a.text)), seedRank(MT_SEEDS.lines, p.ref, normalize(b.text))) || compareStr(a.text, b.text));
    ls.forEach((l, j) => { l.id = `m${idx + 1}-${j + 1}`; keyLines.push(l); });
    const idOf = new Map(ls.map((l) => [normalize(l.text), l.id]));
    const bySig = new Map<string, { lines: string[]; arms: Arm[] }>();
    for (const [arm, keys] of armKeys) {
      const ids = [...keys].map((k) => idOf.get(k)!).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]));
      const sig = ids.join(',');
      const e = bySig.get(sig) ?? { lines: ids, arms: [] };
      e.arms.push(arm);
      bySig.set(sig, e);
    }
    const sets = [...bySig.values()].sort((a, b) => compareStr(seedRank(MT_SEEDS.sets, p.ref, a.lines.join(',')), seedRank(MT_SEEDS.sets, p.ref, b.lines.join(','))) || compareStr(a.lines.join(','), b.lines.join(',')));
    sets.forEach((x, j) => { const label = String.fromCharCode(65 + j); keySets[`p${idx + 1}-${label}`] = x.arms; });
    pageItems.push({ ref: `p${idx + 1}`, n: idx + 1, before: p.before, quote: p.quote, after: p.after, lines: ls.map((l) => ({ id: l.id, text: l.text })), sets: sets.map((x, j) => ({ id: `p${idx + 1}-${String.fromCharCode(65 + j)}`, label: String.fromCharCode(65 + j), lines: x.lines })) });
  });
  if (failed.length) report.push(`answers that could not be used (their arm has no lines for that passage): ${failed.join('; ')}`);
  // the sets are left out of the hash on purpose: they were added after marking began, and the line answers must stay valid
  const buildId = sha256Hex(canonicalJson({ MT_FORMAT, MT_SEEDS: { passages: MT_SEEDS.passages, lines: MT_SEEDS.lines }, models, refs: order.map((p) => p.ref), lines: keyLines.map((l) => [l.id, l.text, l.arms]) })).slice(0, 16);
  report.push(`build ${buildId}: ${pageItems.length} passages, ${keyLines.length} lines to mark (${ARMS.map((a) => `${a} ${keyLines.filter((l) => l.arms.includes(a)).length}`).join(', ')})`);
  return {
    items: { format: MT_FORMAT, build_id: buildId, collection: MT_COLLECTION, items: pageItems },
    key: { format: MT_KEY_FORMAT, build_id: buildId, models, prompt_version: MT_PROMPT_VERSION, passages: Object.fromEntries(order.map((p, i) => [`p${i + 1}`, p.ref])), lines: Object.fromEntries(keyLines.map((l) => [l.id, l])), sets: keySets, unusable: failed },
    report,
  };
}

// ---- scoring -----------------------------------------------------------------------------------------------------------------

export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1];
  const p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), h = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - h) / d), Math.min(1, (c + h) / d)];
}

export type YNC = 'yes' | 'no' | 'cannot_tell';
export interface MtMark { line_id: string; one_fact: YNC; stated: YNC; updated_at: string }

/** The latest complete answer per line of the given marker, from export lines (MT_COLLECTION docs of this build). */
export function marksOf(exportLines: readonly unknown[], buildId: string, uid?: string): MtMark[] {
  const latest = new Map<string, MtMark>();
  for (const o of exportLines) {
    const d = (o as { data?: Record<string, unknown> })?.data;
    if (!d || d.build_id !== buildId || typeof d.line_id !== 'string') continue;
    if (uid !== undefined && d.marker_uid !== uid) continue;
    const ok = (v: unknown): v is YNC => v === 'yes' || v === 'no' || v === 'cannot_tell';
    if (!ok(d.one_fact) || !ok(d.stated) || typeof d.updated_at !== 'string') continue;
    const prev = latest.get(d.line_id);
    if (!prev || d.updated_at >= prev.updated_at) latest.set(d.line_id, { line_id: d.line_id, one_fact: d.one_fact, stated: d.stated, updated_at: d.updated_at });
  }
  return [...latest.values()];
}

export interface SetMark { set_id: string; missed: YNC; updated_at: string }

/** The latest answer per set ("does this set leave out a fact, or part of one, in the highlighted words?"; the "or part of one" was added at the owner's request on 2026-12-09, during marking). */
export function setMarksOf(exportLines: readonly unknown[], buildId: string, uid?: string): SetMark[] {
  const latest = new Map<string, SetMark>();
  for (const o of exportLines) {
    const d = (o as { data?: Record<string, unknown> })?.data;
    if (!d || d.build_id !== buildId || typeof d.set_id !== 'string') continue;
    if (uid !== undefined && d.marker_uid !== uid) continue;
    if ((d.missed !== 'yes' && d.missed !== 'no' && d.missed !== 'cannot_tell') || typeof d.updated_at !== 'string') continue;
    const prev = latest.get(d.set_id);
    if (!prev || d.updated_at >= prev.updated_at) latest.set(d.set_id, { set_id: d.set_id, missed: d.missed, updated_at: d.updated_at });
  }
  return [...latest.values()];
}

export interface ArmScore {
  arm: Arm; model: string; lines: number; marked: number;
  oneFact: { yes: number; n: number; rate: number; ci: [number, number] };
  stated: { yes: number; n: number; rate: number; ci: [number, number] };
  bothYes: { yes: number; n: number; rate: number; ci: [number, number] };
  quoteValid: { yes: number; n: number; rate: number };
  /** passages where the owner said this model's lines leave nothing out ("no" to "leaves out a fact"); "can't tell" is not complete */
  complete: { yes: number; n: number; rate: number; ci: [number, number] };
  linesPerPassage: number;
  costUsd: number;
}

/** Per arm: "can't tell" counts as not yes (the conservative reading of PROTOCOL 8a). */
export function score(key: { lines: Record<string, KeyLine>; models: Record<Arm, string>; passages: Record<string, string>; sets?: Record<string, Arm[]> }, marks: readonly MtMark[], raws: readonly Raw[], setMarks: readonly SetMark[] = []): ArmScore[] {
  const m = new Map(marks.map((x) => [x.line_id, x]));
  const sm = new Map(setMarks.map((x) => [x.set_id, x]));
  const nPass = Object.keys(key.passages).length;
  const rate = (yes: number, n: number) => ({ yes, n, rate: n ? yes / n : 0, ci: wilson(yes, n) });
  return ARMS.map((arm) => {
    const ls = Object.values(key.lines).filter((l) => l.arms.includes(arm));
    const done = ls.filter((l) => m.has(l.id));
    const yes = (f: (x: MtMark) => boolean) => done.filter((l) => f(m.get(l.id)!)).length;
    const qv = ls.filter((l) => l.quote_valid[arm] === true).length;
    return {
      arm, model: key.models[arm], lines: ls.length, marked: done.length,
      oneFact: rate(yes((x) => x.one_fact === 'yes'), done.length),
      stated: rate(yes((x) => x.stated === 'yes'), done.length),
      bothYes: rate(yes((x) => x.one_fact === 'yes' && x.stated === 'yes'), done.length),
      quoteValid: { yes: qv, n: ls.length, rate: ls.length ? qv / ls.length : 0 },
      complete: (() => { const ids = Object.entries(key.sets ?? {}).filter(([id, arms]) => arms.includes(arm) && sm.has(id)).map(([id]) => id); return rate(ids.filter((id) => sm.get(id)!.missed === 'no').length, ids.length); })(),
      linesPerPassage: nPass ? ls.length / nPass : 0,
      costUsd: raws.filter((r) => r.arm === arm && r.model === key.models[arm]).reduce((s, r) => s + r.cost_usd, 0),
    };
  });
}
