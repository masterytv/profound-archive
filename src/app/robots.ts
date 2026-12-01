import type { MetadataRoute } from 'next';
import { headers } from 'next/headers';
import { shouldNoindex } from '@/lib/seo/indexing';
import { AI_BOTS } from '@/lib/seo/ai-bots';
import { getSiteConfig, isUfoHost } from '@/lib/site/sites';

/**
 * Robots.txt — allows search crawlers (Google, Bing, etc.) and disallows the
 * AI crawlers listed in src/lib/seo/ai-bots.ts, whose traffic was eating the
 * App Hosting spend cap (Oct 2026). Sitemap URL tells crawlers where to find
 * all pages; each site (projectprofound.org / profoundufo.com, see
 * src/lib/site/sites.ts) points at its own sitemap.
 *
 * On staging (NOINDEX_SITE=true) it disallows everything instead, alongside
 * the X-Robots-Tag header and meta noindex set elsewhere.
 */
export default async function robots(): Promise<MetadataRoute.Robots> {
    if (shouldNoindex()) {
        return {
            rules: {
                userAgent: '*',
                disallow: '/',
            },
        };
    }
    const h = await headers();
    const host = h.get('x-forwarded-host') ?? h.get('host') ?? '';
    const sitemapOrigin = isUfoHost(host) ? getSiteConfig().ufoOrigin : 'https://projectprofound.org';
    return {
        rules: [
            { userAgent: AI_BOTS, disallow: '/' },
            { userAgent: '*', allow: '/' },
        ],
        sitemap: `${sitemapOrigin}/sitemap.xml`,
    };
}
