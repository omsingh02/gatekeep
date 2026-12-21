import { describe, expect, it, vi } from 'vitest';
import * as fake from './helpers/fakeDb';
import { CODE, DID, cookieOf, postRequest, routeContext, seedDelivery, seedSignedInPerson } from './helpers/seed';

vi.mock('@/lib/supabase/admin', async () => {
    const m = await import('./helpers/fakeDb');
    return { createAdminClient: () => m.client };
});
vi.mock('@/lib/db/verification', async () => {
    const m = await import('./helpers/fakeDb');
    return {
        insertVerificationCode: async (params: {
            recipientId: string;
            codeHash: string;
            expiresAt: string;
            maxCodes: number;
            windowSeconds: number;
        }) => {
            const { data } = await m.client.rpc('gk_issue_code', {
                p_recipient_id: params.recipientId,
                p_code_hash: params.codeHash,
                p_expires_at: params.expiresAt,
                p_max_codes: params.maxCodes,
                p_window_seconds: params.windowSeconds,
            });
            return Boolean(data);
        },
        claimCodeAttempt: async (recipientId: string, maxAttempts: number) => {
            const { data } = await m.client.rpc('gk_claim_code_attempt', {
                p_recipient_id: recipientId,
                p_max_attempts: maxAttempts,
            });
            const claim = data?.[0];
            if (!claim || claim.claim_status !== 'claimed' || !claim.claim_id || !claim.claim_hash) {
                return { status: claim?.claim_status === 'too_many' ? 'too_many' : 'expired' };
            }
            return { status: 'claimed', id: claim.claim_id, codeHash: claim.claim_hash };
        },
        consumeVerificationCode: async (id: string) => {
            const row = m.table('verification_codes').find((c) => c.id === id && !c.consumed_at);
            if (!row) return false;
            row.consumed_at = new Date().toISOString();
            return true;
        },
        deleteExpiredVerificationCodes: async (beforeIso: string) => {
            const list = m.table('verification_codes');
            const keep = list.filter((c) => c.expires_at >= beforeIso);
            const removed = list.length - keep.length;
            list.splice(0, list.length, ...keep);
            return removed;
        },
    };
});
vi.mock('@/lib/deliveries/notifications', () => ({ dispatchNotification: async () => {} }));
vi.mock('@/lib/deliveries/settings', async (orig) => ({
    ...(await orig<Record<string, unknown>>()),
    getSender: async () => ({ name: 'Sender', label: 'Sender', logoUrl: null, email: 'o@x.test', message: null }),
}));
// The in-memory limiter is per process; turn it off so only the database-backed limits are under test
vi.mock('@/lib/utils/ratelimit', () => ({ rateLimit: () => ({ success: true, remaining: 99, resetAt: 0 }), getClientIdentifier: () => 'x', resetRateLimitStore: () => {} }));

import { POST as sessionPOST } from '@/app/api/d/[code]/session/route';
import { CODE_MAX_ATTEMPTS, RESEND_MAX, checkCode, hashCode, issueCode } from '@/lib/deliveries/verification';

const RIGHT = '123456';

async function seedWithCode() {
    seedDelivery();
    const { row } = await seedSignedInPerson({ session_token_hash: null, session_expires_at: null });
    fake.table('verification_codes').push({
        id: crypto.randomUUID(), recipient_id: row.id, code_hash: hashCode(RIGHT, row.id), expires_at: new Date(Date.now() + 600e3).toISOString(),
        attempts: 0, consumed_at: null, created_at: new Date().toISOString(),
    });
    return row;
}
const wrong = (i: number) => String(100000 + i);

describe('checking an email code', () => {
    it('allows CODE_MAX_ATTEMPTS guesses, then refuses even the right code', async () => {
        const row = await seedWithCode();
        for (let i = 0; i < CODE_MAX_ATTEMPTS; i++) expect(await checkCode(row.id, wrong(i))).toBe('wrong');
        expect(await checkCode(row.id, RIGHT)).toBe('too_many');
    });

    it('accepts the right code and uses it up', async () => {
        const row = await seedWithCode();
        expect(await checkCode(row.id, RIGHT)).toBe('ok');
        expect(await checkCode(row.id, RIGHT)).toBe('expired');
    });

    it("can't be given more guesses by sending them all at once", async () => {
        const row = await seedWithCode();
        const guesses = Array.from({ length: 60 }, (_, i) => (i === 30 ? RIGHT : wrong(i)));
        const results = await Promise.all(guesses.map((g) => checkCode(row.id, g)));
        expect(results.filter((r) => r === 'wrong' || r === 'ok')).toHaveLength(CODE_MAX_ATTEMPTS);
        expect(results.filter((r) => r === 'too_many')).toHaveLength(60 - CODE_MAX_ATTEMPTS);
        expect(fake.table('verification_codes')[0].attempts).toBe(CODE_MAX_ATTEMPTS);
        // the right code was guess #31 of 60, so it was never evaluated
        expect(results[30]).toBe('too_many');
    });

    it('can be used by only one of two requests that both send the right code', async () => {
        const row = await seedWithCode();
        const results = await Promise.all([checkCode(row.id, RIGHT), checkCode(row.id, RIGHT)]);
        expect(results.sort()).toEqual(['expired', 'ok']);
    });

    it('through the sign-in route: a burst of guesses cannot reach the right code', async () => {
        const row = await seedWithCode();
        const fire = (code: string, i: number) =>
            sessionPOST(postRequest(`/api/d/${CODE}/session`, { email: 'maya@acme.co', code }, { ip: `198.51.100.${i}` }), routeContext());
        const responses = await Promise.all(Array.from({ length: 60 }, (_, i) => fire(i === 30 ? RIGHT : wrong(i), i)));
        expect(responses.filter((r) => r.status === 200)).toHaveLength(0);
        expect(responses.map(cookieOf).filter(Boolean)).toHaveLength(0);
        expect(fake.table('verification_codes').find((c) => c.recipient_id === row.id)!.attempts).toBe(CODE_MAX_ATTEMPTS);
    }, 60000);
});

describe('issuing an email code', () => {
    it('sends at most RESEND_MAX codes per window, however many requests arrive together', async () => {
        seedDelivery();
        const { row } = await seedSignedInPerson({ session_token_hash: null });
        const issued = (await Promise.all(Array.from({ length: 25 }, () => issueCode(row.id)))).filter((c) => c !== null);
        expect(issued).toHaveLength(RESEND_MAX);
        const codes = fake.table('verification_codes').filter((c) => c.recipient_id === row.id);
        expect(codes).toHaveLength(RESEND_MAX);
        expect(codes.filter((c) => !c.consumed_at)).toHaveLength(1); // only the newest stays open
        void DID;
    });

    it('does not issue for a recipient that does not exist', async () => {
        seedDelivery();
        expect(await issueCode(crypto.randomUUID())).toBeNull();
    });
});
