import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          // Staging only (NOINDEX_SITE=true in apphosting.staging.yaml): block
          // indexing of every response. Inline env check — next.config can't
          // import from src/, see src/lib/seo/indexing.ts for the shared helper.
          ...(process.env.NOINDEX_SITE === 'true'
            ? [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }]
            : []),
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-eval' 'unsafe-inline' https://www.youtube.com https://www.googletagmanager.com https://www.google-analytics.com https://static.cloudflareinsights.com https://*.kit.com https://*.convertkit.com",
              "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
              "img-src 'self' data: blob: https://i.ytimg.com https://yt3.ggpht.com https://yt3.googleusercontent.com https://vnycavclrndjwmpaugju.supabase.co https://images.unsplash.com https://placehold.co https://picsum.photos https://*.filekitcdn.com https://unpkg.com",
              "font-src 'self' https://fonts.gstatic.com",
              "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com",
              "connect-src 'self' https://vnycavclrndjwmpaugju.supabase.co wss://vnycavclrndjwmpaugju.supabase.co https://api.openai.com https://www.google-analytics.com https://region1.google-analytics.com https://cloudflareinsights.com https://cdn.jsdelivr.net",
              "media-src 'self' https://vnycavclrndjwmpaugju.supabase.co data: blob:",
              "object-src 'none'",
              "base-uri 'self'",
              "form-action 'self'",
              "frame-ancestors 'self'",
            ].join('; '),
          },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        ],
      },
      // Camera and microphone stay blocked everywhere except /share, where
      // experiencers record their story in the browser (Share Your Experience).
      {
        source: '/:path((?!share(?:/|$)).*)',
        headers: [{ key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' }],
      },
      {
        source: '/share/:path*',
        headers: [{ key: 'Permissions-Policy', value: 'camera=(self), microphone=(self), geolocation=()' }],
      },
    ];
  },
  async rewrites() {
    // Browsers request /favicon.ico on their own (src/proxy.ts skips it), so
    // serve the Profound UFO icon there on the UFO host. Host pattern mirrors
    // UFO_HOST_PATTERN in src/lib/site/sites.ts; behind App Hosting the public
    // host arrives in x-forwarded-host, so match either.
    const ufoHost = "(?:(?:www\\.|staging\\.)?profoundufo\\.com|ufo\\.localhost)(?::\\d+)?";
    const favicon = "/brand/profound-ufo-favicon.ico";
    return {
      beforeFiles: [
        { source: "/favicon.ico", has: [{ type: "host" as const, value: ufoHost }], destination: favicon },
        { source: "/favicon.ico", has: [{ type: "header" as const, key: "x-forwarded-host", value: ufoHost }], destination: favicon },
      ],
    };
  },
  async redirects() {
    // These are NDE-site redirects. profoundufo.com has its own /chat,
    // /experiencer, ... (served from /uap by src/proxy.ts), so skip it there.
    // Pattern mirrors UFO_HOST_PATTERN in src/lib/site/sites.ts (next.config
    // can't import from src/).
    // Behind App Hosting the public host arrives in x-forwarded-host, so check both.
    const ufoHost = "(?:(?:www\\.|staging\\.)?profoundufo\\.com|ufo\\.localhost)(?::\\d+)?";
    const notUfoHost = [
      { type: "host" as const, value: ufoHost },
      { type: "header" as const, key: "x-forwarded-host", value: ufoHost },
    ];
    return [
      { source: "/quiz", destination: "/compass", permanent: true, missing: notUfoHost },
      // Share Your Experience: "My stories" was renamed "My experiences" (links in sent emails).
      { source: "/share/my-stories", destination: "/share/my-experiences", permanent: true, missing: notUfoHost },
      { source: "/share/my-stories/:id", destination: "/share/my-experiences/:id", permanent: true, missing: notUfoHost },
      { source: "/quiz/types", destination: "/compass/types", permanent: true, missing: notUfoHost },
      // The old webhook-backed chat pages were removed; every inbound link
      // (footer, header, video page, EndCard) lands on the native chat instead.
      { source: "/chat", destination: "/chat-compassionate", permanent: true, missing: notUfoHost },
      { source: "/chat-2", destination: "/chat-compassionate", permanent: true, missing: notUfoHost },
      { source: "/chat-test", destination: "/chat-compassionate", permanent: true, missing: notUfoHost },
      // Dr. Chase Skylar DeMayo had three duplicate experiencer profiles (one
      // under a caption misspelling). They were merged into the profile whose
      // slug he asked for; the retired slugs keep working via these redirects.
      { source: "/experiencer/chase-skyler-deo", destination: "/experiencer/chase-skylar-demayo", permanent: true, missing: notUfoHost },
      { source: "/experiencer/chase-demayo", destination: "/experiencer/chase-skylar-demayo", permanent: true, missing: notUfoHost },
    ];
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "placehold.co",
        port: "",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
        port: "",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "picsum.photos",
        port: "",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "i.ytimg.com",
        port: "",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "yt3.ggpht.com",
        port: "",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "yt3.googleusercontent.com",
        port: "",
        pathname: "/**",
      },
      {
        // Supabase Storage — hero images, media bucket
        protocol: "https",
        hostname: "vnycavclrndjwmpaugju.supabase.co",
        port: "",
        pathname: "/storage/v1/object/public/**",
      }
    ]
  }
};

export default nextConfig;
