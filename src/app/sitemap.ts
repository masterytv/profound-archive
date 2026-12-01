import type { MetadataRoute } from 'next';
import { buildSitemapEntries, SITEMAP_BASE } from '@/lib/seo/sitemap-entries';
import { getSiteConfig } from '@/lib/site/sites';

/**
 * projectprofound.org/sitemap.xml. Once the site split is live
 * (UFO_SITE_LIVE), /uap pages are listed in profoundufo.com's sitemap
 * (src/app/uap/sitemap.ts) instead, since a sitemap may only list its own host.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
    const entries = await buildSitemapEntries();
    if (!getSiteConfig().ufoLive) return entries;
    const uap = `${SITEMAP_BASE}/uap`;
    return entries.filter((e) => e.url !== uap && !e.url.startsWith(`${uap}/`));
}
