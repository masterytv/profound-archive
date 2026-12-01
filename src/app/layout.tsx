import type { Metadata } from 'next';
import './globals.css';
import { ogImage } from '@/lib/og/metadata';
import { shouldNoindex } from '@/lib/seo/indexing';
import { Toaster } from '@/components/ui/toaster';
import SiteHeader from '@/components/unified-site-header';
import SiteFooter from '@/components/site-footer';
import AuthConfirmationToast from '@/components/auth-confirmation-toast';
import ChatPopup from '@/components/chat-popup';
import CesFeedbackWidget from '@/components/ces-feedback-widget';
import { Suspense } from 'react';
import { ThemeProvider } from '@/components/theme-provider';
import CookieConsent from '@/components/cookie-consent';
import ConsentGatedScripts from '@/components/consent-gated-scripts';
import { MusicVideoBanner } from '@/components/featured-video/MusicVideoBanner';
import ShareBanner from '@/components/share/ShareBanner';
import { isShareEnabled } from '@/lib/share/config';
import { getSiteConfig } from '@/lib/site/sites';

const siteTitle = 'Project Profound: Near Death Experiences and Consciousness';
const siteDescription = 'Search and Chat with 5000+ First-Person Accounts of Near Death Experiences.';

export const metadata: Metadata = {
  metadataBase: new URL('https://projectprofound.org'),
  title: siteTitle,
  description: siteDescription,
  // Staging only (NOINDEX_SITE=true): keep the staging site out of search indexes.
  ...(shouldNoindex() ? { robots: { index: false, follow: false } } : {}),
  icons: {
    icon: '/icon.png',
  },
  openGraph: {
    siteName: 'Project Profound',
    locale: 'en_US',
    ...ogImage('/', { title: siteTitle, description: siteDescription }).openGraph,
  },
  twitter: {
    ...ogImage('/', { title: siteTitle, description: siteDescription }).twitter,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // NDE site vs UFO site chrome (src/lib/site/sites.ts). Env only — no
  // headers() here, so pages can stay statically rendered.
  const site = getSiteConfig();
  return (
    // suppressHydrationWarning is required by next-themes — it adds the theme
    // class via an inline script before React hydrates, causing an intentional
    // but harmless mismatch that we explicitly suppress here.
    <html lang="en" className="h-full" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          href="https://fonts.googleapis.com/css2?family=Crimson+Pro:ital,wght@0,400;0,500;0,600;0,700;1,400;1,600&family=Inter:wght@400;500;600;700&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="font-body antialiased flex flex-col min-h-screen bg-background">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          {/* Share Your Experience: site-wide, above the music-video bar on NDE pages */}
          {isShareEnabled() && <ShareBanner hideOnUfoSite={site.ufoLive} />}
          <MusicVideoBanner />
          <SiteHeader shareEnabled={isShareEnabled()} ufoLive={site.ufoLive} ndeOrigin={site.ndeOrigin} />
          <main className="flex-grow">{children}</main>
          <SiteFooter ufoLive={site.ufoLive} ndeOrigin={site.ndeOrigin} ufoOrigin={site.ufoOrigin} />
          <ChatPopup />
          {/* CES feedback widget — Suspense required because it reads useSearchParams */}
          <Suspense fallback={null}>
            <CesFeedbackWidget />
          </Suspense>
          <Suspense fallback={null}>
            <AuthConfirmationToast />
          </Suspense>
          <Toaster />
          {/* ── Cookie Consent & Conditional Scripts ────────────────── */}
          {/* GA4 under Consent Mode v2 (components/consent-gated-scripts.tsx) */}
          <CookieConsent />
          <ConsentGatedScripts />
        </ThemeProvider>
      </body>
    </html>
  );
}
