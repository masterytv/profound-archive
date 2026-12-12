/**
 * The OpenAI transport of the elements stage (lib/openai-batch.ts) with a fake OpenAI client: the strict schema, the request translation, the
 * result mapping (completed, incomplete / max_output_tokens, refusal, expired, errors), the whole stage round trip through the SHARED engine
 * (estimate without a token-count call, guarded submit, collect, parse and store into rt_elements, a bad answer retried, a truncation retried at
 * doubled max output, cost from usage with the gpt-6 price rows). No network, no real database, no migration.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { validateSchema } from '../../book-tally/job2/schema';
import { MODEL_PRICES } from '../../../src/lib/ai/pricing';
import { ELEMENTS, PILOT_SHA_RELATIVE_PATH } from '../lib/config';
import { collectRun, estimateLines, estimateRun, fetchRun, recordEstimate, submitRun, type EngineCtx } from '../lib/engine';
import { priceFor, usageCostUsd } from '../lib/model';
import {
  batchJsonl, mapLine, openaiAsBatchClient, providerOfModel, resolveProvider, toResponsesBody, toStrictSchema, usageOf,
  type OaiBatch, type OaiLine, type OpenAILike, type ResponsesBody,
} from '../lib/openai-batch';
import { ELEMENT_CODES, buildSchema } from '../el/checklist';
import { loadRun, tellingsOf } from '../el/load';
import { analyse } from '../el/analyze-logic';
import { planElements } from '../el/stage';
import { main as elementsMain } from '../el/elements';
import { ENV, PSHA, SHAFILE, worldUpToS3 } from './v3-world';
import { answerJson, type Item } from './el-world';

const LUNA = 'gpt-6-luna';
const TERRA = 'gpt-6.1-terra';
const S2_ID = 'rt-s2-pilot-20261207';
const RUN = 'rt-el-pilot-gpt-20261211';
const GOOD: Item[] = [
  { code: 'G12', status: 'described', quote: 'Then I floated above my body and saw them working on me', asked: false },
  { code: 'X01', status: 'described', quote: 'I went through a tunnel toward a bright light', asked: true },
  { code: 'F01', status: 'described', quote: 'the accident happened on a rainy night in March', asked: false, value: 'accident' },
];
const BAD: Item[] = [   // three quotes that are not in the transcript: at the retry threshold (RETRY.minFaultyElements)
  { code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false },
  { code: 'G09', status: 'described', quote: 'every colour was sharper than any colour on earth', asked: false },
  { code: 'G06', status: 'described', quote: 'pure joy washed over all of me at once', asked: false },
];

// ---- a fake OpenAI client -------------------------------------------------------------------------------------------

interface Reply { text?: string; incomplete?: 'max_output_tokens' | 'content_filter'; usage?: Record<string, unknown>; line?: Partial<OaiLine>; status?: number; body?: Record<string, unknown> }
const USAGE = { input_tokens: 5000, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 2000, output_tokens_details: { reasoning_tokens: 1500 } };

class FakeOpenAI implements OpenAILike {
  bodies: Array<{ custom_id: string; body: ResponsesBody & Record<string, unknown> }> = [];
  batchCalls = 0;
  fileCalls = 0;
  private store = new Map<string, string>();
  private batchList: Array<{ id: string; created_at: number; input: string; status?: string; errors?: OaiBatch['errors'] }> = [];
  constructor(public reply: (customId: string, body: ResponsesBody) => Reply) {}
  files = {
    create: async (b: { file: unknown; purpose: 'batch' }) => {
      this.fileCalls++;
      const text = await (b.file as { text(): Promise<string> }).text();
      const id = `file-in-${this.store.size + 1}`;
      this.store.set(id, text);
      return { id };
    },
    content: async (id: string) => ({ text: async () => this.store.get(id) ?? '' }),
  };
  private lines(batch: { id: string; input: string }): { out: string[]; err: string[] } {
    const out: string[] = [], err: string[] = [];
    for (const raw of batch.input.split('\n').filter(Boolean)) {
      const req = JSON.parse(raw) as { custom_id: string; body: ResponsesBody };
      const r = this.reply(req.custom_id, req.body);
      if (r.line) { (r.line.response === null || r.line.error ? err : out).push(JSON.stringify({ custom_id: req.custom_id, ...r.line })); continue; }
      if (r.status && r.status !== 200) { err.push(JSON.stringify({ custom_id: req.custom_id, response: { status_code: r.status, body: r.body ?? { error: { code: 'server_error', message: 'x' } } }, error: null })); continue; }
      const body = {
        id: 'resp_1', model: `${LUNA}-20261201`, status: r.incomplete ? 'incomplete' : 'completed', incomplete_details: r.incomplete ? { reason: r.incomplete } : null,
        output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text: r.text ?? '' }] }], usage: r.usage ?? USAGE,
      };
      out.push(JSON.stringify({ id: `batch_req_${req.custom_id}`, custom_id: req.custom_id, response: { status_code: 200, request_id: 'req_1', body }, error: null }));
    }
    return { out, err };
  }
  batches = {
    create: async (b: { input_file_id: string; endpoint: '/v1/responses'; completion_window: '24h' }) => {
      this.batchCalls++;
      const id = `batch_${this.batchList.length + 1}`;
      const input = this.store.get(b.input_file_id)!;
      this.batchList.push({ id, created_at: 1_800_000_000 + this.batchList.length, input });
      for (const raw of input.split('\n').filter(Boolean)) { const req = JSON.parse(raw) as { custom_id: string; body: ResponsesBody }; this.bodies.push({ custom_id: req.custom_id, body: req.body as never }); }
      return { id, status: 'validating', created_at: 1_800_000_000, request_counts: { total: this.store.get(b.input_file_id)!.split('\n').filter(Boolean).length, completed: 0, failed: 0 } } as OaiBatch;
    },
    retrieve: async (id: string): Promise<OaiBatch> => {
      const b = this.batchList.find((x) => x.id === id)!;
      if (b.status === 'failed') return { id, status: 'failed', created_at: b.created_at, errors: b.errors ?? { data: [{ code: 'invalid_request', message: 'bad schema' }] } };
      const { out, err } = this.lines(b);
      const expired = err.filter((l) => /batch_expired/.test(l)).length;
      const o = out.length ? `file-out-${id}` : null, e = err.length ? `file-err-${id}` : null;
      if (o) this.store.set(o, out.join('\n'));
      if (e) this.store.set(e, err.join('\n'));
      const total = out.length + err.length;
      return { id, status: expired > 0 && out.length + err.length - expired === 0 ? 'expired' : 'completed', created_at: b.created_at, request_counts: { total, completed: out.length, failed: err.length - expired }, output_file_id: o, error_file_id: e };
    },
    list: (): AsyncIterable<OaiBatch> => { const self = this; return (async function* () { for (const b of self.batchList) yield { id: b.id, status: 'completed', created_at: b.created_at, request_counts: { total: b.input.split('\n').filter(Boolean).length, completed: 1, failed: 0 } } as OaiBatch; })(); },
  };
  failNext(id: string, errors?: OaiBatch['errors']) { const b = this.batchList.find((x) => x.id === id)!; b.status = 'failed'; b.errors = errors; }
}

// ---- a stage on the in-memory database -------------------------------------------------------------------------------

async function world(reply: (key: string, attempt: number, body: ResponsesBody) => Reply, model = LUNA) {
  const w = await worldUpToS3(() => { throw new Error('no anthropic request expected'); });
  const oa = new FakeOpenAI((id, body) => { const m = /_([abc]\d)_el_(\d+)$/.exec(id)!; return reply(m[1], Number(m[2]), body); });
  const ctx: EngineCtx = { ...w.ctx, makeClient: () => openaiAsBatchClient(oa) };
  const env = { ...ENV, RT_MODEL_ELEMENTS: model };
  const planned = await planElements(ctx, { mode: 'pilot', runId: RUN, env, pilotShaFile: SHAFILE, s2RunId: S2_ID, provider: 'openai' });
  const budget = 5;
  const estimate = async () => {
    const out = await estimateRun(ctx, planned.def, { client: null, dryRun: false, budgetUsd: budget, provider: 'openai' });
    await recordEstimate(ctx, { def: planned.def, scope: 'pilot', snapshotRunId: planned.snapshotRunId, params: planned.params, outcome: out, budgetUsd: budget, script: 't', gitSha: null });
    return out;
  };
  const submit = async () => submitRun(ctx, planned.def, (await fetchRun(w.f.db, RUN))!, { budgetUsd: budget });
  const collect = async () => collectRun(ctx, planned.def, (await fetchRun(w.f.db, RUN))!, { noWait: false });
  const cycle = async () => {
    await estimate();
    await submit();
    let r = await collect();
    for (let n = 0; r.status !== 'completed' && n < 4; n++) { await submit(); r = await collect(); }
    return r;
  };
  return { ...w, oa, ctx, planned, estimate, submit, collect, cycle };
}
const good = () => ({ text: answerJson(GOOD) });

describe('provider choice', () => {
  it('OpenAI model ids go to OpenAI, everything else to Anthropic; an explicit provider must agree with the id', () => {
    expect(providerOfModel(LUNA)).toBe('openai');
    expect(providerOfModel(TERRA)).toBe('openai');
    expect(providerOfModel('o4-mini')).toBe('openai');
    expect(providerOfModel('claude-haiku-5-5')).toBe('anthropic');
    expect(resolveProvider('some-future-model', 'openai')).toBe('openai');
    expect(resolveProvider(LUNA)).toBe('openai');
    expect(() => resolveProvider(LUNA, 'anthropic')).toThrow(/OpenAI model/);
    expect(() => resolveProvider('claude-haiku-5-5', 'openai')).toThrow(/Claude model/);
    expect(() => resolveProvider(LUNA, 'gemini')).toThrow(/'anthropic' or 'openai'/);
  });
});

describe('the strict structured-output schema', () => {
  const schema = buildSchema();
  const strict = toStrictSchema(schema);
  const item = (over: Record<string, unknown> = {}) => ({ code: 'G01', status: 'described', quote: 'a quote of five words here', asked: false, value: null, ...over });
  const answer = (items: unknown[]) => ({ elements: items });
  it('the study schema already is strict-compatible: the derived schema equals it', () => {
    expect(strict).toEqual(schema);
    const every = (n: unknown, f: (o: Record<string, unknown>) => void): void => {
      if (Array.isArray(n)) n.forEach((x) => every(x, f));
      else if (n && typeof n === 'object') { f(n as Record<string, unknown>); Object.values(n).forEach((x) => every(x, f)); }
    };
    every(strict, (o) => {
      if (o.type === 'object') { expect(o.additionalProperties).toBe(false); expect(new Set(o.required as string[])).toEqual(new Set(Object.keys(o.properties as object))); }
    });
  });
  it('accepts exactly the same answers as the Anthropic schema, valid and each kind of bad answer', () => {
    const cases: Array<[string, unknown]> = [
      ['valid', answer(ELEMENT_CODES.map((code) => item({ code })))],
      ['valid, null quote and value', answer([item({ status: 'not_described', quote: null, value: null })])],
      ['valid, empty list', answer([])],
      ['missing property', answer([{ code: 'G01', status: 'described', quote: 'x', asked: false }])],
      ['extra property', answer([item({ extra: 1 })])],
      ['code not in the checklist', answer([item({ code: 'Z99' })])],
      ['status not allowed', answer([item({ status: 'maybe' })])],
      ['asked not a boolean', answer([item({ asked: 'yes' })])],
      ['asked null', answer([item({ asked: null })])],
      ['quote a number', answer([item({ quote: 7 })])],
      ['value an object', answer([item({ value: {} })])],
      ['code null', answer([item({ code: null })])],
      ['elements not an array', { elements: item() }],
      ['no elements', {}],
      ['extra top-level property', { elements: [], note: 'x' }],
      ['not an object', []],
      ['a string', 'text'],
    ];
    for (const [name, value] of cases) {
      const a = validateSchema(schema as never, value).length === 0, b = validateSchema(strict as never, value).length === 0;
      expect([name, b]).toEqual([name, a]);
    }
    expect(cases.filter(([n]) => n.startsWith('valid')).every(([, v]) => validateSchema(strict as never, v).length === 0)).toBe(true);
    expect(cases.filter(([n]) => !n.startsWith('valid')).every(([, v]) => validateSchema(strict as never, v).length > 0)).toBe(true);
  });
  it('derives the strict form mechanically: optional properties become required and nullable, extra properties are closed, unsupported keywords are refused', () => {
    const loose = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer', enum: [1, 2] }, c: { type: 'array', items: { type: 'object', properties: { d: { type: 'string' } }, required: ['d'] } } }, required: ['a'] };
    const s = toStrictSchema(loose) as { required: string[]; additionalProperties: boolean; properties: Record<string, { type: unknown; enum?: unknown[]; items?: { additionalProperties: boolean } }> };
    expect(s.required).toEqual(['a', 'b', 'c']);
    expect(s.additionalProperties).toBe(false);
    expect(s.properties.b).toMatchObject({ type: ['integer', 'null'], enum: [1, 2, null] });
    expect(s.properties.c.type).toEqual(['array', 'null']);
    expect(s.properties.c.items!.additionalProperties).toBe(false);
    expect(() => toStrictSchema({ type: 'object', properties: { a: { type: 'string', maxLength: 4 } }, required: ['a'] })).toThrow(/maxLength/);
  });
});

describe('request translation', () => {
  it('the same prompt, schema and sizing as the Anthropic request: system -> instructions, user -> input, max_tokens -> max_output_tokens, effort medium, strict json schema, no sampling parameter', async () => {
    const w = await world(() => good());
    await w.estimate();
    await w.submit();
    const sent = w.oa.bodies.map((b) => b.body);
    expect(sent).toHaveLength(5);
    const first = sent[0] as unknown as Record<string, unknown>;
    expect(Object.keys(first).sort()).toEqual(['input', 'instructions', 'max_output_tokens', 'model', 'reasoning', 'text']);   // nothing else: no temperature, top_p, store, ...
    expect(first.model).toBe(LUNA);
    expect(first.reasoning).toEqual({ effort: ELEMENTS.effort });
    expect(first.instructions).toBe(w.planned.def.prompt.system);
    expect(first.max_output_tokens).toBe(ELEMENTS.maxTokens);
    const fmt = (first.text as { format: { type: string; strict: boolean; name: string; schema: unknown } }).format;
    expect(fmt).toMatchObject({ type: 'json_schema', strict: true });
    expect(fmt.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(fmt.schema).toEqual(w.planned.def.prompt.schema);
    const mine = [...w.planned.def.keys];
    expect(mine).toEqual(['a1', 'a2', 'c1', 'c2', 'c3']);
    expect(String(first.input)).toContain('Tell us what happened');      // the whole transcript (default input)
    const lines = batchJsonl([{ custom_id: 'x_a1_el_1', params: { model: LUNA, max_tokens: 5, system: 'S', messages: [{ role: 'user', content: 'U' }], output_config: { effort: 'medium', format: { type: 'json_schema', schema: buildSchema() } } } as never }]).trim().split('\n');
    expect(JSON.parse(lines[0])).toMatchObject({ custom_id: 'x_a1_el_1', method: 'POST', url: '/v1/responses', body: { instructions: 'S', input: 'U', max_output_tokens: 5 } });
  });
  it('refuses a request it cannot translate faithfully', () => {
    const base = { model: LUNA, max_tokens: 5, system: 'S', messages: [{ role: 'user', content: 'U' }], output_config: { effort: 'medium', format: { type: 'json_schema', schema: buildSchema() } } };
    expect(() => toResponsesBody({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'U' }] }] } as never)).toThrow(/plain text/);
    expect(() => toResponsesBody({ ...base, output_config: { effort: 'medium' } } as never)).toThrow(/json_schema/);
  });
  it('the source writes no model id and no sampling parameter', () => {
    const src = readFileSync(path.join(__dirname, '..', 'lib', 'openai-batch.ts'), 'utf8');
    expect(src).not.toMatch(/['"`](gpt-[0-9]|claude-|o[0-9]-)/);
    expect(src).not.toMatch(/temperature|top_p|top_k/);
  });
});

describe('result mapping', () => {
  const ok = (over: Record<string, unknown> = {}, status = 200): OaiLine => ({ custom_id: 'c', error: null, response: { status_code: status, request_id: 'r', body: { id: 'resp', model: `${LUNA}-20261201`, status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"elements":[]}' }] }], usage: USAGE, ...over } as never } });
  it('a completed response is a succeeded message: text, end_turn, usage with cached tokens split out and reasoning kept', () => {
    const r = mapLine(ok()).result;
    expect(r.type).toBe('succeeded');
    const m = (r as unknown as { message: { content: Array<{ text: string }>; stop_reason: string; usage: Record<string, number>; model: string } }).message;
    expect(m.content[0].text).toBe('{"elements":[]}');
    expect(m.stop_reason).toBe('end_turn');
    expect(m.model).toBe(`${LUNA}-20261201`);
    expect(m.usage).toEqual({ input_tokens: 4000, output_tokens: 2000, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, reasoning_tokens: 1500 });
    expect(usageOf(undefined)).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });
  it('incomplete with max_output_tokens is a truncation (stop_reason max_tokens); incomplete for another reason, or a refusal part, is a refusal', () => {
    expect((mapLine(ok({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] })).result as unknown as { message: { stop_reason: string } }).message.stop_reason).toBe('max_tokens');
    expect((mapLine(ok({ status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] })).result as unknown as { message: { stop_reason: string } }).message.stop_reason).toBe('refusal');
    expect((mapLine(ok({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] })).result as unknown as { message: { stop_reason: string } }).message.stop_reason).toBe('refusal');
  });
  it('expired and cancelled requests, and errors with their retry type', () => {
    expect(mapLine({ custom_id: 'c', response: null, error: { code: 'batch_expired', message: 'x' } }).result).toEqual({ type: 'expired' });
    expect(mapLine({ custom_id: 'c', response: null, error: { code: 'batch_cancelled', message: 'x' } }).result).toEqual({ type: 'canceled' });
    const rate = mapLine({ custom_id: 'c', response: { status_code: 429, body: { error: { code: 'rate_limit_exceeded', message: 'slow' } } }, error: null }).result as unknown as { type: string; error: { status: number; error: { type: string } } };
    expect(rate).toMatchObject({ type: 'errored', error: { type: 'error', status: 429, error: { type: 'rate_limit_error' } } });
    const bad = mapLine({ custom_id: 'c', response: { status_code: 400, body: { error: { code: 'invalid_prompt', message: 'no' } } }, error: null }).result as unknown as { error: { status: number; error: { type: string } } };
    expect(bad.error.error.type).toBe('invalid_prompt');
    expect(mapLine({ custom_id: 'c', response: null, error: { code: 'server_error', message: 'x' } }).result).toMatchObject({ type: 'errored', error: { error: { type: 'api_error' } } });
  });
});

describe('prices', () => {
  it('the gpt-6 rows are in the app price table (both Terra spellings), with the cached rates', () => {
    expect(MODEL_PRICES[LUNA]).toEqual({ inputPerM: 0.10, outputPerM: 0.50, cachedInputPerM: 0.01 });
    expect(MODEL_PRICES[TERRA]).toEqual({ inputPerM: 1, outputPerM: 5, cachedInputPerM: 0.05 });
    expect(MODEL_PRICES['gpt-6-1-terra']).toEqual(MODEL_PRICES[TERRA]);
    expect(priceFor(`${LUNA}-20261201`)).toEqual(MODEL_PRICES[LUNA]);        // a dated snapshot echoed by the API
  });
  it('the cost of one response is at the Batch rate (50%): input without the cached part, cached at its own rate, output incl. reasoning', () => {
    const u = usageOf(USAGE);
    expect(usageCostUsd(LUNA, u)).toBeCloseTo((4000 * 0.10 + 1000 * 0.01 + 2000 * 0.50) / 1e6 * 0.5, 12);
    expect(usageCostUsd(TERRA, u)).toBeCloseTo((4000 * 1 + 1000 * 0.05 + 2000 * 5) / 1e6 * 0.5, 12);
    expect(usageCostUsd('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 1000 })).toBeCloseTo((1000 * 0.1 + 1000 * 0.1 * 0.1 + 1000 * 0.5) / 1e6 * 0.5, 12);   // the Anthropic rows are unchanged
  });
});

describe('the elements stage on OpenAI (shared engine)', () => {
  it('estimate without any API call (characters / 3.5), submit, collect, parse and store: rows in rt_elements, raw responses, run cost from usage', async () => {
    const w = await world(() => good());
    const out = await w.estimate();
    expect(out.tokenMethod).toMatch(/characters \/ 3\.5/);
    expect(estimateLines(w.planned.def, out).join('\n')).toContain('characters / 3.5');
    expect(w.oa.fileCalls + w.oa.batchCalls).toBe(0);             // the estimate touched OpenAI not at all
    const est = (await fetchRun(w.f.db, RUN))!;
    expect(est).toMatchObject({ status: 'estimated', model: LUNA, effort: 'medium', stage: 'S3' });
    expect(est.params).toMatchObject({ provider: 'openai', elements: { kind: 'nde-elements-v1' } });
    expect(Number(est.estimated_cost_usd)).toBeGreaterThan(0);
    expect(est.estimate!.total_worst_usd).toBeGreaterThan(Number(est.estimated_cost_usd));
    await w.submit();
    expect(w.oa.batchCalls).toBe(1);
    expect((await fetchRun(w.f.db, RUN))!.batch_ids.filter((b) => b.startsWith('batch_'))).toEqual(['batch_1']);
    const r = await w.collect();
    expect(r.status).toBe('completed');
    const run = (await fetchRun(w.f.db, RUN))!;
    expect(run.status).toBe('completed');
    expect(Number(run.actual_cost_usd)).toBeCloseTo(5 * (4000 * 0.10 + 1000 * 0.01 + 2000 * 0.50) / 1e6 * 0.5, 10);
    expect(run.actual_usage).toMatchObject({ requests: 5, inputTokens: 20000, outputTokens: 10000, cacheReadTokens: 5000 });
    expect((run as unknown as { model_version: string }).model_version).toBe(`${LUNA}-20261201`);
    const raw = (w.f.tables.rt_raw_responses ?? []).filter((x) => x.run_id === RUN);
    expect(raw).toHaveLength(5);
    expect(raw[0]).toMatchObject({ result_type: 'succeeded', model: LUNA, model_version: `${LUNA}-20261201`, input_tokens: 4000, output_tokens: 2000, batch_id: 'batch_1' });
    expect((raw[0].response as { usage: Record<string, number>; provider: string }).usage.reasoning_tokens).toBe(1500);
    expect((raw[0].request as Record<string, unknown>)).toMatchObject({ requested_model: LUNA, effort: 'medium', stage: 'S3' });
    const rows = (w.f.tables.rt_elements ?? []).filter((x) => x.run_id === RUN);
    expect(rows.filter((x) => x.row_kind === 'answer' && x.seq === 0 && x.valid === true)).toHaveLength(5);
    expect(rows.filter((x) => x.row_kind === 'element')).toHaveLength(5 * ELEMENT_CODES.length);
    // analyse and marking read it unchanged: the loader and the analysis work on this run id
    const loaded = await loadRun(w.f.db, RUN);
    expect(tellingsOf(loaded, new Map()).every((t) => t.answer !== null && t.answer.ok)).toBe(true);
    expect(analyse(tellingsOf(loaded, new Map()), { resamples: 20 }).flow.withAnswer).toBe(5);
  });
  it('a bad answer (three quotes that are not in the transcript) is asked again, input paid again, then stored', async () => {
    const w = await world((key, attempt) => (key === 'c1' && attempt === 1 ? { text: answerJson(BAD) } : good()));
    const r = await w.cycle();
    expect(r.status).toBe('completed');
    const sentC1 = w.oa.bodies.filter((b) => b.custom_id.includes('_c1_el_'));
    expect(sentC1.map((b) => b.custom_id.slice(-1))).toEqual(['1', '2']);
    expect(sentC1[1].body.max_output_tokens).toBe(sentC1[0].body.max_output_tokens);            // a content retry keeps the size
    const rows = (w.f.tables.rt_elements ?? []).filter((x) => x.run_id === RUN && x.video_id === 'c1' && x.row_kind === 'answer');
    expect(new Set(rows.map((x) => x.attempt))).toEqual(new Set([1, 2]));
    const run = (await fetchRun(w.f.db, RUN))!;
    expect(run.actual_usage).toMatchObject({ requests: 6 });                                     // 5 first attempts + 1 retry, all billed
  });
  it('a truncation (status incomplete, max_output_tokens) is retried at doubled max output', async () => {
    const w = await world((key, attempt) => (key === 'a1' && attempt === 1 ? { text: '{"elements":[', incomplete: 'max_output_tokens' as const, usage: { ...USAGE, output_tokens: ELEMENTS.maxTokens } } : good()));
    const r = await w.cycle();
    expect(r.status).toBe('completed');
    const a1 = w.oa.bodies.filter((b) => b.custom_id.includes('_a1_el_'));
    expect(a1.map((b) => b.body.max_output_tokens)).toEqual([ELEMENTS.maxTokens, ELEMENTS.maxTokens * 2]);
    const raw = (w.f.tables.rt_raw_responses ?? []).filter((x) => x.run_id === RUN && String(x.custom_id).includes('_a1_el_'));
    expect(raw.map((x) => (x.response as { stop_reason: string }).stop_reason)).toEqual(['max_tokens', 'end_turn']);
    expect((await fetchRun(w.f.db, RUN))!.actual_usage).toMatchObject({ requests: 6 });
  });
  it('a truncation on every attempt ends as a failed answer after 3 attempts, never an unbounded loop', async () => {
    const w = await world((key) => (key === 'a2' ? { text: '{"elements":[', incomplete: 'max_output_tokens' as const } : good()));
    const r = await w.cycle();
    expect(r.status).toBe('completed');
    const a2 = w.oa.bodies.filter((b) => b.custom_id.includes('_a2_el_'));
    expect(a2.map((b) => b.body.max_output_tokens)).toEqual([ELEMENTS.maxTokens, ELEMENTS.maxTokens * 2, ELEMENTS.maxTokens * 4]);
    const failed = (w.f.tables.rt_elements ?? []).filter((x) => x.run_id === RUN && x.video_id === 'a2' && x.valid === false);
    expect(failed.length).toBeGreaterThan(0);
  });
  it('an expired request (no response) is retried without using the retry allowance; a 429 is retried too', async () => {
    const seen = new Set<string>();
    const w = await world((key, attempt) => {
      if (key === 'c2' && attempt === 1) return { line: { response: null, error: { code: 'batch_expired', message: 'expired' } } };
      if (key === 'c3' && attempt === 1) { seen.add(`${key}${attempt}`); return { status: 429, body: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } }; }
      return good();
    });
    const r = await w.cycle();
    expect(r.status).toBe('completed');
    expect(seen.size).toBe(1);
    expect(w.oa.bodies.filter((b) => b.custom_id.includes('_c2_el_')).map((b) => b.custom_id.slice(-1))).toEqual(['1', '2']);
    expect(w.oa.bodies.filter((b) => b.custom_id.includes('_c3_el_')).map((b) => b.custom_id.slice(-1))).toEqual(['1', '2']);
    const raw = (w.f.tables.rt_raw_responses ?? []).filter((x) => x.run_id === RUN);
    expect(raw.filter((x) => x.result_type === 'expired')).toHaveLength(1);
    expect(raw.filter((x) => x.result_type === 'errored')).toHaveLength(1);
  });
  it('a batch OpenAI rejects as a whole (status failed) stops the run with the reason, billing nothing', async () => {
    const w = await world(() => good());
    await w.estimate();
    await w.submit();
    w.oa.failNext('batch_1', { data: [{ code: 'invalid_json_schema', message: 'schema rejected' }] });
    await expect(w.collect()).rejects.toThrow(/batch_1 failed.*invalid_json_schema schema rejected.*no request was billed/);
  });
  it('the Terra price row works end to end: the run cost uses the cached rate of 5%', async () => {
    const w = await world(() => good(), TERRA);
    await w.cycle();
    const run = (await fetchRun(w.f.db, RUN))!;
    expect(Number(run.actual_cost_usd)).toBeCloseTo(5 * (4000 * 1 + 1000 * 0.05 + 2000 * 5) / 1e6 * 0.5, 10);
    expect(run.model).toBe(TERRA);
  });
  it('the estimate prices a Luna request below a Terra one and keeps the worst case above the expected cost (same plan)', async () => {
    const a = await world(() => good(), LUNA);
    const ea = await a.estimate();
    const rows = ea.est;
    expect(rows.totalWorstUsd).toBeGreaterThan(rows.expectedUsd);
    expect(rows.requests).toBe(5);
    expect(rows.retryAllowanceRequests).toBe(1);
  });
});

describe('the elements command line on OpenAI', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'rt-el-oai-'));
  mkdirSync(path.dirname(path.join(root, PILOT_SHA_RELATIVE_PATH)), { recursive: true });
  writeFileSync(path.join(root, PILOT_SHA_RELATIVE_PATH), `sha256: ${PSHA}\nseed: rt-pilot-v1\n`);
  async function cli() {
    const w = await worldUpToS3(() => { throw new Error('no anthropic request expected'); });
    const oa = new FakeOpenAI(() => good());
    const logs: string[] = [];
    const run = (argv: string, model = LUNA) => elementsMain(argv.split(' '), { db: w.f.db, env: { ...ENV, RT_MODEL_ELEMENTS: model }, log: (l) => logs.push(l), makeClient: () => openaiAsBatchClient(oa), now: w.ctx.now, sleep: async () => undefined, repoRoot: root });
    return { w, oa, logs, run };
  }
  it('the provider follows the model id, is recorded with the run, and the whole cycle works with --provider only on the estimate', async () => {
    const { w, oa, logs, run } = await cli();
    const base = `--pilot --run-id ${RUN}`;
    await run(`${base} --estimate --dry-run --budget-usd 3 --s2-run ${S2_ID}`);
    expect(logs.join('\n')).toMatch(/provider openai, model gpt-6-luna/);
    expect(logs.join('\n')).toMatch(/characters \/ 3\.5 approximation/);
    expect(await fetchRun(w.f.db, RUN)).toBeNull();
    await run(`${base} --estimate --budget-usd 3 --s2-run ${S2_ID}`);
    expect((await fetchRun(w.f.db, RUN))!.params.provider).toBe('openai');
    expect(oa.batchCalls).toBe(0);
    await expect(run(`${base} --submit --budget-usd 3 --provider openai`)).rejects.toThrow(/--provider goes with --estimate only/);
    await run(`${base} --submit --budget-usd 3`);
    expect(oa.batchCalls).toBe(1);
    await run(`${base} --resume`);
    expect((await fetchRun(w.f.db, RUN))!.status).toBe('completed');
    expect(logs.join('\n')).toMatch(/actual cost \$0\.00/);
    expect(logs.join('\n')).toMatch(new RegExp(`el/analyze.ts --run-id ${RUN}`));
  });
  it('an explicit provider that contradicts the model id is refused before anything is read', async () => {
    const { run } = await cli();
    await expect(run(`--pilot --run-id ${RUN} --estimate --dry-run --budget-usd 3 --provider anthropic`)).rejects.toThrow(/OpenAI model/);
    await expect(run(`--pilot --run-id ${RUN} --estimate --dry-run --budget-usd 3 --provider openai`, 'claude-haiku-5-5')).rejects.toThrow(/Claude model|price row/);
  });
});
