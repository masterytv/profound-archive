/**
 * The three model calls of the S3 model test, one request at a time (20 per arm: small enough to run synchronously).
 * Keys come from the environment: the study's Anthropic key (book-tally env), OPENAI_API_KEY, GEMINI_API_KEY. Model ids are passed
 * in (from MT_MODEL_* env); none is written here. Reasoning is left at each provider's medium / default setting; no temperature.
 */
import OpenAI from 'openai';
import { createAnthropicClient } from '../lib/env';
import { MT_MAX_TOKENS, MT_SCHEMA, type Arm } from './core';

export interface Answer { text: string; input_tokens: number; output_tokens: number }
export type Caller = (model: string, system: string, user: string) => Promise<Answer>;

const anthropic: Caller = async (model, system, user) => {
  const { client } = createAnthropicClient();
  // output_config (effort + JSON schema) is the shape the study's batch requests use (book-tally/lib/batch.ts buildParams)
  const params = {
    model, max_tokens: MT_MAX_TOKENS, system, messages: [{ role: 'user' as const, content: user }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: MT_SCHEMA } },
  };
  const r = await client.messages.create(params as unknown as Parameters<typeof client.messages.create>[0]) as { content: Array<{ type: string; text?: string }>; usage: { input_tokens: number; output_tokens: number }; stop_reason: string };
  if (r.stop_reason === 'max_tokens') throw new Error('cut off at max_tokens');
  return { text: r.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join(''), input_tokens: r.usage.input_tokens, output_tokens: r.usage.output_tokens };
};

const openai: Caller = async (model, system, user) => {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set');
  const client = new OpenAI({ apiKey: key });
  const r = await client.responses.create({
    model, instructions: system, input: user, max_output_tokens: MT_MAX_TOKENS, reasoning: { effort: 'medium' },
    text: { format: { type: 'json_schema', name: 'details', strict: true, schema: MT_SCHEMA as unknown as Record<string, unknown> } },
  });
  if (r.status === 'incomplete') throw new Error(`incomplete: ${r.incomplete_details?.reason ?? 'unknown'}`);
  return { text: r.output_text, input_tokens: r.usage?.input_tokens ?? 0, output_tokens: r.usage?.output_tokens ?? 0 };
};

const gemini: Caller = async (model, system, user) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: MT_SCHEMA, maxOutputTokens: MT_MAX_TOKENS },
    }),
  });
  const j = await res.json() as { error?: { status?: string; message?: string }; candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } };
  if (!res.ok || j.error) throw new Error(`gemini ${res.status} ${j.error?.status ?? ''}: ${(j.error?.message ?? '').slice(0, 200)}`);
  const c = j.candidates?.[0];
  if (c?.finishReason === 'MAX_TOKENS') throw new Error('cut off at max tokens');
  const u = j.usageMetadata ?? {};
  // thinking tokens are billed as output
  return { text: (c?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join(''), input_tokens: u.promptTokenCount ?? 0, output_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
};

export const CALLERS: Record<Arm, Caller> = { anthropic, openai, gemini, gemini_b: gemini };
