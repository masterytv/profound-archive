/**
 * The UFO/UAP side of the Short Maker research API: the experiencer list (published contactee profiles by total
 * views, as profoundufo.com/experiencer shows them) and one case in full. Read-only: selects on
 * uap_contactee_profiles, uap_vids, uap_analysis, uap_encounters and uap_channels. The large columns (the
 * transcript, the encounters' segment text and breakdowns) are read only where they are needed.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { extractSegments } from '@/lib/ai/format-timestamped-transcript';
import { channelUrl, safetyFlags, youtubeUrl } from './build-case';
import type { ExperiencersParams } from './params';
import { API_VERSION, type Experiencer, type ExperiencerVideo } from './types';
import {
    UAP_PERMISSION_NOTE,
    UFO_SITE_URL,
    type UapCaseDetail,
    type UapEncounter,
    type UapExperiencersResponse,
} from './uap-types';

const CHUNK = 150;

export interface UapProfileRow {
    slug: string;
    display_name: string | null;
    video_ids: string[] | null;
    total_views: number | string | null;
    experience_type?: string | null;
    recurrence?: string | null;
    social_links?: unknown;
}

export interface UapVidRow {
    video_id: string;
    title: string | null;
    channel_id: string | null;
    channel_name: string | null;
    date: string | null;
    view_count: number | string | null;
    tier: number | null;
    content_type: string | null;
    experiencer_name: string | null;
    analysis_uap_summary: string | null;
    raw_timestamped_subtitles?: unknown;
}

export interface UapAnalysisRow {
    video_id: string;
    evidence_score: number | null;
    contact_depth_score: number | null;
    transformation_score: number | null;
    experience_type: string | null;
    overall_tone: string | null;
    recurrence_pattern: string | null;
    hynek_type: string | null;
    vallee_type: string | null;
    content_safety: unknown;
}

export interface UapEncounterRow {
    video_id: string;
    encounter_index: number | null;
    encounter_label: string | null;
    experiencer_name: string | null;
    source_type: string | null;
    hynek_type: string | null;
    encounter_context: unknown;
    evidence_score: number | null;
    contact_depth_score: number | null;
    transformation_score: number | null;
}

export interface UapChannelRow {
    channel_id: string;
    channel_name: string | null;
    custom_url: string | null;
    hidden: boolean | null;
}

export interface UapCaseRows {
    vid: UapVidRow;
    analysis: UapAnalysisRow | null;
    profile: UapProfileRow | null;
    channel: UapChannelRow | null;
    encounters: UapEncounterRow[];
}

const VID_COLUMNS = 'video_id,title,channel_id,channel_name,date,view_count,tier,content_type,experiencer_name,analysis_uap_summary';
const ANALYSIS_COLUMNS =
    'video_id,evidence_score,contact_depth_score,transformation_score,experience_type,overall_tone,recurrence_pattern,hynek_type,vallee_type,content_safety';
const ENCOUNTER_COLUMNS =
    'video_id,encounter_index,encounter_label,experiencer_name,source_type,hynek_type,encounter_context,evidence_score,contact_depth_score,transformation_score';

const toNumber = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

/** A string the analysis gave, or null for its empty answers ("not stated", "unknown", "none"). */
export function stated(v: unknown): string | null {
    if (typeof v !== 'string') return null;
    const s = v.replace(/\s+/g, ' ').trim();
    if (!s || /^(not stated|not mentioned|unknown|none|n\/a|null|unspecified)\.?$/i.test(s)) return null;
    return s;
}

/** A video the API serves: not out of scope (tier 3) and not on a hidden channel. */
export const servedVideo = (vid: Pick<UapVidRow, 'tier'>, channel: Pick<UapChannelRow, 'hidden'> | null | undefined) =>
    vid.tier !== 3 && !channel?.hidden;

function readObject(raw: unknown): Record<string, unknown> | null {
    let value = raw;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            return null;
        }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(stated).filter((x): x is string => !!x) : []);

/** One uap_encounters row as the API gives it: the context made plain, the empty answers dropped. */
export function encounterFrom(r: UapEncounterRow): UapEncounter {
    const ctx = readObject(r.encounter_context) ?? {};
    const loc = readObject(ctx.location) ?? {};
    const mil = readObject(ctx.military_context) ?? {};
    const media = readObject(ctx.media_coverage) ?? {};
    const place = [stated(loc.description), stated(loc.nearest_city), stated(loc.state_province), stated(loc.country)]
        .filter((x, i, all): x is string => !!x && !all.slice(0, i).some((y) => y && y.includes(x)))
        .join(', ');
    const military =
        mil.is_military_witness === true
            ? [stated(mil.branch), stated(mil.rank), stated(mil.base_assignment), stated(mil.duty_context)].filter(Boolean).join(', ') ||
              'military witness'
            : null;
    const connected = Array.isArray(ctx.connected_cases)
        ? ctx.connected_cases
              .map((c) => readObject(c))
              .filter((c): c is Record<string, unknown> => !!c && !!stated(c.event_name))
              .map((c) => [stated(c.event_name), stated(c.date_mentioned)].filter(Boolean).join(', '))
        : [];
    const witnesses = toNumber(ctx.total_witnesses_mentioned);
    return {
        index: r.encounter_index ?? 0,
        label: stated(r.encounter_label),
        experiencer_name: stated(r.experiencer_name),
        source_type: stated(r.source_type),
        hynek_type: stated(r.hynek_type),
        date: stated(ctx.event_date),
        year: toNumber(ctx.event_year),
        time: stated(ctx.event_time),
        place: place || null,
        setting: stated(loc.setting),
        witnesses: witnesses && witnesses > 0 ? witnesses : null,
        named_witnesses: strings(ctx.named_witnesses),
        military,
        reported_to_authorities: typeof ctx.reported_to_authorities === 'boolean' ? ctx.reported_to_authorities : null,
        authority_response: stated(ctx.authority_response),
        connected_cases: connected,
        media: [...strings(media.media_outlets), ...strings(media.documentary_appearances)],
        scores: {
            evidence: toNumber(r.evidence_score),
            contact_depth: toNumber(r.contact_depth_score),
            transformation: toNumber(r.transformation_score),
        },
    };
}

function readLinks(raw: unknown): Record<string, string> {
    const obj = readObject(raw);
    if (!obj) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) if (typeof v === 'string' && /^https?:\/\//.test(v)) out[k] = v;
    return out;
}

export const ufoVideoUrl = (videoId: string) => `${UFO_SITE_URL}/video/${videoId}`;
export const ufoProfileUrl = (slug: string) => `${UFO_SITE_URL}/experiencer/${slug}`;

/** A case in full from its rows. Pure. */
export function buildUapCase(rows: UapCaseRows, opts: { transcript?: boolean } = {}): UapCaseDetail {
    const { vid, analysis, profile, channel } = rows;
    const name = profile?.display_name?.trim() || vid.experiencer_name?.split(',')[0]?.trim() || null;
    const out: UapCaseDetail = {
        case_id: `uap:${vid.video_id}`,
        video_id: vid.video_id,
        experiencer: {
            name,
            profile_slug: profile?.slug ?? null,
            profile_url: profile ? ufoProfileUrl(profile.slug) : null,
            links: readLinks(profile?.social_links),
            other_video_count: profile?.video_ids ? Math.max(0, profile.video_ids.length - 1) : 0,
        },
        source: {
            platform: 'youtube',
            title: vid.title,
            channel_name: channel?.channel_name ?? vid.channel_name,
            channel_id: vid.channel_id,
            channel_url: channelUrl(vid.channel_id, channel?.custom_url ?? null),
            video_url: youtubeUrl(vid.video_id),
            published_at: vid.date ? vid.date.slice(0, 10) : null,
            views: toNumber(vid.view_count),
            pp_url: ufoVideoUrl(vid.video_id),
        },
        summary: vid.analysis_uap_summary,
        classification: {
            experience_type: stated(profile?.experience_type) ?? stated(analysis?.experience_type),
            content_type: stated(vid.content_type),
            hynek_type: stated(analysis?.hynek_type),
            vallee_type: stated(analysis?.vallee_type),
            overall_tone: stated(analysis?.overall_tone),
            recurrence: stated(analysis?.recurrence_pattern) ?? stated(profile?.recurrence),
            tier: toNumber(vid.tier),
        },
        scores: {
            evidence: toNumber(analysis?.evidence_score),
            contact_depth: toNumber(analysis?.contact_depth_score),
            transformation: toNumber(analysis?.transformation_score),
        },
        encounters: [...rows.encounters].sort((a, b) => (a.encounter_index ?? 0) - (b.encounter_index ?? 0)).map(encounterFrom),
        content_safety: safetyFlags(analysis?.content_safety),
        permission: { status: 'none_on_file', note: UAP_PERMISSION_NOTE },
    };
    if (opts.transcript) {
        out.transcript = {
            segments: (extractSegments(vid.raw_timestamped_subtitles) ?? [])
                .filter((s) => typeof s?.text === 'string')
                .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: s.text })),
        };
    }
    return out;
}

/** Everything one case is built from; null when the video is not in the UFO archive. */
export async function fetchUapCaseRows(supabase: SupabaseClient, videoId: string, opts: { transcript?: boolean } = {}): Promise<UapCaseRows | null> {
    const [vids, analyses, encounters, profiles] = await Promise.all([
        supabase.from('uap_vids').select(VID_COLUMNS + (opts.transcript ? ',raw_timestamped_subtitles' : '')).eq('video_id', videoId),
        supabase.from('uap_analysis').select(ANALYSIS_COLUMNS).eq('video_id', videoId),
        supabase.from('uap_encounters').select(ENCOUNTER_COLUMNS).eq('video_id', videoId),
        supabase
            .from('uap_contactee_profiles')
            .select('slug,display_name,video_ids,total_views,experience_type,recurrence,social_links')
            .not('published_at', 'is', null)
            .overlaps('video_ids', [videoId]),
    ]);
    if (vids.error) throw new Error(`uap_vids read failed: ${vids.error.message}`);
    if (analyses.error) throw new Error(`uap_analysis read failed: ${analyses.error.message}`);
    if (encounters.error) throw new Error(`uap_encounters read failed: ${encounters.error.message}`);
    if (profiles.error) throw new Error(`uap_contactee_profiles read failed: ${profiles.error.message}`);
    const vid = ((vids.data ?? []) as unknown as UapVidRow[])[0];
    if (!vid) return null;
    let channel: UapChannelRow | null = null;
    if (vid.channel_id) {
        const ch = await supabase.from('uap_channels').select('channel_id,channel_name,custom_url,hidden').eq('channel_id', vid.channel_id);
        if (ch.error) throw new Error(`uap_channels read failed: ${ch.error.message}`);
        channel = ((ch.data ?? []) as UapChannelRow[])[0] ?? null;
    }
    // The most viewed profile when a video is on two (a duplicate profile: bob-lazar and robert-lazar).
    const profile =
        ((profiles.data ?? []) as UapProfileRow[]).sort((a, b) => (toNumber(b.total_views) ?? 0) - (toNumber(a.total_views) ?? 0))[0] ?? null;
    return {
        vid,
        analysis: ((analyses.data ?? []) as unknown as UapAnalysisRow[])[0] ?? null,
        profile,
        channel,
        encounters: (encounters.data ?? []) as unknown as UapEncounterRow[],
    };
}

const chunks = <T>(list: T[], size: number): T[][] =>
    Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

async function readAll<T>(read: (ids: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }>, ids: string[], what: string): Promise<T[]> {
    const out: T[] = [];
    for (const part of chunks(ids, CHUNK)) {
        const { data, error } = await read(part);
        if (error) throw new Error(`${what} read failed: ${error.message}`);
        out.push(...((data ?? []) as T[]));
    }
    return out;
}

/** Published UFO contactee profiles by total views, a page at a time, each with the videos the API serves. */
export async function listUapExperiencers(supabase: SupabaseClient, p: ExperiencersParams): Promise<UapExperiencersResponse> {
    const from = (p.page - 1) * p.limit;
    const [count, page] = await Promise.all([
        supabase.from('uap_contactee_profiles').select('id', { count: 'exact', head: true }).not('published_at', 'is', null),
        supabase
            .from('uap_contactee_profiles')
            .select('slug,display_name,video_ids,total_views')
            .not('published_at', 'is', null)
            .order('total_views', { ascending: false, nullsFirst: false })
            .order('slug', { ascending: true })
            .range(from, from + p.limit - 1),
    ]);
    if (count.error) throw new Error(`uap_contactee_profiles count failed: ${count.error.message}`);
    if (page.error) throw new Error(`uap_contactee_profiles read failed: ${page.error.message}`);
    const profiles = (page.data ?? []) as UapProfileRow[];

    const ids = [...new Set(profiles.flatMap((r) => r.video_ids ?? []))];
    const [vids, analyses, encounters] = await Promise.all([
        readAll<UapVidRow>((part) => supabase.from('uap_vids').select(VID_COLUMNS).in('video_id', part), ids, 'uap_vids'),
        readAll<{ video_id: string; content_safety: unknown }>(
            (part) => supabase.from('uap_analysis').select('video_id,content_safety').in('video_id', part),
            ids,
            'uap_analysis',
        ),
        readAll<Pick<UapEncounterRow, 'video_id' | 'experiencer_name' | 'source_type'>>(
            (part) => supabase.from('uap_encounters').select('video_id,experiencer_name,source_type').in('video_id', part),
            ids,
            'uap_encounters',
        ),
    ]);
    const channelIds = [...new Set(vids.map((v) => v.channel_id).filter((x): x is string => !!x))];
    const channels = await readAll<UapChannelRow>(
        (part) => supabase.from('uap_channels').select('channel_id,channel_name,custom_url,hidden').in('channel_id', part),
        channelIds,
        'uap_channels',
    );
    return {
        api_version: API_VERSION,
        domain: 'uap',
        total: count.count ?? 0,
        page: p.page,
        limit: p.limit,
        experiencers: experiencersFrom(profiles, vids, analyses, channels, encounters),
    };
}

const TITLES = /^(mr|mrs|ms|miss|dr|prof|sir|major|maj|col|colonel|lt|lieutenant|capt|captain|cmdr|commander|sgt|sergeant|gen|general|adm|admiral|cpl|corporal|pvt|private|rev|father|sister|brother|jr|sr|ii|iii|iv)$/;

/** A name's words for matching, lower case without accents, titles and suffixes dropped. Pure. */
function nameWords(name: string | null | undefined): string[] {
    return (name ?? '')
        .replace(/\([^)]*\)/g, ' ')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .split(/[^a-z'’-]+/)
        .filter((w) => w && !TITLES.test(w));
}

/** A person's surname, titles and suffixes ignored. Pure. */
export function surnameOf(name: string | null | undefined): string | null {
    const w = nameWords(name);
    return w.length ? w[w.length - 1] : null;
}

/**
 * Whether two names are one person: the same surname, and when both give a first name, the same first name or initial
 * ("Major Jesse Marcel" is "Jesse Marcel Sr."; Betty Hill is not Barney Hill). Pure.
 */
export function samePerson(a: string | null | undefined, b: string | null | undefined): boolean {
    const x = nameWords(a);
    const y = nameWords(b);
    if (!x.length || !y.length || x[x.length - 1] !== y[y.length - 1]) return false;
    if (x.length < 2 || y.length < 2) return true;
    const [f, g] = [x[0], y[0]];
    return f === g || ((f.length === 1 || g.length === 1) && f[0] === g[0]);
}

const FIRSTHAND = new Set(['direct_experiencer', 'interview_with_experiencer']);

/**
 * What a video is for one person, from the analysis (Short Maker, 2026-12-04: a profile's videos include every video
 * that names the person, and Jesse Marcel's Short was made from one that tells Kenneth Arnold's sighting). "tells" when
 * an encounter of theirs is told firsthand or in an interview, "retold" when someone else tells it, "mentioned" when the
 * video's encounters are other people's, null when the analysis has no encounters to say by. Pure.
 */
export function roleOf(person: string, vid: Pick<UapVidRow, 'experiencer_name'>, encounters: Pick<UapEncounterRow, 'experiencer_name' | 'source_type'>[]): { role: 'tells' | 'retold' | 'mentioned' | null; others: number } {
    const listed = (vid.experiencer_name ?? '').split(',').map((n) => stated(n.trim())).filter((n): n is string => !!n);
    const names = encounters.length ? encounters.map((e) => stated(e.experiencer_name)).filter((n): n is string => !!n) : listed;
    const others = names.filter((n, i) => !samePerson(person, n) && names.findIndex((m) => samePerson(m, n)) === i).length;
    const mine = encounters.filter((e) => samePerson(person, e.experiencer_name));
    if (mine.some((e) => FIRSTHAND.has(e.source_type ?? ''))) return { role: 'tells', others };
    if (mine.length) return { role: 'retold', others };
    if (!encounters.length && listed.some((n) => samePerson(person, n))) return { role: null, others };
    return { role: encounters.length || listed.length ? 'mentioned' : null, others };
}

/** The list's people from their rows. Pure. */
export function experiencersFrom(
    profiles: UapProfileRow[],
    vids: UapVidRow[],
    analyses: { video_id: string; content_safety: unknown }[],
    channels: UapChannelRow[],
    encounters: Pick<UapEncounterRow, 'video_id' | 'experiencer_name' | 'source_type'>[] = [],
): Experiencer[] {
    const encountersBy = new Map<string, Pick<UapEncounterRow, 'video_id' | 'experiencer_name' | 'source_type'>[]>();
    for (const e of encounters) encountersBy.set(e.video_id, [...(encountersBy.get(e.video_id) ?? []), e]);
    const vidBy = new Map(vids.map((v) => [v.video_id, v]));
    const safetyBy = new Map(analyses.map((a) => [a.video_id, safetyFlags(a.content_safety).flags]));
    const channelBy = new Map(channels.map((c) => [c.channel_id, c]));
    return profiles
        .filter((r) => r.display_name?.trim())
        .map((r) => {
            const videos: ExperiencerVideo[] = (r.video_ids ?? []).flatMap((id) => {
                const v = vidBy.get(id);
                const channel = v?.channel_id ? channelBy.get(v.channel_id) : undefined;
                if (!v || !servedVideo(v, channel)) return [];
                return [
                    {
                        video_id: v.video_id,
                        title: v.title,
                        channel_name: channel?.channel_name ?? v.channel_name,
                        channel_url: channelUrl(v.channel_id, channel?.custom_url ?? null),
                        video_url: youtubeUrl(v.video_id),
                        pp_url: ufoVideoUrl(v.video_id),
                        views: toNumber(v.view_count),
                        published_at: v.date ? v.date.slice(0, 10) : null,
                        summary: v.analysis_uap_summary,
                        safety_flags: safetyBy.get(v.video_id) ?? [],
                        ...roleOf(r.display_name!.trim(), v, encountersBy.get(v.video_id) ?? []),
                    },
                ];
            });
            videos.sort((a, b) => (b.views ?? 0) - (a.views ?? 0));
            return {
                slug: r.slug,
                name: r.display_name!.trim(),
                profile_url: ufoProfileUrl(r.slug),
                total_views: toNumber(r.total_views) ?? 0,
                videos,
            };
        });
}
