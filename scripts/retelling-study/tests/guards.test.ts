import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getCutoffTs, getModels } from '../lib/env';
import { CUTOFF_TS } from '../lib/config';
import {
  assertRtTable, createRtGuardedClient, rtInsert, rtTablesExist, rtUpdateRun, type Db,
} from '../lib/supabase';
import { fakeDb } from './fakes';

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..', '..');

function tsFiles(dir: string): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  return entries.flatMap((e) => {
    const full = path.join(dir, e);
    if (statSync(full).isDirectory()) return e === 'node_modules' || e === 'out' ? [] : tsFiles(full);
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(e) ? [full] : [];
  });
}
/** Source files of the pipeline (everything except tests and the vitest config). */
const SOURCE = tsFiles(ROOT).filter((f) => !f.includes(`${path.sep}tests${path.sep}`) && !f.endsWith('vitest.config.ts'));
const rel = (f: string) => path.relative(ROOT, f);

function mockReal() {
  const log: string[] = [];
  const builder = (t: string) => ({
    select: (c: string) => { log.push(`select ${t} ${c}`); return { in: () => Promise.resolve({ data: [], error: null }), limit: () => Promise.resolve({ data: [], error: null }) }; },
    insert: () => { log.push(`insert ${t}`); return Promise.resolve({ error: null }); },
    update: () => { log.push(`update ${t}`); return { eq: () => Promise.resolve({ error: null }) }; },
    upsert: () => { log.push(`upsert ${t}`); return Promise.resolve({ error: null }); },
    delete: () => { log.push(`delete ${t}`); return Promise.resolve({ error: null }); },
  });
  const real = {
    from: builder,
    rpc: (n: string) => { log.push(`rpc ${n}`); return Promise.resolve({ data: null, error: null }); },
    schema: () => { throw new Error('unreachable'); },
    storage: {},
  } as unknown as SupabaseClient;
  return { real, log };
}

describe('rt write guard', () => {
  it('non-rt tables (existing tables and bt_* views) are select-only', () => {
    const { real, log } = mockReal();
    const db = createRtGuardedClient(real);
    for (const t of ['nde_vids', 'experiencer_profiles', 'bt_effective_person_map', 'bt_link_decisions', 'question_answers']) {
      expect(() => db.from(t).select('x')).not.toThrow();
      for (const op of ['insert', 'update', 'upsert', 'delete'] as const) {
        expect(() => (db.from(t) as never as Record<string, () => unknown>)[op]()).toThrow(/Refusing/);
      }
    }
    expect(log.every((l) => l.startsWith('select '))).toBe(true);
  });
  it('rt tables accept select and insert only; upsert and delete never exist; update only on rt_runs', () => {
    const { real, log } = mockReal();
    const db = createRtGuardedClient(real);
    expect(() => db.from('rt_snapshot').select('x')).not.toThrow();
    expect(() => (db.from('rt_snapshot') as never as { insert: (r: unknown) => unknown }).insert({})).not.toThrow();
    for (const t of ['rt_snapshot', 'rt_runs', 'rt_marks']) {
      for (const op of ['upsert', 'delete'] as const) expect(() => (db.from(t) as never as Record<string, () => unknown>)[op]()).toThrow(/append-only/);
    }
    expect(() => (db.from('rt_snapshot') as never as Record<string, () => unknown>).update()).toThrow(/only rt_runs/);
    expect(() => (db.from('rt_alignments') as never as Record<string, () => unknown>).update()).toThrow(/only rt_runs/);
    expect(() => (db.from('rt_runs') as never as Record<string, () => unknown>).update()).not.toThrow();
    expect(log.filter((l) => /^(upsert|delete)/.test(l))).toEqual([]);
  });
  it('bt_ tables cannot be written from the retelling-study client', () => {
    const { real } = mockReal();
    const db = createRtGuardedClient(real);
    expect(() => (db.from('bt_runs') as never as Record<string, () => unknown>).insert()).toThrow(/only rt_ tables/);
  });
  it('rpc and every other client member are unavailable', () => {
    const { real, log } = mockReal();
    const db = createRtGuardedClient(real);
    expect(() => db.rpc('anything')).toThrow(/not available/);
    expect(() => (db as never as { schema: unknown }).schema).toThrow(/not available/);
    expect(() => (db as never as { storage: unknown }).storage).toThrow(/not available/);
    expect(log).toEqual([]);
  });
  it('assertRtTable', () => {
    expect(() => assertRtTable('rt_runs')).not.toThrow();
    for (const t of ['bt_runs', 'nde_vids', 'public.rt_runs', 'rt_', 'RT_runs', 'xrt_runs', 'rt_runs; drop table x']) expect(() => assertRtTable(t)).toThrow(/Refusing to write/);
  });
  it('rtInsert refuses non-rt tables and writes nothing when a video id does not exist', async () => {
    const f = fakeDb({ nde_vids: [{ videoId: 'v1' }] });
    await expect(rtInsert(f.db, 'bt_runs', { id: 'x' })).rejects.toThrow(/Refusing to write/);
    await expect(rtInsert(f.db, 'rt_snapshot', [{ run_id: 'r', video_id: 'v1' }, { run_id: 'r', video_id: 'ghost' }])).rejects.toThrow(/ghost/);
    expect(f.ops.filter((o) => o.op === 'insert')).toEqual([]);
    await rtInsert(f.db, 'rt_snapshot', [{ run_id: 'r', video_id: 'v1' }]);
    expect(f.tables.rt_snapshot).toHaveLength(1);
  });
  it('rtInsert chunks large inserts', async () => {
    const f = fakeDb({ nde_vids: [] });
    await rtInsert(f.db, 'rt_marks', Array.from({ length: 1200 }, (_, i) => ({ i })), { chunkSize: 500 });
    expect(f.ops.filter((o) => o.op === 'insert').map((o) => o.n)).toEqual([500, 500, 200]);
  });
  it('rtUpdateRun is limited to bookkeeping columns', async () => {
    const f = fakeDb({ rt_runs: [{ id: 'r', status: 'running', params: {} }] });
    await rtUpdateRun(f.db, 'r', { status: 'completed', finished_at: 'now' });
    expect(f.tables.rt_runs[0].status).toBe('completed');
    await expect(rtUpdateRun(f.db, 'r', { params: {} } as never)).rejects.toThrow(/only status/);
    await expect(rtUpdateRun(f.db, 'r', { model: 'x' } as never)).rejects.toThrow(/only status/);
  });
  it('rtTablesExist: false before the migration, true after, other errors surface', async () => {
    const f = fakeDb();
    f.missing.add('rt_runs');
    expect(await rtTablesExist(f.db)).toBe(false);
    f.missing.clear();
    expect(await rtTablesExist(f.db)).toBe(true);
    const bad = { from: () => ({ select: () => ({ limit: () => Promise.resolve({ data: null, error: { message: 'connection refused' } }) }) }) } as unknown as Db;
    await expect(rtTablesExist(bad)).rejects.toThrow(/connection refused/);
  });
});

describe('static guards over the retelling-study source', () => {
  it('sees the source files (the checks below are not vacuous)', () => {
    const names = SOURCE.map(rel);
    expect(names).toEqual(expect.arrayContaining(['lib/supabase.ts', 's0/snapshot.ts', 's1/prepare.ts', 'lib/env.ts']));
  });
  it('only lib/supabase.ts builds a raw Supabase client', () => {
    const offenders: string[] = [];
    for (const f of SOURCE) {
      if (rel(f) === 'lib/supabase.ts') continue;
      const src = readFileSync(f, 'utf8');
      if (/\bcreateClient\s*\(/.test(src) || /import\s*(?!type\b)\{[^}]*\bcreateClient\b[^}]*\}\s*from\s*['"]@supabase\/supabase-js['"]/.test(src) || /require\(\s*['"]@supabase\/supabase-js['"]\s*\)/.test(src)) offenders.push(rel(f));
    }
    expect(offenders).toEqual([]);
  });
  it('no hardcoded model id anywhere in the code (models come from RT_MODEL_SEGMENT / RT_MODEL_ALIGN)', () => {
    const MODEL = /claude-(?:haiku|sonnet|opus|instant|\d)|\b(?:haiku|sonnet|opus)-\d|\bclaude-[a-z]+-\d/i;
    const offenders = SOURCE.filter((f) => MODEL.test(readFileSync(f, 'utf8'))).map(rel);
    expect(offenders).toEqual([]);
    expect(MODEL.test("const m = 'claude-haiku-5-5'")).toBe(true);
    expect(MODEL.test("model: 'claude-sonnet-5-5-20261101'")).toBe(true);
  });
  it('no rt code path issues UPDATE, DELETE, upsert or TRUNCATE', () => {
    const offenders: string[] = [];
    for (const f of SOURCE) {
      const src = readFileSync(f, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/createHash\([^)]*\)\.update\(/g, 'createHash(HASH)(');   // node:crypto hashing, not a database update
      if (/\.(?:delete|upsert)\s*\(/.test(src)) offenders.push(`${rel(f)}: delete/upsert call`);
      if (/\b(?:UPDATE\s+\w|DELETE\s+FROM|TRUNCATE\b)/.test(src)) offenders.push(`${rel(f)}: SQL write verb`);
      if (/\.update\s*\(/.test(src) && rel(f) !== 'lib/supabase.ts') offenders.push(`${rel(f)}: .update(`);
      if (/\.insert\s*\(/.test(src) && rel(f) !== 'lib/supabase.ts') offenders.push(`${rel(f)}: .insert( outside the guard module`);
    }
    expect(offenders).toEqual([]);
  });
  it('the only .update( is on rt_runs, with bookkeeping columns', () => {
    const src = readFileSync(path.join(ROOT, 'lib/supabase.ts'), 'utf8');
    const calls = src.match(/\.update\(/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(src).toMatch(/from\('rt_runs'\)\.update\(patch\)/);
  });
  it('does not import the bt_ write helpers', () => {
    const offenders = SOURCE.filter((f) => /\bbtInsert\b|\bbtUpdateRun(?:If)?\b|\bcreateServiceClient\b/.test(readFileSync(f, 'utf8'))).map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('dupcheck scripts (reproducibility of duplicate-check rounds 1 and 2)', () => {
  const DIR = path.join(ROOT, 'dupcheck');
  const files = readdirSync(DIR);
  it('hold code and a README only: no transcript text, json data or answer keys in the folder', () => {
    expect(files).toEqual(expect.arrayContaining(['README.md', 'fetch.ts', 'build_dup_data.ts', 'score.py', 'selscan.py', 'pick.py', 'build.py', 'drop.py', 'prep_ids.py']));
    expect(files.filter((f) => !/\.(ts|py|md)$/.test(f))).toEqual([]);
  });
  it('are read-only against the database: the TypeScript ones use the guarded client and only select; the Python ones never connect', () => {
    for (const f of files.filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(path.join(DIR, f), 'utf8').replace(/createHash\([^)]*\)\.update\(/g, 'createHash(HASH)(');   // node:crypto, not a database update
      expect(src, f).not.toMatch(/\.(?:insert|update|upsert|delete|rpc)\s*\(|createClient\s*\(|rtInsert|rtUpdateRun/);
    }
    for (const f of files.filter((x) => x.endsWith('.py'))) {
      const src = readFileSync(path.join(DIR, f), 'utf8');
      expect(src, f).not.toMatch(/supabase|requests|urllib|http\.client|socket|psycopg|anthropic|subprocess|os\.system/i);
    }
  });
  it('have no hard-coded scratch paths', () => {
    for (const f of files.filter((x) => /\.(ts|py)$/.test(x))) expect(readFileSync(path.join(DIR, f), 'utf8'), f).not.toMatch(/\/tmp\/|scratchpad|\/home\/user/);
  });
});

describe('the migration', () => {
  const sql = readFileSync(path.join(REPO, 'supabase/migrations/20261207_001_retelling_study.sql'), 'utf8');
  const code = sql.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
  it('creates exactly the eight rt_ tables and nothing else that persists data', () => {
    const tables = [...code.matchAll(/CREATE TABLE\s+public\.(\w+)/g)].map((m) => m[1]).sort();
    expect(tables).toEqual(['rt_alignments', 'rt_details', 'rt_marks', 'rt_prompts', 'rt_raw_responses', 'rt_runs', 'rt_segments', 'rt_snapshot']);
    expect([...code.matchAll(/CREATE (?:OR REPLACE )?(?:FUNCTION|VIEW)\s+public\.(\w+)/g)].map((m) => m[1]).sort()).toEqual(['rt_block_mutation', 'rt_latest_marks', 'rt_runs_guard_update']);
  });
  it('touches no existing or bt_ object in executable statements', () => {
    expect(code).not.toMatch(/\bbt_\w+/);
    expect(code).not.toMatch(/\b(?:nde_vids|nde_analysis|nde_questions|experiencer_profiles|question_answers)\b/);
    expect(code).not.toMatch(/\b(?:DROP|DELETE FROM|TRUNCATE\s+(?:TABLE|public))/i);
    expect(code).not.toMatch(/ALTER TABLE\s+public\.(?!%I)/);
  });
  it('is never applied by this code: no script reads the migration or runs DDL', () => {
    const offenders = SOURCE.filter((f) => /CREATE TABLE|\.sql['"`]/.test(readFileSync(f, 'utf8'))).map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('environment', () => {
  it('RT_CUTOFF_TS is not an override: unset or equal is fine, different is refused', () => {
    expect(getCutoffTs({})).toBe(CUTOFF_TS);
    expect(getCutoffTs({ RT_CUTOFF_TS: '2026-12-07T00:00:00.000Z' })).toBe(CUTOFF_TS);
    expect(getCutoffTs({ RT_CUTOFF_TS: '   ' })).toBe(CUTOFF_TS);
    expect(() => getCutoffTs({ RT_CUTOFF_TS: '2026-12-08T00:00:00Z' })).toThrow(/differs from the frozen CUTOFF_TS/);
    expect(() => getCutoffTs({ RT_CUTOFF_TS: 'garbage' })).toThrow(/differs/);
  });
  it('models come only from the environment and are required when asked for', () => {
    expect(() => getModels({})).toThrow(/RT_MODEL_SEGMENT/);
    expect(() => getModels({ RT_MODEL_SEGMENT: 'm1' })).toThrow(/RT_MODEL_ALIGN/);
    expect(getModels({ RT_MODEL_SEGMENT: 'm1', RT_MODEL_ALIGN: 'm2' })).toEqual({ segment: 'm1', align: 'm2' });
  });
  it('the frozen cutoff is the protocol value', () => {
    expect(CUTOFF_TS).toBe('2026-12-07T00:00:00Z');
  });
});
