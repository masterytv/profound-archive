/**
 * S4 align-v4: steps answered IN SESSION (owner's decision, PROTOCOL §13 2026-12-11; S4-LOOKUP-DESIGN.md, "Build notes (in-session answers)").
 * Steps 3 (code) and 4 (contra) of a chain are answered by Claude subagents in a Claude Code session instead of the Batch API, from the
 * EXACT requests the engine would send (system prompt, user message, output schema, max_tokens), and the answers are imported as raw
 * responses and parsed by the same stage code as API answers. Nothing here calls the API.
 *
 *   npx tsx scripts/retelling-study/s4/v4-insession.ts --pilot --step code --run-id <base> --export [--packet-size 15]
 *       work packets under scripts/retelling-study/out/insession/<base>-codei/ (gitignored): packets/packet-NNN.json, WORKER.md (the
 *       subagent's instructions), manifest.json (request-set fingerprint, packet list, packet key -> custom_id). Reads the database; writes
 *       nothing to it.
 *   ... --import --answered-by "<model id> (claude-code)" [--dry-run]   (the model id as the session reports it; never written in code)
 *       reads answers/packet-NNN.answers.json, refuses when the request set no longer matches the manifest, stores every new answer as an
 *       rt_raw_responses row (API message shape, batch_id null, usage null, model = --answered-by) and its receipt (the stage's own check:
 *       a bad answer is 'v3_bad:<reason>' exactly as an API answer), records the run '<base>-<step>i' (cost $0, status estimated ->
 *       collecting -> completed). Idempotent and resumable packet by packet. --dry-run checks and reports, writes nothing.
 *   ... --status                     read only: keys accepted / bad (with reasons) / missing, packets without an answers file
 *   ... --export --reask             a new round of packets with just the missing keys (same attempt) and the bad ones that the engine's
 *                                    retry rules would ask again (next attempt, at most RT_MAX_ATTEMPTS, within the run's retry allowance;
 *                                    decided once every key has an answer, as the engine decides it once no batch is running)
 *
 * The in-session run '<base>-<step>i' is its own rt_runs row (params.v4.answers 'in_session'); the chain takes it in place of
 * '<base>-<step>' (s4/v4-stage.ts resolveStepRunV4), and the API path of that step refuses from then on. An API run that was only
 * estimated (never submitted) stays untouched and blocks nothing; a step with answers from both is refused.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { RETRY_ALLOWANCE_EXHAUSTED, RETRY_ORDER_SEED, RT_MAX_ATTEMPTS, type StudyMode } from '../lib/config';
import { CliError, gitSha, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { customIdFor, EngineError, fetchRawRefs, fetchRun, storeInputsOf, type BuiltRequest, type EngineCtx, type RunRow, type StageDef } from '../lib/engine';
import { allocateRetries, retryAllowanceFor } from '../lib/estimate';
import { canonicalJson, sha256Hex } from '../lib/hash';
import { ensureStagePrompt, type StagePrompt } from '../lib/rt-prompts';
import { createRtServiceClient, rtInsert, rtTablesExist, rtUpdateRun, selectAllKeyset } from '../lib/supabase';
import { chunk } from '../lib/stage-common';
import { modeOf, type CliDeps } from '../lib/stage-cli';
import { keysSha, type StepWork } from './v3-stage';
import {
  IN_SESSION_MARK, V4NoRequests, V4_IN_SESSION_STEPS, apiRunHasAnswers, assertBaseV4, chainOfV4, chainStateV4, inSessionRunIdV4, isInSessionRun, makeV4StepStage, promptOfStep,
  requestsForV4, stepParamsV4, stepRunIdV4, type V4Chain, type V4Step,
} from './v4-stage';

const SCRIPT = 's4/v4-insession.ts';
export const MANIFEST_FORMAT = 'rt-insession-manifest-v1';
export const PACKET_FORMAT = 'rt-insession-packet-v1';
export const DEFAULT_PACKET_SIZE = 15;
/** Where packets and answers live: gitignored (scripts/retelling-study/.gitignore 'out/'). Never commit them. */
export const IN_SESSION_OUT = path.join('scripts', 'retelling-study', 'out', 'insession');
const PROTOCOL_ROW = 'PROTOCOL §13 2026-12-11';

// ---- the request set --------------------------------------------------------------------------------------------------------

export interface InSessionPlan {
  chain: V4Chain;
  step: V4Step;
  runId: string;
  apiRunId: string;
  prompt: StagePrompt;
  work: StepWork[];
  def: StageDef;
  /** the requests exactly as the engine builds them (attempt 1) */
  built: BuiltRequest[];
  fingerprint: string;
}

const userOf = (b: BuiltRequest) => String(b.params.messages[0].content);
const systemOf = (b: BuiltRequest) => { const s = b.params.system; return typeof s === 'string' ? s : (s ?? []).map((x) => x.text).join(''); };
const schemaOf = (b: BuiltRequest) => (b.params.output_config as { format: { schema: unknown } }).format.schema;

/**
 * The step's requests as the engine would build them from the chain's completed runs (refuses when an earlier step is not complete), and the
 * fingerprint of the request set: run, step, prompt, system text, schema, and every key with its user message's hash and max_tokens. `model`
 * only names the run's model on the receipts (import); the requests do not depend on it.
 */
export async function planInSession(ctx: EngineCtx, o: { base: string; step: V4Step; mode: StudyMode; model?: string }): Promise<InSessionPlan> {
  assertBaseV4(o.base);
  if (!V4_IN_SESSION_STEPS.includes(o.step)) throw new CliError(`step ${o.step} cannot be answered in session (only ${V4_IN_SESSION_STEPS.join(', ')}; ${PROTOCOL_ROW})`);
  const chain = await chainOfV4(ctx, o.base, false);
  if (chain.role !== 'primary') throw new CliError(`chain ${o.base} is not a primary chain`);
  if (chain.mode !== o.mode) throw new CliError(`chain ${o.base} is mode ${chain.mode}, not ${o.mode}`);
  if (!chain.steps.includes(o.step)) throw new CliError(`chain ${o.base} has no ${o.step} step`);
  let st: Awaited<ReturnType<typeof chainStateV4>>;
  try { st = await chainStateV4(ctx, chain, o.step); } catch (e) {
    throw new CliError(`the steps before ${o.step} of chain ${o.base} are not complete: ${(e as Error).message}`);
  }
  const work = requestsForV4(o.step, st);
  if (work.length === 0) throw new V4NoRequests(o.step, o.base);
  const runId = inSessionRunIdV4(o.base, o.step);
  const prompt = promptOfStep(o.step);
  const def = makeV4StepStage({ db: ctx.db, runId, step: o.step, arm: 'primary', chain, model: o.model ?? 'in-session', prompt, work });
  const built: BuiltRequest[] = [];
  for await (const b of def.build()) built.push(b);
  const fingerprint = sha256Hex(canonicalJson({
    format: MANIFEST_FORMAT, run: runId, step: o.step, prompt: prompt.sha256, system: sha256Hex(prompt.system), schema: sha256Hex(canonicalJson(prompt.schema)),
    requests: built.map((b) => [b.key, sha256Hex(userOf(b)), b.maxTokens]),
  }));
  return { chain, step: o.step, runId, apiRunId: stepRunIdV4(o.base, o.step), prompt, work, def, built, fingerprint };
}

// ---- manifest and packets ---------------------------------------------------------------------------------------------------

export interface ManifestKey { custom_id: string; key: string; attempt: number }
export interface ManifestPacket { id: string; round: number; file: string; answers: string; keys: Record<string, ManifestKey> }
export interface Manifest {
  format: string;
  run_id: string;
  stands_in_for: string;
  base: string;
  step: V4Step;
  mode: StudyMode;
  chain_sha256: string;
  prompt: { name: string; version: string; sha256: string };
  request_fingerprint: string;
  requests: number;
  packet_size: number;
  created_at: string;
  packets: ManifestPacket[];
}

export const runDirOf = (outRoot: string, runId: string) => path.join(outRoot, runId);
const manifestPath = (dir: string) => path.join(dir, 'manifest.json');

export function readManifest(dir: string): Manifest | null {
  const p = manifestPath(dir);
  if (!existsSync(p)) return null;
  const m = JSON.parse(readFileSync(p, 'utf8')) as Manifest;
  if (m.format !== MANIFEST_FORMAT) throw new CliError(`${p} is not an in-session manifest (${MANIFEST_FORMAT})`);
  return m;
}

/** The newest attempt each key was asked at (over every packet of the manifest). */
const askedOf = (m: Manifest): Map<string, number> => {
  const out = new Map<string, number>();
  for (const p of m.packets) for (const k of Object.values(p.keys)) out.set(k.key, Math.max(out.get(k.key) ?? 0, k.attempt));
  return out;
};

const localKey = (i: number) => `k${String(i + 1).padStart(2, '0')}`;
const packetId = (n: number) => `packet-${String(n).padStart(3, '0')}`;

/** The worker's instructions (WORKER.md): what a subagent is given with one packet. */
export function workerInstructions(step: V4Step): string {
  return `# Worker instructions: answer one work packet (Retelling Study, align-v4 step "${step}", answered in session)

You are given ONE work packet: \`packets/packet-NNN.json\` in this folder. You answer its requests and write one answers file.

## What you may read

Read exactly two files: this file and your packet. Do NOT read any other file: not other packets, not the \`answers/\` folder (no
earlier answers), not \`manifest.json\`, not the repository, not the database, not transcripts, not keys, credentials or environment
files. Do not search the web and do not run commands. The only file you write is your answers file.

## The packet

- \`system\`: the system prompt. Every request of the packet is sent with it.
- \`output_schema\`: the JSON schema every answer must be valid against.
- \`max_tokens\`: the output limit the API request has (keep each answer well within it).
- \`requests\`: a list of \`{ "key": "k01", "user": "..." }\`. \`user\` is the user message of that request.

## How to answer

For each request, on its own:

1. Take \`system\` as your instructions and that request's \`user\` as the only message, as if it were the only request you had ever
   seen. Use nothing from the other requests of the packet, from other packets or earlier answers, or from anything you know or guess
   about the study, the people or the videos.
2. Answer exactly as the system prompt asks. The answer is ONE JSON value, valid against \`output_schema\`: no prose, no code fences,
   no comments, no extra fields.
3. Do not go back and change an answer because of a later request.

## The answers file

Write \`answers/packet-NNN.answers.json\` (the same NNN as your packet), exactly this shape:

\`\`\`
{ "packet": "packet-NNN", "answers": { "k01": { ...the answer... }, "k02": { ...the answer... } } }
\`\`\`

One entry per request key of your packet, and nothing else. Each value is the answer object itself (not a string holding JSON). If
you cannot answer a request, leave its key out (it is asked again); never write a placeholder.

When the file is written, reply with one line only: \`packet-NNN: <number> answers written\`.
`;
}

function writeJson(p: string, v: unknown): void {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
}

/**
 * Writes packets for `items` (key + attempt): one packet holds at most `size` requests, each request only as the model sees it (system,
 * user, schema, max_tokens) under an opaque packet-local key; the custom ids stay in the manifest.
 */
function writePackets(dir: string, plan: InSessionPlan, items: ReadonlyArray<{ key: string; attempt: number }>, size: number, round: number, firstNumber: number): ManifestPacket[] {
  const byKey = new Map(plan.built.map((b) => [b.key, b]));
  const out: ManifestPacket[] = [];
  chunk(items, size).forEach((part, n) => {
    const id = packetId(firstNumber + n);
    const reqs = part.map((x) => byKey.get(x.key)!);
    const head = reqs[0];
    for (const b of reqs) {
      if (systemOf(b) !== systemOf(head) || canonicalJson(schemaOf(b)) !== canonicalJson(schemaOf(head)) || b.maxTokens !== head.maxTokens) throw new Error(`packet ${id}: its requests do not share one system prompt, schema and max_tokens`);
    }
    const keys: Record<string, ManifestKey> = {};
    part.forEach((x, i) => { keys[localKey(i)] = { custom_id: customIdFor(plan.def, x.key, x.attempt), key: x.key, attempt: x.attempt }; });
    const file = `packets/${id}.json`, answers = `answers/${id}.answers.json`;
    writeJson(path.join(dir, file), {
      format: PACKET_FORMAT, packet: id, answers_file: answers, prompt_sha256: plan.prompt.sha256,
      system: systemOf(head), output_schema: schemaOf(head), max_tokens: head.maxTokens,
      requests: part.map((_, i) => ({ key: localKey(i), user: userOf(reqs[i]) })),
    });
    out.push({ id, round, file, answers, keys });
  });
  return out;
}

// ---- the state of an in-session run (read only) --------------------------------------------------------------------------------

type KeyStatus = 'accepted' | 'bad' | 'final_bad' | 'missing' | 'unprocessed';
export interface KeyView { key: string; asked: number; top: number; status: KeyStatus; reason: string | null; rawId: number | null; modelVersion: string | null }
export interface InSessionState {
  run: RunRow | null;
  keys: KeyView[];
  /** decided only when no key is missing or unprocessed (as the engine decides once no batch is running) */
  allocation: { allowed: string[]; exhausted: string[]; allowance: number } | null;
}

interface ReceiptRow { id: number; story_part: string | null; attempt: number; error: string | null; raw_response_id: number | null; model_version: string | null }

export async function readInSessionState(ctx: EngineCtx, plan: InSessionPlan, m: Manifest): Promise<InSessionState> {
  const run = await fetchRun(ctx.db, plan.runId);
  const refs = run ? await fetchRawRefs(ctx.db, plan.runId) : [];
  const receipts = run ? await selectAllKeyset<ReceiptRow & Record<string, unknown>>(ctx.db, 'rt_alignments', 'id, story_part, attempt, error, raw_response_id, model_version', 'id', (q) => q.eq('run_id', plan.runId)) : [];
  const stored = new Map<string, Map<number, number>>();
  for (const r of refs) {
    const key = parseCustomKey(r.custom_id, plan.runId);
    (stored.get(key) ?? stored.set(key, new Map()).get(key)!).set(r.attempt, r.id);
  }
  const rec = new Map<string, ReceiptRow[]>();
  for (const r of receipts) { const k = (r.story_part ?? '').replace(/^v3:/, ''); (rec.get(k) ?? rec.set(k, []).get(k)!).push(r); }
  const asked = askedOf(m);
  const keys: KeyView[] = plan.work.map((w) => {
    const key = w.req.key;
    const a = asked.get(key) ?? 0;
    const atts = stored.get(key) ?? new Map<number, number>();
    const top = atts.size ? Math.max(...atts.keys()) : 0;
    const base = { key, asked: a, top, rawId: top ? atts.get(top)! : null, modelVersion: null as string | null };
    if (top < a || top === 0) return { ...base, status: 'missing' as const, reason: null };
    const cur = (rec.get(key) ?? []).filter((r) => r.attempt === top);
    if (!cur.length) return { ...base, status: 'unprocessed' as const, reason: null };
    const marker = cur.find((r) => r.error === RETRY_ALLOWANCE_EXHAUSTED);
    const r = cur.find((x) => x !== marker) ?? cur[0];
    const mv = { ...base, modelVersion: r.model_version };
    if (!marker && r.error === 'v3_ok') return { ...mv, status: 'accepted' as const, reason: null };
    const reason = (r.error ?? 'v3_unknown').replace(/^v3_bad:/, '');
    if (marker) return { ...mv, status: 'final_bad' as const, reason: `${reason} (${RETRY_ALLOWANCE_EXHAUSTED})` };
    if (!(r.error ?? '').startsWith('v3_bad:') || top >= RT_MAX_ATTEMPTS) return { ...mv, status: 'final_bad' as const, reason: top >= RT_MAX_ATTEMPTS ? `${reason} (attempt ${top} of ${RT_MAX_ATTEMPTS})` : reason };
    return { ...mv, status: 'bad' as const, reason };
  });
  let allocation: InSessionState['allocation'] = null;
  if (!keys.some((k) => k.status === 'missing' || k.status === 'unprocessed')) {
    // the engine's rule (lib/engine.ts planRetries): a request already on its retries keeps going; a first failure gets a retry while the
    // run's allowance has room, in the order of the recorded seed; the rest are not retried (RETRY_ALLOWANCE_EXHAUSTED)
    const allowance = Number(run?.estimate?.retry_allowance_requests ?? retryAllowanceFor(plan.work.length));
    const retried = keys.filter((k) => k.top > 1).length;
    const a = allocateRetries(keys.filter((k) => k.status === 'bad').map((k) => ({ key: k.key, maxAttempt: k.top > 1 ? 2 : 1 })), retried, allowance, String(run?.params?.retry_order_seed ?? RETRY_ORDER_SEED));
    allocation = { ...a, allowance };
  }
  return { run, keys, allocation };
}

function parseCustomKey(customId: string, runId: string): string {
  const m = /^(.+)_([A-Za-z0-9-]+)_(\d+)$/.exec(customId.slice(runId.length + 1));
  if (!customId.startsWith(`${runId}_`) || !m) throw new Error(`custom_id ${customId} is not one of ${runId}`);
  return m[1];
}

export function stateLines(plan: InSessionPlan, s: InSessionState, m: Manifest | null): string[] {
  const by = (st: KeyStatus) => s.keys.filter((k) => k.status === st);
  const reasons = (ks: KeyView[]) => { const c = new Map<string, number>(); for (const k of ks) c.set(k.reason ?? '?', (c.get(k.reason ?? '?') ?? 0) + 1); return [...c].map(([r, n]) => `${r} ${n}`).join(', '); };
  const L = [`${plan.runId} (${plan.step}, in session; stands in for ${plan.apiRunId}): ${s.keys.length} keys; accepted ${by('accepted').length}, bad ${by('bad').length}, final bad ${by('final_bad').length}, missing ${by('missing').length}${by('unprocessed').length ? `, stored but not parsed yet ${by('unprocessed').length}` : ''}; run ${s.run ? `status ${s.run.status}, model ${s.run.model}` : 'not recorded yet'}`];
  if (by('bad').length) L.push(`  bad answers (parsed by the stage's own check): ${reasons(by('bad'))}; keys ${by('bad').map((k) => `${k.key}@${k.top}`).slice(0, 30).join(', ')}${by('bad').length > 30 ? ', ...' : ''}`);
  if (by('final_bad').length) L.push(`  final bad answers (not asked again; the chain uses them as the engine does): ${reasons(by('final_bad'))}; keys ${by('final_bad').map((k) => k.key).slice(0, 30).join(', ')}`);
  if (by('missing').length) L.push(`  missing: ${by('missing').map((k) => `${k.key}@${k.asked}`).slice(0, 30).join(', ')}${by('missing').length > 30 ? ', ...' : ''}`);
  if (s.allocation && (s.allocation.allowed.length || s.allocation.exhausted.length)) L.push(`  retry allowance ${s.allocation.allowance}: to re-ask ${s.allocation.allowed.length}, beyond the allowance ${s.allocation.exhausted.length}`);
  if (m) {
    const pending = m.packets.filter((p) => Object.values(p.keys).some((k) => s.keys.find((x) => x.key === k.key && x.status === 'missing' && x.asked === k.attempt)));
    if (pending.length) L.push(`  packets with keys still missing: ${pending.map((p) => p.id).slice(0, 40).join(', ')}${pending.length > 40 ? ', ...' : ''}`);
  }
  return L;
}

// ---- export -----------------------------------------------------------------------------------------------------------------

/** Refuses when the step's API run already has answers (a batch or a raw response): one run answers a step. */
async function assertNoApiAnswers(ctx: EngineCtx, plan: Pick<InSessionPlan, 'apiRunId' | 'step' | 'chain'>): Promise<void> {
  const api = await fetchRun(ctx.db, plan.apiRunId);
  if (api && await apiRunHasAnswers(ctx, api)) throw new EngineError(`step ${plan.step} of chain ${plan.chain.base} already has Batch API answers (${plan.apiRunId}); refusing to answer it in session too`);
}

async function assertInSessionRun(ctx: EngineCtx, plan: InSessionPlan, o: { fingerprint: string; model?: string }): Promise<RunRow | null> {
  const run = await fetchRun(ctx.db, plan.runId);
  if (!run) return null;
  if (!isInSessionRun(run)) throw new EngineError(`run ${run.id} exists but is not marked as answered in session; refusing`);
  if (run.params.v4?.keys_sha256 !== keysSha(plan.work)) throw new EngineError(`run ${run.id}: the runs before it no longer give the recorded requests; refusing`);
  if (run.params.v4?.in_session?.request_fingerprint !== o.fingerprint) throw new EngineError(`run ${run.id} was recorded with another request set (fingerprint); refusing`);
  if (o.model !== undefined && run.model !== o.model) throw new CliError(`run ${run.id} is answered by "${run.model}", not "${o.model}": one model answers a run`);
  return run;
}

export async function exportInSession(ctx: EngineCtx, o: { base: string; step: V4Step; mode: StudyMode; outRoot: string; packetSize?: number; reask?: boolean }): Promise<string[]> {
  const size = o.packetSize ?? DEFAULT_PACKET_SIZE;
  if (!Number.isInteger(size) || size < 1 || size > 100) throw new CliError('--packet-size must be a whole number from 1 to 100');
  const plan = await planInSession(ctx, o);
  await assertNoApiAnswers(ctx, plan);
  const dir = runDirOf(o.outRoot, plan.runId);
  const m = readManifest(dir);
  const L: string[] = [];
  if (!o.reask) {
    if (m) {
      if (m.request_fingerprint !== plan.fingerprint) throw new CliError(`${manifestPath(dir)} was exported for another request set (fingerprint ${m.request_fingerprint.slice(0, 12)}, now ${plan.fingerprint.slice(0, 12)}); refusing to overwrite it`);
      return [`${plan.runId}: already exported (${m.packets.length} packets, ${m.requests} requests, fingerprint ${m.request_fingerprint.slice(0, 12)}); nothing written. Re-ask bad or missing keys with --export --reask`];
    }
    await assertInSessionRun(ctx, plan, { fingerprint: plan.fingerprint });
    const packets = writePackets(dir, plan, plan.work.map((w) => ({ key: w.req.key, attempt: 1 })), size, 1, 1);
    mkdirSync(path.join(dir, 'answers'), { recursive: true });
    writeFileSync(path.join(dir, 'WORKER.md'), workerInstructions(plan.step));
    const manifest: Manifest = {
      format: MANIFEST_FORMAT, run_id: plan.runId, stands_in_for: plan.apiRunId, base: o.base, step: plan.step, mode: o.mode, chain_sha256: sha256Hex(canonicalJson(plan.chain)),
      prompt: { name: plan.prompt.name, version: plan.prompt.version, sha256: plan.prompt.sha256 }, request_fingerprint: plan.fingerprint, requests: plan.work.length, packet_size: size,
      created_at: ctx.now().toISOString(), packets,
    };
    writeJson(manifestPath(dir), manifest);
    L.push(`${plan.runId}: exported ${plan.work.length} requests in ${packets.length} packets of at most ${size} to ${dir} (fingerprint ${plan.fingerprint.slice(0, 12)}); no database write, no API call`);
    L.push(`  give each subagent ${path.join(dir, 'WORKER.md')} and one packet; answers go to ${path.join(dir, 'answers')}/packet-NNN.answers.json`);
    return L;
  }
  if (!m) throw new CliError(`no manifest at ${manifestPath(dir)}: run --export first`);
  if (m.request_fingerprint !== plan.fingerprint) throw new CliError(`the request set no longer matches ${manifestPath(dir)} (fingerprint ${m.request_fingerprint.slice(0, 12)}, now ${plan.fingerprint.slice(0, 12)}); refusing`);
  await assertInSessionRun(ctx, plan, { fingerprint: plan.fingerprint });
  const s = await readInSessionState(ctx, plan, m);
  if (s.run?.status === 'completed') return [`${plan.runId}: completed; nothing to re-ask`];
  if (s.keys.some((k) => k.status === 'unprocessed')) throw new CliError('some stored answers are not parsed yet: run --import first');
  const items: Array<{ key: string; attempt: number }> = s.keys.filter((k) => k.status === 'missing').map((k) => ({ key: k.key, attempt: Math.max(1, k.asked) }));
  if (s.allocation) for (const k of s.keys) if (k.status === 'bad' && s.allocation.allowed.includes(k.key)) items.push({ key: k.key, attempt: k.top + 1 });
  if (!items.length) {
    const bad = s.keys.filter((k) => k.status === 'bad').length;
    return [`${plan.runId}: nothing to re-ask${bad ? ` (${bad} bad answer(s) beyond the retry allowance: run --import to mark them, as the engine does)` : ''}`];
  }
  const round = Math.max(...m.packets.map((p) => p.round)) + 1;
  const first = m.packets.length + 1;
  const packets = writePackets(dir, plan, items, o.packetSize ?? m.packet_size, round, first);
  writeFileSync(path.join(dir, 'WORKER.md'), workerInstructions(plan.step));
  writeJson(manifestPath(dir), { ...m, packets: [...m.packets, ...packets] });
  const missing = items.filter((x) => s.keys.find((k) => k.key === x.key)!.status === 'missing').length;
  L.push(`${plan.runId}: re-ask round ${round}: ${items.length} requests (${missing} missing, ${items.length - missing} bad, asked again at the next attempt) in ${packets.length} packets (${packets[0].id} to ${packets[packets.length - 1].id}); no database write`);
  if (!s.allocation && s.keys.some((k) => k.status === 'bad')) L.push(`  ${s.keys.filter((k) => k.status === 'bad').length} bad answer(s) wait: they are asked again once every key has an answer (the retry allowance is decided on the whole set, as the engine does)`);
  return L;
}

// ---- import -----------------------------------------------------------------------------------------------------------------

interface Candidate { packet: string; local: string; ck: ManifestKey; text: string }

/** The answers of every packet that has an answers file (problems are reported per packet, never fatal). */
function readAnswers(dir: string, m: Manifest): { cands: Candidate[]; notes: string[]; withFile: number } {
  const cands: Candidate[] = [];
  const notes: string[] = [];
  let withFile = 0;
  const files = existsSync(path.join(dir, 'answers')) ? new Set(readdirSync(path.join(dir, 'answers'))) : new Set<string>();
  for (const p of m.packets) {
    if (!files.has(path.basename(p.answers))) continue;
    withFile++;
    let doc: { packet?: unknown; answers?: unknown };
    try { doc = JSON.parse(readFileSync(path.join(dir, p.answers), 'utf8')); } catch (e) { notes.push(`${p.id}: the answers file is not valid JSON (${(e as Error).message.slice(0, 80)}); its keys stay missing`); continue; }
    if (doc.packet !== undefined && doc.packet !== p.id) { notes.push(`${p.id}: the answers file names packet "${String(doc.packet)}"; ignored`); continue; }
    const answers = doc.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) { notes.push(`${p.id}: the answers file has no "answers" object; its keys stay missing`); continue; }
    const extra = Object.keys(answers).filter((k) => !(k in p.keys));
    if (extra.length) notes.push(`${p.id}: keys not in the packet ignored: ${extra.join(', ')}`);
    for (const [local, ck] of Object.entries(p.keys)) {
      if (!(local in answers)) continue;
      const v = (answers as Record<string, unknown>)[local];
      cands.push({ packet: p.id, local, ck, text: typeof v === 'string' ? v : JSON.stringify(v) });
    }
  }
  return { cands, notes, withFile };
}

export interface ImportResult { lines: string[]; written: { raw: number; receipts: number; markers: number }; state: InSessionState | null; completed: boolean }

/**
 * Imports the answers files of a run's packets. Every refusal (manifest, fingerprint, chain, API answers, model) comes before the first
 * write. New answers are stored as rt_raw_responses rows in the shape the engine stores an API message (content text = the answer JSON;
 * result_type 'succeeded'; batch_id null; usage null; model and model_version = `answeredBy`), then parsed by the stage's own store()
 * (the same check as API answers: one receipt each, 'v3_ok' or 'v3_bad:<reason>'). An answer already stored is skipped (idempotent).
 */
export async function importInSession(ctx: EngineCtx, o: { base: string; step: V4Step; mode: StudyMode; outRoot: string; answeredBy: string; dryRun?: boolean; script?: string; gitSha?: string | null }): Promise<ImportResult> {
  const answeredBy = o.answeredBy.trim();
  if (!answeredBy || answeredBy.length > 100) throw new CliError('--answered-by must name the model and the tool (1 to 100 characters), e.g. "<model id> (claude-code)"');
  const plan = await planInSession(ctx, { ...o, model: answeredBy });
  const dir = runDirOf(o.outRoot, plan.runId);
  const m = readManifest(dir);
  if (!m) throw new CliError(`no manifest at ${manifestPath(dir)}: run --export first`);
  if (m.run_id !== plan.runId || m.step !== plan.step || m.base !== o.base) throw new CliError(`${manifestPath(dir)} is the manifest of ${m.run_id}, not ${plan.runId}`);
  if (m.request_fingerprint !== plan.fingerprint) throw new CliError(`the request set no longer matches ${manifestPath(dir)} (fingerprint ${m.request_fingerprint.slice(0, 12)}, now ${plan.fingerprint.slice(0, 12)}): the runs before ${plan.step} changed; refusing`);
  await assertNoApiAnswers(ctx, plan);
  const existing = await assertInSessionRun(ctx, plan, { fingerprint: plan.fingerprint, model: answeredBy });
  const L: string[] = [];
  if (existing?.status === 'completed') return { lines: [`${plan.runId}: already completed; nothing written`], written: { raw: 0, receipts: 0, markers: 0 }, state: null, completed: true };

  const { cands, notes, withFile } = readAnswers(dir, m);
  L.push(...notes);
  const refs = existing ? await fetchRawRefs(ctx.db, plan.runId) : [];
  const storedIds = new Map(refs.map((r) => [r.custom_id, r.id]));
  const storedAttempts = new Map<string, Set<number>>();
  for (const r of refs) { const k = parseCustomKey(r.custom_id, plan.runId); (storedAttempts.get(k) ?? storedAttempts.set(k, new Set()).get(k)!).add(r.attempt); }
  const storedText = new Map<number, string>();
  const again = cands.filter((c) => storedIds.has(c.ck.custom_id)).map((c) => storedIds.get(c.ck.custom_id)!);
  for (const page of chunk([...new Set(again)], 20)) {
    const { data, error } = await ctx.db.from('rt_raw_responses').select('id, response').in('id', page);
    if (error) throw new Error(`read rt_raw_responses failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{ id: number; response: { content?: Array<{ type: string; text?: string }> } }>) storedText.set(r.id, r.response?.content?.find((b) => b.type === 'text')?.text ?? '');
  }
  const workOf = new Map(plan.work.map((w) => [w.req.key, w]));
  const fresh: Candidate[] = [];
  const seen = new Set<string>();
  let already = 0, differs = 0, dup = 0, early = 0;
  const checks = { ok: 0, bad: new Map<string, number>() };
  for (const c of cands) {
    const id = storedIds.get(c.ck.custom_id);
    if (id !== undefined) { if (storedText.get(id) === c.text) already++; else { differs++; L.push(`  ${c.packet} ${c.local}: differs from the answer already stored for ${c.ck.key} attempt ${c.ck.attempt}; the stored one stands (append-only)`); } continue; }
    if (seen.has(c.ck.custom_id)) { dup++; continue; }
    if (c.ck.attempt > 1 && !storedAttempts.get(c.ck.key)?.has(c.ck.attempt - 1) && !fresh.some((f) => f.ck.key === c.ck.key && f.ck.attempt === c.ck.attempt - 1)) { early++; continue; }
    seen.add(c.ck.custom_id);
    fresh.push(c);
    const r = workOf.get(c.ck.key)!.req.check(c.text);
    if (r.ok) checks.ok++; else checks.bad.set(r.error, (checks.bad.get(r.error) ?? 0) + 1);
  }
  const badTxt = [...checks.bad].map(([e, n]) => `${e} ${n}`).join(', ');
  L.unshift(`${plan.runId}: answers files ${withFile} of ${m.packets.length} packets; ${cands.length} answers read: new ${fresh.length} (pass the check ${checks.ok}, bad ${fresh.length - checks.ok}${badTxt ? `: ${badTxt}` : ''}), already stored ${already}, differing from the stored answer ${differs}, duplicates ${dup}${early ? `, before their earlier attempt ${early}` : ''}`);
  if (o.dryRun) {
    L.push('DRY RUN: nothing was written to the database.');
    return { lines: L, written: { raw: 0, receipts: 0, markers: 0 }, state: null, completed: false };
  }
  if (!existing && fresh.length === 0) {
    L.push(`  no answer to store yet; nothing written (the run ${plan.runId} is recorded with its first answer)`);
    return { lines: L, written: { raw: 0, receipts: 0, markers: 0 }, state: null, completed: false };
  }

  // ---- writes: the run row, the raw responses, their receipts (the stage's own store), then the engine's retry decisions -----------
  if (!existing) {
    const params = stepParamsV4(plan.chain, plan.step, 'primary', plan.prompt, plan.work) as Record<string, any>;
    params.v4 = {
      ...params.v4, answers: IN_SESSION_MARK,
      in_session: {
        answered_by: answeredBy, stands_in_for: plan.apiRunId, request_fingerprint: plan.fingerprint, packet_size: m.packet_size, decision: PROTOCOL_ROW,
        note: 'answered by Claude Code subagents from the exported requests (the same system prompt, user message and output schema as the Batch API request); sampling, effort, context and max_tokens are not controlled as in an API request',
      },
    };
    await rtInsert(ctx.db, 'rt_runs', {
      id: plan.runId, stage: 'S4', scope: plan.chain.mode === 'pilot' ? 'pilot' : plan.chain.mode === 'full' ? 'full' : null, snapshot_run_id: plan.chain.snapshot_run_id, status: 'estimated',
      model: answeredBy, effort: null, params,
      estimate: { in_session: true, request_fingerprint: plan.fingerprint, requests: plan.work.length, expected_usd: 0, total_worst_usd: 0, api_calls: 0, retry_allowance_requests: retryAllowanceFor(plan.work.length), max_attempts: RT_MAX_ATTEMPTS, token_method: 'none: answered in session, no API call' },
      estimated_cost_usd: 0, budget_usd: 0, script: o.script ?? SCRIPT, git_sha: o.gitSha ?? null,
    }, { validateRefs: false });
  }
  await ensureStagePrompt(ctx.db, plan.prompt);
  const run = (await fetchRun(ctx.db, plan.runId))!;
  if (run.status === 'estimated') await rtUpdateRun(ctx.db, plan.runId, { status: 'collecting' }, { ifStatus: 'estimated' });
  const rows = fresh.map((c) => ({
    run_id: plan.runId, custom_id: c.ck.custom_id, attempt: c.ck.attempt, batch_id: null, model: answeredBy, model_version: answeredBy, result_type: 'succeeded',
    request: { stage: 'S4', ...plan.def.requestMeta(c.ck.key, c.ck.attempt), in_session: true, packet: c.packet, batch_id: null, requested_model: answeredBy, effort: null, prompt_sha256: plan.prompt.sha256 },
    response: { id: null, type: 'message', role: 'assistant', model: answeredBy, content: [{ type: 'text', text: c.text }], stop_reason: 'end_turn', stop_sequence: null, usage: null },
    input_tokens: null, output_tokens: null,
  }));
  await rtInsert(ctx.db, 'rt_raw_responses', rows, { validateRefs: false, chunkSize: 25 });
  // parse and store a receipt for every raw response that has none yet (the engine's processResults)
  let receipts = 0;
  for (const input of await storeInputsOf(ctx.db, plan.runId, await plan.def.rowCountsByRaw())) receipts += await plan.def.store(input);
  let s = await readInSessionState(ctx, plan, m);
  let markers = 0;
  if (s.allocation?.exhausted.length) {
    for (const key of s.allocation.exhausted) {
      const k = s.keys.find((x) => x.key === key)!;
      await plan.def.markNotRetried!({ key, attempt: k.top, rawId: k.rawId!, modelVersion: k.modelVersion, reason: RETRY_ALLOWANCE_EXHAUSTED });
      markers++;
    }
    L.push(`  ${markers} bad answer(s) beyond the retry allowance of ${s.allocation.allowance} are not asked again (${RETRY_ALLOWANCE_EXHAUSTED}), as the engine does`);
    s = await readInSessionState(ctx, plan, m);
  }
  const unresolved = s.keys.filter((k) => k.status !== 'accepted' && k.status !== 'final_bad').length;
  const usage = { in_session: true, answered_by: answeredBy, api_calls: 0, cost_usd: 0, responses: refs.length + rows.length, unresolved_requests: unresolved };
  if (unresolved === 0) {
    await rtUpdateRun(ctx.db, plan.runId, { status: 'completed', finished_at: ctx.now().toISOString(), actual_cost_usd: 0, actual_usage: usage, model_version: answeredBy });
    s = { ...s, run: await fetchRun(ctx.db, plan.runId) };
  } else await rtUpdateRun(ctx.db, plan.runId, { actual_cost_usd: 0, actual_usage: usage });
  L.push(`  wrote ${rows.length} raw responses and ${receipts} receipts; cost $0 (no API call)`);
  L.push(...stateLines(plan, s, m).map((l) => `  ${l}`));
  return { lines: L, written: { raw: rows.length, receipts, markers }, state: s, completed: unresolved === 0 };
}

export async function statusInSession(ctx: EngineCtx, o: { base: string; step: V4Step; mode: StudyMode; outRoot: string }): Promise<{ lines: string[]; state: InSessionState }> {
  const plan = await planInSession(ctx, o);
  const dir = runDirOf(o.outRoot, plan.runId);
  const m = readManifest(dir);
  if (!m) throw new CliError(`no manifest at ${manifestPath(dir)}: run --export first`);
  const L: string[] = [];
  if (m.request_fingerprint !== plan.fingerprint) L.push(`WARNING: the request set no longer matches the manifest (fingerprint ${m.request_fingerprint.slice(0, 12)}, now ${plan.fingerprint.slice(0, 12)}): import would refuse`);
  await assertNoApiAnswers(ctx, plan);
  const s = await readInSessionState(ctx, plan, m);
  const files = existsSync(path.join(dir, 'answers')) ? new Set(readdirSync(path.join(dir, 'answers'))) : new Set<string>();
  const noFile = m.packets.filter((p) => !files.has(path.basename(p.answers)));
  L.push(...stateLines(plan, s, m));
  L.push(`  packets ${m.packets.length} (rounds ${Math.max(...m.packets.map((p) => p.round))}); without an answers file ${noFile.length}${noFile.length ? `: ${noFile.map((p) => p.id).slice(0, 40).join(', ')}${noFile.length > 40 ? ', ...' : ''}` : ''}`);
  return { lines: L, state: s };
}

// ---- command line -----------------------------------------------------------------------------------------------------------

export const OPTIONS: Record<string, OptDef> = {
  pilot: { type: 'boolean', help: 'the pilot cohort' },
  full: { type: 'boolean', help: 'the whole S1 cohort' },
  'long-run': { type: 'boolean', help: 'exploratory long-run set' },
  step: { type: 'string', help: `one of ${V4_IN_SESSION_STEPS.join(', ')}` },
  'run-id': { type: 'string', help: 'the chain BASE (as align-v4.ts --run-id); the in-session run is <base>-<step>i' },
  export: { type: 'boolean', help: 'write the work packets, WORKER.md and manifest.json (reads the database, writes nothing to it)' },
  reask: { type: 'boolean', help: 'with --export: a new round with just the missing and the bad keys the retry rules ask again' },
  'packet-size': { type: 'string', help: `requests per packet (default ${DEFAULT_PACKET_SIZE})` },
  import: { type: 'boolean', help: 'store the answers files as raw responses and receipts of <base>-<step>i (cost $0); idempotent' },
  'answered-by': { type: 'string', help: 'with --import: the model and tool that answered, "<model id> (claude-code)", the model id as the session reports it (recorded as the run\'s model)' },
  'dry-run': { type: 'boolean', help: 'with --import: check and report, write nothing' },
  status: { type: 'boolean', help: 'read only: accepted / bad / missing keys' },
};

export async function main(argv: string[], deps: CliDeps & { outRoot?: string } = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  if (parsed.help) { log(helpText(SCRIPT, 'S4 align-v4 steps answered in session (Claude Code subagents; PROTOCOL §13 2026-12-11): export, import, status. No API call.', OPTIONS)); return; }
  const v = parsed.values;
  const actions = (['export', 'import', 'status'] as const).filter((a) => v[a] === true);
  if (actions.length !== 1) throw new CliError('give exactly one of --export, --import, --status');
  const action = actions[0];
  const mode = modeOf(v);
  const step = str(v.step) as V4Step | undefined;
  if (!step || !V4_IN_SESSION_STEPS.includes(step)) throw new CliError(`--step must be one of ${V4_IN_SESSION_STEPS.join(', ')}`);
  const base = str(v['run-id']);
  if (!base) throw new CliError('--run-id <base> is required');
  if (v.reask === true && action !== 'export') throw new CliError('--reask goes with --export');
  if (v['dry-run'] === true && action !== 'import') throw new CliError('--dry-run goes with --import');
  const answeredBy = str(v['answered-by']);
  if (action === 'import' && answeredBy === undefined) throw new CliError('--import needs --answered-by "<model> (<tool>)", e.g. "<model id> (claude-code)"');
  if (action !== 'import' && answeredBy !== undefined) throw new CliError('--answered-by goes with --import');
  const ps = str(v['packet-size']);
  if (ps !== undefined && action !== 'export') throw new CliError('--packet-size goes with --export');
  const db = deps.db ?? createRtServiceClient(deps.env);
  const ctx: EngineCtx = {
    db, makeClient: () => { throw new CliError('in-session answers make no API call'); }, log, now: deps.now ?? (() => new Date()), sleep: async () => undefined, pollMs: 0,
  };
  if (!(await rtTablesExist(db))) throw new CliError('rt_* tables do not exist yet (migration not applied)');
  const outRoot = deps.outRoot ?? path.join(deps.repoRoot ?? path.resolve(__dirname, '..', '..', '..'), IN_SESSION_OUT);
  const head = `${SCRIPT} --${mode === 'long_run' ? 'long-run' : mode} --step ${step} --run-id ${base}`;
  try {
    if (action === 'export') {
      for (const l of await exportInSession(ctx, { base, step, mode, outRoot, packetSize: ps === undefined ? undefined : Number(ps), reask: v.reask === true })) log(l);
      log(`next: answer the packets, then ${head} --import --answered-by "<model> (<tool>)"`);
      return;
    }
    if (action === 'status') { for (const l of (await statusInSession(ctx, { base, step, mode, outRoot })).lines) log(l); return; }
    const r = await importInSession(ctx, { base, step, mode, outRoot, answeredBy: answeredBy!, dryRun: v['dry-run'] === true, script: SCRIPT, gitSha: gitSha() });
    for (const l of r.lines) log(l);
    if (v['dry-run'] === true) return;
    if (r.completed) log(step === 'code' ? `next: ${head.replace('--step code', '--step contra')} --export   (or the API: s4/align-v4.ts --${mode === 'long_run' ? 'long-run' : mode} --step contra --run-id ${base} --estimate --budget-usd <cap>)` : `next: s4/align-v4.ts --${mode === 'long_run' ? 'long-run' : mode} --step compose --run-id ${base} --estimate`);
    else log(`not complete: answer the missing packets and import again, or ${head} --export --reask`);
  } catch (e) {
    if (e instanceof V4NoRequests) { log(`  ${e.message}. Nothing to answer in session.`); return; }
    throw e;
  }
}

if (isDirectRun('s4/v4-insession') || isDirectRun('s4\\v4-insession')) runCli(main);
