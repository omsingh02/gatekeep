import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Tables } from '@/lib/types';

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

type CodeRow = Pick<Tables<'verification_codes'>, 'code_hash' | 'expires_at' | 'attempts' | 'consumed_at'>;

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
 * The limit is checked and the code stored in one database step, so requests that arrive together
 * can't each pass it.
 */
export async function issueCode(recipientId: string): Promise<string | null> {
    const code = generateCode();
    const { data, error } = await createAdminClient().rpc('gk_issue_code', {
        p_recipient_id: recipientId,
        p_code_hash: hashCode(code, recipientId),
        p_expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
        p_max_codes: RESEND_MAX,
        p_window_seconds: RESEND_WINDOW_MS / 1000,
    });
    if (error) throw error;
    return data ? code : null;
}

/**
 * Check a submitted code. The guess is counted before it is compared, in one database step, so a code
 * allows CODE_MAX_ATTEMPTS guesses in total however many requests arrive at once; a correct guess then
 * consumes the code, and only one request can do that.
 */
export async function checkCode(recipientId: string, submitted: string): Promise<CodeCheck> {
    const admin = createAdminClient();
    const { data, error } = await admin.rpc('gk_claim_code_attempt', { p_recipient_id: recipientId, p_max_attempts: CODE_MAX_ATTEMPTS });
    if (error) throw error;
    const claim = data?.[0];
    if (!claim || claim.claim_status !== 'claimed' || !claim.claim_id || !claim.claim_hash) {
        return claim?.claim_status === 'too_many' ? 'too_many' : 'expired';
    }
    if (!codeMatches(claim.claim_hash, submitted, recipientId)) return 'wrong';

    const { data: consumed } = await admin
        .from('verification_codes')
        .update({ consumed_at: new Date().toISOString() })
        .eq('id', claim.claim_id)
        .is('consumed_at', null)
        .select('id');
    return consumed?.length ? 'ok' : 'expired';
}

/** Spend the same time as a real check when there's no recipient to check against. */
export function checkCodeAgainstNothing(submitted: string): 'wrong' {
    hashCode(submitted, '00000000-0000-0000-0000-000000000000');
    return 'wrong';
}

/** Remove codes that can no longer be used (daily cron). Returns how many were removed. */
export async function purgeOldCodes(): Promise<number> {
    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const { data } = await createAdminClient()
        .from('verification_codes')
        .delete()
        .lt('expires_at', cutoff)
        .select('id');
    return data?.length ?? 0;
}
