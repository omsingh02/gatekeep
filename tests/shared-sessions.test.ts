import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fake from './helpers/fakeDb';
import type { Row } from './helpers/fakeDb';
import { CODE, DID, FID, OWNER, cookieOf, getRequest, postRequest, recipientBase, routeContext, seedDelivery, seedSignedInPerson } from './helpers/seed';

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

import { DELETE as sessionDELETE, POST as sessionPOST } from '@/app/api/d/[code]/session/route';
import { GET as deliveryGET } from '@/app/api/d/[code]/route';
import { POST as filePOST } from '@/app/api/d/[code]/files/[fileId]/route';
import { endAllSessions, purgeExpiredSessions, recipientFromSession } from '@/lib/deliveries/session';
import { hashPassword } from '@/lib/utils/crypto';
import { hashToken } from '@/lib/utils/tokens';

const PASSWORD = 'shared-pass';
const signIn = (body: unknown, ip: string) => sessionPOST(postRequest(`/api/d/${CODE}/session`, body, { ip }), routeContext());
const view = async (token: string) => (await deliveryGET(getRequest(`/api/d/${CODE}`, token), routeContext())).json();

async function seedAnyone(over: Row = {}): Promise<Row> {
    seedDelivery('application/pdf');
    const row: Row = { id: crypto.randomUUID(), delivery_id: DID, kind: 'anyone', identifier: null, identifier_type: null, method: 'password', ...recipientBase, password_hash: await hashPassword(PASSWORD), ...over };
    fake.table('delivery_recipients').push(row);
    return row;
}

describe('"Anyone with the password" sessions', () => {
    beforeEach(() => vi.useRealTimers());

    it('lets several people be signed in at once', async () => {
        await seedAnyone();
        const a = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.2'))!;
        const c = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.3'))!;
        expect(new Set([a, b, c]).size).toBe(3);

        for (const token of [a, b, c]) {
            expect((await view(token)).verified).toBe(true);
            const res = await filePOST(postRequest(`/api/d/${CODE}/files/${FID}`, { action: 'preview' }, { token }), routeContext({ fileId: FID }));
            expect(res.status).toBe(200);
        }
        expect(fake.table('delivery_sessions')).toHaveLength(3);
    }, 30000);

    it('signing out ends only that browser', async () => {
        await seedAnyone();
        const a = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.2'))!;
        expect((await view(a)).verified).toBe(true);
        expect((await view(b)).verified).toBe(true);
        await sessionDELETE(postRequest(`/api/d/${CODE}/session`, undefined, { token: a }), routeContext());
        expect((await view(a)).verified).toBe(false);
        expect((await view(b)).verified).toBe(true);
    }, 30000);

    it('each session expires on its own', async () => {
        const row = await seedAnyone();
        const a = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.2'))!;
        fake.table('delivery_sessions')[0].expires_at = new Date(Date.now() - 1000).toISOString();
        const [first, second] = await Promise.all([recipientFromSession(DID, a), recipientFromSession(DID, b)]);
        expect([first.status, second.status].sort()).toEqual(['expired', 'ok']);
        expect(row.session_token_hash).toBeNull(); // the shared row's own columns are never used
    }, 30000);

    it('ends for everyone when access is removed or ends', async () => {
        const row = await seedAnyone();
        const a = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.2'))!;
        row.ends_at = new Date(Date.now() - 1000).toISOString();
        expect((await recipientFromSession(DID, a)).status).toBe('ended');
        row.ends_at = null; row.removed_at = new Date().toISOString();
        expect((await recipientFromSession(DID, b)).status).toBe('removed');
    }, 30000);

    it('is ended for everyone by a new password', async () => {
        const row = await seedAnyone();
        const a = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.1'))!;
        const b = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.2'))!;
        await endAllSessions(row.id);
        expect((await recipientFromSession(DID, a)).status).toBe('none');
        expect((await recipientFromSession(DID, b)).status).toBe('none');
    }, 30000);

    it("doesn't honour a session from another delivery", async () => {
        const row = await seedAnyone();
        const token = cookieOf(await signIn({ password: PASSWORD }, '10.0.0.1'))!;
        expect((await recipientFromSession('00000000-0000-4000-8000-0000000000d2', token)).status).toBe('none');
        expect((await recipientFromSession(DID, token)).status).toBe('ok');
        expect(row.id).toBeTruthy();
    }, 30000);

    it('purges only sessions that ran out more than a day ago', async () => {
        const row = await seedAnyone();
        const mk = async (offsetMs: number, name: string) => fake.table('delivery_sessions').push({ id: crypto.randomUUID(), recipient_id: row.id, token_hash: await hashToken(name), expires_at: new Date(Date.now() + offsetMs).toISOString(), created_at: new Date().toISOString() });
        await mk(-25 * 3600e3, 'old'); await mk(-3600e3, 'recent'); await mk(3600e3, 'live');
        expect(await purgeExpiredSessions()).toBe(1);
        expect(fake.table('delivery_sessions').map((r) => r.expires_at > new Date(Date.now() - 24 * 3600e3).toISOString())).toEqual([true, true]);
    });
});

describe('a named person keeps exactly one session', () => {
    it('a new sign-in replaces the previous one', async () => {
        seedDelivery('application/pdf');
        const pw = 'x7Kq-mP3a-Zt9w';
        fake.table('delivery_recipients').push({ id: crypto.randomUUID(), delivery_id: DID, kind: 'person', identifier: 'maya', identifier_type: 'username', method: 'password', ...recipientBase, password_hash: await hashPassword(pw) });
        const first = cookieOf(await signIn({ identifier: 'maya', password: pw }, '10.0.0.1'))!;
        const second = cookieOf(await signIn({ identifier: 'maya', password: pw }, '10.0.0.2'))!;
        expect((await recipientFromSession(DID, first)).status).toBe('none');
        expect((await recipientFromSession(DID, second)).status).toBe('ok');
        expect(fake.table('delivery_sessions')).toHaveLength(0);
    }, 30000);

    it('a signed-in person is still resolved from their own row', async () => {
        seedDelivery();
        const { token } = await seedSignedInPerson();
        expect((await recipientFromSession(DID, token)).status).toBe('ok');
        void OWNER;
    });
});
