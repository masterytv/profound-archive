/**
 * Short Maker research API for UFO/UAP experiencers: /api/research/uap/experiencers and
 * /api/research/uap/cases/[videoId]. Supabase is mocked at the module boundary; nothing reaches a real service.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

type Call = { method: string; args: unknown[] };
type Result = { data: unknown; error: { message: string } | null; count?: number };
type Handler = (table: string, calls: Call[]) => Result;

const h = vi.hoisted(() => ({ handler: null as unknown as Handler }));

function builder(table: string) {
    const calls: Call[] = [];
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'in', 'not', 'overlaps', 'order', 'range', 'eq']) {
        b[m] = (...args: unknown[]) => {
            calls.push({ method: m, args });
            return b;
        };
    }
    b.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
        try {
            return Promise.resolve(h.handler(table, calls)).then(resolve, reject);
        } catch (e) {
            return Promise.reject(e).then(resolve, reject);
        }
    };
    return b;
}

vi.mock('@supabase/supabase-js', () => ({
    createClient: vi.fn(() => ({ from: (t: string) => builder(t) })),
}));

import { GET as listGET } from '@/app/api/research/uap/experiencers/route';
import { GET as caseGET } from '@/app/api/research/uap/cases/[videoId]/route';
import { resetRateLimit } from '@/lib/rate-limit';
import { encounterFrom, roleOf, samePerson, stated, surnameOf } from '@/lib/research/shortmaker/uap';
import { UapCaseResponseSchema, UapExperiencersResponseSchema } from '@/lib/research/shortmaker/uap-types';

const KEY = 'test-shortmaker-key';
const AUTH = { authorization: `Bearer ${KEY}` };
const get = (url: string, headers: Record<string, string> = AUTH) => new NextRequest(`https://example.org${url}`, { headers });

const ID_T = 'tttttttttt1';
const ID_SCOPE = 'ooooooooooo';
const ID_HIDDEN = 'hhhhhhhhhhh';

const VIDS = [
    { video_id: ID_T, title: 'Fire in the Sky', channel_id: 'C1', channel_name: 'Chan One', date: '2019-03-01T00:00:00Z', view_count: '900', tier: 1, content_type: 'firsthand_account', experiencer_name: 'Travis Walton, Mike Rogers', analysis_uap_summary: 'Travis Walton was a logger...', raw_timestamped_subtitles: { data: [{ start: 3, end: 7, text: 'the beam hit me' }] } },
    { video_id: ID_SCOPE, title: 'Out of scope', channel_id: 'C1', channel_name: 'Chan One', date: null, view_count: 5, tier: 3, content_type: 'other', experiencer_name: null, analysis_uap_summary: null },
    { video_id: ID_HIDDEN, title: 'Hidden', channel_id: 'C2', channel_name: 'Gone', date: null, view_count: 50, tier: 1, content_type: null, experiencer_name: null, analysis_uap_summary: null },
];
const ANALYSES = [
    { video_id: ID_T, evidence_score: 40, contact_depth_score: 20, transformation_score: 30, experience_type: 'abduction', overall_tone: 'frightening', recurrence_pattern: 'one-time', hynek_type: 'CE4', vallee_type: 'not stated', content_safety: { flags: { distressing_content: true } } },
];
const ENCOUNTERS = [
    {
        video_id: ID_T, encounter_index: 0, encounter_label: 'Logging crew sighting', experiencer_name: 'Travis Walton', source_type: 'direct_experiencer', hynek_type: 'CE4',
        encounter_context: {
            event_date: '1975-11-05', event_year: 1975, event_time: 'dusk',
            location: { description: 'forest road', nearest_city: 'Snowflake', state_province: 'Arizona', country: 'USA', setting: 'forest', nearby_facilities: [], geographic_features: '' },
            military_context: { is_military_witness: false, branch: '', rank: '', base_assignment: '', duty_context: '', clearance_mentioned: false, years_of_service: 'not stated' },
            connected_cases: [{ event_name: 'Fire in the Sky film', connection_type: 'referenced', date_mentioned: '1993' }, { event_name: 'not stated', connection_type: '', date_mentioned: '' }],
            total_witnesses_mentioned: 7, named_witnesses: ['Mike Rogers', 'unknown'],
            reported_to_authorities: true, authority_response: 'Sheriff searched for five days',
            media_coverage: { was_reported_in_media: true, media_outlets: ['National Enquirer'], documentary_appearances: [] },
        },
        evidence_score: 45, contact_depth_score: null, transformation_score: '31',
    },
];
const PROFILES = [
    { slug: 'robert-walton', display_name: 'R. Walton', video_ids: [ID_T], total_views: 10, experience_type: null, recurrence: null, social_links: {} },
    { slug: 'travis-walton', display_name: 'Travis Walton', video_ids: [ID_T, ID_SCOPE, ID_HIDDEN], total_views: '955', experience_type: 'abduction', recurrence: 'one-time', social_links: { website: 'https://travis.example', bad: 'javascript:x' } },
];
const CHANNELS = [
    { channel_id: 'C1', channel_name: 'Chan One', custom_url: '@chanone', hidden: false },
    { channel_id: 'C2', channel_name: 'Gone', custom_url: null, hidden: true },
];

const valuesOf = (calls: Call[], method: string, col: string) => {
    const c = calls.find((x) => x.method === method && x.args[0] === col);
    return c ? ([] as string[]).concat(c.args[1] as string | string[]) : null;
};

function defaultHandler(table: string, calls: Call[]): Result {
    const pick = <T extends { video_id?: string; channel_id?: string }>(rows: T[], col: 'video_id' | 'channel_id') => {
        const ids = valuesOf(calls, 'in', col) ?? valuesOf(calls, 'eq', col);
        return ids ? rows.filter((r) => ids.includes(String(r[col]))) : rows;
    };
    if (table === 'uap_vids') return { data: pick(VIDS, 'video_id'), error: null };
    if (table === 'uap_analysis') return { data: pick(ANALYSES, 'video_id'), error: null };
    if (table === 'uap_encounters') return { data: pick(ENCOUNTERS, 'video_id'), error: null };
    if (table === 'uap_channels') return { data: pick(CHANNELS, 'channel_id'), error: null };
    if (table === 'uap_contactee_profiles') {
        const head = calls.some((c) => c.method === 'select' && (c.args[1] as { head?: boolean } | undefined)?.head);
        return head ? { data: null, error: null, count: 412 } : { data: PROFILES, error: null };
    }
    return { data: [], error: { message: `unexpected table ${table}` } };
}

beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.SHORTMAKER_API_KEY = KEY;
    resetRateLimit();
    h.handler = defaultHandler;
});

describe('GET /api/research/uap/cases/[videoId]', () => {
    const call = (id: string, query = '', headers = AUTH) => caseGET(get(`/api/research/uap/cases/${id}${query}`, headers), { params: Promise.resolve({ videoId: id }) });

    it('needs the key and a video ID', async () => {
        expect((await call(ID_T, '', {} as typeof AUTH)).status).toBe(401);
        expect((await call('short')).status).toBe(400);
        expect((await call(ID_T, '?include=journey')).status).toBe(400);
    });

    it('returns the case with its coding, encounters and transcript', async () => {
        const res = await call(ID_T, '?include=transcript');
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const { case: c } = UapCaseResponseSchema.parse(await res.json());
        expect(c.case_id).toBe(`uap:${ID_T}`);
        // The most viewed profile wins when a video is on two.
        expect(c.experiencer).toMatchObject({ name: 'Travis Walton', profile_slug: 'travis-walton', profile_url: 'https://profoundufo.com/experiencer/travis-walton', links: { website: 'https://travis.example' }, other_video_count: 2 });
        expect(c.source).toMatchObject({ pp_url: `https://profoundufo.com/video/${ID_T}`, channel_url: 'https://www.youtube.com/@chanone', views: 900, published_at: '2019-03-01' });
        expect(c.classification).toMatchObject({ experience_type: 'abduction', hynek_type: 'CE4', vallee_type: null, tier: 1 });
        expect(c.scores).toEqual({ evidence: 40, contact_depth: 20, transformation: 30 });
        expect(c.content_safety.flags).toEqual(['distressing_content']);
        expect(c.encounters[0]).toMatchObject({ place: 'forest road, Snowflake, Arizona, USA', witnesses: 7, named_witnesses: ['Mike Rogers'], military: null, connected_cases: ['Fire in the Sky film, 1993'], media: ['National Enquirer'], scores: { evidence: 45, contact_depth: null, transformation: 31 } });
        expect(c.transcript?.segments).toEqual([{ start: 3, end: 7, text: 'the beam hit me' }]);
    });

    it('reads no transcript unless asked', async () => {
        let vidSelect = '';
        h.handler = (t, calls) => {
            if (t === 'uap_vids') vidSelect = String(calls.find((c) => c.method === 'select')?.args[0]);
            return defaultHandler(t, calls);
        };
        const { case: c } = UapCaseResponseSchema.parse(await (await call(ID_T)).json());
        expect(c.transcript).toBeUndefined();
        expect(vidSelect).not.toContain('raw_timestamped_subtitles');
    });

    it('is 404 for an unknown, out-of-scope or hidden video, and 503 when the database fails', async () => {
        expect((await call('zzzzzzzzzzz')).status).toBe(404);
        expect((await call(ID_SCOPE)).status).toBe(404);
        expect((await call(ID_HIDDEN)).status).toBe(404);
        h.handler = () => ({ data: null, error: { message: 'boom' } });
        expect((await call(ID_T)).status).toBe(503);
    });
});

describe('GET /api/research/uap/experiencers', () => {
    it('needs the key', async () => {
        expect((await listGET(get('/api/research/uap/experiencers', {}))).status).toBe(401);
    });

    it('lists published profiles by total views with their served videos', async () => {
        const res = await listGET(get('/api/research/uap/experiencers?page=1&limit=50'));
        expect(res.status).toBe(200);
        const body = UapExperiencersResponseSchema.parse(await res.json());
        expect(body).toMatchObject({ domain: 'uap', total: 412, page: 1, limit: 50 });
        const travis = body.experiencers.find((e) => e.slug === 'travis-walton')!;
        expect(travis).toMatchObject({ name: 'Travis Walton', total_views: 955, profile_url: 'https://profoundufo.com/experiencer/travis-walton' });
        // Out of scope (tier 3) and hidden-channel videos are left out.
        expect(travis.videos.map((v) => v.video_id)).toEqual([ID_T]);
        expect(travis.videos[0]).toMatchObject({ summary: 'Travis Walton was a logger...', safety_flags: ['distressing_content'], pp_url: `https://profoundufo.com/video/${ID_T}` });
        // His own encounter, told by him.
        expect(travis.videos[0]).toMatchObject({ role: 'tells', others: 0 });
    });

    it('validates paging and returns 503 when the database fails', async () => {
        expect((await listGET(get('/api/research/uap/experiencers?limit=500'))).status).toBe(400);
        h.handler = () => ({ data: null, error: { message: 'boom' } });
        expect((await listGET(get('/api/research/uap/experiencers'))).status).toBe(503);
    });
});

describe('helpers', () => {
    it('drops the analysis\'s empty answers', () => {
        expect(stated(' not stated ')).toBeNull();
        expect(stated('Unknown.')).toBeNull();
        expect(stated('Navy')).toBe('Navy');
        expect(stated(3)).toBeNull();
    });

    it('describes a military witness and survives an empty context', () => {
        const e = encounterFrom({
            video_id: ID_T, encounter_index: 1, encounter_label: null, experiencer_name: null, source_type: null, hynek_type: null,
            encounter_context: JSON.stringify({ military_context: { is_military_witness: true, branch: 'Navy', rank: 'Commander', base_assignment: 'not stated', duty_context: 'training flight' } }),
            evidence_score: null, contact_depth_score: null, transformation_score: null,
        });
        expect(e.military).toBe('Navy, Commander, training flight');
        expect(encounterFrom({ video_id: ID_T, encounter_index: 0, encounter_label: null, experiencer_name: null, source_type: null, hynek_type: null, encounter_context: null, evidence_score: null, contact_depth_score: null, transformation_score: null })).toMatchObject({ place: null, witnesses: null, named_witnesses: [], connected_cases: [] });
    });

    it('says what a video is for a person: tells, retold, mentioned, or unknown', () => {
        expect(surnameOf('Major Jesse Marcel')).toBe('marcel');
        expect(surnameOf('Jesse Marcel Sr.')).toBe('marcel');
        expect(surnameOf('José Núñez')).toBe('nunez');
        expect(samePerson('Major Jesse Marcel', 'Jesse Marcel Sr.')).toBe(true);
        expect(samePerson('Betty Hill', 'Barney Hill')).toBe(false);
        expect(samePerson('R. Walton', 'Travis Walton')).toBe(false);
        expect(samePerson('T. Walton', 'Travis Walton')).toBe(true);
        expect(samePerson('Lazar', 'Bob Lazar')).toBe(true);
        expect(roleOf('Barney Hill', { experiencer_name: 'Betty Hill' }, [{ experiencer_name: 'Betty Hill', source_type: 'direct_experiencer' }])).toEqual({ role: 'mentioned', others: 1 });
        const arnold = { experiencer_name: 'Kenneth Arnold, Jesse Marcel' };
        const arnoldTells = [{ experiencer_name: 'Kenneth Arnold', source_type: 'direct_experiencer' }];
        expect(roleOf('Major Jesse Marcel', arnold, arnoldTells)).toEqual({ role: 'mentioned', others: 1 });
        expect(roleOf('Kenneth Arnold', arnold, arnoldTells)).toEqual({ role: 'tells', others: 0 });
        expect(roleOf('Kenneth Arnold', arnold, [{ experiencer_name: 'Kenneth Arnold', source_type: 'retold_encounter' }])).toEqual({ role: 'retold', others: 0 });
        expect(roleOf('Betty Hill', { experiencer_name: 'Betty Hill, Barney Hill, Travis Walton' }, [
            { experiencer_name: 'Betty Hill', source_type: 'interview_with_experiencer' },
            { experiencer_name: 'Travis Walton', source_type: 'retold_encounter' },
        ])).toEqual({ role: 'tells', others: 1 });
        // Named, but the analysis has no encounters to say by.
        expect(roleOf('Jesse Marcel', arnold, [])).toEqual({ role: null, others: 1 });
        expect(roleOf('Jesse Marcel', { experiencer_name: null }, [])).toEqual({ role: null, others: 0 });
    });
});
