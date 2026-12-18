import { AwsClient } from 'aws4fetch';
import { attachmentDisposition } from './disposition';
import { StorageError, type Storage, type Store } from './types';

export interface S3Config {
    /** The S3 API: https://s3.us-east-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com, http://minio:9000, https://<ref>.storage.supabase.co/storage/v1/s3 */
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    /** `endpoint/bucket/key` instead of `bucket.endpoint/key`. MinIO and most self-hosted services need it. */
    forcePathStyle: boolean;
}

/** The owner's logo lives in the same bucket as the files, under this prefix. */
const BRAND_PREFIX = 'brand/';
const REQUEST_TIMEOUT_MS = 15_000;

/** Reads S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and S3_FORCE_PATH_STYLE. */
export function readS3Config(env: Record<string, string | undefined> = process.env): S3Config {
    const value = (name: string) => env[name]?.trim() || '';
    const missing = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'].filter((name) => !value(name));
    if (missing.length > 0) throw new Error(`STORAGE_DRIVER=s3 needs ${missing.join(', ')}.`);

    let endpoint: URL;
    try {
        endpoint = new URL(value('S3_ENDPOINT'));
    } catch {
        throw new Error('S3_ENDPOINT must be a full URL, like https://s3.us-east-1.amazonaws.com.');
    }
    if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') throw new Error('S3_ENDPOINT must start with https:// or http://.');

    return {
        endpoint: endpoint.origin + endpoint.pathname.replace(/\/+$/, ''),
        region: value('S3_REGION') || 'us-east-1',
        bucket: value('S3_BUCKET'),
        accessKeyId: value('S3_ACCESS_KEY_ID'),
        secretAccessKey: value('S3_SECRET_ACCESS_KEY'),
        forcePathStyle: /^(1|true|yes|on)$/i.test(value('S3_FORCE_PATH_STYLE')),
    };
}

/** Where the bucket and its objects are, for path-style or virtual-hosted-style addressing. */
function addresses(config: S3Config) {
    const base = new URL(config.endpoint);
    const root = config.forcePathStyle ? `${config.endpoint}/${config.bucket}` : `${base.protocol}//${config.bucket}.${base.host}${base.pathname.replace(/\/+$/, '')}`;
    return {
        bucket: config.forcePathStyle ? root : `${root}/`,
        object: (key: string) => `${root}/${key.split('/').map(encodeURIComponent).join('/')}`,
    };
}

/** Frees the connection of a response whose body we don't read. */
function drain(response: Response) {
    void response.body?.cancel().catch(() => undefined);
}

function s3Store(aws: AwsClient, config: S3Config, prefix: string): Store {
    const where = addresses(config);
    const urlOf = (key: string) => where.object(prefix + key);

    /** A signed request sent now; anything that goes wrong on the way becomes a StorageError. */
    async function send(action: string, method: string, key: string, init: { body?: Uint8Array; headers?: Record<string, string> } = {}) {
        try {
            return await aws.fetch(urlOf(key), {
                method,
                headers: init.headers,
                body: init.body as BodyInit | undefined,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch (error) {
            throw new StorageError(action, error as Error);
        }
    }

    /** A URL anyone holding it can use for `seconds`: the signature is in the query string. */
    async function presign(action: string, method: 'GET' | 'PUT', key: string, seconds: number, extra: { query?: Record<string, string>; headers?: Record<string, string> } = {}) {
        try {
            const target = new URL(urlOf(key));
            target.searchParams.set('X-Amz-Expires', String(seconds));
            for (const [name, value] of Object.entries(extra.query ?? {})) target.searchParams.set(name, value);
            const signed = await aws.sign(target.toString(), { method, headers: extra.headers, aws: { signQuery: true, allHeaders: true } });
            return signed.url;
        } catch (error) {
            throw new StorageError(action, error as Error);
        }
    }

    return {
        // The browser must send this Content-Type, which is signed into the URL
        uploadUrl: (key, { contentType }) => presign('create signed upload url', 'PUT', key, 15 * 60, { headers: { 'Content-Type': contentType } }),

        downloadUrl: (key, { filename, seconds }) =>
            presign('create signed download url', 'GET', key, seconds, { query: { 'response-content-disposition': attachmentDisposition(filename) } }),

        previewUrl: (key, seconds) => presign('create signed preview url', 'GET', key, seconds),

        async head(key) {
            const response = await send('look up stored file', 'HEAD', key);
            drain(response);
            if (response.status === 404) return null;
            if (!response.ok) throw new StorageError(`look up stored file (HTTP ${response.status})`);
            return { size: Number(response.headers.get('content-length') ?? 0), contentType: response.headers.get('content-type') || null };
        },

        async get(key) {
            const response = await send('read stored file', 'GET', key);
            if (response.status === 404) {
                drain(response);
                return null;
            }
            if (!response.ok) {
                drain(response);
                throw new StorageError(`read stored file (HTTP ${response.status})`);
            }
            return {
                bytes: new Uint8Array(await response.arrayBuffer()),
                contentType: response.headers.get('content-type') || 'application/octet-stream',
            };
        },

        async remove(keys) {
            // One request per key: DeleteObjects needs a checksum header that not every S3-compatible service accepts
            await Promise.all(
                keys.map(async (key) => {
                    const response = await send('remove stored file', 'DELETE', key);
                    drain(response);
                    if (!response.ok && response.status !== 404) throw new StorageError(`remove stored file (HTTP ${response.status})`);
                }),
            );
        },

        async put(key, bytes, { contentType, cacheSeconds }) {
            const headers: Record<string, string> = { 'Content-Type': contentType };
            if (cacheSeconds !== undefined) headers['Cache-Control'] = `public, max-age=${cacheSeconds}`;
            const response = await send('store file', 'PUT', key, { body: bytes, headers });
            drain(response);
            if (!response.ok) throw new StorageError(`store file (HTTP ${response.status})`);
        },

        // The bucket is private: the app serves the logo itself (app/brand/logo)
        publicUrl: () => null,
    };
}

/** Any S3-compatible service: AWS S3, Cloudflare R2, Backblaze B2, MinIO, Supabase Storage's S3 endpoint. */
export function createS3Storage(config: S3Config): Storage {
    // Two retries at most: a dead endpoint should fail the request, not hold it for a minute
    const aws = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: config.region, retries: 2 });
    return {
        files: s3Store(aws, config, ''),
        brand: s3Store(aws, config, BRAND_PREFIX),

        async check() {
            try {
                const response = await aws.fetch(addresses(config).bucket, { method: 'HEAD', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
                drain(response);
                return response.ok;
            } catch {
                return false;
            }
        },
    };
}
