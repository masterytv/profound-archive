/**
 * resolveUfoQuestions: UFO question links go to the article that answers the
 * question, or to an archive search when there is no other article. Supabase is
 * mocked.
 */
import { describe, it, expect, vi } from 'vitest';

const db = vi.hoisted(() => ({
    questions: [
        { slug: 'connection-between-uap-and-nde', consumer_question: 'Is there a connection between UAP and NDE?' },
        { slug: 'no-article-yet', consumer_question: 'What is a sky quake?' },
    ],
    posts: [
        { slug: 'uap-nde-consciousness-overlap', source_question_slug: 'connection-between-uap-and-nde', published_at: '2026-11-01' },
    ],
}));

vi.mock('@supabase/supabase-js', () => ({
    createClient: vi.fn(() => ({
        from: (table: string) => {
            const rows = table === 'uap_questions' ? db.questions : db.posts;
            const q = {
                select: () => q,
                eq: () => q,
                order: () => q,
                in: (col: string, vals: string[]) => {
                    const filtered = rows.filter((r) => vals.includes((r as Record<string, string>)[col]));
                    const res = Promise.resolve({ data: filtered }) as Promise<{ data: typeof filtered }> & Record<string, unknown>;
                    // allow further chaining (.order) after .in
                    res.order = () => res;
                    return res;
                },
            };
            return q;
        },
    })),
}));

import { questionSlugsInMarkdown, resolveUfoQuestions } from '@/lib/site/ufo-questions';

describe('resolveUfoQuestions', () => {
    it('sends a question to the article that answers it', async () => {
        const r = await resolveUfoQuestions(['connection-between-uap-and-nde']);
        expect(r['connection-between-uap-and-nde']).toEqual({
            href: '/blog/uap-nde-consciousness-overlap',
            kind: 'article',
            question: 'Is there a connection between UAP and NDE?',
        });
    });

    it('uses an archive search when the only answering article is the one being read', async () => {
        const r = await resolveUfoQuestions(['connection-between-uap-and-nde'], { excludePostSlug: 'uap-nde-consciousness-overlap' });
        expect(r['connection-between-uap-and-nde'].kind).toBe('search');
        expect(r['connection-between-uap-and-nde'].href).toBe(
            '/search?q=Is%20there%20a%20connection%20between%20UAP%20and%20NDE%3F&mode=semantic',
        );
    });

    it('uses an archive search when no article answers the question', async () => {
        const r = await resolveUfoQuestions(['no-article-yet']);
        expect(r['no-article-yet'].kind).toBe('search');
    });

    it('leaves out unknown questions and ignores unsafe slugs', async () => {
        const r = await resolveUfoQuestions(['does-not-exist', 'bad slug/../x']);
        expect(r).toEqual({});
    });
});

describe('questionSlugsInMarkdown', () => {
    it('finds /uap/questions links', () => {
        expect(questionSlugsInMarkdown('see [a](/uap/questions/one) and [b](/uap/questions/two/) and [c](/uap/video/x)'))
            .toEqual(['one', 'two']);
    });
});
