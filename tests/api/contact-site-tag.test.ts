/**
 * POST /api/contact tags the forwarded email by site, so messages from the
 * Profound UFO About page (profoundufo.com) are told apart from Project
 * Profound ones. Resend is mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@/lib/email/resend', () => ({
    resend: { emails: { send: h.send } },
    EMAIL_FROM: 'test@projectprofound.org',
}));

import { POST } from '@/app/api/contact/route';

let ip = 0;
const post = (body: Record<string, unknown>) =>
    POST(new NextRequest('https://example.org/api/contact', {
        method: 'POST',
        // A fresh IP and email per call keeps the S-3 throttles out of the way.
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.0.${++ip}` },
        body: JSON.stringify({ name: 'Ada', email: `ada${ip}@example.org`, message: 'Hello', ...body }),
    }));

beforeEach(() => {
    h.send.mockReset();
    h.send.mockResolvedValue({ error: null });
});

describe('contact email site tag', () => {
    it('tags messages from the UFO site', async () => {
        const res = await post({ site: 'ufo' });
        expect(res.status).toBe(200);
        const mail = h.send.mock.calls[0][0];
        expect(mail.subject).toBe('[Profound UFO] Message from Ada');
        expect(mail.html).toContain('profoundufo.com/about#connect');
    });

    it('keeps the Project Profound tag by default', async () => {
        await post({});
        expect(h.send.mock.calls[0][0].subject).toBe('[Project Profound] Message from Ada');
    });

    it('rejects an unknown site value', async () => {
        const res = await post({ site: 'evil' });
        expect(res.status).toBe(400);
        expect(h.send).not.toHaveBeenCalled();
    });
});
