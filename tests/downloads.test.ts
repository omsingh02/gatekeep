import { describe, expect, it, vi } from 'vitest';
import * as fake from './helpers/fakeDb';
import { CODE, FID, postRequest, routeContext, seedDelivery, seedSignedInPerson } from './helpers/seed';

vi.mock('@/lib/supabase/admin', async () => {
    const m = await import('./helpers/fakeDb');
    return { createAdminClient: () => m.client };
});
vi.mock('@/lib/deliveries/notifications', () => ({ dispatchNotification: async () => {} }));
vi.mock('@/lib/deliveries/settings', async (orig) => ({
    ...(await orig<Record<string, unknown>>()),
    getSender: async () => ({ name: 'Sender', label: 'Sender', logoUrl: null, email: 'o@x.test', message: null }),
}));

import { POST as filePOST } from '@/app/api/d/[code]/files/[fileId]/route';
import { POST as downloadAllPOST } from '@/app/api/d/[code]/download-all/route';
import { previewKind } from '@/lib/utils/previewKind';

const call = (token: string, body?: unknown) => filePOST(postRequest(`/api/d/${CODE}/files/${FID}`, body, { token }), routeContext({ fileId: FID }));
const downloadAll = (token: string) => downloadAllPOST(postRequest(`/api/d/${CODE}/download-all`, {}, { token }), routeContext());
const signCalls = () => fake.opLog.filter((o) => o === 'storage:sign').length;

describe('a download is counted only once its URL exists', () => {
    it('does not use up a download when storage fails (one file)', async () => {
        seedDelivery('application/zip');
        const { row, token } = await seedSignedInPerson({ download_limit: 1 });
        fake.state.storageFails = true;
        expect((await call(token, { action: 'download' })).status).toBe(502);
        expect(row.download_count).toBe(0);

        fake.state.storageFails = false;
        const retry = await call(token, { action: 'download' });
        expect(retry.status).toBe(200);
        expect(row.download_count).toBe(1);
    });

    it('does not use up a download when storage fails (download all)', async () => {
        seedDelivery('application/zip');
        const { row, token } = await seedSignedInPerson({ download_limit: 1 });
        fake.state.storageFails = true;
        expect((await downloadAll(token)).status).toBe(502);
        expect(row.download_count).toBe(0);

        fake.state.storageFails = false;
        expect((await downloadAll(token)).status).toBe(200);
        expect(row.download_count).toBe(1);
    });

    it('lets only one of several parallel downloads take the last one', async () => {
        seedDelivery('application/zip');
        const { row, token } = await seedSignedInPerson({ download_limit: 1 });
        const results = await Promise.all(Array.from({ length: 6 }, () => call(token, { action: 'download' })));
        expect(results.filter((r) => r.status === 200)).toHaveLength(1);
        expect(results.filter((r) => r.status === 403)).toHaveLength(5);
        expect(row.download_count).toBe(1);
    });

    it('does not touch storage for someone already at their limit', async () => {
        seedDelivery('application/zip');
        const { token } = await seedSignedInPerson({ download_limit: 1, download_count: 1 });
        expect((await call(token, { action: 'download' })).status).toBe(403);
        expect((await downloadAll(token)).status).toBe(403);
        expect(signCalls()).toBe(0);
        expect(fake.table('activity').filter((a) => a.reason === 'download_limit')).toHaveLength(2);
    });
});

describe('previews', () => {
    it('are handed out for files the page can show, and are never counted', async () => {
        seedDelivery('application/pdf');
        const { row, token } = await seedSignedInPerson({ download_limit: 1, download_count: 1 });
        const res = await call(token, { action: 'preview' });
        expect(res.status).toBe(200);
        expect((await res.json()).url).not.toContain('download=');
        expect(row.download_count).toBe(1);
    });

    it("are refused for files the page can't show, so a download limit can't be skipped through them", async () => {
        seedDelivery('application/zip');
        const { token } = await seedSignedInPerson({ download_limit: 1, download_count: 1 });
        expect((await call(token, { action: 'download' })).status).toBe(403);
        const preview = await call(token, { action: 'preview' });
        expect(preview.status).toBe(400);
        expect(signCalls()).toBe(0);
    });

    it('need an explicit action', async () => {
        seedDelivery('application/pdf');
        const { token } = await seedSignedInPerson();
        for (const body of [undefined, {}, { action: 'anything' }, { action: 'DOWNLOAD' }]) {
            expect((await call(token, body)).status).toBe(400);
        }
        expect(signCalls()).toBe(0);
    });
});

describe('previewKind', () => {
    it.each([
        ['image/png', 'image'], ['IMAGE/JPEG', 'image'], ['video/mp4', 'video'], ['audio/mpeg', 'audio'], ['application/pdf', 'pdf'],
        ['text/plain', 'text'], ['text/csv', 'text'], ['application/json', 'text'],
        ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'office'], ['application/msword', 'office'],
        ['application/zip', 'none'], ['application/octet-stream', 'none'], ['application/x-7z-compressed', 'none'], ['', 'none'],
    ])('%s -> %s', (mime, kind) => expect(previewKind(mime)).toBe(kind));
});
