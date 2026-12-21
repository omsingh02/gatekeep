import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '@/lib/db';
import {
    claimCodeAttempt,
    consumeVerificationCode,
    deleteExpiredVerificationCodes,
    insertVerificationCode,
} from '@/lib/db/verification';
import { CODE_MAX_ATTEMPTS, RESEND_MAX, checkCode, hashCode, issueCode } from '@/lib/deliveries/verification';
import { createUser, deleteAllUsers } from './helpers';

async function createRecipient(): Promise<string> {
    const owner = await createUser();
    const delivery = await db()
        .insertInto('deliveries')
        .values({ owner_id: owner, short_code: randomUUID().slice(0, 6), title: 'Test delivery' })
        .returning('id')
        .executeTakeFirstOrThrow();
    const recipient = await db()
        .insertInto('delivery_recipients')
        .values({
            delivery_id: delivery.id,
            kind: 'person',
            identifier: `${randomUUID()}@example.test`,
            identifier_type: 'email',
            method: 'email_code',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    return recipient.id;
}

const futureIso = (ms = 600_000) => new Date(Date.now() + ms).toISOString();
const pastIso = (ms = 60_000) => new Date(Date.now() - ms).toISOString();

beforeEach(deleteAllUsers);
afterAll(closeDb);

describe('verification codes repository', () => {
    it('enforces RESEND_MAX under concurrent issueCode calls and keeps only the newest open', async () => {
        const recipientId = await createRecipient();
        const issued = (await Promise.all(Array.from({ length: 25 }, () => issueCode(recipientId)))).filter(
            (code): code is string => code !== null,
        );
        expect(issued).toHaveLength(RESEND_MAX);

        const rows = await db()
            .selectFrom('verification_codes')
            .select(['id', 'consumed_at'])
            .where('recipient_id', '=', recipientId)
            .execute();
        expect(rows).toHaveLength(RESEND_MAX);
        expect(rows.filter((r) => r.consumed_at === null)).toHaveLength(1);
    });

    it('returns false when issuing for an unknown recipient', async () => {
        expect(
            await insertVerificationCode({
                recipientId: randomUUID(),
                codeHash: hashCode('123456', randomUUID()),
                expiresAt: futureIso(),
                maxCodes: RESEND_MAX,
                windowSeconds: 600,
            }),
        ).toBe(false);
    });

    it('enforces CODE_MAX_ATTEMPTS under 50 concurrent checkCode guesses on real Postgres', async () => {
        const recipientId = await createRecipient();
        const right = (await issueCode(recipientId))!;
        // Build wrong codes that never collide with the randomly generated code
        const wrongGuesses = Array.from({ length: 50 }, (_, i) => {
            const candidate = String(100000 + i);
            return candidate === right ? String(200000 + i) : candidate;
        });

        const results = await Promise.all(wrongGuesses.map((guess) => checkCode(recipientId, guess)));
        expect(results.filter((r) => r === 'wrong')).toHaveLength(CODE_MAX_ATTEMPTS);
        expect(results.filter((r) => r === 'too_many')).toHaveLength(50 - CODE_MAX_ATTEMPTS);

        const row = await db()
            .selectFrom('verification_codes')
            .select(['attempts'])
            .where('recipient_id', '=', recipientId)
            .executeTakeFirstOrThrow();
        expect(row.attempts).toBe(CODE_MAX_ATTEMPTS);
        expect(await checkCode(recipientId, right)).toBe('too_many');
    });

    it('allows only one request to consume the right code', async () => {
        const recipientId = await createRecipient();
        const right = (await issueCode(recipientId))!;
        const results = await Promise.all([checkCode(recipientId, right), checkCode(recipientId, right)]);
        expect(results.sort()).toEqual(['expired', 'ok']);
    });

    it('rejects expired codes and deletes only codes older than the cutoff', async () => {
        const recipientId = await createRecipient();
        await insertVerificationCode({
            recipientId,
            codeHash: hashCode('111111', recipientId),
            expiresAt: pastIso(2 * 24 * 3600 * 1000),
            maxCodes: RESEND_MAX,
            windowSeconds: 600,
        });
        expect(await claimCodeAttempt(recipientId, CODE_MAX_ATTEMPTS)).toEqual({ status: 'expired' });

        await insertVerificationCode({
            recipientId,
            codeHash: hashCode('222222', recipientId),
            expiresAt: futureIso(),
            maxCodes: RESEND_MAX,
            windowSeconds: 600,
        });

        const removed = await deleteExpiredVerificationCodes(pastIso(24 * 3600 * 1000));
        expect(removed).toBe(1);
        const remaining = await db()
            .selectFrom('verification_codes')
            .select(['id'])
            .where('recipient_id', '=', recipientId)
            .execute();
        expect(remaining).toHaveLength(1);
        expect(await consumeVerificationCode(remaining[0].id)).toBe(true);
        expect(await consumeVerificationCode(remaining[0].id)).toBe(false);
    });
});
