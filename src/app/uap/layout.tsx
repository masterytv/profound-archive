import type { Metadata } from "next";
import { ogImage } from '@/lib/og/metadata';
import { getSiteConfig } from '@/lib/site/sites';

const site = getSiteConfig();
const title = "UFO & UAP Encounters | Profound UFO";
const description =
  "Explore first-person UFO and UAP contact accounts, government disclosure analysis, and investigative research through AI-powered search and analysis.";

export const metadata: Metadata = {
  // Once the split is live these pages are served from profoundufo.com.
  ...(site.ufoLive
    ? {
        metadataBase: new URL(site.ufoOrigin),
        // Profound UFO icons (public/brand/), replacing the Project Profound ones.
        // PNG/ICO first for browsers without SVG favicons (Safari); SVG for the rest.
        icons: {
          icon: [
            { url: '/brand/profound-ufo-favicon.ico', sizes: '16x16 32x32 48x48' },
            { url: '/brand/profound-ufo-icon-32.png', type: 'image/png', sizes: '32x32' },
            { url: '/brand/profound-ufo-icon-192.png', type: 'image/png', sizes: '192x192' },
            { url: '/brand/profound-ufo-icon.svg', type: 'image/svg+xml' },
          ],
          shortcut: '/brand/profound-ufo-favicon.ico',
          apple: '/brand/apple-icon.png',
        },
      }
    : {}),
  title,
  description,
  ...ogImage('/uap', { title, description }),
};

export default function UapLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div
      className="uap-domain min-h-screen"
      style={
        {
          "--domain-accent": "#16a34a",
          "--domain-accent-light": "#DCFCE7",
          "--domain-accent-dark": "#15803d",
        } as React.CSSProperties
      }
    >
      {children}
    </div>
  );
}
