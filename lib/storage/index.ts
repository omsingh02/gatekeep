import { createLocalStorage, readLocalConfig, type LocalStorage } from './local';
import { createS3Storage, readS3Config } from './s3';
import { createSupabaseStorage } from './supabase';
import type { Storage } from './types';

export { StorageError } from './types';
export type { Storage, Store, StoredObject } from './types';
export type { LocalStorage } from './local';

// Kept on globalThis so dev reloads reuse it, like the database pool
const cache = globalThis as unknown as { gatekeepStorage?: Storage };

/**
 * The storage driver behind STORAGE_DRIVER: `supabase` (the default for now), `s3` or `local`
 * (docs/decisions/0002-plain-postgres-and-s3.md). Picks the driver on first use, so builds need none.
 */
export function getStorage(): Storage {
    if (!cache.gatekeepStorage) {
        const driver = process.env.STORAGE_DRIVER?.trim() || 'supabase';
        if (driver === 's3') cache.gatekeepStorage = createS3Storage(readS3Config());
        else if (driver === 'local') cache.gatekeepStorage = createLocalStorage(readLocalConfig());
        else if (driver === 'supabase') cache.gatekeepStorage = createSupabaseStorage();
        else throw new Error(`STORAGE_DRIVER=${driver} is not a storage driver. Use supabase, s3 or local.`);
    }
    return cache.gatekeepStorage;
}

/** The driver, when it is `local`: the one whose signed URLs point back at this app (app/api/storage). */
export function getLocalStorage(): LocalStorage | null {
    if ((process.env.STORAGE_DRIVER?.trim() || 'supabase') !== 'local') return null;
    return getStorage() as LocalStorage;
}
