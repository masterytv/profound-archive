/**
 * Helper to generate openGraph.images metadata pointing to our API route.
 *
 * Firebase App Hosting does NOT support the file-convention `opengraph-image.tsx`.
 * This helper generates the explicit metadata reference to `/api/og/page?path=...`
 * which works reliably on all hosting platforms.
 *
 * Usage in any page or layout metadata:
 *   import { ogImage } from '@/lib/og/metadata';
 *   export const metadata: Metadata = {
 *     title: 'My Page',
 *     ...ogImage('/my-page'),
 *   };
 */

import { getSiteConfig, isUapPath, publicUrl } from '@/lib/site/sites';

/**
 * Returns openGraph + twitter metadata with the image pointing to the API route.
 * Spread this into your Metadata export.
 */
export function ogImage(
  pagePath: string,
  options?: {
    title?: string;
    description?: string;
    type?: string;
  }
) {
  // /uap pages belong to profoundufo.com once the site split is live
  // (src/lib/site/sites.ts); the OG image API is served on both hosts.
  const cfg = getSiteConfig();
  const origin = cfg.ufoLive && isUapPath(pagePath) ? cfg.ufoOrigin : cfg.ndeOrigin;
  const imageUrl = `${origin}/api/og/page?path=${encodeURIComponent(pagePath)}`;
  const title = options?.title;
  const description = options?.description;

  return {
    openGraph: {
      url: publicUrl(pagePath, cfg),
      type: options?.type || 'website',
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      images: [
        {
          url: imageUrl,
          width: 1200,
          height: 630,
          type: 'image/png',
        },
      ],
    },
    twitter: {
      card: 'summary_large_image' as const,
      images: [imageUrl],
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
    },
  };
}
