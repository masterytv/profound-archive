/**
 * Staging noindex flag (NOINDEX_SITE) — set only in apphosting.staging.yaml.
 * Verifies the shared helper and that robots.txt flips to disallow-all on
 * staging while production allows search crawlers, blocks AI bots, and
 * keeps the sitemap.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const hdr = vi.hoisted(() => ({ host: 'projectprofound.org' }));
vi.mock('next/headers', () => ({
    headers: async () => new Headers({ host: hdr.host }),
}));

import { shouldNoindex } from '@/lib/seo/indexing';
import robots from '@/app/robots';
import { AI_BOTS } from '@/lib/seo/ai-bots';

afterEach(() => {
    vi.unstubAllEnvs();
    hdr.host = 'projectprofound.org';
});

describe('shouldNoindex()', () => {
    it('is false when NOINDEX_SITE is unset (production)', () => {
        delete process.env.NOINDEX_SITE;
        expect(shouldNoindex()).toBe(false);
    });

    it('is false for any value other than the string "true"', () => {
        vi.stubEnv('NOINDEX_SITE', 'false');
        expect(shouldNoindex()).toBe(false);
        vi.stubEnv('NOINDEX_SITE', '1');
        expect(shouldNoindex()).toBe(false);
    });

    it('is true when NOINDEX_SITE="true" (staging)', () => {
        vi.stubEnv('NOINDEX_SITE', 'true');
        expect(shouldNoindex()).toBe(true);
    });
});

describe('robots.txt', () => {
    it('blocks AI bots, allows everyone else, and advertises the sitemap in production', async () => {
        delete process.env.NOINDEX_SITE;
        expect(await robots()).toEqual({
            rules: [
                { userAgent: AI_BOTS, disallow: '/' },
                { userAgent: '*', allow: '/' },
            ],
            sitemap: 'https://projectprofound.org/sitemap.xml',
        });
    });

    it('advertises its own sitemap on profoundufo.com', async () => {
        delete process.env.NOINDEX_SITE;
        hdr.host = 'profoundufo.com';
        expect((await robots()).sitemap).toBe('https://profoundufo.com/sitemap.xml');
    });

    it('disallows everything and omits the sitemap on staging', async () => {
        vi.stubEnv('NOINDEX_SITE', 'true');
        const result = await robots();
        expect(result.rules).toEqual({ userAgent: '*', disallow: '/' });
        expect(result.sitemap).toBeUndefined();
    });
});
