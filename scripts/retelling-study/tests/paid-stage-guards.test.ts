/** Static guards for the paid stages (S2 to S4): no model id, no sampling parameter, no direct (non-batch) generation call. */
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(__dirname, '..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((e) => {
    const full = path.join(dir, e);
    if (statSync(full).isDirectory()) return ['node_modules', 'out', 'tests'].includes(e) ? [] : walk(full);
    return [full];
  });
const rel = (f: string) => path.relative(ROOT, f);
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
const code = walk(ROOT).filter((f) => /\.(ts|mts)$/.test(f) && !f.endsWith('vitest.config.ts'));
const prompts = walk(path.join(ROOT, 'prompts'));

describe('no model id in prompts or schemas, and none written in the stage code', () => {
  const MODEL = /claude-(?:haiku|sonnet|opus|instant|\d)|\b(?:haiku|sonnet|opus)-\d|\bclaude-[a-z]+-\d|\bgpt-\d/i;
  it('prompt and schema files are model-agnostic (their hash must not depend on a model)', () => {
    expect(prompts.length).toBeGreaterThanOrEqual(6);
    expect(prompts.filter((f) => MODEL.test(readFileSync(f, 'utf8'))).map(rel)).toEqual([]);
  });
  it('stage code names no model (comments included)', () => {
    expect(code.filter((f) => MODEL.test(readFileSync(f, 'utf8'))).map(rel)).toEqual([]);
  });
});

describe('requests carry no sampling parameter (the 5.5 models reject them; documented in the README)', () => {
  it('temperature / top_p / top_k never appear in executable code', () => {
    const offenders = code.filter((f) => /\b(?:temperature|top_p|top_k)\b/.test(strip(readFileSync(f, 'utf8')))).map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('the only calls that can spend are Message Batches creation; everything else is free or read-only', () => {
  it('no direct messages.create / messages.stream / completions call', () => {
    // The one exception: mt/providers.ts, the S3 model test (research/retelling-study/S3-MODEL-TEST.md). It asks three providers the
    // same 20 short passages one at a time, outside the rt_* tables, under its own cap (mt/run.ts refuses a worst case over --budget-usd
    // and stops before any call that could pass it). Study stages still spend only through lib/batch-rt.ts.
    const offenders = code.filter((f) => rel(f) !== path.join('mt', 'providers.ts') && /\.messages\s*\.\s*(?:create|stream)\s*\(|\bcompletions\b/.test(strip(readFileSync(f, 'utf8')))).map(rel);
    expect(offenders).toEqual([]);
  });
  it('batches.create is called only from lib/batch-rt.ts (the guarded, marker-first submission)', () => {
    // lib/openai-batch.ts is the OpenAI transport BEHIND that call: it implements client.messages.batches.create over OpenAI's Batch API, so the
    // study's one guarded submit path (marker first, compare-and-set, cap checks) is the only caller of either.
    const offenders = code.filter((f) => /batches\s*\.\s*create\s*\(/.test(strip(readFileSync(f, 'utf8'))) && !['lib/batch-rt.ts', 'lib/openai-batch.ts'].includes(rel(f))).map(rel);
    expect(offenders).toEqual([]);
    expect(code.some((f) => rel(f) === 'lib/batch-rt.ts' && /batches\s*\.\s*create\s*\(/.test(readFileSync(f, 'utf8')))).toBe(true);
  });
  it('OpenAI: no direct responses.create / chat call in study code, files and batches only inside lib/openai-batch.ts, key read by name only there (mt/ aside)', () => {
    const live = (f: string) => strip(readFileSync(f, 'utf8'));
    const direct = code.filter((f) => !rel(f).startsWith('mt' + path.sep) && /\.responses\s*\.\s*(?:create|stream)\s*\(|\.chat\s*\.\s*completions/.test(live(f))).map(rel);
    expect(direct).toEqual([]);
    const spend = code.filter((f) => !rel(f).startsWith('mt' + path.sep) && /\boa\.batches\.create\s*\(|\.files\s*\.\s*create\s*\(/.test(live(f)) && rel(f) !== 'lib/openai-batch.ts').map(rel);
    expect(spend).toEqual([]);
    const key = code.filter((f) => !rel(f).startsWith('mt' + path.sep) && /OPENAI_API_KEY/.test(live(f)) && rel(f) !== 'lib/openai-batch.ts').map(rel);
    expect(key).toEqual([]);
    const sub = code.filter((f) => /new OpenAI\s*\(/.test(live(f)) && !rel(f).startsWith('mt' + path.sep)).map(rel);
    expect(sub).toEqual(['lib/openai-batch.ts']);
  });
  it('submitGuarded is reached only from the engine\'s submit path', () => {
    const offenders = code.filter((f) => /\bsubmitGuarded\s*\(/.test(strip(readFileSync(f, 'utf8'))) && !['lib/engine.ts', 'lib/batch-rt.ts'].includes(rel(f))).map(rel);
    expect(offenders).toEqual([]);
  });
  it('the API key is read only through createAnthropicClient (never logged, never passed around)', () => {
    const offenders = code.filter((f) => /\bgetAnthropicKey\s*\(|process\.env\.ANTHROPIC|ANTHROPIC_API_KEY/.test(strip(readFileSync(f, 'utf8'))) && rel(f) !== 'lib/env.ts').map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('transcripts reach the API only through the hash-verified loader', () => {
  it('stage code reads transcripts via fetchVerifiedTranscripts, never fetchTranscripts directly', () => {
    const offenders = code.filter((f) => /\bfetchTranscripts\s*\(/.test(strip(readFileSync(f, 'utf8'))) && rel(f) !== 'lib/snapshot.ts' && !rel(f).startsWith('s1/') && !rel(f).startsWith('s0/') && !rel(f).startsWith('dupcheck/')).map(rel);
    expect(offenders).toEqual([]);
  });
});
