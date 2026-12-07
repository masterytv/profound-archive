import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { prepareTranscript } from '../lib/quote';
import { createGuardedClient } from '../lib/supabase';
import { PROMPTS_DIR } from '../lib/prompts';
import {
  allItems, assertKnownVersion, checkCodebook, CODEBOOK_DIR, codedTable, EXCLUDED_CHANNELS, itemMax, loadCodebook, loadCodebookPrompt,
  outputSuffix, renderItem, selectItems, sentinelKey, type Codebook,
} from '../job3/codebook';
import { checkCodedResponse, type ModelEntry } from '../job3/validate';
import { addressedVideos, parseKeyList, V1_COMPLETED_RUNS } from '../job3/scope';
import { tallyAll, tallyCsvRows } from '../job3/tally';
import { main as runCodebook } from '../job3/run-codebook';
import { main as bookRollup, runScopeNotes, EXCLUDED_CHANNELS as ROLLUP_EXCLUDED } from '../job3/book-rollup';
import { fakeAnthropic, fakeDb, type Row } from './job1-fakes';

/** The v1 prompt hash and file bytes as approved (2026-11-18). v1 is frozen: any edit changes these. */
const V1_PROMPT_HASH = 'acb262035e9ac4045a3464c467ac0eea87c56f9b3430ade69358fca6a4a84081';
const V1_FILES: Record<string, string> = {
  'codebook/codebook-v1.json': '07907c742c9349e92cb4e7d83683c3c0aa780bd41b77e892113224af88147f26',
  'codebook/codebook-v1.md': 'aeb46dffd765bf72f504af7aa49e7dce29e39e7535ef74c5e1ba11e4292ea146',
  'prompts/codebook-v1.md': 'efb84fabf2fe6a72ed2230f67cf9ad5513b3f61b3bdcb9bd04080575aed4a533',
  'prompts/codebook-v1.schema.json': '5b3851c8378d5c7ec47a72046432bdf4e282018154124dc05a8d0b03ac85e8a9',
};
const ROOT = path.join(__dirname, '..');

const v1 = loadCodebook();
const v2 = loadCodebook(CODEBOOK_DIR, 'codebook-v2');
const keys2 = allItems(v2).map((i) => i.key);

describe('v1 stays frozen', () => {
  it('the default prompt hash and every v1 file are unchanged', () => {
    expect(loadCodebookPrompt().promptHash).toBe(V1_PROMPT_HASH);
    expect(loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version: 'codebook-v1' }).promptHash).toBe(V1_PROMPT_HASH);
    expect(loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version: 'codebook-v1', items: null }).promptHash).toBe(V1_PROMPT_HASH);
    for (const [f, sha] of Object.entries(V1_FILES)) expect(createHash('sha256').update(readFileSync(path.join(ROOT, f))).digest('hex'), f).toBe(sha);
  });

  it('v1 items carry no per-item limit or note, so their wire form is untouched', () => {
    expect(allItems(v1).some((i) => i.max_choices !== undefined || i.note !== undefined)).toBe(false);
    expect(JSON.stringify(renderItem(v1.items.find((i) => i.key === 'q78')!))).not.toContain('max_choices');
  });
});

describe('codebook-v2', () => {
  it('has the 9 questions as 11 items, no facts, no overlap with v1, and null question ids', () => {
    expect(v2.version).toBe('codebook-v2');
    expect(v2.approved).toBe('2026-12-07');
    expect(v2.facts).toEqual([]);
    expect(keys2).toEqual(['n1', 'n2a', 'n2b', 'n3', 'n4a', 'n4b', 'n5', 'n6', 'n7', 'n8', 'n9']);
    expect(keys2.filter((k) => allItems(v1).some((i) => i.key === k))).toEqual([]);
    expect(v2.items.every((i) => i.question_id === null)).toBe(true);
    expect(v2.skip_excluded_channels).toBe(true);
  });

  it('per-item limits: n1 4, n2b/n3/n6.. as specified, n4b/n8/n9 single choice; yes/no items have none', () => {
    const lim = Object.fromEntries(v2.items.filter((i) => i.type === 'mc').map((i) => [i.key, itemMax(v2, i)]));
    expect(lim).toEqual({ n1: 4, n2b: 2, n3: 2, n4b: 1, n5: 3, n6: 3, n7: 2, n8: 1, n9: 1 });
    expect(v2.items.filter((i) => i.type === 'yn').map((i) => i.key)).toEqual(['n2a', 'n4a']);
    expect(v2.items.filter((i) => i.type === 'yn').every((i) => i.max_choices === undefined)).toBe(true);
    expect(itemMax(v1, v1.items.find((i) => i.key === 'q78')!)).toBe(3);
  });

  it('keeps the approved wording and choice counts', () => {
    const it = (k: string) => v2.items.find((i) => i.key === k)!;
    expect(it('n1').ask).toBe('Who met them on the other side?');
    expect(it('n1').choices).toHaveLength(10);
    expect(it('n1').note).toMatch(/bedside/);
    expect(it('n5').note).toMatch(/does NOT count/);
    expect(it('n2a')).toMatchObject({ yes_means: 'confirmed by someone else', no_means: 'they say it was never confirmed, or was shown wrong' });
    expect(it('n4a').yes_means).toBe('understood and forgiven, not unforgivable');
    expect(it('n9').choices!.map((c) => c.label)).toEqual(['Under 6', '6 to 12', '13 to 19', 'Adult']);
    expect(it('n8').choices!.map((c) => c.code)).toEqual(['all_positive', 'mostly_positive', 'equally_mixed', 'mostly_negative', 'all_negative']);
  });

  it('the prompt lists every key in order, shows each mc limit, keeps the rules, and has its own hash', () => {
    const p = loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version: 'codebook-v2' });
    expect([...p.system.matchAll(/^\{"key":"([a-z0-9]+)"/gm)].map((m) => m[1])).toEqual(keys2);
    expect(p.system).not.toContain('{{');
    expect(p.system).toContain('What counts as an answer:');
    expect(p.system).toContain('Copy one contiguous span exactly as it appears in the transcript');
    expect(p.prompt.name).toBe('codebook-v2');
    expect(p.promptHash).not.toBe(V1_PROMPT_HASH);
    const lines = p.system.split('\n').filter((l) => l.startsWith('{"key":"n8"') || l.startsWith('{"key":"n1"'));
    expect(lines[0]).toContain('"max_choices":4');
    expect(lines[1]).toContain('"max_choices":1');
    expect(lines[1]).toContain('"other":');
    expect(p.system).not.toMatch(/"key":"q|"key":"f/);
  });

  it('--items subsets: the prompt and hash change with the items; unknown keys are refused', () => {
    const full = loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version: 'codebook-v2' });
    const sub = loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version: 'codebook-v2', items: ['n4b', 'n4a'] });
    expect(allItems(sub.codebook).map((i) => i.key)).toEqual(['n4a', 'n4b']); // codebook order
    expect([...sub.system.matchAll(/^\{"key":"([a-z0-9]+)"/gm)].map((m) => m[1])).toEqual(['n4a', 'n4b']);
    expect(sub.promptHash).not.toBe(full.promptHash);
    expect(sentinelKey(sub.codebook)).toBe('n4a');
    expect(sentinelKey(v1)).toBe('f0');
    expect(() => selectItems(v2, ['n4a', 'q1'])).toThrow(/unknown item key\(s\) for codebook-v2: q1/);
    expect(selectItems(v2, null)).toBe(v2);
  });

  it('versions: only known codebooks; own table and output suffix, v1 keeps its original', () => {
    expect(() => assertKnownVersion('codebook-v3')).toThrow(/unknown codebook/);
    expect(() => loadCodebook(CODEBOOK_DIR, '../codebook-v1')).toThrow(/unknown codebook/);
    expect(codedTable('codebook-v1')).toBe('bt_coded_answers');
    expect(codedTable('codebook-v2')).toBe('bt_coded_answers_v2');
    expect(outputSuffix('codebook-v1')).toBe('');
    expect(outputSuffix('codebook-v2')).toBe('_v2');
    expect(ROLLUP_EXCLUDED).toBe(EXCLUDED_CHANNELS);
  });

  it('the loader accepts an empty or missing facts section, and refuses bad per-item limits', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cb2-'));
    try {
      cpSync(CODEBOOK_DIR, dir, { recursive: true });
      const j = JSON.parse(readFileSync(path.join(dir, 'codebook-v2.json'), 'utf8'));
      delete j.facts;
      writeFileSync(path.join(dir, 'codebook-v2.json'), JSON.stringify(j));
      expect(loadCodebook(dir, 'codebook-v2').facts).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const bad = (mut: (c: Codebook) => void) => { const c = structuredClone(v2); mut(c); return () => checkCodebook(c, 'codebook-v2'); };
    expect(bad((c) => { c.items.find((i) => i.key === 'n8')!.max_choices = 0; })).toThrow(/max_choices must be an integer 1\.\.5/);
    expect(bad((c) => { c.items.find((i) => i.key === 'n2a')!.max_choices = 1; })).toThrow(/max_choices on a yn item/);
    expect(bad((c) => { c.items.find((i) => i.key === 'n9')!.max_choices = 6; })).toThrow(/max_choices must be an integer 1\.\.5/);
    expect(bad((c) => { c.items[0].question_id = 5; })).toThrow(/new \(n\) item with question_id/);
    expect(bad((c) => { c.items[0].note = '  '; })).toThrow(/empty note/);
    expect(bad((c) => { c.version = 'codebook-v1'; })).toThrow(/expected codebook-v2/);
    expect(() => checkCodebook(structuredClone(v2))).toThrow(/expected codebook-v1/);
  });
});

// ---------- validation honours per-item limits ----------

const T = 'My grandmother was there and my dog too. A bright light spoke to me. I was seven years old when it happened. ' +
  'It was a wonderful and peaceful experience from start to finish.';
const nt = prepareTranscript(T);
const na = (key: string): ModelEntry => ({ key, addressed: false, stance: 'none', quote: null, choices: [], confidence: 90 });
const resp = (over: Record<string, Partial<ModelEntry>>) => ({ items: keys2.map((k) => ({ ...na(k), ...(over[k] ?? {}) })) });
const check = (over: Record<string, Partial<ModelEntry>>) => checkCodedResponse({ ok: true, value: resp(over) }, v2, nt);
const row = (res: ReturnType<typeof check>, key: string) => res.rows.find((r) => r.item_key === key)!;
const ch = (code: string, quote: string) => ({ code, quote, other_text: null });

describe('validation with per-item limits', () => {
  it('a single-choice item keeps the first answer and drops the rest with a note', () => {
    const res = check({
      n9: { addressed: true, choices: [ch('age_6_12', 'I was seven years old when it happened'), ch('adult', 'A bright light spoke to me')] },
      n8: { addressed: true, choices: [ch('all_positive', 'It was a wonderful and peaceful experience from start to finish')] },
    });
    expect(res.rows).toHaveLength(11);
    expect(row(res, 'n9')).toMatchObject({ valid: true, question_id: null, kind: 'mc' });
    expect(row(res, 'n9').choices!.map((c) => c.code)).toEqual(['age_6_12']);
    expect(row(res, 'n9').error).toMatch(/more than 1 answer; "adult" dropped/);
    expect(row(res, 'n8').error).toBeNull();
  });

  it('an item limit above the default (n1: 4) is honoured, and the default (3) still applies elsewhere', () => {
    const four = [ch('deceased_loved_one', 'My grandmother was there'), ch('pet_animal', 'and my dog too'), ch('unnamed_light_being', 'A bright light spoke to me'), ch('god', 'I was seven years old when it happened')];
    const res = check({
      n1: { addressed: true, choices: [...four, ch('angel', 'It was a wonderful and peaceful experience')] },
      n6: { addressed: true, choices: [...four.slice(0, 3).map((c, i) => ch(['lost_fear_death', 'faith_deeper', 'health'][i], c.quote)), ch('relationships', 'I was seven years old when it happened')] },
    });
    expect(row(res, 'n1').choices).toHaveLength(4);
    expect(row(res, 'n1').error).toMatch(/more than 4 answers; "angel" dropped/);
    expect(row(res, 'n6').choices).toHaveLength(3);
    expect(row(res, 'n6').error).toMatch(/more than 3 answers; "relationships" dropped/);
  });

  it('a limit of 2 (n2b) drops the third; an unknown code is still dropped', () => {
    const res = check({ n2b: { addressed: true, choices: [ch('medical_staff', 'My grandmother was there'), ch('nobody', 'and my dog too'), ch('family_friends', 'A bright light spoke to me'), ch('other_witness', 'I was seven years old')] } });
    expect(row(res, 'n2b').choices!.map((c) => c.code)).toEqual(['medical_staff', 'family_friends']);
    expect(row(res, 'n2b').error).toMatch(/unknown answer code "nobody" dropped/);
  });

  it('a yes/no v2 item and the rejected-response path work without facts', () => {
    const ok = check({ n2a: { addressed: true, stance: 'mixed', quote: 'My grandmother was there and my dog too' } });
    expect(row(ok, 'n2a')).toMatchObject({ valid: true, stance: 'mixed', quote_verified: true, question_id: null });
    const rej = checkCodedResponse({ ok: false, error: 'not valid JSON' }, v2, nt);
    expect(rej.rows).toHaveLength(11);
    expect(rej.rows.every((r) => !r.valid)).toBe(true);
  });

  it('tally notes: single choice items say so; v1 note text is unchanged', () => {
    const res = tallyAll(v2, [], new Map(), 'person');
    const notes = new Map(tallyCsvRows(v2, res).map((r) => [String(r.item_key), String(r.note)]));
    expect(notes.get('n8')).toMatch(/^single choice per video/);
    expect(notes.get('n1')).toBe('several answers per person allowed: shares can add up to more than 100%');
    expect(notes.get('n2a')).toBe('');
  });
});

describe('scope helpers', () => {
  it('parseKeyList trims, dedupes, keeps order', () => {
    expect(parseKeyList(' q22, q23,q22 ,')).toEqual(['q22', 'q23']);
    expect(parseKeyList('')).toBeNull();
    expect(parseKeyList(undefined)).toBeNull();
  });

  it('addressedVideos: the latest row per (video, item) must be addressed, verified and valid; other items are ignored', () => {
    const r = (id: number, video_id: string, item_key: string, addressed: boolean | null, quote_verified = true, valid = true) => ({ id, video_id, item_key, addressed, quote_verified, valid });
    const rows = [
      r(1, 'a', 'q22', true), r(2, 'b', 'q23', true), r(3, 'c', 'q22', true, false), r(4, 'd', 'q22', true, true, false),
      r(5, 'e', 'q22', false), r(6, 'f', 'q22', true), r(7, 'f', 'q22', false), // a later row overrides
      r(8, 'g', 'q22', false), r(9, 'g', 'q22', true), // later row wins the other way
      r(10, 'h', 'q9', true), // not a listed item
      r(11, 'i', 'q22', null, false, false),
    ];
    expect([...addressedVideos(rows, ['q22', 'q23'])].sort()).toEqual(['a', 'b', 'g']);
    expect([...addressedVideos(rows, ['q23'])]).toEqual(['b']);
    expect(V1_COMPLETED_RUNS).toEqual(['j3c-20261118191643', 'j3c-20261118192758']);
  });
});

// ---------- run-codebook with codebook-v2 (mock DB + mock Anthropic) ----------

const VT: Record<string, string> = {
  v1: T,
  v2: 'I was in hospital for surgery. Then I understood that suicide is not unforgivable because God understands despair. I was told this in my experience.',
  v3: 'A quiet account with nothing in it about any of these questions.',
  lal: 'This video belongs to the deleted channel and must never be coded.',
};
const ids = ['lal', 'v1', 'v2', 'v3'];
const RUN_A = 'j3c-20261118191643', RUN_B = 'j3c-20261118192758';
const v1Row = (id: number, run_id: string, video_id: string, item_key: string, addressed: boolean, quote_verified = true, valid = true): Row => ({ id, run_id, video_id, item_key, addressed, quote_verified, valid });
const seed = (): Record<string, Row[]> => ({
  nde_analysis: ids.map((v) => ({ video_id: v, experience_type: 'nde' })),
  nde_vids: ids.map((v) => ({ videoId: v, channelName: v === 'lal' ? 'Life After Life NDE' : 'Some Channel', title: `t ${v}`, subtitles_punctuated: VT[v], subtitles_cleaned: null, subtitles: null })),
  nde_questions: Array.from({ length: 81 }, (_, i) => ({ id: i + 1, is_active: true })),
  bt_runs: [RUN_A, RUN_B].map((id) => ({ id, job: 'other', pass: 'haiku', status: 'completed', params: { kind: 'codebook', codebook_version: 'codebook-v1' } })),
  bt_coded_answers: [
    v1Row(1, RUN_A, 'v1', 'q22', false), v1Row(2, RUN_B, 'v1', 'q22', true), // latest (B) is addressed
    v1Row(3, RUN_A, 'v2', 'q23', true, false), // unverified quote: no
    v1Row(4, RUN_A, 'v3', 'q22', true), v1Row(5, RUN_B, 'v3', 'q22', false), // latest says not addressed: no
    v1Row(6, RUN_A, 'lal', 'q22', true), // addressed, but the channel is excluded
  ],
});
/** Answers every key the request lists; v2's n4a is answered with a verified quote. */
const answer = (params: Record<string, any>): string => {
  const sys: string = params.system[0].text;
  const text = String(params.messages[0].content);
  const listed = [...sys.matchAll(/^\{"key":"([a-z0-9]+)"/gm)].map((m) => m[1]);
  return JSON.stringify({
    items: listed.map((k) => (k === 'n4a' && text === VT.v1
      ? { key: k, addressed: true, stance: 'yes', quote: 'My grandmother was there and my dog too', choices: [], confidence: 80 }
      : k === 'n9' && text === VT.v1
        ? { key: k, addressed: true, stance: 'none', quote: null, choices: [ch('age_6_12', 'I was seven years old when it happened')], confidence: 90 }
        : na(k))),
  });
};

function harness() {
  const fake = fakeDb(seed());
  const guarded = createGuardedClient(fake.db as unknown as SupabaseClient);
  const api = fakeAnthropic({ respond: (_c, p) => answer(p), model: 'claude-haiku-5-5' });
  const makeClient = vi.fn(() => api.client);
  const logs: string[] = [];
  let tick = 0;
  const deps = { db: guarded, makeClient, log: (l: string) => logs.push(l), now: () => new Date(Date.UTC(2026, 11, 8, 10, 0, tick++)), sleep: async () => undefined };
  return { fake, guarded, api, makeClient, logs, call: (argv: string[]) => runCodebook(argv, deps), deps };
}
const writes = (h: ReturnType<typeof harness>) => h.fake.ops.filter((o) => o.op !== 'select');

describe('run-codebook --codebook codebook-v2', () => {
  it('dry-run is offline and writes nothing; skips the excluded channel; an unknown codebook is refused', async () => {
    const h = harness();
    await h.call(['--codebook', 'codebook-v2', '--dry-run']);
    expect(h.makeClient).not.toHaveBeenCalled();
    expect(writes(h)).toEqual([]);
    const out = h.logs.join('\n');
    expect(out).toMatch(/codebook codebook-v2: 11 items \(0 facts, 11 question parts\)/);
    expect(out).toMatch(/targets: 4 NDE videos; 3 after leaving out channel Life After Life NDE;.* this run: 3/);
    expect(out).toMatch(/requests built: 3/);
    await expect(h.call(['--codebook', 'codebook-v9', '--dry-run'])).rejects.toThrow(/unknown codebook/);
    await expect(h.call(['--codebook', 'codebook-v2', '--items', 'q1', '--dry-run'])).rejects.toThrow(/unknown item key/);
  });

  it('default (v1) dry-run is unchanged: all 4 videos, no channel exclusion', async () => {
    const h = harness();
    await h.call(['--dry-run']);
    expect(h.logs.join('\n')).toMatch(/targets: 4 NDE videos; already coded with this prompt and model: 0; this run: 4/);
    expect(h.logs.join('\n')).toMatch(/codebook codebook-v1: 89 items/);
  });

  it('--items with --only-addressed: only videos whose latest v1 row is addressed, verified and valid', async () => {
    const h = harness();
    await h.call(['--codebook', 'codebook-v2', '--items', 'n4a,n4b', '--only-addressed', 'q22,q23', '--dry-run']);
    const out = h.logs.join('\n');
    expect(out).toMatch(/\[only n4a,n4b\]/);
    expect(out).toMatch(/; 1 where v1 q22\/q23 is addressed/); // only v1: lal is left out earlier, v2's quote is unverified, v3's latest row is not addressed
    expect(out).toMatch(/requests built: 1/);
    expect(writes(h)).toEqual([]);
    await expect(h.call(['--codebook', 'codebook-v2', '--only-addressed', 'q999', '--dry-run'])).rejects.toThrow(/not a codebook-v1 item: q999/);
  });

  it('estimate records the scope; confirm submits exactly that, stores v2 rows in their own table', async () => {
    const h = harness();
    await h.call(['--codebook', 'codebook-v2', '--items', 'n4a,n4b', '--only-addressed', 'q22,q23', '--estimate', '--budget-usd', '5']);
    const run = h.fake.tables.bt_runs.find((r) => String(r.id).startsWith('j3c-2026120'))!;
    expect(run.params).toMatchObject({
      kind: 'codebook', codebook_version: 'codebook-v2', table: 'bt_coded_answers_v2', items: ['n4a', 'n4b'], only_addressed: ['q22', 'q23'],
      addressed_runs: [RUN_A, RUN_B], excluded_channels: ['Life After Life NDE'], video_ids: ['v1'],
      scope_counts: { nde: 4, after_channel_exclusion: 3, after_only_addressed: 1, already_coded: 0, targets: 1 },
    });
    expect(h.api.create).not.toHaveBeenCalled();

    // scope cannot be changed at confirm time
    await expect(h.call(['--confirm-spend', String(run.id), '--items', 'n1'])).rejects.toThrow(/chosen at --estimate/);
    await expect(h.call(['--confirm-spend', String(run.id), '--codebook', 'codebook-v1'])).rejects.toThrow(/was estimated for codebook-v2/);

    await h.call(['--confirm-spend', String(run.id)]);
    expect(h.api.create).toHaveBeenCalledTimes(1);
    expect(h.api.batchRequests.map((r) => r.custom_id.includes('v1'))).toEqual([true]);
    const sys: string = h.api.batchRequests[0].params.system[0].text;
    expect([...sys.matchAll(/^\{"key":"([a-z0-9]+)"/gm)].map((m) => m[1])).toEqual(['n4a', 'n4b']);
    const rows = h.fake.tables.bt_coded_answers_v2;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.item_key)).toEqual(['n4a', 'n4b']);
    expect(rows.every((r) => r.question_id === null && r.codebook_version === 'codebook-v2' && r.valid === true)).toBe(true);
    expect(rows.find((r) => r.item_key === 'n4a')).toMatchObject({ addressed: true, stance: 'yes', quote_verified: true });
    expect(h.fake.tables.bt_coded_answers).toHaveLength(6); // v1's table: only the 6 seeded rows
    expect(h.fake.tables.bt_prompts).toHaveLength(1);
    expect(h.fake.tables.bt_prompts[0]).toMatchObject({ name: 'codebook-v2' });
    for (const o of writes(h)) expect(o.table).not.toBe('bt_coded_answers');
    expect(h.logs.join('\n')).toMatch(/scope as estimated: codebook-v2; items \["n4a","n4b"\]; only-addressed \["q22","q23"\]/);

    // a second estimate with the same scope has nothing left to do (coded under this prompt hash)
    await h.call(['--codebook', 'codebook-v2', '--items', 'n4a,n4b', '--only-addressed', 'q22,q23', '--estimate']);
    expect(h.logs.at(-1)).toBe('nothing to code');
  });

  it('--confirm-spend refuses before submitting when the v2 table is missing (no missing-table fallback)', async () => {
    const h = harness();
    await h.call(['--codebook', 'codebook-v2', '--estimate', '--budget-usd', '5']);
    const run = h.fake.tables.bt_runs.find((r) => String(r.id).startsWith('j3c-2026120'))!;
    h.fake.setMissing('bt_coded_answers_v2');
    await expect(h.call(['--confirm-spend', String(run.id)])).rejects.toThrow(/refusing to spend: cannot read bt_coded_answers_v2.*migration must be applied/);
    expect(h.api.create).not.toHaveBeenCalled();
    expect(writes(h).filter((o) => o.table !== 'bt_runs')).toEqual([]);
    expect(h.fake.tables.bt_runs.find((r) => r.id === run.id)!.status).toBe('estimated');
  });

  it('full v2 run: 3 videos x 11 items, excluded channel never sent', async () => {
    const h = harness();
    await h.call(['--codebook', 'codebook-v2', '--estimate', '--budget-usd', '5']);
    const run = h.fake.tables.bt_runs.find((r) => String(r.id).startsWith('j3c-2026120'))!;
    expect(run.params).toMatchObject({ video_ids: ['v1', 'v2', 'v3'], items: null, only_addressed: null, addressed_runs: [] });
    await h.call(['--confirm-spend', String(run.id)]);
    const rows = h.fake.tables.bt_coded_answers_v2;
    expect(rows).toHaveLength(33);
    expect(new Set(rows.map((r) => r.video_id))).toEqual(new Set(['v1', 'v2', 'v3']));
    expect(rows.find((r) => r.video_id === 'v1' && r.item_key === 'n9')!.choices).toEqual([expect.objectContaining({ code: 'age_6_12', quote_verified: true })]);
    expect(h.api.batchRequests.some((r) => JSON.stringify(r.params).includes('deleted channel'))).toBe(false);
    expect(h.logs.join('\n')).not.toContain('grandmother');
  });
});

// ---------- book-rollup --codebook ----------

describe('runScopeNotes', () => {
  const runs = [
    { id: 'r-full', params: { items: null, only_addressed: null } },
    { id: 'r-sub', params: { items: ['n4a', 'n4b'], only_addressed: ['q22', 'q23'] } },
  ];
  it('names the runs and scope per item; a scoped item says its share is of that subset', () => {
    const notes = runScopeNotes(v2, runs, 'codebook-v2');
    expect(notes.get('n1')).toBe('fed by runs: r-full (all items; all videos)');
    expect(notes.get('n4a')).toBe('fed by runs: r-full (all items; all videos); r-sub (items n4a,n4b; only videos where v1 q22/q23 is addressed); pct_addressed is a share of the people/videos in those runs only, not of everyone');
  });
  it('adds nothing for full v1 runs (v1 files stay as they were) but does for scoped ones', () => {
    expect(runScopeNotes(v1, [{ id: 'a', params: {} }], 'codebook-v1').size).toBe(0);
    expect(runScopeNotes(v1, [{ id: 'b', params: { items: ['q1'] } }], 'codebook-v1').get('q1')).toMatch(/items q1/);
  });
});

describe('book-rollup --codebook codebook-v2', () => {
  it('tallies only v2 runs (including --items subset runs), reads v2 rows, writes *_v2.csv and reports the population check', async () => {
    const out = mkdtempSync(path.join(tmpdir(), 'rollup-'));
    try {
      const full = loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version: 'codebook-v2' });
      const sub = loadCodebookPrompt(PROMPTS_DIR, CODEBOOK_DIR, { version: 'codebook-v2', items: ['n4a', 'n4b'] });
      const v1hash = loadCodebookPrompt().promptHash;
      const rr = (id: string, hash: string, items: string[] | null, status = 'completed'): Row => ({ id, job: 'other', status, params: { kind: 'codebook', codebook_version: id.startsWith('v1') ? 'codebook-v1' : 'codebook-v2', prompt_hash: hash, items } });
      const a = (id: number, run_id: string, video_id: string, item_key: string, extra: Row = {}): Row => ({
        id, run_id, video_id, item_key, kind: 'yn', attempt: 1, addressed: false, stance: null, quote_verified: false, choices: null, valid: true, ...extra,
      });
      const db = fakeDb({
        nde_analysis: [{ video_id: 'a', experience_type: 'nde' }, { video_id: 'b', experience_type: 'nde' }, { video_id: 'gone', experience_type: 'nde' }],
        nde_vids: [{ videoId: 'a', channelName: 'X' }, { videoId: 'b', channelName: 'X' }, { videoId: 'gone', channelName: 'Life After Life NDE' }],
        bt_effective_person_map: [{ video_id: 'a', person_key: 'p1' }, { video_id: 'b', person_key: 'p2' }, { video_id: 'gone', person_key: 'p3' }],
        bt_runs: [rr('j3c-v2-full', full.promptHash, null), rr('j3c-v2-sub', sub.promptHash, ['n4a', 'n4b']), rr('v1-run', v1hash, null), rr('j3c-v2-unfinished', full.promptHash, null, 'submitted'), rr('j3c-v2-stale', 'deadbeef', null)],
        bt_coded_answers_v2: [
          a(1, 'j3c-v2-full', 'a', 'n2a', { addressed: true, stance: 'yes', quote_verified: true }), a(2, 'j3c-v2-full', 'b', 'n2a'),
          a(3, 'j3c-v2-sub', 'a', 'n4a', { addressed: true, stance: 'no', quote_verified: true }),
          a(4, 'j3c-v2-full', 'gone', 'n2a', { addressed: true, stance: 'yes', quote_verified: true }),
          a(5, 'j3c-v2-unfinished', 'b', 'n4a', { addressed: true, stance: 'yes', quote_verified: true }),
        ],
        bt_coded_answers: [a(1, 'v1-run', 'a', 'q1', { addressed: true, stance: 'yes', quote_verified: true })],
      });
      const logs: string[] = [];
      await bookRollup(['--codebook', 'codebook-v2'], { db: createGuardedClient(db.db as unknown as SupabaseClient), log: (l) => logs.push(l), outDir: out });
      const text = logs.join('\n');
      expect(text).toMatch(/codebook codebook-v2; table bt_coded_answers_v2/);
      expect(text).toMatch(/runs: j3c-v2-full, j3c-v2-sub; rows kept: 3 of 4/); // the unfinished, stale and v1 runs are not tallied; 'gone' (excluded channel) is dropped
      expect(text).toMatch(/left out: 1 videos from Life After Life NDE/);
      expect(text).toMatch(/2 people, 2 videos coded by the codebook-v2 runs\. The 3229\/5523 check applies to codebook-v1 only/);
      expect(text).not.toMatch(/DOES NOT MATCH|MATCHES/);
      const csv = readFileSync(path.join(out, 'coded_tally_by_item_v2.csv'), 'utf8');
      expect(csv).toContain('n2a');
      expect(csv).not.toContain('q1,');
      expect(csv).toContain('fed by runs: j3c-v2-full (all items; all videos)');
      const n4a = csv.split('\n').filter((l) => l.startsWith('n4a,'));
      expect(n4a.length).toBeGreaterThan(0);
      expect(n4a.every((l) => l.includes('j3c-v2-full (all items; all videos); j3c-v2-sub (items n4a,n4b; all videos)'))).toBe(true);
      expect(readFileSync(path.join(out, 'coded_tally_per_video_v2.csv'), 'utf8')).toContain('n4a');
      expect(() => readFileSync(path.join(out, 'coded_tally_by_item.csv'))).toThrow(); // v1's file name is not touched
      await expect(bookRollup(['--codebook', 'codebook-v2', '--run', 'v1-run'], { db: createGuardedClient(db.db as unknown as SupabaseClient), log: () => undefined, outDir: out })).rejects.toThrow(/not a completed codebook-v2 run/);
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
});
