/**
 * S4 align-v4 steps 3 (code) and 4 (contra) answered IN SESSION (PROTOCOL §13 2026-12-11; s4/v4-insession.ts), on the in-memory database
 * with fake "subagent" answers (no network, no real database): export -> answers (one bad, one missing) -> import -> re-ask -> import ->
 * contra export / import -> compose -> s6 key and s7 meta; idempotency, --dry-run, the fingerprint refusal, the model refusal, the refusal of a
 * step answered both by the Batch API and in session, and an API code run that was only estimated (as rt-s4v4-pilot-1210-code), which stays
 * untouched, counts nothing against the budget and blocks nothing.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { collectRun, estimateRun, fetchRun, recordEstimate, submitRun } from '../lib/engine';
import { RETRY_ALLOWANCE_EXHAUSTED } from '../lib/config';
import { committedSpendUsd, retryAllowanceFor, runCommitmentUsd } from '../lib/estimate';
import { sha256Hex } from '../lib/hash';
import { rtInsert } from '../lib/supabase';
import { main as alignMain } from '../s4/align-v4';
import { main, makeKeyGenerator, privateDirOf, readAnswers, readManifest, seededShuffle, type Manifest } from '../s4/v4-insession';
import { inSessionRunIdV4, planComposeV4, planV4Step, resolveStepRunV4, stepRunIdV4, v4StepFromRun } from '../s4/v4-stage';
import { buildPilotMarking } from '../s6/build-pilot-marking';
import { loadS7 } from '../s7/load';
import { ENV, SHAFILE, SNAP } from './v3-world';
import { BASE, SE, runV4, twoCodeRequests, v4Answers, world } from './v4-world';

const BY = 'claude-opus-5-5 (claude-code)';
const PASS = { code: 's4o', contra: 's4x' } as const;

type W = Awaited<ReturnType<typeof world>>;

async function setup(answerer?: Parameters<typeof world>[0]) {
  const w = await world(answerer);
  expect(await runV4(w, BASE, ['enrich', 'lookup'], { sameEventRun: `${SE}-map` })).toEqual([]);
  // the API code step estimated (recorded) but never submitted, as rt-s4v4-pilot-1210-code
  const pc = await planV4Step(w.ctx, { step: 'code', mode: 'pilot', base: BASE, recall: false, pilotShaFile: SHAFILE, env: ENV });
  const est = await estimateRun(w.ctx, pc.def, { client: w.client.asClient(), dryRun: true, budgetUsd: 5 });
  await recordEstimate(w.ctx, { def: pc.def, scope: 'pilot', snapshotRunId: SNAP, params: pc.params, outcome: est, budgetUsd: 5, script: 't', gitSha: null });
  const out = mkdtempSync(path.join(os.tmpdir(), 'rt-insession-'));
  const logs: string[] = [];
  const cli = async (argv: string[]) => { logs.length = 0; await main(argv, { db: w.f.db, env: ENV, log: (l) => logs.push(l), outRoot: out, now: () => new Date('2026-12-11T12:00:00Z') }); return logs.join('\n'); };
  const v4cli = async (argv: string) => { const L: string[] = []; await alignMain(argv.split(' '), { db: w.f.db, env: ENV, log: (l) => L.push(l), makeClient: () => { throw new Error('no API call'); } }); return L.join('\n'); };
  return { w, pc, out, cli, v4cli };
}

const args = (step: 'code' | 'contra', ...rest: string[]) => ['--pilot', '--step', step, '--run-id', BASE, ...rest];
const counts = (w: W) => ({ runs: w.f.tables.rt_runs.length, raw: w.f.tables.rt_raw_responses.length, alignments: w.f.tables.rt_alignments.length, batches: w.client.created.length });

/** A fake subagent: answers every packet without an answers file from its packet alone (the manifest only tells the test which keys to spoil). */
function answerPackets(out: string, runId: string, step: 'code' | 'contra', o: { bad?: string[]; skip?: string[]; badEveryAttempt?: boolean } = {}): number {
  const dir = path.join(out, runId);
  const m = readManifest(out, runId)!;
  const done = new Set(readdirSync(path.join(dir, 'answers')));
  let n = 0;
  for (const p of m.packets) {
    if (done.has(path.basename(p.answers))) continue;
    const packet = JSON.parse(readFileSync(path.join(dir, p.file), 'utf8'));
    const answers: Record<string, unknown> = {};
    for (const r of packet.requests as Array<{ key: string; user: string }>) {
      const k = p.keys[r.key];
      if (o.skip?.includes(k.key)) continue;
      answers[r.key] = o.bad?.includes(k.key) && (k.attempt === 1 || o.badEveryAttempt) ? { nonsense: true } : JSON.parse(v4Answers()(PASS[step], k.key, k.attempt, r.user));
      n++;
    }
    writeFileSync(path.join(dir, p.answers), JSON.stringify({ packet: p.id, answers }));
  }
  return n;
}

describe('S4 align-v4: code and contra answered in session', () => {
  it('export -> answer -> import -> re-ask -> import -> contra -> compose, and the readers record the in-session runs with their model', async () => {
    const { w, pc, out, cli, v4cli } = await setup();
    const apiCode = stepRunIdV4(BASE, 'code'), codeI = inSessionRunIdV4(BASE, 'code'), contraI = inSessionRunIdV4(BASE, 'contra');
    expect(codeI).toBe(`${BASE}-codei`);
    const apiRowBefore = JSON.stringify(await fetchRun(w.f.db, apiCode));
    expect((await fetchRun(w.f.db, apiCode))!.status).toBe('estimated');
    // the estimated-only API row commits nothing against the study budget (no batch id)
    expect(runCommitmentUsd((await fetchRun(w.f.db, apiCode)) as never)).toBe(0);
    const committed0 = await committedSpendUsd(w.f.db, 'none');

    // contra cannot be exported before code is complete
    await expect(cli(args('contra', '--export'))).rejects.toThrow(/steps before contra .* are not complete/);

    // ---- export: packets with only what the model sees, under opaque keys; the custom ids only in the manifest
    const n0 = counts(w);
    expect(await cli(args('code', '--export', '--packet-size', '2'))).toMatch(/exported \d+ requests in \d+ packets of at most 2 .*no database write, no API call/);
    expect(counts(w)).toEqual(n0);
    const dir = path.join(out, codeI);
    const m = readManifest(out, codeI)!;
    const keys = pc.def.keys;
    expect(m.requests).toBe(keys.length);
    expect(keys.length).toBeGreaterThanOrEqual(1);
    expect(m.packets.length).toBe(Math.ceil(keys.length / 2));
    expect(existsSync(path.join(dir, 'WORKER.md'))).toBe(true);
    expect(readFileSync(path.join(dir, 'WORKER.md'), 'utf8')).toMatch(/Do NOT read any other file/);
    const sent = new Map<string, Record<string, any>>();
    for await (const b of pc.def.build()) sent.set(b.key, b.params);           // exactly what the Batch API request would carry
    const pairIds = pc.def.keys.map((k) => pc.def.requestMeta(k, 1).pair_id as string);
    for (const p of m.packets) {
      const raw = readFileSync(path.join(dir, p.file), 'utf8');
      expect(raw).not.toContain(BASE);                                         // no run id, custom id, pair id or person code in a packet
      for (const id of pairIds) expect(raw).not.toContain(id);
      expect(raw).not.toMatch(/P\d{4}/);
      const packet = JSON.parse(raw);
      expect(Object.keys(packet).sort()).toEqual(['answers_file', 'format', 'max_tokens', 'output_schema', 'packet', 'prompt_sha256', 'requests', 'system']);
      for (const r of packet.requests) {
        const k = p.keys[r.key];
        expect(k.custom_id).toBe(`${codeI}_${k.key}_s4o_1`);
        const params = sent.get(k.key)!;
        expect(r.user).toBe(params.messages[0].content);
        expect(packet.system).toBe(params.system[0].text);
        expect(packet.output_schema).toEqual(params.output_config.format.schema);
        expect(packet.max_tokens).toBe(params.max_tokens);
      }
    }
    expect(await cli(args('code', '--export'))).toMatch(/already exported .* nothing written/);
    // the worker folder holds only WORKER.md, packets/ and answers/; the manifest is beside it, under <run>.private/
    expect(readdirSync(dir).sort()).toEqual(['WORKER.md', 'answers', 'packets']);
    expect(existsSync(path.join(dir, 'manifest.json'))).toBe(false);
    expect(readdirSync(privateDirOf(out, codeI))).toEqual(['manifest.json']);

    // ---- round 1: the subagent leaves the key out (missing); nothing is stored and no run is recorded yet
    const key = keys[0];
    answerPackets(out, codeI, 'code', { skip: keys });
    expect(await cli(args('code', '--import', '--answered-by', BY))).toMatch(/new 0[\s\S]*no answer to store yet; nothing written/);
    expect(counts(w)).toEqual(n0);
    expect(await cli(args('code', '--status'))).toMatch(new RegExp(`accepted 0, bad 0, final bad 0, missing ${keys.length}; run not recorded yet[\\s\\S]*missing: ${key}@1`));
    // ---- round 2 (--reask): the missing key again, at attempt 1; this time the answer is bad
    expect(await cli(args('code', '--export', '--reask'))).toMatch(new RegExp(`re-ask round 2: ${keys.length} requests \\(${keys.length} missing, 0 bad`));
    answerPackets(out, codeI, 'code', { bad: [key] });
    const dry = await cli(args('code', '--import', '--answered-by', BY, '--dry-run'));
    expect(dry).toMatch(new RegExp(`new ${keys.length} \\(pass the check ${keys.length - 1}, bad 1`));
    expect(dry).toMatch(/DRY RUN: nothing was written/);
    expect(counts(w)).toEqual(n0);
    const imp = await cli(args('code', '--import', '--answered-by', BY));
    expect(imp).toMatch(new RegExp(`accepted ${keys.length - 1}, bad 1, final bad 0, missing 0`));
    expect(imp).toMatch(new RegExp(`bad answers \\(parsed by the stage's own check\\): .* 1; keys ${key}@1`));
    expect(imp).toMatch(/retry allowance \d+: to re-ask 1, beyond the allowance 0/);
    let run = (await fetchRun(w.f.db, codeI))!;
    expect(run).toMatchObject({ status: 'collecting', model: BY, effort: null, budget_usd: 0, estimated_cost_usd: 0, batch_ids: [] });
    expect((run.params as any).v4).toMatchObject({ step: 'code', answers: 'in_session', in_session: { answered_by: BY, stands_in_for: apiCode, request_fingerprint: m.request_fingerprint } });
    const raws = () => w.f.tables.rt_raw_responses.filter((r) => r.run_id === codeI);
    expect(raws()).toHaveLength(keys.length);
    expect(raws().every((r) => r.batch_id === null && r.model === BY && r.model_version === BY && r.result_type === 'succeeded' && r.input_tokens === null && (r.response as any).usage === null && (r.response as any).content[0].type === 'text')).toBe(true);
    expect(JSON.parse((raws().find((r) => r.custom_id === `${codeI}_${key}_s4o_1`)!.response as any).content[0].text)).toEqual({ nonsense: true });
    const receipts = () => w.f.tables.rt_alignments.filter((r) => r.run_id === codeI);
    expect(receipts().find((r) => r.story_part === `v3:${key}`)).toMatchObject({ attempt: 1, model: BY, raw_response_id: expect.any(Number) });
    expect(receipts().find((r) => r.story_part === `v3:${key}`)!.error).toMatch(/^v3_bad:/);
    // contra still refuses (code is not complete)
    await expect(cli(args('contra', '--export'))).rejects.toThrow(/not complete.*s4\/v4-insession\.ts --pilot --step code --run-id rt-v4-t --import/);
    // idempotent: the same files again write nothing
    const n1 = counts(w);
    expect(await cli(args('code', '--import', '--answered-by', BY))).toMatch(new RegExp(`new 0 .*already stored ${keys.length}`));
    expect(counts(w)).toEqual(n1);
    // one model per run
    await expect(cli(args('code', '--import', '--answered-by', 'another model'))).rejects.toThrow(/one model answers a run/);
    // the fingerprint: a manifest for another request set is refused before any write
    const mp = path.join(privateDirOf(out, codeI), 'manifest.json');
    const good = readFileSync(mp, 'utf8');
    writeFileSync(mp, JSON.stringify({ ...(JSON.parse(good) as Manifest), request_fingerprint: 'f'.repeat(64) }));
    await expect(cli(args('code', '--import', '--answered-by', BY))).rejects.toThrow(/request set no longer matches/);
    await expect(cli(args('code', '--export', '--reask'))).rejects.toThrow(/request set no longer matches/);
    writeFileSync(mp, good);
    expect(counts(w)).toEqual(n1);

    // ---- round 3 (--reask): the bad key at attempt 2, as an API retry; then the step completes
    expect(await cli(args('code', '--export', '--reask'))).toMatch(/re-ask round 3: 1 requests \(0 missing, 1 bad, asked again at the next attempt\)/);
    const m3 = readManifest(out, codeI)!;
    expect(Object.values(m3.packets[m3.packets.length - 1].keys)).toEqual([{ custom_id: `${codeI}_${key}_s4o_2`, key, attempt: 2 }]);
    const allKeys = m3.packets.flatMap((p) => Object.keys(p.keys));
    expect(new Set(allKeys).size).toBe(allKeys.length);                           // the re-ask packet's opaque key is new, never a key of an earlier packet
    expect(m3.packets.filter((p) => p.round === 3).every((p) => p.sha256 === sha256Hex(readFileSync(path.join(dir, p.file))))).toBe(true);
    expect(await cli(args('code', '--status'))).toMatch(new RegExp(`missing: ${key}@2`));
    answerPackets(out, codeI, 'code');
    expect(await cli(args('code', '--status'))).toMatch(/without an answers file 0/);
    expect(await cli(args('code', '--import', '--answered-by', BY))).toMatch(new RegExp(`accepted ${keys.length}, bad 0, final bad 0, missing 0; run status completed, model ${BY.replace(/[()]/g, '\\$&')}`));
    run = (await fetchRun(w.f.db, codeI))!;
    expect(run).toMatchObject({ status: 'completed', actual_cost_usd: 0, model_version: BY });
    expect(w.f.tables.rt_raw_responses.find((r) => r.custom_id === `${codeI}_${key}_s4o_2`)).toMatchObject({ attempt: 2, batch_id: null });
    expect(receipts().filter((r) => r.story_part === `v3:${key}`).map((r) => [r.attempt, String(r.error).replace(/:.*/, '')])).toEqual([[1, 'v3_bad'], [2, 'v3_ok']]);
    expect(await cli(args('code', '--import', '--answered-by', BY))).toMatch(/already completed; nothing written/);
    expect(await cli(args('code', '--export', '--reask'))).toMatch(/completed; nothing to re-ask/);

    // ---- the API path of code now refuses; the estimated API row is untouched and costs nothing
    await expect(planV4Step(w.ctx, { step: 'code', mode: 'pilot', base: BASE, recall: false, pilotShaFile: SHAFILE, env: ENV })).rejects.toThrow(/answered in session/);
    await expect(v4StepFromRun(w.ctx, (await fetchRun(w.f.db, apiCode))!)).rejects.toThrow(/answered in session/);
    await expect(v4cli(`--pilot --step code --run-id ${BASE} --submit --budget-usd 5`)).rejects.toThrow(/answered in session/);
    await expect(v4StepFromRun(w.ctx, run)).rejects.toThrow(/never submitted or collected/);
    expect(JSON.stringify(await fetchRun(w.f.db, apiCode))).toBe(apiRowBefore);
    expect(await committedSpendUsd(w.f.db, 'none')).toBe(committed0);
    expect(runCommitmentUsd(run as never)).toBe(0);
    expect((await resolveStepRunV4(w.ctx, { base: BASE }, 'code'))!.id).toBe(codeI);

    // ---- contra: the API estimate works off the in-session code run (dry run here), then contra is answered in session too
    expect(await v4cli(`--pilot --step contra --run-id ${BASE} --estimate --dry-run --budget-usd 5`)).toMatch(/align-v4 contra .*\d+ requests[\s\S]*DRY RUN/);
    expect(await cli(args('contra', '--export'))).toMatch(/exported \d+ requests/);
    answerPackets(out, contraI, 'contra');
    expect(await cli(args('contra', '--import', '--answered-by', BY))).toMatch(/missing 0; run status completed/);

    // ---- compose from the command line: the in-session runs stand for code and contra, recorded with their model
    expect(await v4cli(`--pilot --step compose --run-id ${BASE} --estimate`)).toMatch(/recorded rt_runs rt-v4-t-c1/);
    const resumed = await v4cli(`--pilot --step compose --run-id ${BASE} --resume`);
    expect(resumed).toMatch(/status completed/);
    expect(resumed).toMatch(/steps answered in session \(Claude Code subagents, not the Batch API; PROTOCOL §13 2026-12-11\): code rt-v4-t-codei \(model claude-opus-5-5 \(claude-code\)\); contra rt-v4-t-contrai/);
    const c = (await fetchRun(w.f.db, `${BASE}-c1`))!;
    expect((c.params as any).v4.step_runs).toMatchObject({ code: codeI, contra: contraI, lookup: stepRunIdV4(BASE, 'lookup') });
    expect((c.params as any).v4.answered_in_session).toEqual({ code: { run: codeI, model: BY }, contra: { run: contraI, model: BY } });
    const rows = w.f.tables.rt_alignments.filter((r) => r.run_id === c.id);
    const codeRaw = new Set(raws().map((r) => r.id));
    const fromCode = rows.filter((r) => codeRaw.has(r.raw_response_id));
    expect(fromCode.length).toBeGreaterThan(0);
    expect(fromCode.every((r) => r.model === BY && r.model_version === BY)).toBe(true);
    const plan = await planComposeV4(w.ctx, { mode: 'pilot', base: BASE, env: ENV });
    expect(plan.fingerprint).toBe(c.estimate!.fingerprint);

    // ---- s6 key and s7 meta name the in-session steps
    const marking = await buildPilotMarking(w.f.db, { s2RunId: 'rt-s2-pilot-20261207', s3RunId: w.s3RunId, s4RunId: c.id, sizes: { s2: 2, s3: 2, s4: 150 }, minPerCode: 0, withTranscripts: false });
    expect((marking.key.align_v4 as any).answered_in_session).toEqual({ code: { run: codeI, model: BY }, contra: { run: contraI, model: BY } });
    expect(marking.report.join('\n')).toMatch(/steps answered in session/);
    const { meta } = await loadS7(w.f.db, c.id);
    expect(meta.answered_in_session).toEqual({ code: { run: codeI, model: BY }, contra: { run: contraI, model: BY } });

    // ---- a step answered both by the Batch API and in session is refused wherever the chain is read
    await rtInsert(w.f.db, 'rt_raw_responses', { run_id: apiCode, custom_id: `${apiCode}_${keys[0]}_s4o_1`, attempt: 1, batch_id: 'msgbatch_x', model: 'm', result_type: 'expired', request: {}, response: { error: null } }, { validateRefs: false });
    await expect(planComposeV4(w.ctx, { mode: 'pilot', base: BASE, env: ENV, composeVersion: 'c2' })).rejects.toThrow(/answers from both the Batch API \(rt-v4-t-code\) and in session \(rt-v4-t-codei\)/);
    await expect(cli(args('code', '--status'))).rejects.toThrow(/already has Batch API answers/);
  }, 120_000);

  it('follows the engine\'s retry rules: a key bad on all RT_MAX_ATTEMPTS attempts is final (not asked again), the run completes and compose takes the last answer as for the API', async () => {
    const { w, out, cli, v4cli } = await setup();
    const codeI = inSessionRunIdV4(BASE, 'code');
    const dir = path.join(out, codeI);
    await cli(args('code', '--export'));
    const keys = readManifest(out, codeI)!.packets.flatMap((p) => Object.values(p.keys).map((k) => k.key));
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) expect(await cli(args('code', '--export', '--reask'))).toMatch(new RegExp(`re-ask round ${attempt}: ${keys.length} requests \\(0 missing, ${keys.length} bad`));
      answerPackets(out, codeI, 'code', { bad: keys, badEveryAttempt: true });
      await cli(args('code', '--import', '--answered-by', BY));
    }
    const st = await cli(args('code', '--status'));
    expect(st).toMatch(new RegExp(`accepted 0, bad 0, final bad ${keys.length}, missing 0; run status completed`));
    expect(st).toMatch(/\(attempt 3 of 3\)/);
    expect(await cli(args('code', '--export', '--reask'))).toMatch(/completed; nothing to re-ask/);
    expect(w.f.tables.rt_raw_responses.filter((r) => r.run_id === codeI).map((r) => r.attempt).sort()).toEqual(keys.flatMap(() => [1, 2, 3]).sort());
    // contra and compose go on: the failed code request makes its heads code_failed, exactly as a failed API request would
    await cli(args('contra', '--export'));
    const contraDir = path.join(out, inSessionRunIdV4(BASE, 'contra'));
    if (existsSync(contraDir)) { answerPackets(out, inSessionRunIdV4(BASE, 'contra'), 'contra'); await cli(args('contra', '--import', '--answered-by', BY)); }
    await v4cli(`--pilot --step compose --run-id ${BASE} --estimate`);
    expect(await v4cli(`--pilot --step compose --run-id ${BASE} --resume`)).toMatch(/status completed/);
    const flags = ((await fetchRun(w.f.db, `${BASE}-c1`))!.params as any).v4.flags;
    expect(flags.code_failed.length).toBeGreaterThan(0);
  }, 60_000);

  it('refuses to answer in session a step whose API run already has answers, and the steps it does not cover', async () => {
    const { w, cli } = await setup();
    await expect(cli(['--pilot', '--step', 'lookup', '--run-id', BASE, '--export'])).rejects.toThrow(/--step must be one of code, contra/);
    await expect(cli(args('code', '--import'))).rejects.toThrow(/needs --answered-by/);
    await expect(cli(args('code', '--status', '--dry-run'))).rejects.toThrow(/--dry-run goes with --import/);
    await expect(cli(args('code', '--import', '--answered-by', BY))).rejects.toThrow(/no manifest/);
    // the API code run (estimated in setup) submitted and collected through the fake client: in session is refused
    const pc = await planV4Step(w.ctx, { step: 'code', mode: 'pilot', base: BASE, recall: false, pilotShaFile: SHAFILE, env: ENV });
    await submitRun(w.ctx, pc.def, (await fetchRun(w.f.db, pc.def.runId))!, { budgetUsd: 5 });
    await collectRun(w.ctx, pc.def, (await fetchRun(w.f.db, pc.def.runId))!, { noWait: false });
    await expect(cli(args('code', '--export'))).rejects.toThrow(/already has Batch API answers \(rt-v4-t-code\)/);
    expect(w.f.tables.rt_runs.some((r) => r.id === inSessionRunIdV4(BASE, 'code'))).toBe(false);
  }, 60_000);

  it('exports under keys that are unique over the run, with the manifest outside the worker folder, and refuses what would overwrite or mix up answers', async () => {
    const { w, out, cli } = await setup(twoCodeRequests);
    const codeI = inSessionRunIdV4(BASE, 'code');
    const dir = path.join(out, codeI);
    // S2: only the pilot
    await expect(cli(['--full', '--step', 'code', '--run-id', BASE, '--export'])).rejects.toThrow(/only --pilot can be answered in session/);
    await expect(cli(['--long-run', '--step', 'code', '--run-id', BASE, '--status'])).rejects.toThrow(/only --pilot/);
    const n0 = counts(w);
    await cli(args('code', '--export', '--packet-size', '1'));
    expect(counts(w)).toEqual(n0);
    const m = readManifest(out, codeI)!;
    const keys = m.packets.flatMap((p) => Object.keys(p.keys));
    expect(keys.length).toBe(m.requests);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys).size).toBe(keys.length);                                  // unique over the whole run, not per packet
    expect(keys.every((k) => /^k[0-9a-f]{12}$/.test(k))).toBe(true);              // opaque, not k01..
    expect(m.key_seed).toMatch(/^[0-9a-f]{32}$/);
    expect(m.shuffle_seed).toMatch(/^[0-9a-f]{32}$/);
    for (const p of m.packets) {
      expect(p.sha256).toBe(sha256Hex(readFileSync(path.join(dir, p.file))));
      expect(JSON.parse(readFileSync(path.join(dir, p.file), 'utf8')).requests.map((r: { key: string }) => r.key)).toEqual(Object.keys(p.keys));
    }
    expect(readFileSync(path.join(dir, 'WORKER.md'), 'utf8')).toMatch(/`packet` field is REQUIRED/);
    // the opaque key does not give the custom id away: no key, seed or hash in the packets contains a request key
    const all = m.packets.map((p) => readFileSync(path.join(dir, p.file), 'utf8')).join('');
    for (const p of m.packets) for (const k of Object.values(p.keys)) expect(all).not.toContain(k.key);

    // B1: an answers file under the wrong packet name, with no packet field, or with a key of another packet is refused whole
    answerPackets(out, codeI, 'code');
    const [p1, p2] = m.packets;
    const own = (p: typeof p1) => JSON.parse(readFileSync(path.join(dir, p.answers), 'utf8')) as { packet?: string; answers: Record<string, unknown> };
    const put = (p: typeof p1, doc: unknown) => writeFileSync(path.join(dir, p.answers), JSON.stringify(doc));
    const good1 = own(p1), good2 = own(p2);
    put(p1, { answers: good1.answers });                                                           // no packet field
    let r = readAnswers(dir, m);
    expect(r.notes.join('\n')).toMatch(new RegExp(`${p1.id}: the answers file has no "packet" field \\(required\\)`));
    expect(r.cands.map((c) => c.packet)).not.toContain(p1.id);
    put(p1, { packet: p2.id, answers: good1.answers });                                            // another packet's name
    r = readAnswers(dir, m);
    expect(r.notes.join('\n')).toMatch(new RegExp(`${p1.id}: the answers file names packet "${p2.id}"`));
    expect(r.cands.map((c) => c.packet)).not.toContain(p1.id);
    put(p1, { packet: p1.id, answers: { ...good1.answers, ...good2.answers } });                    // one key too many (of packet 2)
    r = readAnswers(dir, m);
    expect(r.notes.join('\n')).toMatch(new RegExp(`${p1.id}: .*is a key of ${p2.id}.*whole file is refused`));
    expect(r.cands.map((c) => c.packet)).not.toContain(p1.id);
    put(p1, { packet: p1.id, answers: good2.answers });                                            // packet 2's answers saved as packet 1
    r = readAnswers(dir, m);
    expect(r.cands.map((c) => c.packet)).not.toContain(p1.id);
    // N1: null and "" are missing, not bad answers
    const k1 = Object.keys(p1.keys)[0];
    put(p1, { packet: p1.id, answers: { [k1]: null } });
    r = readAnswers(dir, m);
    expect(r.cands.map((c) => c.packet)).not.toContain(p1.id);
    expect(r.notes.join('\n')).toMatch(/is null: counted as missing/);
    put(p1, { packet: p1.id, answers: { [k1]: '' } });
    expect(readAnswers(dir, m).notes.join('\n')).toMatch(/is empty: counted as missing/);
    const dry = await cli(args('code', '--import', '--answered-by', BY, '--dry-run'));
    expect(dry).toMatch(/new \d+ \(pass the check \d+, bad 0\)/);
    expect(counts(w)).toEqual(n0);
    put(p1, good1);

    // S1: a fresh export never goes over answers, packets without a manifest, or a recorded run
    await expect(cli(args('code', '--export'))).rejects.toThrow(/answers is not empty/);
    // S4: answers that are not stored yet block a re-ask
    await expect(cli(args('code', '--export', '--reask'))).rejects.toThrow(/not stored yet: run --import first/);
    // the sha256 of every packet file is checked at import and at re-ask
    const f1 = path.join(dir, p1.file);
    const packetText = readFileSync(f1, 'utf8');
    writeFileSync(f1, packetText.replace('"system"', '"system" '));
    await expect(cli(args('code', '--import', '--answered-by', BY))).rejects.toThrow(/changed after the export/);
    await expect(cli(args('code', '--export', '--reask'))).rejects.toThrow(/changed after the export/);
    expect(await cli(args('code', '--status'))).toMatch(/WARNING: import would refuse: packet file .* changed after the export/);
    writeFileSync(f1, packetText);
    // the chain is checked at import
    const mp = path.join(privateDirOf(out, codeI), 'manifest.json');
    const good = readFileSync(mp, 'utf8');
    writeFileSync(mp, JSON.stringify({ ...(JSON.parse(good) as Manifest), chain_sha256: 'e'.repeat(64) }));
    await expect(cli(args('code', '--import', '--answered-by', BY))).rejects.toThrow(/chain no longer matches/);
    writeFileSync(mp, good);
    expect(counts(w)).toEqual(n0);
    // a manifest that reuses a packet key is refused
    const dup = JSON.parse(good) as Manifest;
    dup.packets[1].keys = { ...dup.packets[1].keys, ...Object.fromEntries(Object.entries(dup.packets[0].keys).slice(0, 1)) };
    writeFileSync(mp, JSON.stringify(dup));
    expect(() => readManifest(out, codeI)).toThrow(/used twice/);
    writeFileSync(mp, good);

    // packets present but the manifest gone (and no answers): refuses too
    const empty = mkdtempSync(path.join(os.tmpdir(), 'rt-insession-'));
    mkdirSync(path.join(empty, codeI, 'packets'), { recursive: true });
    writeFileSync(path.join(empty, codeI, 'packets', 'packet-001.json'), '{}');
    await expect(main(args('code', '--export'), { db: w.f.db, env: ENV, log: () => undefined, outRoot: empty })).rejects.toThrow(/has packets but there is no manifest/);
    // import everything, then a fresh export refuses because the run is recorded
    await cli(args('code', '--import', '--answered-by', BY));
    await expect(cli(args('code', '--export'))).rejects.toThrow(/in-session run .* is already recorded/);
  }, 120_000);

  it('seeds: the keys and the shuffle are reproducible from the recorded seed, the shuffle is a permutation that does not depend on the input order', () => {
    const gen = (seed: string, taken: string[] = []) => { const g = makeKeyGenerator(seed, taken); return Array.from({ length: 50 }, () => g()); };
    expect(gen('s1')).toEqual(gen('s1'));
    expect(gen('s1')).not.toEqual(gen('s2'));
    expect(new Set(gen('s1')).size).toBe(50);
    const first = gen('s1')[0];
    expect(gen('s1', [first])).not.toContain(first);                              // a key already in the run is never issued again
    const items = Array.from({ length: 60 }, (_, i) => ({ id: `pair-${Math.floor(i / 6)}-req-${i}` }));
    const sh = seededShuffle(items, 'seed-a', (x) => x.id);
    expect(sh.map((x) => x.id).sort()).toEqual(items.map((x) => x.id).sort());
    expect(seededShuffle(items, 'seed-a', (x) => x.id)).toEqual(sh);
    expect(seededShuffle([...items].reverse(), 'seed-a', (x) => x.id)).toEqual(sh);
    expect(seededShuffle(items, 'seed-b', (x) => x.id)).not.toEqual(sh);
    expect(sh.map((x) => x.id)).not.toEqual(items.map((x) => x.id));
    // the requests of one pair do not stay together: the neighbours in the shuffled order are mostly from other pairs
    const pairOf = (x: { id: string }) => x.id.split('-')[1];
    const sameNeighbour = sh.slice(1).filter((x, i) => pairOf(x) === pairOf(sh[i])).length;
    expect(sameNeighbour).toBeLessThan(20);
  });

  it('more bad answers than the retry allowance: the surplus gets the not-retried marker, the run completes after the allowed re-ask, and a second import writes nothing', async () => {
    const { w, out, cli } = await setup(twoCodeRequests);
    const codeI = inSessionRunIdV4(BASE, 'code');
    await cli(args('code', '--export', '--packet-size', '3'));
    const m = readManifest(out, codeI)!;
    const keys = m.packets.flatMap((p) => Object.values(p.keys).map((k) => k.key));
    const allowance = retryAllowanceFor(keys.length);
    const badKeys = keys.slice(0, allowance + 1);                                  // one more than ceil(0.1 n)
    expect(allowance).toBe(Math.ceil(keys.length * 0.1 - 1e-9));
    expect(badKeys.length).toBeGreaterThan(allowance);
    expect(badKeys.length).toBeLessThanOrEqual(keys.length);
    answerPackets(out, codeI, 'code', { bad: badKeys });
    const imp = await cli(args('code', '--import', '--answered-by', BY));
    expect(imp).toMatch(new RegExp(`1 bad answer\\(s\\) beyond the retry allowance of ${allowance} are not asked again \\(${RETRY_ALLOWANCE_EXHAUSTED}\\)`));
    const markers = () => w.f.tables.rt_alignments.filter((r) => r.run_id === codeI && r.error === RETRY_ALLOWANCE_EXHAUSTED);
    expect(markers()).toHaveLength(badKeys.length - allowance);
    expect((await fetchRun(w.f.db, codeI))!.status).toBe('collecting');           // the allowed ones are still to be re-asked
    // a second import writes nothing
    const n1 = counts(w);
    expect(await cli(args('code', '--import', '--answered-by', BY))).toMatch(/new 0 /);
    expect(counts(w)).toEqual(n1);
    expect(markers()).toHaveLength(badKeys.length - allowance);
    // the allowed re-asks (the marked key is not among them) are answered well
    expect(await cli(args('code', '--export', '--reask'))).toMatch(new RegExp(`re-ask round 2: ${allowance} requests \\(0 missing, ${allowance} bad`));
    answerPackets(out, codeI, 'code', { bad: badKeys });
    expect(await cli(args('code', '--import', '--answered-by', BY))).toMatch(new RegExp(`accepted ${keys.length - 1}, bad 0, final bad 1, missing 0; run status completed`));
    expect((await fetchRun(w.f.db, codeI))!.status).toBe('completed');
    expect(markers()).toHaveLength(badKeys.length - allowance);                    // no marker written twice
    const n2 = counts(w);
    expect(await cli(args('code', '--import', '--answered-by', BY))).toMatch(/already completed; nothing written/);
    expect(counts(w)).toEqual(n2);
  }, 60_000);
});
