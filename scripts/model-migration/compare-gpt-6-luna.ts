/**
 * gpt-4o-mini → gpt-6-luna score comparison (OpenAI shuts gpt-4o / gpt-4o-mini
 * off on 2027-01-14). READ-ONLY against the video tables: it re-runs the
 * Greyson, cvNDE and UAP classification passes on already-scored videos and
 * compares them with the stored values. It writes nothing back to nde_* or uap_*.
 * (The OpenAI clients it calls still log their usage to api_usage_log, as every
 * call in the app does; that is the spend record, and how cost per call is read.)
 *
 * Each video is scored by:
 *   - gpt-6-luna            the new model (reasoning_effort 'none', same temperatures)
 *   - the legacy model      gpt-4o-mini (Greyson, cvNDE) / gpt-4o (classification),
 *                           re-run today, as a control: it separates the model
 *                           change from plain run-to-run variance against the
 *                           stored score. Works only until 2027-01-14.
 *
 * Sample: deterministic (ordered by md5 of the video id), N NDE videos whose
 * Greyson and cvNDE scores were written by gpt-4o-mini, and N UAP videos with a
 * stored classification, split across tiers 1/2/3.
 *
 * Build and run (no tsx in this repo; esbuild resolves the @/ paths):
 *   npx esbuild scripts/model-migration/compare-gpt-6-luna.ts --bundle --platform=node \
 *     --format=esm --outfile=/tmp/compare-gpt-6-luna.mjs
 *   node /tmp/compare-gpt-6-luna.mjs [--n 20] [--out research/model-migration]
 *
 * Needs NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_KEY and OPENAI_API_KEY.
 */
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeGreysonScore } from '@/lib/ai/greyson';
import { analyzeCvndeScore } from '@/lib/ai/cvnde';
import { classifyUapContent } from '@/lib/ai/classify-uap';

const NEW_MODEL = 'gpt-6-luna';

function arg(name: string, fallback: string): string {
    const i = process.argv.indexOf(`--${name}`);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const N = parseInt(arg('n', '20'), 10);
const OUT = path.resolve(arg('out', 'research/model-migration'));

const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    (process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)!,
);

/** Run fn with OPENAI_MODEL set (openAIModel() reads it at call time). */
async function withModel<T>(model: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.OPENAI_MODEL;
    process.env.OPENAI_MODEL = model;
    try {
        return await fn();
    } finally {
        if (prev === undefined) delete process.env.OPENAI_MODEL;
        else process.env.OPENAI_MODEL = prev;
    }
}

/** Small concurrency pool. */
async function pool<I, O>(items: I[], size: number, fn: (x: I) => Promise<O>): Promise<O[]> {
    const out: O[] = new Array(items.length);
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(size, items.length) }, async () => {
            while (next < items.length) {
                const i = next++;
                out[i] = await fn(items[i]);
            }
        }),
    );
    return out;
}

const md5Order = (ids: string[]) =>
    [...ids].sort((a, b) => hash(a) - hash(b));
function hash(s: string): number {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
}

// ─── NDE ────────────────────────────────────────────────────────────────────

interface NdeRow {
    videoId: string;
    title: string | null;
    subtitles_punctuated: string;
    rvnde_total_score: number;
    rvnde_level: string | null;
    greyson: number;
    greysonClass: string | null;
}

async function ndeSample(): Promise<NdeRow[]> {
    // Candidates: gpt-4o-mini-scored rows with a cvNDE score and a transcript.
    const { data: vids, error } = await supabase
        .from('nde_vids')
        .select('videoId')
        .eq('analysis_ai_model_used', 'gpt-4o-mini')
        .not('rvnde_total_score', 'is', null)
        .not('subtitles_punctuated', 'is', null)
        .limit(2000);
    if (error) throw error;
    const ordered = md5Order((vids ?? []).map((v) => v.videoId as string));

    const out: NdeRow[] = [];
    for (let i = 0; i < ordered.length && out.length < N; i += 40) {
        const ids = ordered.slice(i, i + 40);
        const [{ data: a }, { data: v }] = await Promise.all([
            supabase.from('nde_analysis').select('video_id, total_greyson_score, scale_agreement').in('video_id', ids),
            supabase.from('nde_vids').select('videoId, title, subtitles_punctuated, rvnde_total_score, rvnde_level').in('videoId', ids),
        ]);
        const byId = new Map((a ?? []).map((r) => [r.video_id as string, r]));
        for (const id of ids) {
            const an = byId.get(id);
            const vr = (v ?? []).find((r) => r.videoId === id);
            if (!an || an.total_greyson_score == null || !vr || (vr.subtitles_punctuated ?? '').length < 2000) continue;
            out.push({
                videoId: id,
                title: vr.title,
                subtitles_punctuated: vr.subtitles_punctuated,
                rvnde_total_score: vr.rvnde_total_score,
                rvnde_level: vr.rvnde_level,
                greyson: an.total_greyson_score,
                greysonClass: an.scale_agreement ?? null,
            });
            if (out.length >= N) break;
        }
    }
    return out;
}

// ─── UAP ────────────────────────────────────────────────────────────────────

interface UapRow {
    video_id: string;
    title: string | null;
    description: string | null;
    subtitles_punctuated: string;
    tier: number;
    track: string | null;
    content_type: string | null;
    source_type: string | null;
    classifier_model: string | null;
}

async function uapSample(): Promise<UapRow[]> {
    const perTier = [Math.ceil(N * 0.4), Math.ceil(N * 0.35), 0];
    perTier[2] = N - perTier[0] - perTier[1];
    const out: UapRow[] = [];
    for (const [idx, tier] of [1, 2, 3].entries()) {
        const { data: ids, error } = await supabase
            .from('uap_vids')
            .select('video_id')
            .eq('tier', tier)
            .not('subtitles_punctuated', 'is', null)
            .limit(3000);
        if (error) throw error;
        const pick = md5Order((ids ?? []).map((r) => r.video_id as string)).slice(0, perTier[idx] * 2);
        const { data: rows } = await supabase
            .from('uap_vids')
            .select('video_id, title, description, subtitles_punctuated, tier, track, content_type, source_type, classifier_model')
            .in('video_id', pick);
        const ordered = md5Order(pick)
            .map((id) => (rows ?? []).find((r) => r.video_id === id))
            .filter((r): r is UapRow => !!r && (r.subtitles_punctuated ?? '').length >= 1000)
            .slice(0, perTier[idx]);
        out.push(...ordered);
    }
    return out;
}

// ─── Stats ──────────────────────────────────────────────────────────────────

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
function pearson(xs: number[], ys: number[]): number {
    const mx = mean(xs), my = mean(ys);
    let num = 0, dx = 0, dy = 0;
    for (let i = 0; i < xs.length; i++) {
        num += (xs[i] - mx) * (ys[i] - my);
        dx += (xs[i] - mx) ** 2;
        dy += (ys[i] - my) ** 2;
    }
    return num / Math.sqrt(dx * dy);
}
function summarize(stored: number[], rerun: number[]) {
    const diffs = rerun.map((r, i) => r - stored[i]);
    return {
        n: stored.length,
        meanStored: +mean(stored).toFixed(2),
        meanRerun: +mean(rerun).toFixed(2),
        meanDiff: +mean(diffs).toFixed(2),
        meanAbsDiff: +mean(diffs.map(Math.abs)).toFixed(2),
        exact: diffs.filter((d) => d === 0).length,
        within2: diffs.filter((d) => Math.abs(d) <= 2).length,
        r: +pearson(stored, rerun).toFixed(3),
    };
}
const pairs = <T>(rows: T[], a: (r: T) => number | null | undefined, b: (r: T) => number | null | undefined) => {
    const xs: number[] = [], ys: number[] = [];
    for (const r of rows) {
        const x = a(r), y = b(r);
        if (typeof x === 'number' && typeof y === 'number') { xs.push(x); ys.push(y); }
    }
    return summarize(xs, ys);
};

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
    const started = new Date().toISOString();
    fs.mkdirSync(OUT, { recursive: true });

    const nde = await ndeSample();
    const uap = await uapSample();
    console.log(`sample: ${nde.length} NDE, ${uap.length} UAP (tiers ${uap.map((u) => u.tier).join(',')})`);

    const ndeRuns = async (model: string) =>
        withModel(model, () =>
            pool(nde, 5, async (v) => {
                const t0 = Date.now();
                const [g, c] = await Promise.all([
                    analyzeGreysonScore(v.subtitles_punctuated),
                    analyzeCvndeScore(v.subtitles_punctuated),
                ]);
                return { greyson: g?.total_score ?? null, greysonClass: g?.classification ?? null, cvnde: c?.total_score ?? null, cvndeLevel: c?.level ?? null, ms: Date.now() - t0 };
            }),
        );
    const uapRuns = async (model: string) =>
        withModel(model, () =>
            pool(uap, 5, async (v) => {
                const t0 = Date.now();
                const r = await classifyUapContent(v.subtitles_punctuated, v.title ?? undefined, v.description ?? undefined, undefined);
                return r
                    ? { tier: r.tier, track: r.track, content_type: r.content_type, source_type: r.source_type, confidence: r.confidence, ms: Date.now() - t0 }
                    : null;
            }),
        );

    // Sequential by model: OPENAI_MODEL is process-wide.
    const ndeLuna = await ndeRuns(NEW_MODEL);
    const ndeMini = await ndeRuns('gpt-4o-mini');
    const uapLuna = await uapRuns(NEW_MODEL);
    const uapLegacy = await uapRuns('gpt-4o');

    const ndeRows = nde.map((v, i) => ({
        videoId: v.videoId,
        title: v.title,
        stored: { greyson: v.greyson, greysonClass: v.greysonClass, cvnde: v.rvnde_total_score, cvndeLevel: v.rvnde_level },
        luna: ndeLuna[i],
        mini_rerun: ndeMini[i],
    }));
    const uapRows = uap.map((v, i) => ({
        video_id: v.video_id,
        title: v.title,
        stored: { tier: v.tier, track: v.track, content_type: v.content_type, source_type: v.source_type, classifier_model: v.classifier_model },
        luna: uapLuna[i],
        gpt4o_rerun: uapLegacy[i],
    }));

    const agree = (rows: typeof uapRows, key: 'tier' | 'track' | 'content_type' | 'source_type', which: 'luna' | 'gpt4o_rerun') => {
        const ok = rows.filter((r) => r[which]);
        return { agree: ok.filter((r) => String(r[which]![key]) === String(r.stored[key])).length, of: ok.length };
    };
    const lunaVsMini = (key: 'tier' | 'content_type') => {
        const ok = uapRows.filter((r) => r.luna && r.gpt4o_rerun);
        return { agree: ok.filter((r) => String(r.luna![key]) === String(r.gpt4o_rerun![key])).length, of: ok.length };
    };

    const summary = {
        started,
        finished: new Date().toISOString(),
        sample: { nde: nde.length, uap: uap.length },
        failures: {
            luna: { greyson: ndeLuna.filter((r) => r.greyson == null).length, cvnde: ndeLuna.filter((r) => r.cvnde == null).length, classify: uapLuna.filter((r) => !r).length },
            legacy: { greyson: ndeMini.filter((r) => r.greyson == null).length, cvnde: ndeMini.filter((r) => r.cvnde == null).length, classify: uapLegacy.filter((r) => !r).length },
        },
        greyson: {
            luna_vs_stored: pairs(ndeRows, (r) => r.stored.greyson, (r) => r.luna.greyson),
            mini_rerun_vs_stored: pairs(ndeRows, (r) => r.stored.greyson, (r) => r.mini_rerun.greyson),
            luna_vs_mini_rerun: pairs(ndeRows, (r) => r.mini_rerun.greyson, (r) => r.luna.greyson),
            class_agree_luna_vs_stored: ndeRows.filter((r) => r.luna.greysonClass && r.luna.greysonClass === r.stored.greysonClass).length,
        },
        cvnde: {
            luna_vs_stored: pairs(ndeRows, (r) => r.stored.cvnde, (r) => r.luna.cvnde),
            mini_rerun_vs_stored: pairs(ndeRows, (r) => r.stored.cvnde, (r) => r.mini_rerun.cvnde),
            luna_vs_mini_rerun: pairs(ndeRows, (r) => r.mini_rerun.cvnde, (r) => r.luna.cvnde),
            level_agree_luna_vs_stored: ndeRows.filter((r) => r.luna.cvndeLevel && r.luna.cvndeLevel === r.stored.cvndeLevel).length,
        },
        classify: {
            luna_vs_stored: { tier: agree(uapRows, 'tier', 'luna'), track: agree(uapRows, 'track', 'luna'), content_type: agree(uapRows, 'content_type', 'luna'), source_type: agree(uapRows, 'source_type', 'luna') },
            gpt4o_rerun_vs_stored: { tier: agree(uapRows, 'tier', 'gpt4o_rerun'), track: agree(uapRows, 'track', 'gpt4o_rerun'), content_type: agree(uapRows, 'content_type', 'gpt4o_rerun'), source_type: agree(uapRows, 'source_type', 'gpt4o_rerun') },
            luna_vs_gpt4o_rerun: { tier: lunaVsMini('tier'), content_type: lunaVsMini('content_type') },
        },
        latency_ms_mean: {
            nde_pair_luna: Math.round(mean(ndeLuna.map((r) => r.ms))),
            nde_pair_mini: Math.round(mean(ndeMini.map((r) => r.ms))),
            classify_luna: Math.round(mean(uapLuna.filter(Boolean).map((r) => r!.ms))),
            classify_gpt4o: Math.round(mean(uapLegacy.filter(Boolean).map((r) => r!.ms))),
        },
    };

    fs.writeFileSync(path.join(OUT, 'comparison-rows.json'), JSON.stringify({ nde: ndeRows, uap: uapRows }, null, 2));
    fs.writeFileSync(path.join(OUT, 'comparison-summary.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
