import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { checkAnswer, parseAnswer, pickTranscript, userMessage, type Answer } from '../lib/fingerprint';
import { createIlGuardedClient } from '../lib/il-db';
import { judge, outputStats, priceArms, MAX_TOKENS, PROMPT_VERSION } from '../run';
import { prepare } from '../lib/quotes';

// Made-up text, not from any video.
const T = 'welcome back today my guest Anna Berg will tell us about the night she nearly drowned in the lake behind her house ' +
  'thank you it was the summer of nineteen eighty seven and I was swimming alone when a cramp pulled me under the dark green water ' +
  'as a mother of three I knew I had to fight and I saw my grandmother standing on a wooden dock holding a blue lantern ' +
  'later I wrote a book about it called The Blue Lantern and I still teach swimming in Oslo every summer';

function answer(over: Partial<Answer['experiencers'][0]> = {}): Answer {
  return {
    experiencers: [{
      speaker_idx: 0, label: 'own', is_main: true, who: 'the guest', stated_name: 'Anna Berg', name_source: 'host',
      name_quote: 'today my guest Anna Berg will tell us about the night',
      start_quote: 'it was the summer of nineteen eighty seven and I was swimming alone',
      other_ndes_mentioned: { count: 0, description: null },
      fingerprints: [{
        nde_label: 'drowning-1987',
        summary: 'x',
        facts: {
          gender: { value: 'female', quote: 'as a mother of three I knew I had to fight' },
          cause_category: 'drowning' as any,
          stated: [{ kind: 'when', value: '1987', quote: 'it was the summer of nineteen eighty seven and I was swimming alone' }] as any,
        },
        met: [{ category: 'deceased_loved_one', relation: 'grandmother', name: null, quote: 'I saw my grandmother standing on a wooden dock holding a blue lantern' }],
        distinctive: [
          { detail: 'a blue lantern', rarity: 'rare', quote: 'standing on a wooden dock holding a blue lantern' },
          { detail: 'host words', rarity: 'rare', quote: 'tell us about the night she nearly drowned in the lake' },
        ],
        identity_clues: [{ kind: 'book', detail: 'The Blue Lantern', quote: 'later I wrote a book about it called The Blue Lantern' }],
      }],
      ...over,
    }],
  };
}

describe('checkAnswer', () => {
  it('checks each quote on its own and strips the ones that do not pass', () => {
    const c = checkAnswer(answer(), T);
    const r = c.readings[0];
    expect(r.span?.start).toBe(prepare(T).nt.normalized.indexOf('it was the summer'));
    const byField = Object.fromEntries(r.quotes.map((q) => [q.field, q.match]));
    expect(byField['name_quote']).toBe('exact'); // host-sourced name: whole video allowed
    expect(byField['fingerprints[0].distinctive[1].quote']).toBe('outside_span'); // the host's words
    expect(byField['fingerprints[0].identity_clues[0].quote']).toBe('exact');
    const fp = (r.stored.fingerprints as any[])[0];
    expect(fp.distinctive[1].quote).toBeNull();
    expect(fp.distinctive[1].quote_check).toBe('outside_span');
    expect(fp.facts.cause_category).toBe('drowning');
    expect(fp.facts.stated[0].quote_check).toBe('exact');
    expect(byField['fingerprints[0].facts.stated[0].quote']).toBe('exact');
    expect(c.ok).toBe(true); // 1 of 7 quotes failed: under 20%
  });

  it('a self-sourced name said by the host is outside_span', () => {
    const c = checkAnswer(answer({ name_source: 'self' }), T);
    expect(c.readings[0].quotes.find((q) => q.field === 'name_quote')!.match).toBe('outside_span');
  });

  it('more than 20% failing quotes makes the answer bad', () => {
    const a = answer();
    const fp = a.experiencers[0].fingerprints[0];
    fp.met[0].quote = 'nothing like this is in the transcript at all here';
    fp.identity_clues[0].quote = 'neither is this sentence in the transcript at all here';
    expect(checkAnswer(a, T).ok).toBe(false);
  });

  it('an unplaced start leaves the reading without span and invalid', () => {
    const c = checkAnswer(answer({ start_quote: 'words that are nowhere in this transcript at all today' }), T);
    expect(c.readings[0].span).toBeNull();
    expect(c.readings[0].valid).toBe(false);
    expect(c.readings[0].error).toBe('start_unplaced');
  });
});

describe('parseAnswer', () => {
  it('rejects bad json, two mains and fingerprints on a mention', () => {
    expect(parseAnswer('{').error).toBe('invalid_json');
    const two = answer();
    two.experiencers.push({ ...two.experiencers[0], speaker_idx: 1 });
    expect(parseAnswer(JSON.stringify(two)).error).toBe('more_than_one_main');
    expect(parseAnswer(JSON.stringify(answer({ label: 'mention' }))).error).toBe('fingerprints_on_untold');
    expect(parseAnswer(JSON.stringify(answer())).error).toBeNull();
  });
});

describe('request content', () => {
  it('picks the first non-empty tier and collapses whitespace', () => {
    expect(pickTranscript({ subtitles_punctuated: '  ', subtitles_cleaned: 'a  b\n c', subtitles: 'z' })).toEqual({ text: 'a b c', source: 'subtitles_cleaned' });
    expect(pickTranscript({})).toBeNull();
  });
  it('sends title, channel, description and transcript only', () => {
    const m = userMessage({ videoId: 'v', title: 'T', channel: 'C', description: '', transcript: 'words', transcriptSource: 'subtitles' });
    expect(m).toBe('Title: T\nChannel: C\nDescription:\n(none)\n\nTranscript:\nwords');
  });
  const schemaOf = (v: string) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'prompts', `fingerprint-${v}.schema.json`), 'utf8'));
  const unions = (s: any): number => (s && typeof s === 'object'
    ? (Array.isArray(s.type) || 'anyOf' in s ? 1 : 0) + Object.values(s).reduce((n: number, x) => n + unions(x), 0)
    : 0);
  it('the schema in use stays within the API limit of 16 nullable or union fields (v1 had 18 and was refused)', () => {
    expect(unions(schemaOf('v1'))).toBe(18);
    expect(unions(schemaOf(PROMPT_VERSION))).toBeLessThanOrEqual(16);
  });
  it('the schema forbids extra fields and requires every field', () => {
    const schema = schemaOf(PROMPT_VERSION);
    const walk = (s: any): void => {
      if (s && typeof s === 'object') {
        if (s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object'))) {
          expect(s.additionalProperties).toBe(false);
          expect([...(s.required ?? [])].sort()).toEqual(Object.keys(s.properties ?? {}).sort());
        }
        Object.values(s).forEach(walk);
      }
    };
    walk(schema);
  });
});

describe('judge', () => {
  const prep = prepare(T);
  const msg = (text: string, stop = 'end_turn') => ({ content: [{ type: 'text', text }], stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } });
  const s = (attempt: number, result_type: string, response: any) => ({ id: 1, custom_id: `r_v_p_${attempt}`, attempt, result_type, response });
  it('a cut-off answer is terminal (already at the 64k cap)', () => {
    expect(judge(s(1, 'succeeded', msg('{', 'max_tokens')), prep).kind).toBe('terminal');
  });
  it('bad json retries until the third attempt', () => {
    expect(judge(s(1, 'succeeded', msg('{')), prep).kind).toBe('retry');
    expect(judge(s(3, 'succeeded', msg('{')), prep).kind).toBe('terminal');
  });
  it('expired and overloaded retry; invalid_request does not', () => {
    expect(judge(s(1, 'expired', { kind: 'expired' }), prep).kind).toBe('retry');
    expect(judge(s(1, 'errored', { error: { type: 'error', error: { type: 'overloaded_error' } } }), prep).kind).toBe('retry');
    expect(judge(s(1, 'errored', { error: { type: 'error', error: { type: 'invalid_request_error' } } }), prep).kind).toBe('terminal');
  });
  it('a good answer is final', () => {
    expect(judge(s(1, 'succeeded', msg(JSON.stringify(answer()))), prep).kind).toBe('final');
  });
});

describe('cost', () => {
  it('worst case prices every output at max_tokens, batch rates, long-context tier per request', () => {
    const [low] = priceArms('claude-haiku-5-5', [10_000, 120_000]);
    // 10k in: (10k*0.10 + 64k*0.50)/1e6/2 ; 120k in: long-context (120k*0.50 + 64k*2.50)/1e6/2
    const want = ((10_000 * 0.1 + MAX_TOKENS * 0.5) + (120_000 * 0.5 + MAX_TOKENS * 2.5)) / 1e6 / 2;
    expect(low.first_attempt_worst_usd).toBeCloseTo(want, 10);
    expect(low.worst_with_retries_usd).toBeCloseTo(want * 1.1, 10);
    expect(low.long_context_requests).toBe(1);
  });
});

describe('guarded client', () => {
  const calls: string[] = [];
  const builder = (t: string) => ({
    select: () => { calls.push(`select ${t}`); return 'q'; },
    insert: () => { calls.push(`insert ${t}`); return 'q'; },
    update: () => { calls.push(`update ${t}`); return 'q'; },
    delete: () => 'q',
  });
  const db = createIlGuardedClient({ from: builder, rpc: () => 'x' } as any);
  it('allows select anywhere, insert on il_ tables, update on il_runs only', () => {
    db.from('nde_vids').select('*');
    db.from('il_readings').insert({} as any);
    db.from('il_runs').update({} as any);
    expect(calls).toEqual(['select nde_vids', 'insert il_readings', 'update il_runs']);
  });
  it('refuses writes elsewhere and every other member', () => {
    expect(() => (db.from('nde_vids') as any).insert({})).toThrow(/Refusing insert/);
    expect(() => (db.from('il_readings') as any).update({})).toThrow(/Refusing update/);
    expect(() => (db.from('il_readings') as any).delete()).toThrow(/Refusing delete/);
    expect(() => (db as any).rpc('x')).toThrow(/not available/);
  });
});

describe('outputStats', () => {
  it('mean, nearest-rank 95th percentile and max', () => {
    const xs = Array.from({ length: 20 }, (_, i) => (i + 1) * 100);
    expect(outputStats(xs)).toEqual({ n: 20, mean: 1050, p95: 1900, max: 2000 });
    expect(outputStats([])).toEqual({ n: 0, mean: 0, p95: 0, max: 0 });
  });
});
