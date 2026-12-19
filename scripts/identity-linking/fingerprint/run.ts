/**
 * G4 fingerprint pilot runner (PLAN.md §5.1, §10). Haiku through the Message Batches API, two arms (effort low and
 * medium) over the 150-video pilot sample (out/g4/pilot_sample.json, from sample.py).
 *
 *   R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/identity-linking/fingerprint/run.ts"
 *   IL_MODEL_FINGERPRINT=claude-haiku-5-5 $R estimate                 # free: count_tokens only; no database writes
 *   IL_MODEL_FINGERPRINT=claude-haiku-5-5 $R submit --yes --cap 6     # PAID: writes il_prompts, il_runs; creates 2 batches
 *   IL_MODEL_FINGERPRINT=claude-haiku-5-5 $R collect                  # polls; writes il_raw_responses, il_readings, il_quotes;
 *                                                                      # retry batches only within the approved cap
 *
 * Database: reads nde_vids (select only); writes only il_ tables through a guarded client (lib/il-db.ts), and the
 * database itself refuses UPDATE/DELETE on them except il_runs bookkeeping. Transcript text goes DB -> API only; it is
 * never printed or written to out/. Prints aggregate counts only.
 */
import fs from 'fs';
import path from 'path';
import type Anthropic from '@anthropic-ai/sdk';
import { buildParams, classifyResult, makeCustomId, makePendingMarker, MAX_ATTEMPTS, messageText, parseCustomId, pollBatch, realBatchIds, unresolvedMarkers, type BatchRequest, type ClassifiedResult, type Effort } from '../../book-tally/lib/batch';
import { assertRetryBudget, cappedCeiling, costFromUsage, formatUsd, requestCost, splitBudget } from '../../book-tally/lib/cost';
import { createAnthropicClient, readEnv } from '../../book-tally/lib/env';
import { checkAnswer, parseAnswer, pickTranscript, sha256, userMessage, type CheckedAnswer, type VideoInput } from './lib/fingerprint';
import { createIlClient, ilInsert, ilUpdateRunIf, readRun, selectAllBy, type IlDb } from './lib/il-db';
import { prepare, QUOTE_RULE_VERSION } from './lib/quotes';

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out', 'g4');
/** v1 (runs il-fp-pilot-*-v1) was refused by the API: 18 nullable fields, limit 16. v2 lists stated facts instead.
 *  v3 (owner's choice after the v2 pilot): the start quote is the person's first words, introduction included, so
 *  names, identity clues and backstory facts fall inside their span. Schema unchanged from v2.
 *  v4 (after the G4 blind marking of v3): rules on whose words a fact comes from (host's own stories, narrators
 *  reading viewer accounts), on the people met (only in the experience, one entry per being, deceased only when
 *  stated), on other NDEs (told = own fingerprint, mentioned = counted) and on stating only what is said. Schema
 *  unchanged from v2. */
export const PROMPT_VERSION = 'v4';
const PROMPT_FILE = path.join(ROOT, 'prompts', `fingerprint-${PROMPT_VERSION}.md`);
const SCHEMA_FILE = path.join(ROOT, 'prompts', `fingerprint-${PROMPT_VERSION}.schema.json`);
const SAMPLE_FILE = path.join(OUT, 'pilot_sample.json');
const ESTIMATE_FILE = path.join(OUT, 'estimate.json');

export const MAX_TOKENS = 64_000;
/** Cap rule (PLAN.md §10): first-attempt worst case (every output at max_tokens) plus 10% for retries. */
export const RETRY_ALLOWANCE = 0.1;
/** Planning assumptions for the EXPECTED cost only (thinking + JSON); the cap never relies on them. */
export const EXPECTED_OUTPUT: Record<string, number> = { low: 5_000, medium: 9_000 };
export const ARMS: ReadonlyArray<{ effort: Effort; runId: string }> = [
  { effort: 'low', runId: `il-fp-pilot-low-${PROMPT_VERSION}` },
  { effort: 'medium', runId: `il-fp-pilot-med-${PROMPT_VERSION}` },
];
const PASS = 'p';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);
const log = (s: string) => process.stdout.write(s + '\n');

function model(): string {
  const m = readEnv('IL_MODEL_FINGERPRINT');
  if (!m) throw new Error('Set IL_MODEL_FINGERPRINT (the model id is never hard-coded)');
  return m;
}

function loadPrompt() {
  const template = fs.readFileSync(PROMPT_FILE, 'utf8');
  const schemaText = fs.readFileSync(SCHEMA_FILE, 'utf8');
  return { template, schema: JSON.parse(schemaText) as Record<string, unknown>, sha: sha256(template), schemaSha: sha256(schemaText) };
}

function loadSample(): string[] {
  const s = JSON.parse(fs.readFileSync(SAMPLE_FILE, 'utf8')) as { items: Array<{ video_id: string }> };
  const ids = s.items.map((x) => x.video_id);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate video ids in the pilot sample');
  return ids;
}

/** Read-only fetch of the sample's videos (title, channel, description, the first non-empty transcript tier). */
async function loadVideos(db: IlDb, ids: string[]): Promise<Map<string, VideoInput>> {
  const out = new Map<string, VideoInput>();
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = ids.slice(i, i + 10);
    let rows: Record<string, unknown>[] | null = null;
    for (let attempt = 1; attempt <= 5 && rows === null; attempt++) {
      const { data, error } = await db.from('nde_vids')
        .select('videoId, title, channelName, description, subtitles_punctuated, subtitles_cleaned, subtitles')
        .in('videoId', chunk);
      if (!error) rows = (data ?? []) as Record<string, unknown>[];
      else if (attempt === 5) throw new Error(`read nde_vids failed: ${error.message}`);
      else await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
    for (const r of rows ?? []) {
      const t = pickTranscript(r);
      if (!t) continue;
      out.set(String(r.videoId), {
        videoId: String(r.videoId),
        title: String(r.title ?? ''),
        channel: String(r.channelName ?? ''),
        description: String(r.description ?? ''),
        transcript: t.text,
        transcriptSource: t.source,
      });
    }
  }
  const missing = ids.filter((id) => !out.has(id));
  if (missing.length) throw new Error(`${missing.length} sample videos have no transcript or were not found`);
  return out;
}

function params(m: string, effort: Effort, v: VideoInput, p: ReturnType<typeof loadPrompt>, maxTokens = MAX_TOKENS) {
  return buildParams({ model: m, system: p.template, user: userMessage(v), maxTokens, effort, schema: p.schema });
}

// ---- estimate (free) --------------------------------------------------------------------------------------------------

interface EstimateFile {
  model: string;
  prompt_sha256: string;
  schema_sha256: string;
  max_tokens: number;
  videos: Array<{ video_id: string; input_tokens: number; transcript_sha256: string; transcript_source: string }>;
  arms: Array<{ effort: string; run_id: string; requests: number; expected_usd: number; first_attempt_worst_usd: number; worst_with_retries_usd: number; long_context_requests: number }>;
  total: { expected_usd: number; first_attempt_worst_usd: number; worst_with_retries_usd: number };
  created_at: string;
}

async function countAll(client: Anthropic, reqs: Array<{ id: string; p: ReturnType<typeof params> }>): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  let next = 0;
  const worker = async () => {
    while (next < reqs.length) {
      const r = reqs[next++];
      const { model: m, system, messages, output_config } = r.p;
      const res = await client.messages.countTokens({ model: m, system, messages, output_config } as Anthropic.Messages.MessageCountTokensParams);
      out.set(r.id, res.input_tokens);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return out;
}

export function priceArms(m: string, inputs: number[]): EstimateFile['arms'] {
  return ARMS.map((a) => {
    const expected = inputs.reduce((s, t) => s + requestCost(m, { inputTokens: t, outputTokens: EXPECTED_OUTPUT[a.effort] }), 0);
    const worst = inputs.reduce((s, t) => s + requestCost(m, { inputTokens: t, outputTokens: MAX_TOKENS }), 0);
    const long = inputs.filter((t) => t > 100_000).length;
    return { effort: a.effort, run_id: a.runId, requests: inputs.length, expected_usd: expected, first_attempt_worst_usd: worst, worst_with_retries_usd: worst * (1 + RETRY_ALLOWANCE), long_context_requests: long };
  });
}

async function estimate() {
  const m = model();
  const p = loadPrompt();
  const ids = loadSample();
  const db = createIlClient();
  const videos = await loadVideos(db, ids);
  const { client, keyEnvName } = createAnthropicClient();
  log(`model ${m} (from IL_MODEL_FINGERPRINT); key from ${keyEnvName}; ${ids.length} videos; counting tokens (free)...`);
  // input tokens do not depend on effort: one count per video
  const counts = await countAll(client, ids.map((id) => ({ id, p: params(m, 'low', videos.get(id)!, p) })));
  const inputs = ids.map((id) => counts.get(id)!);
  const arms = priceArms(m, inputs);
  const est: EstimateFile = {
    model: m,
    prompt_sha256: p.sha,
    schema_sha256: p.schemaSha,
    max_tokens: MAX_TOKENS,
    videos: ids.map((id) => ({ video_id: id, input_tokens: counts.get(id)!, transcript_sha256: sha256(videos.get(id)!.transcript), transcript_source: videos.get(id)!.transcriptSource })),
    arms,
    total: {
      expected_usd: arms.reduce((s, a) => s + a.expected_usd, 0),
      first_attempt_worst_usd: arms.reduce((s, a) => s + a.first_attempt_worst_usd, 0),
      worst_with_retries_usd: arms.reduce((s, a) => s + a.worst_with_retries_usd, 0),
    },
    created_at: new Date().toISOString(),
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(ESTIMATE_FILE, JSON.stringify(est, null, 1));
  const sorted = [...inputs].sort((a, b) => a - b);
  const q = (f: number) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];
  log(`input tokens per request: total ${inputs.reduce((a, b) => a + b, 0)}, median ${q(0.5)}, p90 ${q(0.9)}, max ${sorted[sorted.length - 1]}`);
  for (const a of arms) {
    log(`arm ${a.effort}: ${a.requests} requests, expected ${formatUsd(a.expected_usd)} (assumes ${EXPECTED_OUTPUT[a.effort]} output tokens each), ` +
      `first-attempt worst ${formatUsd(a.first_attempt_worst_usd)} (every output at ${MAX_TOKENS}), with 10% retries ${formatUsd(a.worst_with_retries_usd)}; long-context requests ${a.long_context_requests}`);
  }
  log(`TOTAL expected ${formatUsd(est.total.expected_usd)}; worst case with retries ${formatUsd(est.total.worst_with_retries_usd)} -> suggested cap ${formatUsd(Math.ceil(est.total.worst_with_retries_usd * 10) / 10)}`);
  log(`wrote ${path.relative(process.cwd(), ESTIMATE_FILE)} (token counts and hashes only)`);
}

// ---- submit (paid) ----------------------------------------------------------------------------------------------------

function loadEstimate(m: string, p: ReturnType<typeof loadPrompt>): EstimateFile {
  if (!fs.existsSync(ESTIMATE_FILE)) throw new Error('run estimate first');
  const est = JSON.parse(fs.readFileSync(ESTIMATE_FILE, 'utf8')) as EstimateFile;
  if (est.model !== m) throw new Error(`estimate was for model ${est.model}, not ${m}`);
  if (est.prompt_sha256 !== p.sha || est.schema_sha256 !== p.schemaSha) throw new Error('prompt or schema changed since the estimate: run estimate again');
  return est;
}

function checkTranscripts(est: EstimateFile, videos: Map<string, VideoInput>) {
  const changed = est.videos.filter((v) => sha256(videos.get(v.video_id)!.transcript) !== v.transcript_sha256);
  if (changed.length) throw new Error(`${changed.length} transcripts changed since the estimate: run estimate again`);
}

function gitSha(): string | null {
  try {
    return require('child_process').execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim();
  } catch {
    return null;
  }
}

async function ensurePrompt(db: IlDb, p: ReturnType<typeof loadPrompt>) {
  const { data, error } = await db.from('il_prompts').select('sha256, name, version').eq('name', 'fingerprint').eq('version', PROMPT_VERSION);
  if (error) throw new Error(`read il_prompts failed: ${error.message}`);
  const row = (data ?? [])[0] as { sha256: string } | undefined;
  if (row && row.sha256 !== p.sha) throw new Error(`il_prompts already holds a different fingerprint ${PROMPT_VERSION}: bump the prompt version`);
  if (!row) await ilInsert(db, 'il_prompts', { sha256: p.sha, name: 'fingerprint', version: PROMPT_VERSION, template: p.template, output_schema: p.schema });
}

/** Guarded paid submission on il_runs: compare-and-set + durable marker before create; create never auto-retried. */
async function submitGuardedIl(db: IlDb, client: Anthropic, runId: string, expected: string, requests: BatchRequest[]): Promise<string> {
  const run = await readRun(db, runId);
  if (!run) throw new Error(`il_runs ${runId} not found`);
  if (run.status !== expected) throw new Error(`${runId} is "${run.status}", expected "${expected}" (concurrent or already submitted)`);
  if (unresolvedMarkers(run.batch_ids).length) throw new Error(`${runId} has an unresolved pending submission: check the Console batches list before anything else`);
  const marker = makePendingMarker(requests.map((r) => r.custom_id));
  if ((await ilUpdateRunIf(db, runId, expected, { status: 'submitting', batch_ids: [...run.batch_ids, marker] })) !== 1) {
    throw new Error(`${runId} changed status under us; nothing sent`);
  }
  let batchId: string;
  try {
    batchId = (await client.messages.batches.create({ requests }, { maxRetries: 0 })).id;
  } catch (e) {
    throw new Error(`batches.create failed or its response was lost; ${runId} stays "submitting" with ${marker}. ` +
      `Check the Console for a batch created now before ANY resubmission. Cause: ${(e as Error).message}`);
  }
  for (let i = 0, delay = 1000; ; i++, delay *= 2) {
    try {
      const n = await ilUpdateRunIf(db, runId, 'submitting', { status: 'submitted', batch_ids: [...run.batch_ids, marker, batchId] });
      if (n === 1) return batchId;
    } catch { /* retried below */ }
    if (i >= 6) throw new Error(`BATCH CREATED BUT NOT RECORDED: ${batchId} (run ${runId}). It is running and billing; record it by hand.`);
    await new Promise((r) => setTimeout(r, delay));
  }
}

async function submit() {
  if (!flag('--yes')) throw new Error('submit spends money: pass --yes and --cap <usd> after the owner approved the estimate');
  const cap = Number(arg('--cap'));
  if (!Number.isFinite(cap) || cap <= 0) throw new Error('pass --cap <usd>');
  const m = model();
  const p = loadPrompt();
  const est = loadEstimate(m, p);
  const ids = est.videos.map((v) => v.video_id);
  const shares = splitBudget(cap, est.arms.map((a) => a.first_attempt_worst_usd));
  est.arms.forEach((a, i) => cappedCeiling({ uncappedUsd: a.worst_with_retries_usd, firstAttemptWorstUsd: a.first_attempt_worst_usd, budgetUsd: shares[i], label: a.run_id }));
  const db = createIlClient();
  const videos = await loadVideos(db, ids);
  checkTranscripts(est, videos);
  const { client } = createAnthropicClient();
  await ensurePrompt(db, p);
  for (const [i, arm] of ARMS.entries()) {
    const a = est.arms[i];
    if (await readRun(db, arm.runId)) throw new Error(`il_runs ${arm.runId} already exists: use collect, or a new run id`);
    await ilInsert(db, 'il_runs', {
      id: arm.runId, step: 'fingerprint', pass: 'pilot', model: m, effort: arm.effort, status: 'estimated',
      params: { sample: 'out/g4/pilot_sample.json', seed: 'il-fp-pilot-v1', videos: ids, max_tokens: MAX_TOKENS, max_attempts: MAX_ATTEMPTS, prompt_sha256: p.sha, quote_rule: QUOTE_RULE_VERSION },
      estimate: a, estimated_cost_usd: Number(a.expected_usd.toFixed(4)), budget_usd: Number(shares[i].toFixed(4)),
      script: 'scripts/identity-linking/fingerprint/run.ts', git_sha: gitSha(),
    });
    const requests = ids.map((id) => ({ custom_id: makeCustomId({ run: arm.runId, key: id, pass: PASS, attempt: 1 }), params: params(m, arm.effort, videos.get(id)!, p) }));
    const batchId = await submitGuardedIl(db, client, arm.runId, 'estimated', requests);
    log(`${arm.runId}: batch ${batchId} submitted (${requests.length} requests, cap share ${formatUsd(shares[i])})`);
  }
}

// ---- collect --------------------------------------------------------------------------------------------------------

interface Stored { custom_id: string; attempt: number; result_type: string; response: Record<string, unknown>; id: number }

function resultRow(runId: string, m: string, batchId: string, r: ClassifiedResult, reqSha: string | null) {
  const parts = parseCustomId(r.customId, runId);
  const msg = r.message;
  const resultType = r.kind === 'truncated' ? 'succeeded' : r.kind;
  return {
    run_id: runId, custom_id: r.customId, attempt: parts.attempt, batch_id: batchId, model: m,
    model_version: msg?.model ?? null, result_type: resultType,
    response: msg ? (msg as unknown as Record<string, unknown>) : { error: r.error ?? null, kind: r.kind },
    input_tokens: msg?.usage?.input_tokens ?? null, output_tokens: msg?.usage?.output_tokens ?? null, request_sha256: reqSha,
  };
}

type Verdict = { kind: 'final'; stored: Stored; checked: CheckedAnswer } | { kind: 'retry'; why: string } | { kind: 'terminal'; why: string; stored?: Stored };

export function judge(latest: Stored, transcriptPrep: ReturnType<typeof prepare>): Verdict {
  const msg = latest.response as unknown as Anthropic.Messages.Message & { error?: { error?: { type?: string } } };
  const canRetry = latest.attempt < MAX_ATTEMPTS;
  if (latest.result_type !== 'succeeded') {
    const c = classifyResult({ custom_id: latest.custom_id, result: latest.result_type === 'errored' ? { type: 'errored', error: (latest.response as any).error } : { type: latest.result_type } } as any);
    return c.retryable && canRetry ? { kind: 'retry', why: latest.result_type } : { kind: 'terminal', why: `${latest.result_type}${c.errorType ? ':' + c.errorType : ''}` };
  }
  if (msg.stop_reason === 'max_tokens') return { kind: 'terminal', why: 'cut_off_at_max_tokens', stored: latest }; // already at 64k: a pilot gate failure
  if (msg.stop_reason === 'refusal') return canRetry ? { kind: 'retry', why: 'refusal' } : { kind: 'terminal', why: 'refusal', stored: latest };
  const parsed = parseAnswer(messageText(msg));
  if (!parsed.answer) return canRetry ? { kind: 'retry', why: parsed.error! } : { kind: 'terminal', why: parsed.error!, stored: latest };
  const checked = checkAnswer(parsed.answer, transcriptPrep);
  if (!checked.ok && canRetry) return { kind: 'retry', why: checked.error! };
  return { kind: 'final', stored: latest, checked };
}

async function storedFor(db: IlDb, runId: string): Promise<Stored[]> {
  return selectAllBy<Stored>(db, 'il_raw_responses', 'id, custom_id, attempt, result_type, response', (q) => q.eq('run_id', runId), 'id', 50);
}

async function collectRun(db: IlDb, client: Anthropic, arm: { effort: Effort; runId: string }, m: string, p: ReturnType<typeof loadPrompt>, videos: Map<string, VideoInput>, prepped: Map<string, ReturnType<typeof prepare>>) {
  for (;;) {
    const run = await readRun(db, arm.runId);
    if (!run) throw new Error(`il_runs ${arm.runId} not found`);
    if (run.status === 'completed') { log(`${arm.runId}: already completed`); return; }
    if (unresolvedMarkers(run.batch_ids).length) throw new Error(`${arm.runId} has an unresolved pending submission: check the Console`);
    // 1. collect every ended batch not yet stored
    const have = new Set((await storedFor(db, arm.runId)).map((s) => `${s.custom_id}`));
    for (const batchId of realBatchIds(run.batch_ids)) {
      const b = await pollBatch(client, batchId, { intervalMs: 60_000, onTick: (x) => log(`${arm.runId} ${batchId}: ${x.processing_status} ${JSON.stringify(x.request_counts)}`) });
      const rows: ReturnType<typeof resultRow>[] = [];
      for await (const item of await client.messages.batches.results(b.id)) {
        if (have.has(item.custom_id)) continue;
        rows.push(resultRow(arm.runId, m, b.id, classifyResult(item), null));
      }
      if (rows.length) await ilInsert(db, 'il_raw_responses', rows, { chunkSize: 25 });
      if (run.status === 'submitted') await ilUpdateRunIf(db, arm.runId, 'submitted', { status: 'collecting' });
    }
    // 2. judge the latest attempt per video
    const stored = await storedFor(db, arm.runId);
    const latest = new Map<string, Stored>();
    for (const s of stored) {
      const key = parseCustomId(s.custom_id, arm.runId).key;
      if (!latest.has(key) || latest.get(key)!.attempt < s.attempt) latest.set(key, s);
    }
    const spent = stored.reduce((s, r) => s + ((r.response as any)?.usage ? costFromUsage(m, (r.response as any).usage) : 0), 0);
    const verdicts = new Map<string, Verdict>();
    for (const [key, s] of latest) verdicts.set(key, judge(s, prepped.get(key)!));
    const retries = [...verdicts.entries()].filter(([, v]) => v.kind === 'retry');
    if (retries.length) {
      const reqs = retries.map(([key]) => ({ custom_id: makeCustomId({ run: arm.runId, key, pass: PASS, attempt: latest.get(key)!.attempt + 1 }), params: params(m, arm.effort, videos.get(key)!, p) }));
      const est = JSON.parse(fs.readFileSync(ESTIMATE_FILE, 'utf8')) as EstimateFile;
      const tok = new Map(est.videos.map((v) => [v.video_id, v.input_tokens]));
      const queuedWorst = retries.reduce((s, [key]) => s + requestCost(m, { inputTokens: tok.get(key)!, outputTokens: MAX_TOKENS }), 0);
      assertRetryBudget({ approvedCeilingUsd: run.budget_usd ?? 0, spentUsd: spent, queuedWorstUsd: queuedWorst, confirmedRetries: flag('--confirm-retries') });
      const why: Record<string, number> = {};
      for (const [, v] of retries) why[(v as { why: string }).why] = (why[(v as { why: string }).why] ?? 0) + 1;
      const batchId = await submitGuardedIl(db, client, arm.runId, 'collecting', reqs);
      log(`${arm.runId}: retry batch ${batchId} (${reqs.length} requests: ${JSON.stringify(why)}); spent so far ${formatUsd(spent)}`);
      await ilUpdateRunIf(db, arm.runId, 'submitted', { status: 'collecting' });
      continue;
    }
    // 3. write readings and quotes, then close the run
    await writeReadings(db, arm.runId, p, videos, verdicts);
    const usage = stored.reduce((acc, r) => {
      const u = (r.response as any)?.usage;
      if (u) { acc.input_tokens += u.input_tokens ?? 0; acc.output_tokens += u.output_tokens ?? 0; acc.cache_read_input_tokens += u.cache_read_input_tokens ?? 0; }
      return acc;
    }, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, responses: stored.length });
    // a run where no video gave a usable answer (e.g. every request refused) ends as failed, not completed
    const anyFinal = [...verdicts.values()].some((v) => v.kind === 'final');
    await ilUpdateRunIf(db, arm.runId, 'collecting', { status: anyFinal ? 'completed' : 'failed', actual_usage: usage, actual_cost_usd: Number(spent.toFixed(4)), finished_at: new Date().toISOString() });
    report(arm.runId, verdicts, stored, spent);
    return;
  }
}

async function writeReadings(db: IlDb, runId: string, p: ReturnType<typeof loadPrompt>, videos: Map<string, VideoInput>, verdicts: Map<string, Verdict>) {
  const { count, error } = await db.from('il_readings').select('id', { count: 'exact', head: true }).eq('run_id', runId);
  if (error) throw new Error(`count il_readings failed: ${error.message}`);
  if ((count ?? 0) > 0) { log(`${runId}: readings already written (${count})`); return; }
  for (const [videoId, v] of verdicts) {
    if (v.kind !== 'final') continue; // terminal failures are counted in the report; nothing usable to store
    const vid = videos.get(videoId)!;
    const rows = v.checked.readings.map((r) => ({
      run_id: runId, video_id: videoId, speaker_idx: r.speakerIdx, label: r.label, is_main: r.isMain,
      n_experiencers_in_video: v.checked.readings.length, stated_name: r.statedName, name_source: r.nameSource,
      span_start_norm: r.span?.start ?? null, span_end_norm: r.span?.endExcl ?? null, fingerprint: r.stored,
      transcript_source: vid.transcriptSource, transcript_sha256: sha256(vid.transcript), prompt_sha256: p.sha,
      raw_response_id: v.stored.id, valid: r.valid && v.checked.ok, error: r.error ?? (v.checked.ok ? null : v.checked.error),
    }));
    if (!rows.length) continue;
    const ins = await ilInsert(db, 'il_readings', rows, { select: 'id, speaker_idx' });
    const idBySpeaker = new Map(ins.map((x) => [Number(x.speaker_idx), Number(x.id)]));
    const quotes = v.checked.readings.flatMap((r) => r.quotes.map((q) => ({
      owner_table: 'il_readings', owner_id: idBySpeaker.get(r.speakerIdx), field: q.field, quote: q.quote, match: q.match,
      word_edits: q.wordEdits, norm_offset: q.offset, rule_version: QUOTE_RULE_VERSION,
    })));
    if (quotes.length) await ilInsert(db, 'il_quotes', quotes);
  }
}

function report(runId: string, verdicts: Map<string, Verdict>, stored: Stored[], spent: number) {
  const c: Record<string, number> = {};
  const bump = (k: string, n = 1) => { c[k] = (c[k] ?? 0) + n; };
  for (const v of verdicts.values()) {
    bump(`video.${v.kind}`);
    if (v.kind === 'terminal') bump(`terminal.${v.why}`);
    if (v.kind === 'final') {
      for (const [k, n] of Object.entries(v.checked.counts)) bump(k, n);
      bump(`answer.${v.checked.ok ? 'ok' : 'too_many_quotes_failed'}`);
      for (const r of v.checked.readings) if (r.error) bump(`reading_error.${r.error}`);
      bump(`main.${v.checked.readings.filter((r) => r.isMain).length}`);
    }
  }
  bump('responses', stored.length);
  const output = outputStats(stored.map((r) => (r.response as any)?.usage?.output_tokens).filter((x): x is number => typeof x === 'number'));
  const outFile = path.join(OUT, `${runId}.report.json`);
  fs.writeFileSync(outFile, JSON.stringify({ run_id: runId, spent_usd: spent, output_tokens: output, counts: c }, null, 1));
  log(`${runId}: spent ${formatUsd(spent)}; output tokens ${JSON.stringify(output)}; ${JSON.stringify(c)}`);
}

/** Output length per response (pilot gate: mean, 95th percentile, maximum). */
export function outputStats(xs: number[]): { n: number; mean: number; p95: number; max: number } {
  if (!xs.length) return { n: 0, mean: 0, p95: 0, max: 0 };
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, mean: Math.round(s.reduce((a, b) => a + b, 0) / s.length), p95: s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)], max: s[s.length - 1] };
}

async function collect() {
  const m = model();
  const p = loadPrompt();
  const est = loadEstimate(m, p);
  const db = createIlClient();
  const ids = est.videos.map((v) => v.video_id);
  const videos = await loadVideos(db, ids);
  checkTranscripts(est, videos);
  const prepped = new Map(ids.map((id) => [id, prepare(videos.get(id)!.transcript)]));
  const { client } = createAnthropicClient();
  for (const arm of ARMS) await collectRun(db, client, arm, m, p, videos, prepped);
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'estimate') return estimate();
  if (cmd === 'submit') return submit();
  if (cmd === 'collect') return collect();
  throw new Error('usage: run.ts estimate | submit --yes --cap <usd> | collect [--confirm-retries]');
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  });
}
