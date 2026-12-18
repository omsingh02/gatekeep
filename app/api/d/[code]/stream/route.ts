import { NextRequest, NextResponse } from 'next/server';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/admin';
import { RECIPIENT_MESSAGES } from '@/lib/deliveries/labels';
import { requireRecipient, resolveDelivery } from '@/lib/deliveries/recipient-api';
import { evaluateSession, readSessionToken, recipientFromSession } from '@/lib/deliveries/session';

export const dynamic = 'force-dynamic';

/**
 * GET /api/d/{code}/stream
 * Server-sent events for an open delivery page. Sends one `{ ended: true, reason, message }`
 * event when the recipient's access is removed, ends, or their session is replaced, then closes.
 * A shared-password session isn't replaced by anyone else's: it ends only with the grant or on its own.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ code: string }> }) {
    const { code } = await params;
    const resolved = await resolveDelivery(code);
    if ('response' in resolved) return resolved.response;
    const signedIn = await requireRecipient(request, resolved.delivery);
    if ('response' in signedIn) return signedIn.response;
    const { recipient, sender } = signedIn;
    const sessionHash = recipient.session_token_hash;
    // Everyone who signed in with a shared password has their own session row, not the recipient's columns
    const shared = recipient.kind === 'anyone';
    const token = readSessionToken(request, resolved.delivery.short_code);

    const encoder = new TextEncoder();
    const admin = createAdminClient();

    const stream = new ReadableStream({
        start(controller) {
            let closed = false;
            let channel: RealtimeChannel | null = null;
            const timers: NodeJS.Timeout[] = [];
            // Flush the headers now, so the browser sees the stream open instead of waiting for the first heartbeat
            controller.enqueue(encoder.encode(': connected\n\n'));

            const close = () => {
                if (closed) return;
                closed = true;
                timers.forEach(clearInterval);
                if (channel) void admin.removeChannel(channel);
                try {
                    controller.close();
                } catch {
                    // already closed by the client
                }
            };

            const finish = (status: 'removed' | 'ended' | 'expired' | 'none') => {
                if (closed) return;
                const message =
                    status === 'removed'
                        ? RECIPIENT_MESSAGES.removed(sender.name)
                        : status === 'ended'
                          ? RECIPIENT_MESSAGES.ended(sender.name)
                          : RECIPIENT_MESSAGES.sessionEnded;
                const reason = status === 'none' ? 'expired' : status;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ended: true, reason, message })}\n\n`));
                close();
            };

            const check = (row: { removed_at: string | null; ends_at: string | null; session_expires_at: string | null; session_token_hash: string | null }) => {
                if (closed) return;
                const status = row.session_token_hash !== sessionHash ? 'expired' : evaluateSession(row);
                if (status !== 'ok') finish(status);
            };

            const recheck = async () => {
                if (closed) return;
                if (shared) {
                    const session = await recipientFromSession(resolved.delivery.id, token);
                    if (session.status !== 'ok') finish(session.status);
                    return;
                }
                const { data } = await admin
                    .from('delivery_recipients')
                    .select('removed_at, ends_at, session_expires_at, session_token_hash')
                    .eq('id', recipient.id)
                    .maybeSingle();
                if (closed) return;
                if (data) check(data);
                else close();
            };

            channel = admin
                .channel(`gk_recipient_${recipient.id}`)
                .on(
                    'postgres_changes',
                    { event: 'UPDATE', schema: 'public', table: 'delivery_recipients', filter: `id=eq.${recipient.id}` },
                    (payload) => (shared ? void recheck() : check(payload.new as Parameters<typeof check>[0])),
                )
                // A change made while the channel was still joining isn't delivered: look once it's live
                .subscribe((status) => {
                    if (status === 'SUBSCRIBED') void recheck();
                });

            // Fallback if realtime is unavailable, and to catch end dates passing
            timers.push(setInterval(() => void recheck(), 30_000));
            timers.push(setInterval(() => !closed && controller.enqueue(encoder.encode(': heartbeat\n\n')), 25_000));
            request.signal.addEventListener('abort', close);
        },
    });

    return new NextResponse(stream, {
        headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
        },
    });
}
