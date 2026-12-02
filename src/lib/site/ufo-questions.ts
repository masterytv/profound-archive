import { createClient } from '@supabase/supabase-js';

/**
 * UFO blog posts link to UFO questions (uap_questions) as /uap/questions/<slug>,
 * but there are no UFO question pages: each question is answered by a blog post
 * (blog_posts.source_question_slug). This resolves a question to where a reader
 * should go instead:
 *   - the published UFO article that answers it, or
 *   - a semantic search of the UFO archive for the question's wording
 *     (when no article answers it, or the only article is the one being read).
 *
 * Read-only, anon client: both tables are publicly readable (RLS).
 */
export interface UfoQuestionTarget {
    href: string;
    /** 'article' = an answering blog post; 'search' = an archive search */
    kind: 'article' | 'search';
    question: string;
}

export async function resolveUfoQuestions(
    slugs: string[],
    opts: { excludePostSlug?: string } = {},
): Promise<Record<string, UfoQuestionTarget>> {
    const wanted = [...new Set(slugs.filter((s) => /^[a-z0-9-]+$/.test(s)))];
    if (wanted.length === 0) return {};

    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);
    const [{ data: questions }, { data: posts }] = await Promise.all([
        sb.from('uap_questions').select('slug, consumer_question').in('slug', wanted),
        sb.from('blog_posts')
            .select('slug, source_question_slug, published_at')
            .eq('domain', 'uap')
            .eq('status', 'published')
            .in('source_question_slug', wanted)
            .order('published_at', { ascending: false }),
    ]);

    const out: Record<string, UfoQuestionTarget> = {};
    for (const q of questions ?? []) {
        const post = (posts ?? []).find(
            (p) => p.source_question_slug === q.slug && p.slug !== opts.excludePostSlug,
        );
        out[q.slug] = post
            ? { href: `/blog/${post.slug}`, kind: 'article', question: q.consumer_question }
            : {
                href: `/search?q=${encodeURIComponent(q.consumer_question)}&mode=semantic`,
                kind: 'search',
                question: q.consumer_question,
            };
    }
    return out;
}

/** /uap/questions/<slug> links in markdown, in order of appearance. */
export function questionSlugsInMarkdown(markdown: string): string[] {
    return [...markdown.matchAll(/\]\(\/uap\/questions\/([a-z0-9-]+)\/?\)/g)].map((m) => m[1]);
}
