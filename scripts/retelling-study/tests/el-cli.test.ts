/**
 * The elements command line on the in-memory database and a fake client: refusals, --estimate --dry-run (no API call, no write), the recorded
 * estimate, and the gate that holds --submit / --resume until the rt_elements migration is applied. No network, no real database.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { PILOT_SHA_RELATIVE_PATH } from '../lib/config';
import { fetchRun } from '../lib/engine';
import { main } from '../el/elements';
import { ENV, MODEL, PSHA, worldUpToS3 } from './v3-world';

const S2_ID = 'rt-s2-pilot-20261207';
const RUN = 'rt-el-pilot-20261211';
const root = mkdtempSync(path.join(os.tmpdir(), 'rt-el-root-'));
mkdirSync(path.dirname(path.join(root, PILOT_SHA_RELATIVE_PATH)), { recursive: true });
writeFileSync(path.join(root, PILOT_SHA_RELATIVE_PATH), `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);

async function cli() {
  const w = await worldUpToS3(() => { throw new Error('no align request expected'); });
  const logs: string[] = [];
  const nonSelect = () => w.f.ops.filter((o) => o.op !== 'select').length;
  const run = (argv: string, env: Record<string, string | undefined> = { ...ENV, RT_MODEL_ELEMENTS: MODEL }) =>
    main(argv.split(' '), { db: w.f.db, env, log: (l) => logs.push(l), makeClient: () => w.client.asClient(), now: w.ctx.now, sleep: async () => undefined, repoRoot: root });
  return { w, logs, run, nonSelect };
}
const elementsBatches = (w: Awaited<ReturnType<typeof cli>>['w']) => w.client.created.filter((b) => b.requests.some((r) => r.custom_id.startsWith('rt-el-')));

describe('elements command line', () => {
  it('--estimate --dry-run: no API call, no write, a cost estimate, and a note that the table is not there yet', async () => {
    const { w, logs, run, nonSelect } = await cli();
    w.f.missing.add('rt_elements');
    const before = nonSelect(), counted = w.client.countCalls, batches = w.client.created.length;
    await run(`--pilot --estimate --dry-run --budget-usd 3 --s2-run ${S2_ID} --input experiencer`);
    expect(nonSelect()).toBe(before);
    expect(w.client.countCalls).toBe(counted);
    expect(w.client.created).toHaveLength(batches);
    const text = logs.join('\n');
    expect(text).toMatch(/5 tellings to ask \(5 as the experiencer's own words/);
    expect(text).toMatch(/DRY RUN: nothing was written/);
    expect(text).toMatch(/rt_elements does not exist yet/);
    expect(await fetchRun(w.f.db, RUN)).toBeNull();
  });

  it('the default input is the whole transcript; --input experiencer needs the S2 run; anything else is refused', async () => {
    const { w, logs, run, nonSelect } = await cli();
    const before = nonSelect(), counted = w.client.countCalls;
    await run(`--pilot --estimate --dry-run --budget-usd 3 --s2-run ${S2_ID}`);              // S2 gives the sample and the exclusions only
    expect(logs.join('\n')).toMatch(/5 tellings to ask \(0 as the experiencer's own words from S2 run rt-s2-pilot-20261207, 5 as the whole transcript\)/);
    expect(nonSelect()).toBe(before);
    await expect(run('--pilot --estimate --dry-run --budget-usd 3 --input experiencer')).rejects.toThrow(/needs --s2-run/);
    await expect(run('--pilot --estimate --dry-run --budget-usd 3 --input half')).rejects.toThrow(/--input is 'whole' or 'experiencer'/);
    await expect(run('--pilot --submit --budget-usd 3 --input whole')).rejects.toThrow(/--input goes with --estimate only/);
    expect(w.client.countCalls).toBe(counted);
  });

  it('--estimate with a cap records the estimate as a stage-S3 run marked elements; no rt_elements row, no batch', async () => {
    const { w, logs, run } = await cli();
    await run(`--pilot --estimate --budget-usd 3 --s2-run ${S2_ID} --input experiencer`);
    const rec = (await fetchRun(w.f.db, RUN))!;
    expect(rec).toMatchObject({ stage: 'S3', status: 'estimated', model: MODEL });
    expect(rec.params).toMatchObject({ model_env: 'RT_MODEL_ELEMENTS', elements: { kind: 'nde-elements-v1' } });
    expect(Number(rec.budget_usd)).toBe(3);
    expect(w.f.tables.rt_elements ?? []).toHaveLength(0);
    expect(elementsBatches(w)).toHaveLength(0);
    expect(logs.join('\n')).toMatch(/--pilot --submit --budget-usd 3/);
    // the same estimate again writes nothing new
    await run(`--pilot --estimate --budget-usd 3 --s2-run ${S2_ID} --input experiencer`);
    expect(w.f.tables.rt_runs.filter((r) => r.id === RUN)).toHaveLength(1);
  });

  it('refuses: no model env, an unpriced model, no cap, two actions, a mode flag it does not have, a stored-run option on submit', async () => {
    const { w, run } = await cli();
    const counted = w.client.countCalls;
    await expect(run(`--pilot --estimate --dry-run --budget-usd 3 --s2-run ${S2_ID} --input experiencer`, ENV)).rejects.toThrow(/RT_MODEL_ELEMENTS/);
    await expect(run(`--pilot --estimate --dry-run --budget-usd 3 --s2-run ${S2_ID} --input experiencer`, { ...ENV, RT_MODEL_ELEMENTS: 'no-such-model' })).rejects.toThrow();
    await expect(run(`--pilot --estimate --s2-run ${S2_ID} --input experiencer`)).rejects.toThrow(/--budget-usd/);
    await expect(run(`--pilot --estimate --dry-run --s2-run ${S2_ID} --input experiencer`)).rejects.toThrow(/--budget-usd/);
    await expect(run('--pilot --estimate --submit')).rejects.toThrow(/exactly one/);
    await expect(run('--long-run --estimate')).rejects.toThrow();
    await expect(run('--pilot --submit --s2-run x --budget-usd 3')).rejects.toThrow(/--s2-run goes with --estimate only/);
    await expect(run('--pilot --resume --dry-run')).rejects.toThrow(/--dry-run only goes with --estimate/);
    expect(w.client.countCalls).toBe(counted);                           // none of them counted tokens (an API call)
  });

  it('--submit and --resume refuse while rt_elements is missing, and nothing is sent; --submit needs the recorded cap', async () => {
    const { w, run } = await cli();
    await run(`--pilot --estimate --budget-usd 3 --s2-run ${S2_ID} --input experiencer`);
    w.f.missing.add('rt_elements');
    await expect(run('--pilot --submit --budget-usd 3')).rejects.toThrow(/rt_elements does not exist yet: apply supabase\/migrations\/20261211_001_retelling_elements.sql/);
    await expect(run('--pilot --resume')).rejects.toThrow(/does not exist yet/);
    expect(elementsBatches(w)).toHaveLength(0);
    w.f.missing.delete('rt_elements');
    await expect(run('--pilot --submit --budget-usd 2')).rejects.toThrow(/differs from the cap recorded/);
    await expect(run('--pilot --submit')).rejects.toThrow(/--budget-usd/);
    expect(elementsBatches(w)).toHaveLength(0);
  });

  it('a model change after the estimate is refused', async () => {
    const { w, run } = await cli();
    await run(`--pilot --estimate --budget-usd 3 --s2-run ${S2_ID} --input experiencer`);
    const other = Object.keys((await import('../../../src/lib/ai/pricing')).MODEL_PRICES).find((k) => k !== MODEL)!;
    await expect(run('--pilot --submit --budget-usd 3', { ...ENV, RT_MODEL_ELEMENTS: other })).rejects.toThrow(/differs from the one run/);
    expect(elementsBatches(w)).toHaveLength(0);
  });
});
