import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getStorage } from '@/lib/storage';
import { recordActivity } from '@/lib/deliveries/activity';
import { accessProblem } from '@/lib/deliveries/deliveries';
import { RECIPIENT_MESSAGES } from '@/lib/deliveries/labels';
import { isUuid, readJson, serverError } from '@/lib/api/http';
import { requireRecipient, resolveDelivery } from '@/lib/deliveries/recipient-api';
import { previewKind } from '@/lib/utils/previewKind';
import { signedUrlSeconds } from '@/lib/utils/signedUrls';

type Params = { params: Promise<{ code: string; fileId: string }> };

/**
 * POST /api/d/{code}/files/{fileId}  { action: 'preview' | 'download' }
 * Returns a short-lived URL: a minute, or 15 minutes to preview video and audio (they stream in
 * ranges as they play and seek; see lib/utils/signedUrls.ts). Only downloads count toward the
 * recipient's download limit, and a download is counted once its URL has been signed, so one that
 * fails on our side doesn't use up a download. A preview is only handed out for a file the page can
 * show (see lib/utils/previewKind.ts); anything else has to be downloaded.
 */
export async function POST(request: NextRequest, { params }: Params) {
    try {
        const { code, fileId } = await params;
        const resolved = await resolveDelivery(code);
        if ('response' in resolved) return resolved.response;
        const { delivery } = resolved;

        const signedIn = await requireRecipient(request, delivery);
        if ('response' in signedIn) return signedIn.response;
        const { recipient, sender } = signedIn;

        const admin = createAdminClient();
        const { data: link } = isUuid(fileId)
            ? await admin
                  .from('delivery_files')
                  .select('files!inner(id, filename, original_filename, mime_type, deleted_at)')
                  .eq('delivery_id', delivery.id)
                  .eq('file_id', fileId)
                  .is('files.deleted_at', null)
                  .maybeSingle()
            : { data: null };
        if (!link) return NextResponse.json({ error: RECIPIENT_MESSAGES.fileNotInDelivery, code: 'ERR_NOT_FOUND' }, { status: 404 });
        const file = link.files;

        const body = await readJson(request);
        if (body.action !== 'preview' && body.action !== 'download') {
            return NextResponse.json({ error: 'Choose preview or download.', code: 'ERR_INVALID_INPUT' }, { status: 400 });
        }
        const isDownload = body.action === 'download';
        if (!isDownload && previewKind(file.mime_type) === 'none') {
            return NextResponse.json({ error: "This file can't be previewed. Download it instead.", code: 'ERR_INVALID_INPUT' }, { status: 400 });
        }

        const denyDownloadLimit = async () => {
            await recordActivity({
                ownerId: delivery.owner_id,
                type: 'denied',
                reason: 'download_limit',
                deliveryId: delivery.id,
                recipientId: recipient.id,
                fileId: file.id,
                actor: recipient.identifier,
                request,
                notify: false,
            });
            return NextResponse.json(
                { error: RECIPIENT_MESSAGES.downloadLimit(sender.name), code: 'ERR_DOWNLOAD_LIMIT' },
                { status: 403 },
            );
        };

        // Someone already at their limit never reaches storage
        if (isDownload && accessProblem(recipient, { forDownload: true }) === 'download_limit') return denyDownloadLimit();

        const seconds = signedUrlSeconds(isDownload ? 'download' : 'preview', file.mime_type);
        const store = getStorage().files;
        const url = await (
            isDownload ? store.downloadUrl(file.filename, { filename: file.original_filename, seconds }) : store.previewUrl(file.filename, seconds)
        ).catch(() => null);
        if (!url) {
            return NextResponse.json({ error: RECIPIENT_MESSAGES.unavailable, code: 'ERR_STORAGE' }, { status: 502 });
        }

        // Count only now that there is a URL to hand over. The count is atomic, so of several downloads
        // racing for the last one only one gets it; the others' URLs are dropped, never returned.
        let downloadCount = recipient.download_count;
        if (isDownload) {
            const { data: counted } = await admin.rpc('gk_count_download', { p_recipient_id: recipient.id });
            if (counted === null || counted < 0) return denyDownloadLimit();
            downloadCount = counted;
        }

        await recordActivity({
            ownerId: delivery.owner_id,
            type: isDownload ? 'downloaded' : 'previewed',
            deliveryId: delivery.id,
            recipientId: recipient.id,
            fileId: file.id,
            actor: recipient.identifier,
            request,
        });

        return NextResponse.json({
            url,
            expiresInSeconds: seconds,
            downloadCount,
            downloadsLeft: recipient.download_limit === null ? null : Math.max(recipient.download_limit - downloadCount, 0),
        });
    } catch (err) {
        return serverError('/api/d/[code]/files/[fileId]', undefined, 'POST', err);
    }
}
