import { createSupabaseStorage } from './supabase';
import type { Storage } from './types';

export { StorageError } from './types';
export type { Storage, Store, StoredObject } from './types';

// Kept on globalThis so dev reloads reuse it, like the database pool
const cache = globalThis as unknown as { gatekeepStorage?: Storage };

/**
 * The storage driver behind STORAGE_DRIVER. Only `supabase` exists so far; `s3` and `local` come next
 * (docs/decisions/0002-plain-postgres-and-s3.md). Picks the driver on first use, so builds need none.
 */
export function getStorage(): Storage {
    if (!cache.gatekeepStorage) {
        const driver = process.env.STORAGE_DRIVER?.trim() || 'supabase';
        if (driver !== 'supabase') throw new Error(`STORAGE_DRIVER=${driver} is not available yet. Use supabase.`);
        cache.gatekeepStorage = createSupabaseStorage();
    }
    return cache.gatekeepStorage;
}
