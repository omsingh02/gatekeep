import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import {
    claimCodeAttempt,
    consumeVerificationCode,
    deleteExpiredVerificationCodes,
    insertVerificationCode,
    type VerificationCodeRow,
} from '@/lib/db/verification';

export const CODE_TTL_MS = 10 * 60 * 1000;
export const CODE_MAX_ATTEMPTS = 5;
/** At most this many codes per recipient within RESEND_WINDOW_MS. */
export const RESEND_MAX = 3;
export const RESEND_WINDOW_MS = 10 * 60 * 1000;

export function generateCode(): string {
    return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/** Codes are stored hashed and bound to the recipient, so a leaked hash is useless elsewhere. */
export function hashCode(code: string, recipientId: string): string {
    return createHash('sha256').update(`gatekeep-code:${recipientId}:${code}`).digest('hex');
}

/** Whether another code may be sent, given when the recent ones were created. */
export function canSendAnotherCode(recentCreatedAt: (string | Date)[], now = Date.now()): boolean {
    const inWindow = recentCreatedAt.filter((t) => now - new Date(t).getTime() < RESEND_WINDOW_MS);
    return inWindow.length < RESEND_MAX;
}

export type CodeCheck = 'ok' | 'wrong' | 'expired' | 'too_many';

type CodeRow = Pick<VerificationCodeRow, 'code_hash' | 'expires_at' | 'attempts' | 'consumed_at'>;

/** Whether a submitted code is the one that was stored. Compares in constant time. */
function codeMatches(storedHash: string, submitted: string, recipientId: string): boolean {
    const expected = Buffer.from(storedHash, 'hex');
    const actual = Buffer.from(hashCode(submitted.replace(/\D/g, ''), recipientId), 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Pure decision for a submitted code against the latest code row. Exported for tests. */
export function evaluateCode(row: CodeRow | null, submitted: string, recipientId: string, now = Date.now()): CodeCheck {
    if (!row || row.consumed_at) return 'expired';
    if (new Date(row.expires_at).getTime() <= now) return 'expired';
    if (row.attempts >= CODE_MAX_ATTEMPTS) return 'too_many';
    return codeMatches(row.code_hash, submitted, recipientId) ? 'ok' : 'wrong';
}

/**
 * Create a code for a recipient, unless they've had too many recently. Returns the code or null.
 * The limit is checked and the code stored in one transaction under a row lock, so requests that
 * arrive together can't each pass it.
 */
export async function issueCode(recipientId: string): Promise<string | null> {
    const code = generateCode();
    const stored = await insertVerificationCode({
        recipientId,
        codeHash: hashCode(code, recipientId),
        expiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString(),
        maxCodes: RESEND_MAX,
        windowSeconds: RESEND_WINDOW_MS / 1000,
    });
    return stored ? code : null;
}

/**
 * Check a submitted code. The guess is counted before it is compared, in one transaction under a
 * row lock, so a code allows CODE_MAX_ATTEMPTS guesses in total however many requests arrive at
 * once; a correct guess then consumes the code, and only one request can do that.
 */
export async function checkCode(recipientId: string, submitted: string): Promise<CodeCheck> {
    const claim = await claimCodeAttempt(recipientId, CODE_MAX_ATTEMPTS);
    if (claim.status !== 'claimed') return claim.status;
    if (!codeMatches(claim.codeHash, submitted, recipientId)) return 'wrong';
    return (await consumeVerificationCode(claim.id)) ? 'ok' : 'expired';
}

/** Spend the same time as a real check when there's no recipient to check against. */
export function checkCodeAgainstNothing(submitted: string): 'wrong' {
    hashCode(submitted, '00000000-0000-0000-0000-000000000000');
    return 'wrong';
}

/** Remove codes that can no longer be used (daily cron). Returns how many were removed. */
export async function purgeOldCodes(): Promise<number> {
    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    return deleteExpiredVerificationCodes(cutoff);
}
