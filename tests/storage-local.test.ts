import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StorageError } from '@/lib/storage/types';
import { createLocalStorage, readGrant, readLocalConfig, signGrant, type LocalConfig, type LocalStorage } from '@/lib/storage/local';
import { attachmentDisposition } from '@/lib/storage/disposition';

const SECRET = 'a-test-secret-that-is-long-enough-for-32-random-bytes-ok';
const APP = 'https://files.example.com';
const ENV = { GATEKEEP_DATA_DIR: '/data', GATEKEEP_SECRET: SECRET, NEXT_PUBLIC_APP_URL: APP };

describe('readLocalConfig', () => {
    it('reads the data directory, the secret and the app URL', () => {
        expect(readLocalConfig({ ...ENV, NEXT_PUBLIC_APP_URL: 'files.example.com/' })).toEqual({ dir: '/data', secret: SECRET, appUrl: APP });
    });

    it('cleans up the data directory without changing where it points', () => {
        const dirOf = (GATEKEEP_DATA_DIR: string) => readLocalConfig({ ...ENV, GATEKEEP_DATA_DIR }).dir;
        expect(dirOf('/data/')).toBe('/data');
        expect(dirOf('/var//lib/./gatekeep///')).toBe('/var/lib/gatekeep');
        expect(dirOf('/srv/old/../gatekeep')).toBe('/srv/gatekeep');
        expect(dirOf('/')).toBe('/');
    });

    it('gives the same directory path.resolve gives for an absolute path', () => {
        const dirOf = (GATEKEEP_DATA_DIR: string) => readLocalConfig({ ...ENV, GATEKEEP_DATA_DIR }).dir;
        const inputs = ['/data', '/data/', '/data//', '/var//lib/./gatekeep///', '/srv/old/../gatekeep', '/a/b/../../c/', '/..', '/../data', '/', '//', '/.', '/data/.hidden', '/data/a..b/'];
        for (const input of inputs) expect(dirOf(input), input).toBe(path.resolve(input));
    });

    it('names what is missing', () => {
        expect(() => readLocalConfig({})).toThrow('STORAGE_DRIVER=local needs GATEKEEP_DATA_DIR, GATEKEEP_SECRET, NEXT_PUBLIC_APP_URL.');
    });

    it('wants an absolute directory and a long secret', () => {
        expect(() => readLocalConfig({ ...ENV, GATEKEEP_DATA_DIR: 'data' })).toThrow(/absolute path/);
        expect(() => readLocalConfig({ ...ENV, GATEKEEP_SECRET: 'too-short' })).toThrow(/at least 32 random bytes/);
    });

    it('is refused on a serverless platform', () => {
        expect(() => readLocalConfig({ ...ENV, VERCEL: '1' })).toThrow(/serverless/);
        expect(() => readLocalConfig({ ...ENV, AWS_LAMBDA_FUNCTION_NAME: 'x' })).toThrow(/serverless/);
    });
});

describe('signed grants', () => {
    const grant = { o: 'get', s: 'files', k: 'a.png', e: 2_000 } as const;

    it('read back what was signed, until they expire', () => {
        const token = signGrant(SECRET, grant);
        expect(readGrant(SECRET, token, 1_999_000)).toEqual(grant);
        expect(readGrant(SECRET, token, 2_000_000)).toBeNull();
    });

    it('are refused when changed or signed with another secret', () => {
        const [body, signature] = signGrant(SECRET, grant).split('.');
        const changed = Buffer.from(JSON.stringify({ ...grant, k: 'b.png' })).toString('base64url');
        expect(readGrant(SECRET, `${changed}.${signature}`, 0)).toBeNull();
        expect(readGrant(`${SECRET}-other`, `${body}.${signature}`, 0)).toBeNull();
        expect(readGrant(SECRET, 'not-a-token', 0)).toBeNull();
        expect(readGrant(SECRET, `${body}.`, 0)).toBeNull();
    });
});

describe('local storage', () => {
    let dir: string;
    let storage: LocalStorage;
    let config: LocalConfig;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'gatekeep-local-'));
        config = { dir, secret: SECRET, appUrl: APP };
        storage = createLocalStorage(config);
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    const tokenOf = (url: string) => url.slice(`${APP}/api/storage/`.length);
    const put = (token: string, body: string | Uint8Array, type = 'text/plain', headers: Record<string, string> = {}) =>
        storage.receive(token, new Request('http://localhost/api/storage/x', { method: 'PUT', body: typeof body === 'string' ? body : new Uint8Array(body), headers: { 'Content-Type': type, ...headers } }));
    const get = (token: string, headers: Record<string, string> = {}, method = 'GET') =>
        storage.send(token, new Request('http://localhost/api/storage/x', { method, headers }));

    async function upload(key: string, text: string, type = 'text/plain') {
        const url = await storage.files.uploadUrl(key, { contentType: type, size: Buffer.byteLength(text) });
        const response = await put(tokenOf(url), text, type);
        expect(response.status).toBe(200);
    }

    it('signs URLs on the app, for the right operation, with the right lifetime', async () => {
        const upload = await storage.files.uploadUrl('abc.png', { contentType: 'image/png', size: 10 });
        const download = await storage.files.downloadUrl('abc.png', { filename: 'Zoë.png', seconds: 60 });
        const preview = await storage.files.previewUrl('abc.png', 30);
        for (const url of [upload, download, preview]) expect(url.startsWith(`${APP}/api/storage/`)).toBe(true);
        const now = Date.now() / 1000;
        const grants = [upload, download, preview].map((url) => readGrant(SECRET, tokenOf(url)));
        expect(grants.map((g) => g?.o)).toEqual(['put', 'get', 'get']);
        expect(grants[0]).toMatchObject({ s: 'files', k: 'abc.png', t: 'image/png', n: 10 });
        expect(grants[0]!.e - now).toBeGreaterThan(890);
        expect(grants[0]!.e - now).toBeLessThanOrEqual(900);
        expect(grants[1]).toMatchObject({ d: 'attachment', f: 'Zoë.png' });
        expect(grants[2]).toMatchObject({ d: 'inline' });
        expect(grants[1]!.e - now).toBeLessThanOrEqual(60);
    });

    it('stores an upload, and answers for it', async () => {
        await upload('abc.txt', 'hello');
        expect(await storage.files.head('abc.txt')).toEqual({ size: 5, contentType: 'text/plain' });
        expect(await storage.files.head('missing.txt')).toBeNull();
        expect((await readdir(path.join(dir, '.tmp'))).length).toBe(0);
        expect(Buffer.from((await storage.files.get('abc.txt'))!.bytes).toString()).toBe('hello');
    });

    it('stores an empty file', async () => {
        const url = await storage.files.uploadUrl('empty.txt', { contentType: 'text/plain', size: 0 });
        expect((await storage.receive(tokenOf(url), new Request('http://localhost/x', { method: 'PUT', headers: { 'Content-Type': 'text/plain' } }))).status).toBe(200);
        expect(await storage.files.head('empty.txt')).toEqual({ size: 0, contentType: 'text/plain' });
        expect((await get(tokenOf(await storage.files.previewUrl('empty.txt', 60)))).status).toBe(200);
    });

    it('keeps keys with folders', async () => {
        await upload('owner/logo-1.txt', 'x');
        expect((await storage.files.head('owner/logo-1.txt'))?.size).toBe(1);
    });

    it('refuses an upload sent as another type, over its size, or twice', async () => {
        const url = await storage.files.uploadUrl('abc.png', { contentType: 'image/png', size: 4 });
        expect((await put(tokenOf(url), 'abcd', 'text/html')).status).toBe(400);
        expect((await put(tokenOf(url), 'abcde', 'image/png')).status).toBe(413);
        expect((await put(tokenOf(url), 'abcd', 'image/png', { 'Content-Length': '99' })).status).toBe(413);
        expect(await storage.files.head('abc.png')).toBeNull();
        expect((await put(tokenOf(url), 'abcd', 'image/png; charset=binary')).status).toBe(200);
        expect((await put(tokenOf(url), 'abcd', 'image/png')).status).toBe(409);
        expect((await storage.files.head('abc.png'))?.size).toBe(4);
        // Nothing half-sent is left behind
        expect((await readdir(path.join(dir, '.tmp'))).length).toBe(0);
    });

    it('refuses links that are expired, changed or for the other operation', async () => {
        await upload('abc.txt', 'hello');
        const expired = signGrant(SECRET, { o: 'get', s: 'files', k: 'abc.txt', e: Math.floor(Date.now() / 1000) - 1 });
        expect((await get(expired)).status).toBe(403);
        const upURL = await storage.files.uploadUrl('other.txt', { contentType: 'text/plain', size: 1 });
        expect((await get(tokenOf(upURL))).status).toBe(403);
        const downURL = await storage.files.downloadUrl('abc.txt', { filename: 'a.txt', seconds: 60 });
        expect((await put(tokenOf(downURL), 'x')).status).toBe(403);
        expect((await get('garbage')).status).toBe(403);
    });

    it('serves a download under the file name the owner gave it', async () => {
        await upload('abc.txt', 'hello');
        const response = await get(tokenOf(await storage.files.downloadUrl('abc.txt', { filename: 'Zoë "final".txt', seconds: 60 })));
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('hello');
        expect(response.headers.get('content-disposition')).toBe(attachmentDisposition('Zoë "final".txt'));
        expect(response.headers.get('content-type')).toBe('text/plain');
        expect(response.headers.get('content-length')).toBe('5');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    });

    it('shows only types that cannot run as part of the app, and saves the rest', async () => {
        const inline = async (key: string, type: string) => {
            await upload(key, 'x', type);
            return (await get(tokenOf(await storage.files.previewUrl(key, 60)))).headers.get('content-disposition');
        };
        expect(await inline('a.png', 'image/png')).toBe('inline');
        expect(await inline('a.mp4', 'video/mp4')).toBe('inline');
        expect(await inline('a.mp3', 'audio/mpeg')).toBe('inline');
        expect(await inline('a.pdf', 'application/pdf')).toBe('inline');
        expect(await inline('a.svg', 'image/svg+xml')).toBe('attachment');
        expect(await inline('a.html', 'text/html')).toBe('attachment');
        expect(await inline('a.js', 'application/javascript')).toBe('attachment');
    });

    it('answers a range, an open-ended range and the last bytes, and refuses one past the end', async () => {
        await upload('abc.txt', '0123456789');
        const token = tokenOf(await storage.files.previewUrl('abc.txt', 60));
        const part = await get(token, { Range: 'bytes=2-4' });
        expect([part.status, await part.text(), part.headers.get('content-range')]).toEqual([206, '234', 'bytes 2-4/10']);
        const rest = await get(token, { Range: 'bytes=7-' });
        expect([rest.status, await rest.text(), rest.headers.get('content-length')]).toEqual([206, '789', '3']);
        const tail = await get(token, { Range: 'bytes=-2' });
        expect([tail.status, await tail.text()]).toEqual([206, '89']);
        const clipped = await get(token, { Range: 'bytes=8-99' });
        expect([clipped.status, await clipped.text()]).toEqual([206, '89']);
        const past = await get(token, { Range: 'bytes=10-' });
        expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */10']);
        const odd = await get(token, { Range: 'bytes=0-1,4-5' });
        expect([odd.status, await odd.text()]).toEqual([200, '0123456789']);
    });

    it('answers HEAD without a body, and 404 for a file that is gone', async () => {
        await upload('abc.txt', 'hello');
        const token = tokenOf(await storage.files.previewUrl('abc.txt', 60));
        const head = await get(token, {}, 'HEAD');
        expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, '5', '']);
        await storage.files.remove(['abc.txt']);
        expect((await get(token)).status).toBe(404);
    });

    it('removes files, and keys that are already gone are fine', async () => {
        await upload('abc.txt', 'hello');
        await storage.files.remove(['abc.txt', 'never-was.txt']);
        expect(await storage.files.head('abc.txt')).toBeNull();
        await expect(stat(path.join(dir, '.meta', 'files', 'abc.txt.json'))).rejects.toThrow();
    });

    it('keeps the logo apart from the files, and replaces it in place', async () => {
        await storage.brand.put('owner/logo.png', new Uint8Array([1, 2, 3]), { contentType: 'image/png', cacheSeconds: 60 });
        expect(await storage.brand.get('owner/logo.png')).toEqual({ bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png' });
        expect(await storage.files.head('owner/logo.png')).toBeNull();
        await storage.brand.put('owner/logo.png', new Uint8Array([4]), { contentType: 'image/webp' });
        expect(await storage.brand.get('owner/logo.png')).toEqual({ bytes: new Uint8Array([4]), contentType: 'image/webp' });
        expect(await storage.brand.get('nothing.png')).toBeNull();
        expect(storage.brand.publicUrl('owner/logo.png')).toBeNull();
        expect(storage.files.publicUrl('abc')).toBeNull();
    });

    it('never leaves its directory, whatever the key', async () => {
        for (const key of ['../escape.txt', 'a/../../escape.txt', '/etc/passwd', 'a//b', '', '.', 'a\\b', 'a\0b']) {
            await expect(storage.files.uploadUrl(key, { contentType: 'text/plain', size: 1 })).rejects.toBeInstanceOf(StorageError);
            await expect(storage.files.head(key)).rejects.toBeInstanceOf(StorageError);
            await expect(storage.files.put(key, new Uint8Array([1]), { contentType: 'text/plain' })).rejects.toBeInstanceOf(StorageError);
        }
        // A signed grant for such a key is refused too: it cannot be forged, but a bug must not become a hole
        const forged = signGrant(SECRET, { o: 'get', s: 'files', k: '../escape.txt', e: Math.floor(Date.now() / 1000) + 60 });
        expect((await get(forged)).status).toBe(404);
    });

    it('checks that it can write and read its directory', async () => {
        expect(await storage.check()).toBe(true);
        // A directory whose parent is a plain file can never exist, so the check fails at once
        const blocker = path.join(dir, 'blocker');
        await writeFile(blocker, 'x');
        const unwritable = createLocalStorage({ ...config, dir: path.join(blocker, 'nope') });
        expect(await unwritable.check()).toBe(false);
    });
});
