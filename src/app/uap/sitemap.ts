import type { MetadataRoute } from 'next';
import { buildSitemapEntries, SITEMAP_BASE } from '@/lib/seo/sitemap-entries';
import { getSiteConfig, publicUrl } from '@/lib/site/sites';

/**
 * profoundufo.com/sitemap.xml (src/proxy.ts rewrites it to this route): the
 * /uap pages on their clean profoundufo.com URLs.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
    const cfg = { ...getSiteConfig(), ufoLive: true };
    const uap = `${SITEMAP_BASE}/uap`;
    return (await buildSitemapEntries())
        .filter((e) => e.url === uap || e.url.startsWith(`${uap}/`))
        .map((e) => ({ ...e, url: publicUrl(e.url.slice(SITEMAP_BASE.length), cfg) }));
}
