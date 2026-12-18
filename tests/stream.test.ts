import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import * as fake from './helpers/fakeDb';
import type { Row } from './helpers/fakeDb';
import { CODE, DID, cookieOf, postRequest, recipientBase, routeContext, seedDelivery } from './helpers/seed';

vi.mock('@/lib/supabase/admin', async () => {
    const m = await import('./helpers/fakeDb');
    return { createAdminClient: () => m.client };
});
vi.mock('@/lib/deliveries/notifications', () => ({ dispatchNotification: async () => {} }));
vi.mock('@/lib/deliveries/settings', async (orig) => ({
    ...(await orig<Record<string, unknown>>()),
    getSender: async () => ({ name: 'Sender', label: 'Sender', logoUrl: null, email: 'o@x.test', message: null }),
}));
vi.mock('@/lib/utils/ratelimit', () => ({ rateLimit: () => ({ success: true, remaining: 99, resetAt: 0 }), getClientIdentifier: () => 'x', resetRateLimitStore: () => {} }));

import { POST as sessionPOST, DELETE as sessionDELETE } from '@/app/api/d/[code]/session/route';
import { GET as streamGET } from '@/app/api/d/[code]/stream/route';
import { hashPassword } from '@/lib/utils/crypto';

const aborters: AbortController[] = [];
afterEach(() => aborters.splice(0).forEach((a) => a.abort()));

const signIn = (body: unknown, ip: string) => sessionPOST(postRequest(`/api/d/${CODE}/session`, body, { ip }), routeContext());

/** Open the live stream with a session cookie; returns a reader for its events. */
async function openStream(token: string) {
    const abort = new AbortController();
    aborters.push(abort);
    const request = new NextRequest(`http://localhost/api/d/${CODE}/stream`, { headers: { cookie: `gk_${CODE}=${token}` }, signal: abort.signal });
    const res = await streamGET(request, routeContext());
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // One long-lived read loop: racing reader.read() against a timeout would leave a read pending that swallows the next chunk
    void (async () => {
        for (;;) {
            const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
            if (chunk.done) return;
            buffer += decoder.decode(chunk.value);
        }
    })();
    /** The `ended` event, if one arrives within a moment */
    const ended = async () => {
        for (let waited = 0; waited < 300; waited += 25) {
            const m = buffer.match(/data: (.*)\n/);
            if (m) return JSON.parse(m[1]) as { ended: boolean; reason: string };
            await new Promise((r) => setTimeout(r, 25));
        }
        return null;
    };
    return { ended };
}

const fire = async (row: Row) => { fake.realtime.forEach((h) => h.callback({ new: row })); };

async function seedShared() {
    seedDelivery('application/pdf');
    const row: Row = { id: crypto.randomUUID(), delivery_id: DID, kind: 'anyone', identifier: null, identifier_type: null, method: 'password', ...recipientBase, password_hash: await hashPassword('shared-pass') };
    fake.table('delivery_recipients').push(row);
    return row;
}

describe('live stream for a shared password', () => {
    it("closes A's page when A signs out and leaves B's open", async () => {
        const row = await seedShared();
        const a = cookieOf(await signIn({ password: 'shared-pass' }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: 'shared-pass' }, '10.0.0.2'))!;
        const streamA = await openStream(a);
        const streamB = await openStream(b);
        expect(await streamA.ended()).toBeNull();
        expect(await streamB.ended()).toBeNull();

        await sessionDELETE(postRequest(`/api/d/${CODE}/session`, undefined, { token: a }), routeContext());
        await fire(row);
        expect(await streamA.ended()).toMatchObject({ ended: true, reason: 'expired' });
        expect(await streamB.ended()).toBeNull();
    }, 30000);

    it('closes every open page when access is removed', async () => {
        const row = await seedShared();
        const a = cookieOf(await signIn({ password: 'shared-pass' }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: 'shared-pass' }, '10.0.0.2'))!;
        const streamA = await openStream(a);
        const streamB = await openStream(b);
        row.removed_at = new Date().toISOString();
        await fire(row);
        expect(await streamA.ended()).toMatchObject({ ended: true, reason: 'removed' });
        expect(await streamB.ended()).toMatchObject({ ended: true, reason: 'removed' });
    }, 30000);

    it('closes only the page whose session ended', async () => {
        const row = await seedShared();
        const a = cookieOf(await signIn({ password: 'shared-pass' }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: 'shared-pass' }, '10.0.0.2'))!;
        const streamA = await openStream(a);
        const streamB = await openStream(b);
        await sessionDELETE(postRequest(`/api/d/${CODE}/session`, undefined, { token: a }), routeContext());
        await fire(row);
        expect(await streamA.ended()).toMatchObject({ ended: true, reason: 'expired' });
        expect(await streamB.ended()).toBeNull();
    }, 30000);
});

describe('live stream for a named person', () => {
    it('still closes the old page when they sign in somewhere else', async () => {
        seedDelivery('application/pdf');
        const pw = 'x7Kq-mP3a-Zt9w';
        const row: Row = { id: crypto.randomUUID(), delivery_id: DID, kind: 'person', identifier: 'maya', identifier_type: 'username', method: 'password', ...recipientBase, password_hash: await hashPassword(pw) };
        fake.table('delivery_recipients').push(row);
        const first = cookieOf(await signIn({ identifier: 'maya', password: pw }, '10.0.0.1'))!;
        const stream = await openStream(first);
        expect(await stream.ended()).toBeNull();
        await signIn({ identifier: 'maya', password: pw }, '10.0.0.2');
        await fire(row);
        expect(await stream.ended()).toMatchObject({ ended: true, reason: 'expired' });
    }, 30000);
});
