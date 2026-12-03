/**
 * The Short Maker research API for UFO/UAP experiencers (profoundufo.com): the experiencer list and one case in
 * full, the same contract shape as the NDE routes where it can be (experiencer, source, summary, safety, transcript),
 * with the UFO archive's own coding in place of the NDE elements (Hynek and Vallée types, the encounters with
 * their date, place, witnesses and military context, the Contact Triad scores).
 */
import { z } from 'zod';
import { API_VERSION, ExperiencerSchema, TranscriptSegmentSchema } from './types';

export const UFO_SITE_URL = 'https://profoundufo.com';

export const UAP_PERMISSION_NOTE =
    'Public YouTube testimony. Retell in your own words, use short quotes, and credit and link the person. ' +
    'Claims about craft, beings and government programs are the person\'s own account. ' +
    'Project Profound holds no permission for photos or clips.';

/** One encounter the archive found in the video, with its context (never the segment text). */
export const UapEncounterSchema = z.object({
    index: z.number(),
    label: z.string().nullable(),
    experiencer_name: z.string().nullable(),
    /** direct_experiencer, interview_with_experiencer or retold_encounter. */
    source_type: z.string().nullable(),
    hynek_type: z.string().nullable(),
    date: z.string().nullable(),
    year: z.number().nullable(),
    time: z.string().nullable(),
    place: z.string().nullable(),
    setting: z.string().nullable(),
    witnesses: z.number().nullable(),
    named_witnesses: z.array(z.string()),
    /** "Navy, Commander, NAS Oceana, routine training flight", or null for a civilian. */
    military: z.string().nullable(),
    reported_to_authorities: z.boolean().nullable(),
    authority_response: z.string().nullable(),
    connected_cases: z.array(z.string()),
    media: z.array(z.string()),
    scores: z.object({ evidence: z.number().nullable(), contact_depth: z.number().nullable(), transformation: z.number().nullable() }),
});

export const UapCaseSchema = z.object({
    case_id: z.string(),
    video_id: z.string(),
    experiencer: z.object({
        name: z.string().nullable(),
        profile_slug: z.string().nullable(),
        profile_url: z.string().nullable(),
        links: z.record(z.string(), z.string()),
        other_video_count: z.number(),
    }),
    source: z.object({
        platform: z.literal('youtube'),
        title: z.string().nullable(),
        channel_name: z.string().nullable(),
        channel_id: z.string().nullable(),
        channel_url: z.string().nullable(),
        video_url: z.string(),
        published_at: z.string().nullable(),
        views: z.number().nullable(),
        pp_url: z.string(),
    }),
    summary: z.string().nullable(),
    classification: z.object({
        /** The profile's kind of experience: contact, abduction, CE-5, ongoing, mixed. */
        experience_type: z.string().nullable(),
        /** What the video is: firsthand account, interview, documentary... */
        content_type: z.string().nullable(),
        hynek_type: z.string().nullable(),
        vallee_type: z.string().nullable(),
        overall_tone: z.string().nullable(),
        recurrence: z.string().nullable(),
        /** 1 a firsthand encounter, 2 research or commentary. */
        tier: z.number().nullable(),
    }),
    scores: z.object({ evidence: z.number().nullable(), contact_depth: z.number().nullable(), transformation: z.number().nullable() }),
    encounters: z.array(UapEncounterSchema),
    content_safety: z.object({ warning_level: z.string().nullable(), flags: z.array(z.string()) }),
    permission: z.object({ status: z.literal('none_on_file'), note: z.string() }),
});

export const UapCaseDetailSchema = UapCaseSchema.extend({
    transcript: z.object({ segments: z.array(TranscriptSegmentSchema) }).optional(),
});

export const UapCaseResponseSchema = z.object({
    api_version: z.literal(API_VERSION),
    domain: z.literal('uap'),
    case: UapCaseDetailSchema,
});

/** The same list shape as the NDE experiencer list, so Short Maker's roster reads both. */
export const UapExperiencersResponseSchema = z.object({
    api_version: z.literal(API_VERSION),
    domain: z.literal('uap'),
    total: z.number(),
    page: z.number(),
    limit: z.number(),
    experiencers: z.array(ExperiencerSchema),
});

export type UapEncounter = z.infer<typeof UapEncounterSchema>;
export type UapCase = z.infer<typeof UapCaseSchema>;
export type UapCaseDetail = z.infer<typeof UapCaseDetailSchema>;
export type UapCaseResponse = z.infer<typeof UapCaseResponseSchema>;
export type UapExperiencersResponse = z.infer<typeof UapExperiencersResponseSchema>;
