import { createAdminClient } from '@/lib/supabase/admin';
import { env } from '@/lib/env';
import { StorageError, type Storage, type Store } from './types';

type Bucket = 'files' | 'branding';

/** A Store on one Supabase Storage bucket. A public bucket has permanent URLs and needs no signing to be shown. */
function bucketStore(bucket: Bucket, isPublic: boolean): Store {
    // A client per call, like the routes did before: nothing is held between requests
    const api = () => createAdminClient().storage.from(bucket);

    return {
        async uploadUrl(key) {
            const { data, error } = await api().createSignedUploadUrl(key);
            if (error || !data) throw new StorageError('create signed upload url', error);
            return data.signedUrl;
        },

        async downloadUrl(key, { filename, seconds }) {
            const { data, error } = await api().createSignedUrl(key, seconds, { download: filename });
            if (error || !data) throw new StorageError('create signed download url', error);
            return data.signedUrl;
        },

        async previewUrl(key, seconds) {
            const { data, error } = await api().createSignedUrl(key, seconds);
            if (error || !data) throw new StorageError('create signed preview url', error);
            return data.signedUrl;
        },

        async head(key) {
            const { data, error } = await api().list('', { search: key, limit: 1 });
            if (error) throw new StorageError('look up stored file', error);
            // `search` matches part of a name, so make sure it is this very key
            const stored = data?.find((entry) => entry.name === key);
            if (!stored) return null;
            const metadata = (stored.metadata ?? {}) as { size?: number; mimetype?: string };
            return { size: Number(metadata.size ?? 0), contentType: metadata.mimetype || null };
        },

        async get(key) {
            const { data, error } = await api().download(key);
            if (error) {
                // Supabase answers a missing object with an error body, not a status we can read here
                const status = (error as { status?: number; statusCode?: string | number }).status ?? Number((error as { statusCode?: string }).statusCode);
                if (status === 404 || /not found/i.test(error.message)) return null;
                throw new StorageError('read stored file', error);
            }
            return { bytes: new Uint8Array(await data.arrayBuffer()), contentType: data.type || 'application/octet-stream' };
        },

        async remove(keys) {
            if (keys.length === 0) return;
            const { error } = await api().remove(keys);
            if (error) throw new StorageError('remove stored files', error);
        },

        async put(key, bytes, { contentType, cacheSeconds }) {
            const { error } = await api().upload(key, bytes, {
                contentType,
                cacheControl: cacheSeconds === undefined ? undefined : String(cacheSeconds),
                upsert: false,
            });
            if (error) throw new StorageError('store file', error);
        },

        publicUrl(key) {
            return isPublic ? `${env.supabase.url}/storage/v1/object/public/${bucket}/${key}` : null;
        },
    };
}

/** The current Storage API of the Supabase project. Kept for the 3.0 transition; new installs use `s3` or `local`. */
export function createSupabaseStorage(): Storage {
    return {
        files: bucketStore('files', false),
        brand: bucketStore('branding', true),

        async check() {
            const admin = createAdminClient();
            const [files, branding] = await Promise.all([admin.storage.getBucket('files'), admin.storage.getBucket('branding')]);
            return Boolean(files.data) && Boolean(branding.data);
        },
    };
}
