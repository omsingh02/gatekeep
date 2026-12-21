import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { attachmentDisposition } from './disposition';
import { StorageError, type Storage, type Store } from './types';

export interface LocalConfig {
    /** Where the files are kept: an absolute path on a disk that survives restarts (a Docker volume). */
    dir: string;
    /** Signs the upload and download URLs. */
    secret: string;
    /** The app's public URL, no trailing slash: the signed URLs start with it. */
    appUrl: string;
}

/** Roughly what 32 random bytes take in base64 (44 characters with padding) or hex (64). */
const MIN_SECRET_LENGTH = 43;
/** Platforms that run the app in short-lived instances with no disk to keep. */
const SERVERLESS = ['VERCEL', 'NETLIFY', 'AWS_LAMBDA_FUNCTION_NAME'];
const UPLOAD_SECONDS = 15 * 60;
const URL_PATH = '/api/storage/';

/** Reads GATEKEEP_DATA_DIR, GATEKEEP_SECRET and NEXT_PUBLIC_APP_URL. */
export function readLocalConfig(env: Record<string, string | undefined> = process.env): LocalConfig {
    const value = (name: string) => env[name]?.trim() || '';
    const platform = SERVERLESS.find((name) => value(name));
    if (platform) {
        throw new Error("STORAGE_DRIVER=local keeps files on the server's disk, and a serverless platform has none to keep. Use s3 here.");
    }
    const missing = ['GATEKEEP_DATA_DIR', 'GATEKEEP_SECRET', 'NEXT_PUBLIC_APP_URL'].filter((name) => !value(name));
    if (missing.length > 0) throw new Error(`STORAGE_DRIVER=local needs ${missing.join(', ')}.`);

    const dir = value('GATEKEEP_DATA_DIR');
    if (!path.isAbsolute(dir)) throw new Error('GATEKEEP_DATA_DIR must be an absolute path, like /data.');
    const secret = value('GATEKEEP_SECRET');
    if (secret.length < MIN_SECRET_LENGTH) {
        throw new Error(`GATEKEEP_SECRET must be at least 32 random bytes, ${MIN_SECRET_LENGTH}+ characters. Make one with: openssl rand -base64 48`);
    }
    const raw = value('NEXT_PUBLIC_APP_URL');
    const appUrl = (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).replace(/\/+$/, '');
    return { dir: cleanDir(dir), secret, appUrl };
}

/**
 * Collapses `..`, `.` and repeated slashes, and drops a trailing slash. The path is already known to be absolute,
 * so this does what `path.resolve` did without it: the bundler reads `path.resolve` on a value that comes from
 * the environment as a file lookup and traces the whole project into the server build.
 */
function cleanDir(dir: string): string {
    const normalized = path.normalize(dir);
    return normalized === path.parse(normalized).root ? normalized : normalized.replace(/[\\/]+$/, '');
}

// ---------------------------------------------------------------- signed URLs

type StoreName = 'files' | 'brand';

/** What a signed URL allows: one operation on one object, until it expires. Short names keep the URL short. */
interface Grant {
    /** operation */ o: 'put' | 'get';
    /** store */ s: StoreName;
    /** key */ k: string;
    /** expires, in seconds since the epoch */ e: number;
    /** put: the content type the upload must send */ t?: string;
    /** put: the most bytes it may send */ n?: number;
    /** get: show in the browser if the type is safe to, or save it */ d?: 'inline' | 'attachment';
    /** get: the name to save it under */ f?: string;
}

function mac(secret: string, body: string): Buffer {
    return createHmac('sha256', secret).update(`gatekeep-storage-url-v1.${body}`).digest();
}

/** `payload.signature`, both base64url. The payload is readable by anyone holding the URL, and cannot be changed. */
export function signGrant(secret: string, grant: Grant): string {
    const body = Buffer.from(JSON.stringify(grant)).toString('base64url');
    return `${body}.${mac(secret, body).toString('base64url')}`;
}

/** The grant in a token, or null when the signature is wrong, the token is mangled or it has expired. */
export function readGrant(secret: string, token: string, nowMs: number = Date.now()): Grant | null {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, signature] = parts;
    const given = Buffer.from(signature, 'base64url');
    const expected = mac(secret, body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
        const grant = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Grant;
        const valid =
            (grant.o === 'put' || grant.o === 'get') &&
            (grant.s === 'files' || grant.s === 'brand') &&
            typeof grant.k === 'string' &&
            typeof grant.e === 'number';
        return valid && grant.e * 1000 > nowMs ? grant : null;
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------- what is safe to show

const MEDIA_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(\s*;[\x20-\x7e]*)?$/;
const essence = (type: string) => type.split(';')[0].trim().toLowerCase();

/** A content type that is safe to send back in a header; anything else is served as plain bytes. */
function cleanType(type: string | undefined | null): string {
    return type && MEDIA_TYPE.test(type) ? type : 'application/octet-stream';
}

/**
 * Types the browser may show on the app's own origin. Anything else is saved instead: a page, script or SVG
 * that someone uploaded must never run as part of the app. (An <img>, <video> or <audio> tag shows any of
 * these whatever the disposition, and no script runs there.)
 */
function mayShowInline(type: string): boolean {
    const kind = essence(type);
    if (kind === 'image/svg+xml') return false;
    return kind.startsWith('image/') || kind.startsWith('video/') || kind.startsWith('audio/') || kind === 'application/pdf';
}

/** The part of the file a `Range` header asks for, null for the whole file, or 'unsatisfiable'. One range only. */
function parseRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
    if (!match || size === 0 || (match[1] === '' && match[2] === '')) return null;
    let start: number;
    let end: number;
    if (match[1] === '') {
        // The last N bytes
        start = Math.max(size - Number(match[2]), 0);
        end = size - 1;
    } else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    }
    return start > end || start >= size ? 'unsatisfiable' : { start, end };
}

// ---------------------------------------------------------------- the disk

/** Thrown inside an upload when it sends more than it said it would. */
class TooLarge extends Error {}

function reply(status: number, message: string): Response {
    return new Response(JSON.stringify({ error: message }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

const gone = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** The local driver, plus the two handlers behind the signed URLs (app/api/storage/[token]). */
export interface LocalStorage extends Storage {
    /** Answers a PUT to a signed upload URL. */
    receive(token: string, request: Request): Promise<Response>;
    /** Answers a GET or HEAD to a signed download or preview URL. */
    send(token: string, request: Request): Promise<Response>;
}

/**
 * Files at `<dir>/<store>/<key>`, with each one's content type in `<dir>/.meta/<store>/<key>.json` (the
 * file's own name says nothing reliable). Uploads land in `<dir>/.tmp` and move into place when complete, so
 * a half-sent file is never there to be read.
 */
export function createLocalStorage(config: LocalConfig): LocalStorage {
    const tmpDir = path.join(config.dir, '.tmp');

    function segments(action: string, key: string): string[] {
        const parts = key.split('/');
        if (!key || parts.some((part) => part === '' || part === '.' || part === '..' || /[\\\0]/.test(part))) {
            throw new StorageError(action, { message: `${JSON.stringify(key)} is not a storage key` });
        }
        return parts;
    }
    const fileOf = (action: string, store: StoreName, key: string) => path.join(config.dir, store, ...segments(action, key));
    const metaOf = (action: string, store: StoreName, key: string) => {
        const parts = segments(action, key);
        parts[parts.length - 1] += '.json';
        return path.join(config.dir, '.meta', store, ...parts);
    };

    async function readType(file: string): Promise<string | null> {
        try {
            const meta = JSON.parse(await readFile(file, 'utf8')) as { contentType?: string };
            return cleanType(meta.contentType);
        } catch {
            return null;
        }
    }

    /** Moves a finished temporary file into place, with its content type. Nothing is overwritten. */
    async function publish(tmp: string, store: StoreName, key: string, contentType: string, overwrite: boolean): Promise<boolean> {
        const file = fileOf('store file', store, key);
        const meta = metaOf('store file', store, key);
        if (!overwrite) {
            try {
                await stat(file);
                return false;
            } catch (error) {
                if (!gone(error)) throw error;
            }
        }
        await mkdir(path.dirname(file), { recursive: true });
        await mkdir(path.dirname(meta), { recursive: true });
        await writeFile(meta, JSON.stringify({ contentType: cleanType(contentType) }));
        await rename(tmp, file);
        return true;
    }

    function signed(grant: Omit<Grant, 'e'>, seconds: number): string {
        const token = signGrant(config.secret, { ...grant, e: Math.floor(Date.now() / 1000) + Math.max(Math.floor(seconds), 1) });
        return `${config.appUrl}${URL_PATH}${token}`;
    }

    function localStore(store: StoreName): Store {
        return {
            async uploadUrl(key, { contentType, size }) {
                fileOf('create upload url', store, key);
                if (!Number.isSafeInteger(size) || size < 0) throw new StorageError('create upload url', { message: 'the size must be a whole number of bytes' });
                return signed({ o: 'put', s: store, k: key, t: contentType, n: size }, UPLOAD_SECONDS);
            },

            async downloadUrl(key, { filename, seconds }) {
                fileOf('create download url', store, key);
                return signed({ o: 'get', s: store, k: key, d: 'attachment', f: filename }, seconds);
            },

            async previewUrl(key, seconds) {
                fileOf('create preview url', store, key);
                return signed({ o: 'get', s: store, k: key, d: 'inline' }, seconds);
            },

            async head(key) {
                const file = fileOf('look up stored file', store, key);
                try {
                    const info = await stat(file);
                    if (!info.isFile()) return null;
                    return { size: info.size, contentType: await readType(metaOf('look up stored file', store, key)) };
                } catch (error) {
                    if (gone(error)) return null;
                    throw new StorageError('look up stored file', error as Error);
                }
            },

            async get(key) {
                const file = fileOf('read stored file', store, key);
                try {
                    const bytes = await readFile(file);
                    const contentType = (await readType(metaOf('read stored file', store, key))) ?? 'application/octet-stream';
                    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), contentType };
                } catch (error) {
                    if (gone(error)) return null;
                    throw new StorageError('read stored file', error as Error);
                }
            },

            async remove(keys) {
                try {
                    await Promise.all(
                        keys.flatMap((key) => [
                            rm(fileOf('remove stored file', store, key), { force: true }),
                            rm(metaOf('remove stored file', store, key), { force: true }),
                        ]),
                    );
                } catch (error) {
                    if (error instanceof StorageError) throw error;
                    throw new StorageError('remove stored file', error as Error);
                }
            },

            async put(key, bytes, { contentType }) {
                const tmp = path.join(tmpDir, randomUUID());
                try {
                    await mkdir(tmpDir, { recursive: true });
                    await writeFile(tmp, bytes);
                    await publish(tmp, store, key, contentType, true);
                } catch (error) {
                    await rm(tmp, { force: true }).catch(() => undefined);
                    if (error instanceof StorageError) throw error;
                    throw new StorageError('store file', error as Error);
                }
            },

            // The app serves the logo itself (app/brand/logo); files go through the signed URLs
            publicUrl: () => null,
        };
    }

    return {
        files: localStore('files'),
        brand: localStore('brand'),

        async check() {
            try {
                await mkdir(tmpDir, { recursive: true });
                const probe = path.join(tmpDir, `check-${randomUUID()}`);
                await writeFile(probe, 'ok');
                const back = await readFile(probe, 'utf8');
                await rm(probe, { force: true });
                return back === 'ok';
            } catch {
                return false;
            }
        },

        async receive(token, request) {
            const grant = readGrant(config.secret, token);
            if (!grant || grant.o !== 'put' || typeof grant.t !== 'string' || typeof grant.n !== 'number') {
                return reply(403, 'This upload link has expired or is not valid.');
            }
            // The link was signed for one content type, as with a presigned S3 URL
            if (essence(request.headers.get('content-type') ?? '') !== essence(grant.t)) {
                return reply(400, `This upload must be sent as ${grant.t}.`);
            }
            const announced = request.headers.get('content-length');
            if (announced !== null && Number(announced) > grant.n) return reply(413, 'This file is larger than it was said to be.');

            const tmp = path.join(tmpDir, randomUUID());
            let received = 0;
            const limit = new Transform({
                transform(chunk: Buffer, _encoding, done) {
                    received += chunk.length;
                    if (received > grant.n!) done(new TooLarge());
                    else done(null, chunk);
                },
            });
            try {
                await mkdir(tmpDir, { recursive: true });
                const source = request.body ? Readable.fromWeb(request.body as never) : Readable.from([]);
                await pipeline(source, limit, createWriteStream(tmp, { flags: 'wx' }));
                if (!(await publish(tmp, grant.s, grant.k, grant.t, false))) {
                    await rm(tmp, { force: true });
                    return reply(409, 'A file is already stored under this name.');
                }
                return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
            } catch (error) {
                await rm(tmp, { force: true }).catch(() => undefined);
                if (error instanceof TooLarge) return reply(413, 'This file is larger than it was said to be.');
                // A connection that dropped mid-upload ends up here too; either way nothing was stored
                return reply(500, 'The file could not be stored.');
            }
        },

        async send(token, request) {
            const grant = readGrant(config.secret, token);
            if (!grant || grant.o !== 'get') return reply(403, 'This link has expired or is not valid.');

            let file: string;
            let size: number;
            try {
                file = fileOf('read stored file', grant.s, grant.k);
                const info = await stat(file);
                if (!info.isFile()) return reply(404, 'Not found.');
                size = info.size;
            } catch (error) {
                if (error instanceof StorageError || gone(error)) return reply(404, 'Not found.');
                return reply(500, 'The file could not be read.');
            }

            const type = (await readType(metaOf('read stored file', grant.s, grant.k))) ?? 'application/octet-stream';
            const inline = grant.d === 'inline' && mayShowInline(type);
            const headers = new Headers({
                'Content-Type': type,
                'Content-Disposition': inline ? 'inline' : grant.f ? attachmentDisposition(grant.f) : 'attachment',
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
            });

            const range = parseRange(request.headers.get('range'), size);
            if (range === 'unsatisfiable') {
                headers.set('Content-Range', `bytes */${size}`);
                return new Response(null, { status: 416, headers });
            }
            const start = range?.start ?? 0;
            const end = range?.end ?? size - 1;
            headers.set('Content-Length', String(size === 0 ? 0 : end - start + 1));
            if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
            const status = range ? 206 : 200;
            if (request.method === 'HEAD' || size === 0) return new Response(null, { status, headers });

            const body = Readable.toWeb(createReadStream(file, { start, end })) as unknown as ReadableStream;
            return new Response(body, { status, headers });
        },
    };
}
