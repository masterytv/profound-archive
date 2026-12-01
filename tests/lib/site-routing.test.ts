/**
 * Two sites, one app (src/lib/site/sites.ts): how the proxy routes requests
 * on projectprofound.org vs profoundufo.com, and the public URL helpers.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, statSync } from 'fs';
import path from 'path';
import {
    getSiteConfig,
    isUfoHost,
    publicUrl,
    routeRequest,
    stripUapPrefix,
    UFO_SEGMENTS,
    type SiteConfig,
} from '@/lib/site/sites';

const live: SiteConfig = {
    ndeOrigin: 'https://projectprofound.org',
    ufoOrigin: 'https://profoundufo.com',
    ufoLive: true,
};
const notLive: SiteConfig = { ...live, ufoLive: false };

const route = (host: string, pathname: string, cfg = live, search = '') =>
    routeRequest({ host, pathname, search }, cfg);

describe('isUfoHost', () => {
    it.each([
        ['profoundufo.com', true],
        ['www.profoundufo.com', true],
        ['staging.profoundufo.com', true],
        ['STAGING.ProfoundUFO.com:443', true],
        ['ufo.localhost:3000', true],
        ['projectprofound.org', false],
        ['staging.projectprofound.org', false],
        ['evilprofoundufo.com', false],
        ['profoundufo.com.evil.org', false],
        ['localhost:3000', false],
    ])('%s -> %s', (host, expected) => {
        expect(isUfoHost(host)).toBe(expected);
    });
});

describe('routeRequest on the UFO host', () => {
    const host = 'profoundufo.com';

    it('serves the UFO home from /uap', () => {
        expect(route(host, '/')).toEqual({ kind: 'rewrite', pathname: '/uap' });
    });

    it('serves UFO pages on clean URLs (page for page)', () => {
        expect(route(host, '/timeline')).toEqual({ kind: 'rewrite', pathname: '/uap/timeline' });
        expect(route(host, '/video/abc123')).toEqual({ kind: 'rewrite', pathname: '/uap/video/abc123' });
        expect(route(host, '/channels')).toEqual({ kind: 'rewrite', pathname: '/uap/channels' });
        expect(route(host, '/chat')).toEqual({ kind: 'rewrite', pathname: '/uap/chat' });
        expect(route(host, '/blog/some-post')).toEqual({ kind: 'rewrite', pathname: '/uap/blog/some-post' });
    });

    it('handles UFO question links itself (they redirect to the answering article)', () => {
        expect(route(host, '/questions/connection-between-uap-and-nde')).toEqual({
            kind: 'rewrite', pathname: '/uap/questions/connection-between-uap-and-nde',
        });
    });

    it('has its own About page', () => {
        expect(route(host, '/about')).toEqual({ kind: 'rewrite', pathname: '/uap/about' });
    });

    it('serves login and account pages inside the UFO site', () => {
        for (const p of ['/login', '/join', '/profile', '/dashboard', '/privacy', '/terms', '/update-password', '/unsubscribe']) {
            expect(route(host, p)).toEqual({ kind: 'rewrite', pathname: `/uap${p}` });
        }
    });

    it('308s old /uap links to the clean URL on the same host, keeping the query', () => {
        expect(route(host, '/uap')).toEqual({ kind: 'redirect', location: '/', status: 308 });
        expect(route(host, '/uap/video-explore', live, '?tier=1')).toEqual({
            kind: 'redirect', location: '/video-explore?tier=1', status: 308,
        });
    });

    it('passes APIs, the auth callback and files through untouched', () => {
        for (const p of ['/api/uap/chat', '/auth/callback', '/_next/static/x.js', '/robots.txt', '/icon.png', '/llms.txt']) {
            expect(route(host, p)).toEqual({ kind: 'next' });
        }
    });

    it('serves its own sitemap', () => {
        expect(route(host, '/sitemap.xml')).toEqual({ kind: 'rewrite', pathname: '/uap/sitemap.xml' });
    });

    it('sends NDE pages and admin to projectprofound.org', () => {
        expect(route(host, '/nde')).toEqual({ kind: 'redirect', location: 'https://projectprofound.org/nde', status: 307 });
        expect(route(host, '/admin/uap', live, '?x=1')).toEqual({
            kind: 'redirect', location: 'https://projectprofound.org/admin/uap?x=1', status: 307,
        });
        expect(route(host, '/about/founder')).toEqual({ kind: 'redirect', location: 'https://projectprofound.org/about/founder', status: 307 });
    });

    it('sends www to the bare domain', () => {
        expect(route('www.profoundufo.com', '/timeline')).toEqual({
            kind: 'redirect', location: 'https://profoundufo.com/timeline', status: 308,
        });
    });

    it('routes the same way before the split is live (the domain just works)', () => {
        expect(route(host, '/timeline', notLive)).toEqual({ kind: 'rewrite', pathname: '/uap/timeline' });
    });
});

describe('routeRequest on the NDE host', () => {
    const host = 'projectprofound.org';

    it('leaves everything alone before the split is live', () => {
        expect(route(host, '/uap/timeline', notLive)).toEqual({ kind: 'next' });
        expect(route(host, '/nde', notLive)).toEqual({ kind: 'next' });
    });

    it('once live, 308s /uap pages page-for-page to profoundufo.com', () => {
        expect(route(host, '/uap')).toEqual({ kind: 'redirect', location: 'https://profoundufo.com/', status: 308 });
        expect(route(host, '/uap/video/abc', live, '?t=30')).toEqual({
            kind: 'redirect', location: 'https://profoundufo.com/video/abc?t=30', status: 308,
        });
    });

    it('never redirects NDE pages, admin, or lookalike paths', () => {
        for (const p of ['/', '/nde', '/admin/uap', '/uapx', '/api/uap/chat', '/video/abc']) {
            expect(route(host, p)).toEqual({ kind: 'next' });
        }
    });

    it('staging maps to staging', () => {
        const staging = { ndeOrigin: 'https://staging.projectprofound.org', ufoOrigin: 'https://staging.profoundufo.com', ufoLive: true };
        expect(route('staging.projectprofound.org', '/uap/events', staging)).toEqual({
            kind: 'redirect', location: 'https://staging.profoundufo.com/events', status: 308,
        });
        expect(route('staging.profoundufo.com', '/compass', staging)).toEqual({
            kind: 'redirect', location: 'https://staging.projectprofound.org/compass', status: 307,
        });
    });
});

describe('publicUrl', () => {
    it('maps /uap paths to the UFO origin only once live', () => {
        expect(publicUrl('/uap', live)).toBe('https://profoundufo.com');
        expect(publicUrl('/uap/timeline', live)).toBe('https://profoundufo.com/timeline');
        expect(publicUrl('/uap/timeline', notLive)).toBe('https://projectprofound.org/uap/timeline');
        expect(publicUrl('/nde', live)).toBe('https://projectprofound.org/nde');
        expect(publicUrl('/', live)).toBe('https://projectprofound.org');
    });

    it('stripUapPrefix', () => {
        expect(stripUapPrefix('/uap')).toBe('/');
        expect(stripUapPrefix('/uap/a/b')).toBe('/a/b');
        expect(stripUapPrefix('/uapx')).toBe('/uapx');
    });
});

describe('getSiteConfig', () => {
    it('defaults to production origins with the split off', () => {
        expect(getSiteConfig({})).toEqual(notLive);
    });
    it('reads env and trims trailing slashes', () => {
        expect(getSiteConfig({
            NEXT_PUBLIC_SITE_URL: 'https://staging.projectprofound.org/',
            UFO_SITE_URL: 'https://staging.profoundufo.com/',
            UFO_SITE_LIVE: 'true',
        })).toEqual({
            ndeOrigin: 'https://staging.projectprofound.org',
            ufoOrigin: 'https://staging.profoundufo.com',
            ufoLive: true,
        });
    });
});

describe('UFO_SEGMENTS', () => {
    it('matches the folders under src/app/uap (add new /uap page folders to the list)', () => {
        const dir = path.resolve(__dirname, '../../src/app/uap');
        const folders = readdirSync(dir).filter((f) => statSync(path.join(dir, f)).isDirectory()).sort();
        expect([...UFO_SEGMENTS].sort()).toEqual(folders);
    });
});
