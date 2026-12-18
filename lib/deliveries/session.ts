import type { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { generateAccessToken, hashToken } from '@/lib/utils/tokens';
import type { Tables } from '@/lib/types';

/** How long a recipient stays signed in to one delivery. */
export const SESSION_HOURS = 24;

export function sessionCookieName(shortCode: string): string {
    return `gk_${shortCode}`;
}

export function readSessionToken(request: NextRequest, shortCode: string): string | null {
    return request.cookies.get(sessionCookieName(shortCode))?.value || null;
}

type SessionRecipient = Pick<Tables<'delivery_recipients'>, 'id' | 'kind'>;

/**
 * Start a new session for a recipient.
 *
 * A named person has one session: a new one replaces the old (it lives on their recipient row).
 * "Anyone with the password" is one recipient shared by everyone who knows the password, so each
 * sign-in gets its own row in delivery_sessions and doesn't end anyone else's.
 */
export async function startSession(recipient: SessionRecipient): Promise<{ token: string; expiresAt: Date }> {
    const token = generateAccessToken();
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000);
    const tokenHash = await hashToken(token);
    const admin = createAdminClient();

    if (recipient.kind === 'anyone') {
        const { error } = await admin
            .from('delivery_sessions')
            .insert({ recipient_id: recipient.id, token_hash: tokenHash, expires_at: expiresAt.toISOString() });
        if (error) throw error;
        // Keep the table small: drop this grant's sessions that have already run out (best effort)
        await admin.from('delivery_sessions').delete().eq('recipient_id', recipient.id).lt('expires_at', new Date().toISOString());
        return { token, expiresAt };
    }

    const { error } = await admin
        .from('delivery_recipients')
        .update({ session_token_hash: tokenHash, session_expires_at: expiresAt.toISOString() })
        .eq('id', recipient.id);
    if (error) throw error;
    return { token, expiresAt };
}

export function setSessionCookie(response: NextResponse, shortCode: string, token: string, expiresAt: Date): void {
    response.cookies.set({
        name: sessionCookieName(shortCode),
        value: token,
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        expires: expiresAt,
        path: '/',
    });
}

export function clearSessionCookie(response: NextResponse, shortCode: string): void {
    response.cookies.set({ name: sessionCookieName(shortCode), value: '', maxAge: 0, path: '/' });
}

export type SessionResult =
    | { status: 'ok'; recipient: Tables<'delivery_recipients'> }
    | { status: 'none' | 'expired' | 'removed' | 'ended' };

/** Pure decision for a recipient found by session token. Exported for tests. */
export function evaluateSession(
    recipient: Pick<Tables<'delivery_recipients'>, 'removed_at' | 'ends_at' | 'session_expires_at'>,
    now = Date.now(),
): 'ok' | 'expired' | 'removed' | 'ended' {
    if (recipient.removed_at) return 'removed';
    if (recipient.ends_at && new Date(recipient.ends_at).getTime() <= now) return 'ended';
    if (!recipient.session_expires_at || new Date(recipient.session_expires_at).getTime() <= now) return 'expired';
    return 'ok';
}

/**
 * The recipient a session cookie belongs to, if it's still valid for this delivery. For a shared
 * password the returned recipient carries this session's own expiry in session_expires_at.
 */
export async function recipientFromSession(deliveryId: string, token: string | null): Promise<SessionResult> {
    if (!token) return { status: 'none' };
    const admin = createAdminClient();
    const tokenHash = await hashToken(token);

    const { data: person } = await admin
        .from('delivery_recipients')
        .select('*')
        .eq('delivery_id', deliveryId)
        .eq('session_token_hash', tokenHash)
        .maybeSingle();
    if (person) {
        const status = evaluateSession(person);
        return status === 'ok' ? { status, recipient: person } : { status };
    }

    const { data: shared } = await admin
        .from('delivery_sessions')
        .select('expires_at, delivery_recipients!inner(*)')
        .eq('token_hash', tokenHash)
        .eq('delivery_recipients.delivery_id', deliveryId)
        .maybeSingle();
    if (!shared) return { status: 'none' };
    const recipient = { ...shared.delivery_recipients, session_expires_at: shared.expires_at };
    const status = evaluateSession(recipient);
    return status === 'ok' ? { status, recipient } : { status };
}

/**
 * Sign out. A named person's session ends but keeps its token hash, so the page can say why it
 * ended; a shared-password session is just this one browser's, so it's deleted.
 */
export async function endSession(recipient: SessionRecipient, token: string | null): Promise<void> {
    const admin = createAdminClient();
    if (recipient.kind === 'anyone') {
        if (token) await admin.from('delivery_sessions').delete().eq('token_hash', await hashToken(token));
        return;
    }
    await admin.from('delivery_recipients').update({ session_expires_at: new Date().toISOString() }).eq('id', recipient.id);
}

/** End every shared-password session of a recipient (the password changed, or access was removed). */
export async function endAllSessions(recipientId: string): Promise<void> {
    await createAdminClient().from('delivery_sessions').delete().eq('recipient_id', recipientId);
}

/** Remove shared-password sessions that ran out more than a day ago (daily cron). Returns how many. */
export async function purgeExpiredSessions(): Promise<number> {
    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const { data } = await createAdminClient().from('delivery_sessions').delete().lt('expires_at', cutoff).select('id');
    return data?.length ?? 0;
}
