/**
 * Two public sites, one Next.js app.
 *
 *   projectprofound.org  -> the NDE site (everything outside /uap)
 *   profoundufo.com      -> the UFO/UAP site (the pages under src/app/uap)
 *
 * On a UFO host the proxy (src/proxy.ts) rewrites clean paths onto the /uap
 * route tree, so profoundufo.com/timeline renders src/app/uap/timeline.
 * Old /uap/... links on the UFO host 308 to their clean path. Paths that only
 * exist on the NDE site bounce to projectprofound.org.
 *
 * Once UFO_SITE_LIVE=true, projectprofound.org/uap/... 308s page-for-page to
 * profoundufo.com, which moves search rankings and keeps old links working.
 *
 * Env (apphosting.yaml / apphosting.staging.yaml):
 *   NEXT_PUBLIC_SITE_URL  NDE origin   (prod https://projectprofound.org)
 *   UFO_SITE_URL          UFO origin   (prod https://profoundufo.com)
 *   UFO_SITE_LIVE         "true" turns on the split (redirects + split header/footer)
 *
 * This module is pure (no Next imports) so it can be unit-tested and used in
 * the proxy, server components and next.config alike.
 */

export type SiteId = 'nde' | 'ufo';

/** Hostnames served as the UFO site. ufo.localhost is for local testing. */
const UFO_HOSTNAME_RE = /^(?:www\.|staging\.)?profoundufo\.com$|^ufo\.localhost$/;

/** Same pattern as a string for next.config `has`/`missing` host conditions. */
export const UFO_HOST_PATTERN = '(?:(?:www\\.|staging\\.)?profoundufo\\.com|ufo\\.localhost)(?::\\d+)?';

/**
 * Top-level route folders under src/app/uap. On the UFO host, /<segment>/...
 * is served from /uap/<segment>/... A test keeps this list in sync with the
 * folder listing, so adding a new /uap page folder fails CI until it's added.
 */
export const UFO_SEGMENTS = [
    'about',
    'blog',
    'channels',
    'chat',
    'events',
    'experiencer',
    'intelligence',
    'methodology',
    'organizations',
    'people',
    'persons',
    'programs',
    // Questions redirect to the blog article that answers them (src/app/uap/questions).
    'questions',
    'search',
    'timeline',
    'video',
    'video-explore',
    // Account + legal pages, re-exported under src/app/uap so the UFO site
    // keeps its own header/footer on them (logins work on both sites).
    'login',
    'join',
    'profile',
    'dashboard',
    'privacy',
    'terms',
    'update-password',
    'unsubscribe',
] as const;

/** Prefixes served as-is on both hosts (APIs, auth callback, Next internals). */
const PASSTHROUGH_PREFIXES = ['/api/', '/auth/', '/_next/'];

export interface SiteConfig {
    ndeOrigin: string;
    ufoOrigin: string;
    ufoLive: boolean;
}

export function getSiteConfig(env: Record<string, string | undefined> = process.env): SiteConfig {
    return {
        ndeOrigin: stripSlash(env.NEXT_PUBLIC_SITE_URL || 'https://projectprofound.org'),
        ufoOrigin: stripSlash(env.UFO_SITE_URL || 'https://profoundufo.com'),
        ufoLive: env.UFO_SITE_LIVE === 'true',
    };
}

/** "Profound.ORG:443" -> "profound.org" */
export function hostnameOf(host: string): string {
    return host.trim().toLowerCase().replace(/:\d+$/, '');
}

export function isUfoHost(host: string): boolean {
    return UFO_HOSTNAME_RE.test(hostnameOf(host));
}

/** "/uap" -> "/", "/uap/timeline" -> "/timeline", other paths unchanged. */
export function stripUapPrefix(pathname: string): string {
    if (pathname === '/uap') return '/';
    if (pathname.startsWith('/uap/')) return pathname.slice(4);
    return pathname;
}

export function isUapPath(pathname: string): boolean {
    return pathname === '/uap' || pathname.startsWith('/uap/');
}

/**
 * Public URL for an app path. With the split live, /uap/... paths belong to
 * the UFO origin (prefix stripped); everything else to the NDE origin.
 */
export function publicUrl(pathname: string, cfg: SiteConfig = getSiteConfig()): string {
    if (cfg.ufoLive && isUapPath(pathname)) {
        const clean = stripUapPrefix(pathname);
        return clean === '/' ? cfg.ufoOrigin : `${cfg.ufoOrigin}${clean}`;
    }
    return pathname === '/' ? cfg.ndeOrigin : `${cfg.ndeOrigin}${pathname}`;
}

/**
 * Markdown stored before the site split (UFO blog posts) links to /uap/...
 * pages. Rendered on profoundufo.com, point those links at the clean URLs
 * directly instead of going through a redirect.
 */
export function cleanUapLinks(markdown: string, questionHrefs: Record<string, string> = {}): string {
    // /uap/questions/<slug> has no page: send it where resolveUfoQuestions says.
    return markdown
        .replace(/\]\(\/uap\/questions\/([a-z0-9-]+)\/?\)/g, (m, slug: string) =>
            questionHrefs[slug] ? `](${questionHrefs[slug]})` : m)
        .replace(/\]\(\/uap(?=[/)?#])\/?/g, '](/');
}

export type RouteDecision =
    | { kind: 'next' }
    | { kind: 'rewrite'; pathname: string }
    /** `location` is absolute, or a path to resolve against the request's own origin. */
    | { kind: 'redirect'; location: string; status: 307 | 308 };

/**
 * Decide how the proxy handles a request. Pure: host, path and query in,
 * decision out.
 */
export function routeRequest(
    req: { host: string; pathname: string; search: string },
    cfg: SiteConfig,
): RouteDecision {
    const { pathname, search } = req;

    if (!isUfoHost(req.host)) {
        // NDE host. After the cut-over every /uap page lives on the UFO site.
        if (cfg.ufoLive && isUapPath(pathname)) {
            const clean = stripUapPrefix(pathname);
            return { kind: 'redirect', location: `${cfg.ufoOrigin}${clean}${search}`, status: 308 };
        }
        return { kind: 'next' };
    }

    // ── UFO host ──────────────────────────────────────────────────────────
    if (hostnameOf(req.host).startsWith('www.')) {
        return { kind: 'redirect', location: `${cfg.ufoOrigin}${pathname}${search}`, status: 308 };
    }

    if (PASSTHROUGH_PREFIXES.some((p) => pathname.startsWith(p))) return { kind: 'next' };

    if (pathname === '/sitemap.xml') return { kind: 'rewrite', pathname: '/uap/sitemap.xml' };

    // Files (robots.txt, icon.png, llms.txt, ...) are shared.
    const last = pathname.slice(pathname.lastIndexOf('/') + 1);
    if (last.includes('.')) return { kind: 'next' };

    // Old /uap/... links (and every internal link that still says /uap) land
    // on the clean URL.
    if (isUapPath(pathname)) {
        return { kind: 'redirect', location: `${stripUapPrefix(pathname)}${search}`, status: 308 };
    }

    if (pathname === '/') return { kind: 'rewrite', pathname: '/uap' };

    const first = pathname.split('/')[1];
    // The UFO site has its own /about page; /about/founder etc. are NDE-only.
    const ndeOnlySubpage = first === 'about' && pathname !== '/about';
    if ((UFO_SEGMENTS as readonly string[]).includes(first) && !ndeOnlySubpage) {
        return { kind: 'rewrite', pathname: `/uap${pathname}` };
    }

    // Admin and every NDE page live on projectprofound.org.
    return { kind: 'redirect', location: `${cfg.ndeOrigin}${pathname}${search}`, status: 307 };
}

function stripSlash(s: string): string {
    return s.replace(/\/+$/, '');
}
