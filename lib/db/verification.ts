import { sql, type Selectable } from 'kysely';
import { db } from './index';
import type { Database } from './types';

export type VerificationCodeRow = Selectable<Database['verification_codes']>;

export type ClaimAttemptResult =
    | { status: 'claimed'; id: string; codeHash: string }
    | { status: 'too_many' | 'expired' };

/**
 * Stores a new code unless the recipient already received maxCodes within windowSeconds.
 * Locks the recipient row so parallel requests cannot bypass the limit, and closes any earlier open code.
 */
export async function insertVerificationCode(params: {
    recipientId: string;
    codeHash: string;
    expiresAt: string;
    maxCodes: number;
    windowSeconds: number;
}): Promise<boolean> {
    return db().transaction().execute(async (trx) => {
        const recipient = await trx
            .selectFrom('delivery_recipients')
            .select('id')
            .where('id', '=', params.recipientId)
            .forUpdate()
            .executeTakeFirst();
        if (!recipient) return false;

        const recent = await trx
            .selectFrom('verification_codes')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('recipient_id', '=', params.recipientId)
            .where('created_at', '>', sql<string>`now() - make_interval(secs => ${params.windowSeconds})`)
            .executeTakeFirstOrThrow();
        if (recent.count >= params.maxCodes) return false;

        await trx
            .updateTable('verification_codes')
            .set({ consumed_at: sql<string>`now()` })
            .where('recipient_id', '=', params.recipientId)
            .where('consumed_at', 'is', null)
            .execute();

        await trx
            .insertInto('verification_codes')
            .values({
                recipient_id: params.recipientId,
                code_hash: params.codeHash,
                expires_at: params.expiresAt,
            })
            .execute();
        return true;
    });
}

/**
 * Claims one guess against the recipient's latest open code under a row lock, so parallel
 * requests cannot exceed maxAttempts.
 */
export async function claimCodeAttempt(recipientId: string, maxAttempts: number): Promise<ClaimAttemptResult> {
    return db().transaction().execute(async (trx) => {
        const code = await trx
            .selectFrom('verification_codes')
            .select(['id', 'code_hash', 'attempts', sql<boolean>`expires_at <= now()`.as('is_expired')])
            .where('recipient_id', '=', recipientId)
            .where('consumed_at', 'is', null)
            .orderBy('created_at', 'desc')
            .limit(1)
            .forUpdate()
            .executeTakeFirst();

        if (!code || code.is_expired) return { status: 'expired' };
        if (code.attempts >= maxAttempts) return { status: 'too_many' };

        await trx
            .updateTable('verification_codes')
            .set({ attempts: code.attempts + 1 })
            .where('id', '=', code.id)
            .execute();
        return { status: 'claimed', id: code.id, codeHash: code.code_hash };
    });
}

/** Marks a claimed code consumed once. Returns false if another request consumed it first. */
export async function consumeVerificationCode(id: string): Promise<boolean> {
    const consumed = await db()
        .updateTable('verification_codes')
        .set({ consumed_at: sql<string>`now()` })
        .where('id', '=', id)
        .where('consumed_at', 'is', null)
        .returning('id')
        .executeTakeFirst();
    return Boolean(consumed);
}

/** Deletes verification codes that expired before the cutoff and returns how many were removed. */
export async function deleteExpiredVerificationCodes(beforeIso: string): Promise<number> {
    const deleted = await db()
        .deleteFrom('verification_codes')
        .where('expires_at', '<', beforeIso)
        .returning('id')
        .execute();
    return deleted.length;
}
