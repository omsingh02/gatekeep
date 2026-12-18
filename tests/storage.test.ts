import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Records what the driver asks Supabase Storage to do, and answers from `answers`. */
const calls: { bucket: string; method: string; args: unknown[] }[] = [];
let answers: Record<string, unknown> = {};

vi.mock('@/lib/supabase/admin', () => ({
    createAdminClient: () => ({
        storage: {
            from: (bucket: string) =>
                new Proxy(
                    {},
                    {
                        get: (_target, method: string) => async (...args: unknown[]) => {
                            calls.push({ bucket, method, args });
                            return answers[method] ?? { data: null, error: null };
                        },
                    },
                ),
            getBucket: async (bucket: string) => ({ data: answers[`bucket:${bucket}`] ?? null, error: null }),
        },
    }),
}));

import { getStorage, StorageError } from '@/lib/storage';
import { createSupabaseStorage } from '@/lib/storage/supabase';

beforeEach(() => {
    calls.length = 0;
    answers = {};
});

describe('supabase storage driver', () => {
    it('keeps files and the logo in their own buckets', async () => {
        const storage = createSupabaseStorage();
        await storage.files.remove(['a']);
        await storage.brand.remove(['b']);
        expect(calls.map((c) => c.bucket)).toEqual(['files', 'branding']);
    });

    it('signs a download with the name to save it under, and a preview without one', async () => {
        answers.createSignedUrl = { data: { signedUrl: 'https://x/sign' }, error: null };
        const { files } = createSupabaseStorage();
        await files.downloadUrl('k', { filename: 'report.pdf', seconds: 60 });
        await files.previewUrl('k', 900);
        expect(calls[0].args).toEqual(['k', 60, { download: 'report.pdf' }]);
        expect(calls[1].args).toEqual(['k', 900]);
    });

    it('throws a StorageError when signing fails', async () => {
        answers.createSignedUrl = { data: null, error: { message: 'down' } };
        await expect(createSupabaseStorage().files.previewUrl('k', 60)).rejects.toBeInstanceOf(StorageError);
    });

    it('reads size and type from what is stored under exactly that key', async () => {
        answers.list = {
            data: [
                { name: 'abc.png.bak', metadata: { size: 1, mimetype: 'text/plain' } },
                { name: 'abc.png', metadata: { size: 42, mimetype: 'image/png' } },
            ],
            error: null,
        };
        const stored = await createSupabaseStorage().files.head('abc.png');
        expect(stored).toEqual({ size: 42, contentType: 'image/png' });
        expect(calls[0].args).toEqual(['', { search: 'abc.png', limit: 1 }]);
    });

    it('answers null for a key that is not stored, and 0 / null when the service reports no details', async () => {
        const { files } = createSupabaseStorage();
        answers.list = { data: [{ name: 'other' }], error: null };
        expect(await files.head('abc')).toBeNull();
        answers.list = { data: [{ name: 'abc', metadata: null }], error: null };
        expect(await files.head('abc')).toEqual({ size: 0, contentType: null });
    });

    it('does not call the service to remove nothing', async () => {
        await createSupabaseStorage().files.remove([]);
        expect(calls).toHaveLength(0);
    });

    it('stores the logo without overwriting, cached for the time given', async () => {
        await createSupabaseStorage().brand.put('o/logo-1.png', new Uint8Array([1]), { contentType: 'image/png', cacheSeconds: 31536000 });
        expect(calls[0]).toMatchObject({ bucket: 'branding', method: 'upload' });
        expect(calls[0].args[2]).toEqual({ contentType: 'image/png', cacheControl: '31536000', upsert: false });
    });

    it('has a public URL for the logo only', () => {
        const storage = createSupabaseStorage();
        expect(storage.brand.publicUrl('o/logo-1.png')).toBe('http://127.0.0.1:54321/storage/v1/object/public/branding/o/logo-1.png');
        expect(storage.files.publicUrl('abc')).toBeNull();
    });

    it('reports ready only when both buckets exist', async () => {
        const storage = createSupabaseStorage();
        answers['bucket:files'] = { id: 'files' };
        expect(await storage.check()).toBe(false);
        answers['bucket:branding'] = { id: 'branding' };
        expect(await storage.check()).toBe(true);
    });
});

describe('getStorage', () => {
    it('refuses a driver that does not exist yet', () => {
        const globals = globalThis as unknown as { gatekeepStorage?: unknown };
        delete globals.gatekeepStorage;
        vi.stubEnv('STORAGE_DRIVER', 'local');
        expect(() => getStorage()).toThrow(/not available yet/);
        vi.unstubAllEnvs();
        expect(getStorage().files).toBeDefined();
    });
});
