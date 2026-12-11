/**
 * Storage mapping of the elements study: the rows el/logic.ts builds against the migration file's columns and CHECKs (a TypeScript mirror,
 * tests/rt-checks.ts, as for the other rt_ tables), and a read of the migration text itself. Nothing here applies the migration.
 */
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { ELEMENTS } from '../el/checklist';
import { elementRows, failureRows, markerRow, parseElements, type ElementRowContext } from '../el/logic';
import { buildSchema } from '../el/checklist';
import type { JsonSchema } from '../lib/rt-prompts';
import { prepareTranscript } from '../lib/quotes';
import { checkElementsRow } from './rt-checks';
import { answerJson } from './el-world';

const REPO = path.join(__dirname, '..', '..', '..');
const SQL = readFileSync(path.join(REPO, 'supabase', 'migrations', '20261211_001_retelling_elements.sql'), 'utf8');
const code = SQL.split('\n').filter((l) => !l.trim().startsWith('--')).map((l) => l.replace(/\s--.*$/, '')).join('\n');       // without comments
const create = /CREATE TABLE public\.rt_elements \(([\s\S]*?)\n\);/.exec(code)![1];
const columns = create.split('\n').map((l) => /^\s{4}([a-z_]+)\s+(?:text|integer|bigint|bigserial|boolean|timestamptz)\b/.exec(l)).filter((m): m is RegExpExecArray => m !== null).map((m) => m[1]);

const schema = buildSchema() as unknown as JsonSchema;
const TEXT = 'I floated above my body and saw the doctors working on me. Then I went through a tunnel toward a bright light and felt complete peace.';
const nt = prepareTranscript(TEXT);
const ctx: ElementRowContext = { run_id: 'r1', snapshot_run_id: 's0', video_id: 'v1', attempt: 1, raw_response_id: 7, model: 'm', model_version: null, prompt_hash: 'h'.repeat(64), input_kind: 'experiencer' };
const tables = () => ({
  rt_runs: [{ id: 'r1' }], rt_prompts: [{ sha256: 'h'.repeat(64) }], rt_raw_responses: [{ id: 7 }], rt_snapshot: [{ run_id: 's0', video_id: 'v1' }],
});

describe('the migration file', () => {
  it('creates exactly one table, rt_elements, and alters or drops nothing that exists', () => {
    expect([...code.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?([\w.]+)/gi)].map((m) => m[1])).toEqual(['public.rt_elements']);
    expect(code).not.toMatch(/ALTER TABLE\s+(?!public\.rt_elements\b)/i);
    const statements = code.split('\n').filter((l) => !/^CREATE TRIGGER/.test(l)).join('\n');           // the triggers' names say DELETE, TRUNCATE, UPDATE
    expect(statements).not.toMatch(/\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s+public|INSERT\s+INTO)\b/i);
    expect(code).not.toMatch(/question_answers/);
    expect(code).toMatch(/BEGIN;[\s\S]*COMMIT;/);
  });
  it('is append-only and service-role-only like the other rt_ tables', () => {
    for (const t of ['BEFORE DELETE', 'BEFORE TRUNCATE', 'BEFORE UPDATE']) expect(code).toContain(t);
    expect(code.match(/EXECUTE FUNCTION public\.rt_block_mutation\(\)/g)).toHaveLength(3);
    expect(code).toMatch(/ENABLE ROW LEVEL SECURITY/);
    expect(code).toMatch(/REVOKE ALL ON public\.rt_elements FROM anon, authenticated/);
    expect(code).not.toMatch(/CREATE POLICY/i);
  });
  it('has the columns the rows carry and the key the engine and the loader rely on', () => {
    expect(columns).toEqual([
      'id', 'run_id', 'snapshot_run_id', 'video_id', 'attempt', 'seq', 'row_kind', 'item_code', 'item_group', 'status', 'quote', 'asked', 'value', 'quote_verified',
      'quote_norm_offset', 'input_kind', 'model', 'model_version', 'prompt_hash', 'raw_response_id', 'valid', 'error', 'created_at',
    ]);
    expect(code).toMatch(/UNIQUE \(run_id, video_id, row_kind, seq, attempt\)/);
    expect(code).toMatch(/REFERENCES public\.rt_runs\(id\)/);
    expect(code).toMatch(/REFERENCES public\.rt_prompts\(sha256\)/);
    expect(code).toMatch(/REFERENCES public\.rt_raw_responses\(id\)/);
    expect(code).toMatch(/FOREIGN KEY \(snapshot_run_id, video_id\)\s+REFERENCES public\.rt_snapshot \(run_id, video_id\)/);
  });
  it('allows exactly the statuses, groups and input kinds the code uses', () => {
    expect(create).toContain("status IS NULL OR status IN ('described','not_described','unclear')");
    expect(create).toContain("item_group IS NULL OR item_group IN ('greyson','other','distressing','frame')");
    expect(create).toContain("input_kind IS NULL OR input_kind IN ('experiencer','whole')");
    expect(create).toContain("row_kind IN ('answer','element')");
  });
  it('has a rollback file that drops only the new table', () => {
    const rb = readFileSync(path.join(REPO, 'supabase', 'rollbacks', '20261211_001_retelling_elements_rollback.sql'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(rb.trim()).toBe('BEGIN;\nDROP TABLE IF EXISTS public.rt_elements;\nCOMMIT;');
  });
  it('is the newest migration and does not renumber or touch an earlier one', () => {
    const names = readdirSync(path.join(REPO, 'supabase', 'migrations')).filter((f) => /^\d{8}_\d{3}_/.test(f)).sort();
    expect(names.at(-1)).toBe('20261211_001_retelling_elements.sql');
  });
});

describe('rows against the constraints', () => {
  const ok = parseElements(answerJson([
    { code: 'G12', status: 'described', quote: 'I floated above my body and saw the doctors', asked: false },
    { code: 'X01', status: 'unclear', quote: 'Then I went through a tunnel toward a bright light', asked: true },
    { code: 'F01', status: 'not_described', value: 'not said' },
  ]), 'end_turn', nt, null, schema);
  it('every row of an accepted answer satisfies every CHECK and foreign key', () => {
    const rows = elementRows(ctx, ok);
    expect(rows).toHaveLength(1 + ELEMENTS.length);
    for (const r of rows) expect(checkElementsRow(r, tables()), `${String(r.row_kind)} ${String(r.item_code)}`).toBeNull();
    for (const r of rows) expect(Object.keys(r).every((k) => columns.includes(k))).toBe(true);
    expect(Object.keys(rows[0]).includes('id')).toBe(false);                           // the database numbers the rows
  });
  it('faulty answers, failures and the marker also satisfy them (a violation would stop the whole run)', () => {
    const bad = parseElements(answerJson([{ code: 'G08', status: 'described', quote: 'a dazzling golden light filled the entire room', asked: false }]), 'end_turn', nt, null, schema);
    for (const r of [...elementRows(ctx, bad), ...elementRows(ctx, { kind: 'failed', error: 'json_parse_error' }), ...failureRows(ctx, 'errored'), markerRow(ctx, 'retry_allowance_exhausted')]) {
      expect(checkElementsRow(r, tables()), `${String(r.row_kind)} ${String(r.item_code)} ${String(r.error)}`).toBeNull();
    }
  });
  it('the mirror itself refuses the shapes the migration refuses', () => {
    const good = elementRows(ctx, ok);
    const el = good.find((r) => r.item_code === 'G12')!;
    const nd = good.find((r) => r.item_code === 'G01')!;
    expect(checkElementsRow({ ...el, quote_verified: false }, tables())).toBe('rt_elements_valid_has_quote');
    expect(checkElementsRow({ ...el, quote: ' ' }, tables())).toBe('rt_elements_valid_has_quote');
    expect(checkElementsRow({ ...nd, quote: 'some words that should not be here' }, tables())).toBe('rt_elements_not_described_plain');
    expect(checkElementsRow({ ...nd, asked: true }, tables())).toBe('rt_elements_not_described_plain');
    expect(checkElementsRow({ ...el, valid: false, error: null }, tables())).toBe('rt_elements_invalid_says_why');
    expect(checkElementsRow({ ...good[0], item_code: 'G01' }, tables())).toBe('rt_elements_kind_shape');
    expect(checkElementsRow({ ...el, status: 'maybe' }, tables())).toBe('status');
    expect(checkElementsRow({ ...el, quote_norm_offset: null }, tables())).toBe('rt_elements_verified_has_offset');
    expect(checkElementsRow({ ...el, prompt_hash: 'z'.repeat(64) }, tables())).toBe('rt_elements prompt fk');
    expect(checkElementsRow({ ...el, video_id: 'nope' }, tables())).toBe('rt_elements_snapshot_fk');
    expect(checkElementsRow(el, { ...tables(), rt_runs: [] })).toBe('rt_elements run fk');
  });
  it('the run keys never collide: answer 0, marker 1, elements by checklist place, one per attempt', () => {
    const keys = [...elementRows(ctx, ok), markerRow(ctx, 'x'), ...elementRows({ ...ctx, attempt: 2 }, ok)].map((r) => `${r.row_kind}|${r.seq}|${r.attempt}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
