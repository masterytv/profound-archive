/**
 * Pages under src/app/uap and the UFO-only components render on profoundufo.com,
 * where /uap/... links cost a redirect. Links there use clean paths (/timeline,
 * /video/<id>); only publicUrl(...) and ogImage(...) take /uap route paths.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { cleanUapLinks } from '@/lib/site/sites';

const ROOT = path.resolve(__dirname, '../..');
const UFO_ONLY = [
    'src/app/uap',
    'src/components/uap',
    'src/components/uap-explore',
    'src/components/uap-search-result-card.tsx',
    'src/lib/data/uap-entity-links.ts',
];

function files(p: string): string[] {
    const abs = path.join(ROOT, p);
    if (statSync(abs).isFile()) return [p];
    return readdirSync(abs).flatMap((f) => files(path.join(p, f)));
}

describe('UFO site links', () => {
    it('UFO-only files link with clean paths, not /uap/...', () => {
        const offenders: string[] = [];
        const link = /(["'`])\/uap(?=[/"'`?#]|\$\{)/g;
        for (const f of UFO_ONLY.flatMap(files).filter((f) => /\.(ts|tsx)$/.test(f))) {
            const src = readFileSync(path.join(ROOT, f), 'utf8');
            for (const m of src.matchAll(link)) {
                const before = src.slice(Math.max(0, m.index! - 40), m.index);
                if (/(publicUrl|ogImage)\(\s*$/.test(before)) continue;
                const line = src.slice(0, m.index).split('\n').length;
                offenders.push(`${f}:${line}`);
            }
        }
        expect(offenders).toEqual([]);
    });
});

describe('cleanUapLinks (UFO blog markdown)', () => {
    it('rewrites /uap markdown links to clean paths', () => {
        expect(cleanUapLinks('[a](/uap/video/abc?t=3) and [b](/uap)')).toBe('[a](/video/abc?t=3) and [b](/)');
        expect(cleanUapLinks('[c](/uap?x=1) [d](/uap#top)')).toBe('[c](/?x=1) [d](/#top)');
    });

    it('sends question links to their answers when known', () => {
        const md = '[q](/uap/questions/abc) [u](/uap/questions/unknown) [v](/uap/video/x)';
        expect(cleanUapLinks(md, { abc: '/blog/answer-post' }))
            .toBe('[q](/blog/answer-post) [u](/questions/unknown) [v](/video/x)');
    });

    it('leaves other links alone', () => {
        const md = '[x](/uapx) [y](/api/uap/chat) [z](https://example.com/uap/a) /uap/plain-text';
        expect(cleanUapLinks(md)).toBe(md);
    });
});
