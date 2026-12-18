/** What the storage service reports about a stored object. */
export interface StoredObject {
    size: number;
    contentType: string | null;
}

/** A storage call failed. Callers turn it into their own response (usually 502 ERR_STORAGE). */
export class StorageError extends Error {
    constructor(action: string, cause?: { message?: string } | null) {
        super(cause?.message ? `${action}: ${cause.message}` : action);
        this.name = 'StorageError';
    }
}

/**
 * One namespace of stored objects, addressed by key. Keys are never reused, so nothing here overwrites.
 * Every method throws a StorageError when the storage service fails, except `head`, which answers null
 * for a key that isn't there.
 */
export interface Store {
    /**
     * A URL the browser can PUT the file to, valid long enough to start the upload. It must send a Content-Type
     * of `contentType`. Drivers that can hold the upload to `size` bytes do; the confirm routes check the stored
     * size either way.
     */
    uploadUrl(key: string, upload: { contentType: string; size: number }): Promise<string>;
    /** A URL that saves the object under `filename`. */
    downloadUrl(key: string, options: { filename: string; seconds: number }): Promise<string>;
    /** A URL that shows the object in the browser. */
    previewUrl(key: string, seconds: number): Promise<string>;
    /** What is stored under the key, or null when nothing is. */
    head(key: string): Promise<StoredObject | null>;
    /** Removes the objects; keys that are already gone are not an error. */
    remove(keys: string[]): Promise<void>;
    /** The stored bytes and their type, or null when nothing is stored under the key. For small files the app serves itself (the logo). */
    get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
    /** Stores bytes the server has in hand (the logo). `cacheSeconds` is how long browsers may keep it. */
    put(key: string, bytes: Uint8Array, options: { contentType: string; cacheSeconds?: number }): Promise<void>;
    /** A permanent public URL for the key, or null when the driver has none and the app serves it itself. */
    publicUrl(key: string): string | null;
}

/** The driver the instance is configured with (STORAGE_DRIVER). */
export interface Storage {
    /** Files owners upload and share: private. */
    files: Store;
    /** The owner's logo: shown to recipients before they sign in. */
    brand: Store;
    /** Whether storage is set up and reachable (for the status page). */
    check(): Promise<boolean>;
}
