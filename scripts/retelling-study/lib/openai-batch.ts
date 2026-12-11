/**
 * The OpenAI transport of the paid stages: the Anthropic-shaped surface the engine uses (lib/engine.ts, lib/batch-rt.ts and book-tally's
 * lib/batch.ts call `client.messages.batches.create / retrieve / list / results`), implemented over the OpenAI Batch API
 * (/v1/responses). Everything else of the engine is unchanged and shared: the request builder (BuiltRequest params), the pending markers, the
 * guarded submit, the custom ids, the retry rules (a cut-off answer is stop_reason 'max_tokens' here too), the raw responses, the
 * parse and the cost accounting. This file only translates at the two edges:
 *
 *   request  Anthropic params {model, max_tokens, system, messages, output_config{effort, format{schema}}}
 *            -> /v1/responses body {model, instructions, input, max_output_tokens, reasoning{effort}, text.format json_schema strict}
 *   result   one line of the batch output / error file -> Anthropic-shaped batch result:
 *              HTTP 200, status completed        -> succeeded, stop_reason end_turn, content [{type:'text'}]
 *              HTTP 200, incomplete (max_output_tokens) -> succeeded with stop_reason 'max_tokens' (the engine retries it at doubled max tokens)
 *              HTTP 200, incomplete (content_filter) / refusal part -> stop_reason 'refusal'
 *              error line batch_expired / batch_cancelled -> expired / canceled (unbilled, retried freely)
 *              anything else                      -> errored (rate_limit_exceeded -> rate_limit_error, server_error -> api_error, 5xx retryable)
 *            usage: input_tokens EXCLUDES cached tokens and cache_read_input_tokens holds them (the Anthropic convention the price code expects);
 *            output_tokens includes reasoning tokens (billed as output); reasoning_tokens is kept as an extra field.
 *
 * Keys: OPENAI_API_KEY from the environment by name. No sampling parameter is sent. Model ids are never written here.
 */
import OpenAI, { toFile } from 'openai';
import type Anthropic from '@anthropic-ai/sdk';
import type { BatchRequest } from '../../book-tally/lib/batch';
import { requireEnv, type Env } from './env';

export type Provider = 'anthropic' | 'openai';

/** The provider of a model id: OpenAI ids (gpt-*, o<digit>*, chatgpt-*) go to OpenAI, everything else to Anthropic. */
export function providerOfModel(model: string): Provider {
  return /^(gpt-|o[0-9]|chatgpt-)/i.test(model) ? 'openai' : 'anthropic';
}

/** The provider to use: the explicit `--provider` (which must agree with an unmistakable model prefix) or the model's own. */
export function resolveProvider(model: string, explicit?: string): Provider {
  const own = providerOfModel(model);
  if (explicit === undefined) return own;
  if (explicit !== 'anthropic' && explicit !== 'openai') throw new Error(`--provider is 'anthropic' or 'openai', not "${explicit}"`);
  if (explicit === 'anthropic' && own === 'openai') throw new Error(`model "${model}" is an OpenAI model; --provider anthropic cannot send it to Anthropic`);
  if (explicit === 'openai' && /^claude-/i.test(model)) throw new Error(`model "${model}" is a Claude model; --provider openai cannot send it to OpenAI`);
  return explicit;
}

// ---- the strict structured-output schema ----------------------------------------------------------------------------

type Json = Record<string, unknown>;
const UNSUPPORTED = ['minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'uniqueItems', 'default', 'oneOf', 'allOf', 'not', 'patternProperties'];

/**
 * The schema OpenAI strict mode takes, derived mechanically from the stage's schema: every object lists ALL its properties as required, has
 * additionalProperties false, and an optional property becomes nullable (type array with "null"). Keywords strict mode does not support are
 * refused (never silently dropped: dropping one would change which answers are accepted). The study's schema (el/checklist.ts buildSchema) is
 * already in this shape, so the result is deep-equal to it: tests/openai-batch.test.ts proves that and that both accept the same answers.
 */
export function toStrictSchema(schema: Json): Json {
  const walk = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map((x, i) => walk(x, `${path}[${i}]`));
    if (node === null || typeof node !== 'object') return node;
    const o = node as Json;
    for (const k of UNSUPPORTED) if (k in o) throw new Error(`schema keyword "${k}" at ${path || '/'} is not supported by OpenAI strict mode`);
    const out: Json = {};
    for (const [k, v] of Object.entries(o)) out[k] = k === 'properties' || k === 'items' || k === '$defs' || k === 'anyOf' ? walkChildren(k, v, path) : v;
    if (out.type === 'object' || (Array.isArray(out.type) && out.type.includes('object'))) {
      const props = (out.properties ?? {}) as Record<string, Json>;
      const required = new Set<string>(Array.isArray(out.required) ? (out.required as string[]) : []);
      const fixed: Record<string, unknown> = {};
      for (const [name, p] of Object.entries(props)) {
        fixed[name] = required.has(name) ? p : makeNullable(p as Json);
      }
      out.properties = fixed;
      out.required = Object.keys(fixed);
      out.additionalProperties = false;
    }
    return out;
  };
  const walkChildren = (k: string, v: unknown, path: string): unknown => {
    if (k === 'properties' || k === '$defs') return Object.fromEntries(Object.entries(v as Json).map(([n, c]) => [n, walk(c, `${path}/${n}`)]));
    return walk(v, `${path}/${k}`);
  };
  return walk(schema, '') as Json;
}

function makeNullable(p: Json): Json {
  const t = p.type;
  if (Array.isArray(t)) return t.includes('null') ? p : { ...p, type: [...t, 'null'] };
  if (typeof t === 'string') return { ...p, type: [t, 'null'], ...(Array.isArray(p.enum) && !p.enum.includes(null) ? { enum: [...p.enum, null] } : {}) };
  return p;
}

// ---- request translation ------------------------------------------------------------------------------------------

/** The name OpenAI wants for the schema (letters, digits, underscore, dash). */
export const OPENAI_SCHEMA_NAME = 'rt_structured_answer';

export interface ResponsesBody {
  model: string;
  instructions: string;
  input: string;
  max_output_tokens: number;
  reasoning: { effort: string };
  text: { format: { type: 'json_schema'; name: string; strict: true; schema: Json } };
}

/** One built request (Anthropic params) as the /v1/responses body. */
export function toResponsesBody(p: BatchRequest['params']): ResponsesBody {
  const system = typeof p.system === 'string' ? p.system : (p.system ?? []).map((b) => b.text).join('\n\n');
  const first = p.messages[0];
  if (p.messages.length !== 1 || first.role !== 'user' || typeof first.content !== 'string') throw new Error('the OpenAI transport takes one user message of plain text');
  const oc = p.output_config as { effort?: string; format?: { type?: string; schema?: Json } } | undefined;
  if (!oc?.format?.schema || oc.format.type !== 'json_schema') throw new Error('the request has no json_schema output format');
  if (!oc.effort) throw new Error('the request has no effort');
  return {
    model: p.model, instructions: system, input: first.content, max_output_tokens: p.max_tokens, reasoning: { effort: oc.effort },
    text: { format: { type: 'json_schema', name: OPENAI_SCHEMA_NAME, strict: true, schema: toStrictSchema(oc.format.schema) } },
  };
}

/** The JSONL of a batch input file. */
export function batchJsonl(requests: ReadonlyArray<BatchRequest>): string {
  return requests.map((r) => JSON.stringify({ custom_id: r.custom_id, method: 'POST', url: '/v1/responses', body: toResponsesBody(r.params) })).join('\n') + '\n';
}

// ---- result translation ---------------------------------------------------------------------------------------------

interface OaiUsage { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number } }
interface OaiResponse {
  id?: string; model?: string; status?: string; error?: { code?: string; message?: string } | null; incomplete_details?: { reason?: string } | null; usage?: OaiUsage | null;
  output?: Array<{ type: string; content?: Array<{ type: string; text?: string; refusal?: string }> }>;
}
export interface OaiLine {
  id?: string;
  custom_id: string;
  response?: { status_code?: number; request_id?: string; body?: OaiResponse | { error?: { code?: string; type?: string; message?: string } } } | null;
  error?: { code?: string; message?: string } | null;
}

const ERROR_TYPE: Record<string, string> = { rate_limit_exceeded: 'rate_limit_error', server_error: 'api_error', service_unavailable: 'api_error', overloaded: 'overloaded_error' };

/** Anthropic-shaped usage from an OpenAI one (see the header). */
export function usageOf(u: OaiUsage | null | undefined): Record<string, number> {
  const cached = u?.input_tokens_details?.cached_tokens ?? 0;
  return {
    input_tokens: Math.max(0, (u?.input_tokens ?? 0) - cached), output_tokens: u?.output_tokens ?? 0,
    cache_read_input_tokens: cached, cache_creation_input_tokens: 0, reasoning_tokens: u?.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

export type Result = { type: 'succeeded'; message: Record<string, unknown> } | { type: 'errored'; error: Record<string, unknown> } | { type: 'canceled' } | { type: 'expired' };
export interface ResultItem { custom_id: string; result: Result }

const errored = (type: string, message: string, status?: number): Result => ({ type: 'errored', error: { type: 'error', ...(status !== undefined ? { status } : {}), error: { type, message } } });

/** One line of the batch output or error file as an Anthropic-shaped batch result. */
export function mapLine(line: OaiLine): ResultItem {
  const id = line.custom_id;
  const res = line.response;
  if (!res || res.body === undefined) {
    const code = line.error?.code ?? '';
    if (code === 'batch_expired') return { custom_id: id, result: { type: 'expired' } };
    if (code === 'batch_cancelled' || code === 'batch_canceled') return { custom_id: id, result: { type: 'canceled' } };
    return { custom_id: id, result: errored(ERROR_TYPE[code] ?? (code || 'api_error'), line.error?.message ?? 'no response', undefined) };
  }
  const status = res.status_code ?? 0;
  const body = res.body as OaiResponse & { error?: { code?: string; type?: string; message?: string } | null };
  if (status !== 200) {
    const code = body.error?.code ?? body.error?.type ?? '';
    return { custom_id: id, result: errored(ERROR_TYPE[code] ?? (code || 'api_error'), body.error?.message ?? `HTTP ${status}`, status) };
  }
  if (body.status === 'failed' || (body.error && body.status !== 'incomplete')) {
    const code = body.error?.code ?? 'api_error';
    return { custom_id: id, result: errored(ERROR_TYPE[code] ?? code, body.error?.message ?? 'response failed', 500) };
  }
  let text = '';
  let refused = false;
  for (const item of body.output ?? []) if (item.type === 'message') for (const c of item.content ?? []) { if (c.type === 'output_text') text += c.text ?? ''; if (c.type === 'refusal') refused = true; }
  let stop: string;
  if (body.status === 'incomplete') stop = body.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'refusal';
  else stop = refused ? 'refusal' : 'end_turn';
  return {
    custom_id: id,
    result: {
      type: 'succeeded',
      message: { id: body.id ?? null, type: 'message', role: 'assistant', model: body.model ?? null, content: [{ type: 'text', text }], stop_reason: stop, stop_sequence: null, usage: usageOf(body.usage), provider: 'openai' },
    },
  };
}

// ---- the client ---------------------------------------------------------------------------------------------------

/** The part of the OpenAI SDK this file uses (a fake implements it in the tests). */
export interface OpenAILike {
  files: {
    create(body: { file: unknown; purpose: 'batch' }): Promise<{ id: string }>;
    content(fileId: string): Promise<{ text(): Promise<string> }>;
  };
  batches: {
    create(body: { input_file_id: string; endpoint: '/v1/responses'; completion_window: '24h' }, options?: { maxRetries?: number }): Promise<OaiBatch>;
    retrieve(id: string): Promise<OaiBatch>;
    list(params?: { limit?: number }): AsyncIterable<OaiBatch>;
  };
}
export interface OaiBatch {
  id: string;
  status: string;
  created_at: number;
  request_counts?: { total?: number; completed?: number; failed?: number } | null;
  output_file_id?: string | null;
  error_file_id?: string | null;
  errors?: { data?: Array<{ code?: string; message?: string }> } | null;
}

const ENDED = new Set(['completed', 'failed', 'expired', 'cancelled', 'canceled']);

function asMessageBatch(b: OaiBatch, requested?: number): Anthropic.Messages.MessageBatch {
  const total = b.request_counts?.total ?? requested ?? 0;
  const done = b.request_counts?.completed ?? 0;
  const failed = b.request_counts?.failed ?? 0;
  const ended = ENDED.has(b.status);
  const cancelled = b.status === 'cancelled' || b.status === 'canceled';
  const rest = Math.max(0, total - done - failed);
  return {
    id: b.id, type: 'message_batch', processing_status: ended ? 'ended' : 'in_progress',
    // what an ended batch did not complete or fail is expired (the 24 h window ran out) or canceled: its lines are in the error file
    request_counts: { processing: ended ? 0 : rest, succeeded: done, errored: failed, expired: ended && !cancelled ? rest : 0, canceled: ended && cancelled ? rest : 0 },
    created_at: new Date(b.created_at * 1000).toISOString(), ended_at: ended ? new Date().toISOString() : null, expires_at: new Date((b.created_at + 86400) * 1000).toISOString(),
    cancel_initiated_at: null, results_url: null, archived_at: null,
  } as unknown as Anthropic.Messages.MessageBatch;
}

const parseJsonl = (text: string): OaiLine[] => text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as OaiLine);

/**
 * An object with the Anthropic client's batch surface, over the OpenAI Batch API. Typed as Anthropic so the shared engine takes it unchanged;
 * only `messages.batches.{create,retrieve,list,results}` exist (the engine calls nothing else; `messages.countTokens` is never used on this
 * path: the estimate counts characters / 3.5, see lib/engine.ts estimateRun).
 */
export function openaiAsBatchClient(oa: OpenAILike): Anthropic {
  const batches = {
    async create(body: { requests: BatchRequest[] }, options?: { maxRetries?: number }) {
      const jsonl = batchJsonl(body.requests);
      const file = await oa.files.create({ file: await toFile(Buffer.from(jsonl, 'utf8'), 'requests.jsonl'), purpose: 'batch' });
      const b = await oa.batches.create({ input_file_id: file.id, endpoint: '/v1/responses', completion_window: '24h' }, { maxRetries: options?.maxRetries ?? 0 });
      return asMessageBatch(b, body.requests.length);
    },
    async retrieve(id: string) {
      const b = await oa.batches.retrieve(id);
      if (b.status === 'failed') {
        throw new Error(`OpenAI batch ${id} failed (nothing was processed): ${(b.errors?.data ?? []).slice(0, 3).map((e) => `${e.code ?? ''} ${e.message ?? ''}`.trim()).join('; ') || 'no reason given'}. Fix the cause and use a new run id; no request was billed.`);
      }
      return asMessageBatch(b);
    },
    async *list(params?: { limit?: number }) {
      for await (const b of oa.batches.list({ limit: params?.limit ?? 100 })) yield asMessageBatch(b);
    },
    async results(id: string) {
      const b = await oa.batches.retrieve(id);
      const lines: OaiLine[] = [];
      for (const f of [b.output_file_id, b.error_file_id]) if (f) lines.push(...parseJsonl(await (await oa.files.content(f)).text()));
      const seen = new Set<string>();
      const items: ResultItem[] = [];
      for (const l of lines) { if (seen.has(l.custom_id)) continue; seen.add(l.custom_id); items.push(mapLine(l)); }
      return (async function* () { for (const i of items) yield i; })();
    },
  };
  return { messages: { batches } } as unknown as Anthropic;
}

/** The OpenAI client of the study: OPENAI_API_KEY from the environment by name; never printed. */
export function createOpenAIBatchClient(env: Env = process.env): Anthropic {
  const apiKey = requireEnv('OPENAI_API_KEY', env);
  return openaiAsBatchClient(new OpenAI({ apiKey }) as unknown as OpenAILike);
}
