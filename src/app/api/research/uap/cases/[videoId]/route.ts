/**
 * GET /api/research/uap/cases/{videoId}?include=transcript — one UFO/UAP case in full, for Short Maker's UFO
 * channel (read-only): the person, the video, the archive's summary and coding, the encounters with their context,
 * and with include=transcript the line-level captions with start/end seconds.
 */
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { checkRateLimit } from '@/lib/rate-limit';
import { requireShortMakerKey } from '@/lib/research/shortmaker/auth';
import { badRequest, getReadClient, json, upstreamError } from '@/lib/research/shortmaker/http';
import { formatIssues, paramsObject, VIDEO_ID_RE } from '@/lib/research/shortmaker/params';
import { API_VERSION } from '@/lib/research/shortmaker/types';
import { buildUapCase, fetchUapCaseRows, servedVideo } from '@/lib/research/shortmaker/uap';
import type { UapCaseResponse } from '@/lib/research/shortmaker/uap-types';

export const dynamic = 'force-dynamic';

const RATE_LIMIT = { name: 'shortmaker-uap-case', windowMs: 60_000, max: 60 };

const ParamsSchema = z.object({
    include: z
        .string()
        .optional()
        .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []))
        .superRefine((list, ctx) => {
            const bad = list.filter((x) => x !== 'transcript');
            if (bad.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `unknown include: ${bad.join(', ')}` });
        }),
});

export async function GET(req: NextRequest, { params }: { params: Promise<{ videoId: string }> }) {
    const denied = requireShortMakerKey(req);
    if (denied) return denied;
    const limited = checkRateLimit(req, RATE_LIMIT);
    if (limited) return limited;

    const { videoId } = await params;
    if (!VIDEO_ID_RE.test(videoId)) return badRequest('videoId must be an 11-character YouTube ID');
    const parsed = ParamsSchema.safeParse(paramsObject(req.nextUrl.searchParams));
    if (!parsed.success) return badRequest(formatIssues(parsed.error));
    const transcript = parsed.data.include.includes('transcript');

    try {
        const rows = await fetchUapCaseRows(getReadClient(), videoId, { transcript });
        if (!rows || !servedVideo(rows.vid, rows.channel)) return json({ error: 'Not found' }, 404);
        const body: UapCaseResponse = { api_version: API_VERSION, domain: 'uap', case: buildUapCase(rows, { transcript }) };
        return json(body);
    } catch (err) {
        return upstreamError('research/uap/cases/[videoId]', err);
    }
}
