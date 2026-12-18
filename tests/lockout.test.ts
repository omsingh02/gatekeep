import { describe, expect, it, vi } from 'vitest';
import * as fake from './helpers/fakeDb';
import { CODE, DID, postRequest, recipientBase, routeContext, seedDelivery } from './helpers/seed';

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

import { POST as sessionPOST } from '@/app/api/d/[code]/session/route';
import { MAX_FAILURES_PER_DELIVERY, MAX_FAILURES_PER_IP } from '@/lib/deliveries/activity';
import { hashPassword } from '@/lib/utils/crypto';

const PASSWORD = 'x7Kq-mP3a-Zt9w';
const signIn = (body: unknown, ip: string) => sessionPOST(postRequest(`/api/d/${CODE}/session`, body, { ip }), routeContext());

async function seedWithRecipient() {
    seedDelivery('application/pdf');
    fake.table('delivery_recipients').push({ id: crypto.randomUUID(), delivery_id: DID, kind: 'person', identifier: 'maya', identifier_type: 'username', method: 'password', ...recipientBase, password_hash: await hashPassword(PASSWORD) });
}

/** `total` failed sign-ins spread over distinct IPs, each staying under the per-IP limit */
async function failFrom(total: number, body: (i: number) => unknown) {
    for (let i = 0; i < total; i++) await signIn(body(i), `203.0.113.${Math.floor(i / MAX_FAILURES_PER_IP) + 1}`);
}

describe('the per-delivery limit on failed sign-ins', () => {
    it("is not used up by names that aren't on the delivery", async () => {
        await seedWithRecipient();
        await failFrom(MAX_FAILURES_PER_DELIVERY, (i) => ({ identifier: `nobody${i}`, password: 'guess' }));
        expect(fake.table('activity').filter((a) => a.type === 'denied')).toHaveLength(MAX_FAILURES_PER_DELIVERY);

        const real = await signIn({ identifier: 'maya', password: PASSWORD }, '8.8.8.8');
        expect(real.status).toBe(200);
    }, 120000);

    it('records a wrong password for a real recipient as a guess that counts', async () => {
        await seedWithRecipient();
        await signIn({ identifier: 'maya', password: 'wrong' }, '203.0.113.1');
        await signIn({ identifier: 'nobody', password: 'wrong' }, '203.0.113.2');
        expect(fake.table('activity').filter((a) => a.type === 'denied').map((a) => a.reason)).toEqual(['wrong_password', 'not_on_delivery']);
    }, 60000);

    it('still stops guessing at a real recipient across many IPs', async () => {
        await seedWithRecipient();
        // MAX_FAILURES_PER_DELIVERY wrong passwords for a real recipient, from many IPs (rows as the route writes them)
        for (let i = 0; i < MAX_FAILURES_PER_DELIVERY; i++) {
            fake.table('activity').push({ id: crypto.randomUUID(), type: 'denied', reason: 'wrong_password', delivery_id: DID, ip: `203.0.113.${Math.floor(i / MAX_FAILURES_PER_IP) + 1}`, created_at: new Date().toISOString() });
        }
        const blocked = await signIn({ identifier: 'maya', password: PASSWORD }, '8.8.8.8');
        expect(blocked.status).toBe(429);
    }, 60000);

    it('still limits one IP on everything, including made-up names', async () => {
        await seedWithRecipient();
        for (let i = 0; i < MAX_FAILURES_PER_IP; i++) await signIn({ identifier: `nobody${i}`, password: 'guess' }, '203.0.113.200');
        const next = await signIn({ identifier: 'maya', password: PASSWORD }, '203.0.113.200');
        expect(next.status).toBe(429);
        const elsewhere = await signIn({ identifier: 'maya', password: PASSWORD }, '8.8.8.8');
        expect(elsewhere.status).toBe(200);
    }, 120000);
});
