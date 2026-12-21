import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachmentDisposition } from '@/lib/storage/disposition';
import { createS3Storage, readS3Config, type S3Config } from '@/lib/storage/s3';

const PATH_STYLE: S3Config = {
    endpoint: 'http://127.0.0.1:54321/storage/v1/s3',
    region: 'local',
    bucket: 'files',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    forcePathStyle: true,
};
const VIRTUAL_HOSTED: S3Config = {
    endpoint: 'https://s3.eu-west-1.amazonaws.com',
    region: 'eu-west-1',
    bucket: 'my-gatekeep',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    forcePathStyle: false,
};

const params = (url: string) => new URL(url).searchParams;

describe('readS3Config', () => {
    const complete = { S3_ENDPOINT: 'https://s3.eu-west-1.amazonaws.com/', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' };

    it('names every missing setting at once', () => {
        expect(() => readS3Config({ S3_BUCKET: 'b' })).toThrow('STORAGE_DRIVER=s3 needs S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY.');
    });

    it('treats blank settings as missing', () => {
        expect(() => readS3Config({ ...complete, S3_BUCKET: '   ' })).toThrow(/S3_BUCKET/);
    });

    it('rejects an endpoint that is not an http(s) URL', () => {
        expect(() => readS3Config({ ...complete, S3_ENDPOINT: 's3.amazonaws.com' })).toThrow(/full URL/);
        expect(() => readS3Config({ ...complete, S3_ENDPOINT: 'ftp://example.com' })).toThrow(/https:\/\/ or http:\/\//);
    });

    it('defaults the region and addressing, and drops a trailing slash', () => {
        expect(readS3Config(complete)).toEqual({
            endpoint: 'https://s3.eu-west-1.amazonaws.com',
            region: 'us-east-1',
            bucket: 'b',
            accessKeyId: 'id',
            secretAccessKey: 'secret',
            forcePathStyle: false,
        });
    });

    it('keeps a path on the endpoint (Supabase puts its S3 API under /storage/v1/s3)', () => {
        const config = readS3Config({ ...complete, S3_ENDPOINT: 'http://127.0.0.1:54321/storage/v1/s3/', S3_REGION: 'local', S3_FORCE_PATH_STYLE: 'TRUE' });
        expect(config).toMatchObject({ endpoint: 'http://127.0.0.1:54321/storage/v1/s3', region: 'local', forcePathStyle: true });
    });
});

describe('signed URLs', () => {
    it('addresses the object path-style under the endpoint path', async () => {
        const url = await createS3Storage(PATH_STYLE).files.previewUrl('1700000000000-abc.png', 60);
        expect(url.startsWith('http://127.0.0.1:54321/storage/v1/s3/files/1700000000000-abc.png?')).toBe(true);
    });

    it('addresses the object on the bucket subdomain when virtual-hosted', async () => {
        const url = await createS3Storage(VIRTUAL_HOSTED).files.previewUrl('abc.png', 60);
        expect(url.startsWith('https://my-gatekeep.s3.eu-west-1.amazonaws.com/abc.png?')).toBe(true);
    });

    it('signs for the given lifetime, with the signature in the query', async () => {
        const query = params(await createS3Storage(VIRTUAL_HOSTED).files.previewUrl('abc.png', 900));
        expect(query.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
        expect(query.get('X-Amz-Expires')).toBe('900');
        expect(query.get('X-Amz-Credential')).toMatch(/^AKIDEXAMPLE\/\d{8}\/eu-west-1\/s3\/aws4_request$/);
        expect(query.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
        expect(query.get('X-Amz-SignedHeaders')).toBe('host');
    });

    it('signs an upload to a given content type, which the browser must then send', async () => {
        const query = params(await createS3Storage(PATH_STYLE).files.uploadUrl('abc.png', { contentType: 'image/png', size: 10 }));
        expect(query.get('X-Amz-SignedHeaders')?.split(';')).toEqual(['content-type', 'host']);
        expect(query.get('X-Amz-Expires')).toBe('900');
    });

    it('asks the service to answer a download with the file name, and signs that', async () => {
        const query = params(await createS3Storage(PATH_STYLE).files.downloadUrl('abc.png', { filename: 'Zoë "final".png', seconds: 60 }));
        expect(query.get('response-content-disposition')).toBe(attachmentDisposition('Zoë "final".png'));
        expect(query.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('puts the logo under brand/ in the same bucket', async () => {
        const storage = createS3Storage(PATH_STYLE);
        const url = await storage.brand.previewUrl('owner/logo-1.png', 60);
        expect(url.startsWith('http://127.0.0.1:54321/storage/v1/s3/files/brand/owner/logo-1.png?')).toBe(true);
        expect(storage.brand.publicUrl('owner/logo-1.png')).toBeNull();
        expect(storage.files.publicUrl('abc')).toBeNull();
    });
});

describe('requests to the service', () => {
    const fetchMock = vi.fn<(request: Request) => Promise<Response>>();

    beforeEach(() => {
        fetchMock.mockReset();
        vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => vi.unstubAllGlobals());

    const respond = (status: number, init: ResponseInit & { body?: BodyInit | null } = {}) =>
        fetchMock.mockResolvedValue(new Response(init.body ?? null, { status, ...init }));
    const sent = () => fetchMock.mock.calls[0][0];

    it('reads size and type with a signed HEAD', async () => {
        respond(200, { headers: { 'content-length': '42', 'content-type': 'image/png' } });
        expect(await createS3Storage(PATH_STYLE).files.head('abc.png')).toEqual({ size: 42, contentType: 'image/png' });
        expect(sent().method).toBe('HEAD');
        expect(sent().url).toBe('http://127.0.0.1:54321/storage/v1/s3/files/abc.png');
        expect(sent().headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
    });

    it('answers null for a key that is not there, and throws for any other failure', async () => {
        const { files } = createS3Storage(PATH_STYLE);
        respond(404);
        expect(await files.head('gone')).toBeNull();
        respond(403);
        await expect(files.head('abc')).rejects.toThrow(/HTTP 403/);
    });

    it('turns a network failure into a StorageError', async () => {
        fetchMock.mockRejectedValue(new TypeError('fetch failed'));
        await expect(createS3Storage(PATH_STYLE).files.head('abc')).rejects.toMatchObject({ name: 'StorageError' });
    });

    it('reads the logo back with its type', async () => {
        respond(200, { body: new Uint8Array([1, 2, 3]), headers: { 'content-type': 'image/webp' } });
        const logo = await createS3Storage(PATH_STYLE).brand.get('owner/logo-1.webp');
        expect(Array.from(logo!.bytes)).toEqual([1, 2, 3]);
        expect(logo!.contentType).toBe('image/webp');
        expect(sent().url).toBe('http://127.0.0.1:54321/storage/v1/s3/files/brand/owner/logo-1.webp');
    });

    it('answers null when there is no logo', async () => {
        respond(404);
        expect(await createS3Storage(PATH_STYLE).brand.get('owner/none.png')).toBeNull();
    });

    it('stores the logo with its type and cache lifetime', async () => {
        respond(200);
        await createS3Storage(VIRTUAL_HOSTED).brand.put('o/logo-1.png', new Uint8Array([9]), { contentType: 'image/png', cacheSeconds: 31536000 });
        expect(sent().method).toBe('PUT');
        expect(sent().url).toBe('https://my-gatekeep.s3.eu-west-1.amazonaws.com/brand/o/logo-1.png');
        expect(sent().headers.get('content-type')).toBe('image/png');
        expect(sent().headers.get('cache-control')).toBe('public, max-age=31536000');
        await expect((async () => { respond(500); await createS3Storage(VIRTUAL_HOSTED).brand.put('k', new Uint8Array([1]), { contentType: 'image/png' }); })()).rejects.toThrow(/HTTP 500/);
    });

    it('removes each key with its own DELETE, and a key that is already gone is fine', async () => {
        respond(404);
        await createS3Storage(PATH_STYLE).files.remove(['a', 'b']);
        expect(fetchMock.mock.calls.map(([request]) => `${request.method} ${new URL(request.url).pathname}`).sort()).toEqual([
            'DELETE /storage/v1/s3/files/a',
            'DELETE /storage/v1/s3/files/b',
        ]);
        respond(403);
        await expect(createS3Storage(PATH_STYLE).files.remove(['a'])).rejects.toThrow(/HTTP 403/);
    });

    it('is ready when the bucket answers a signed HEAD, and not otherwise', async () => {
        const storage = createS3Storage(VIRTUAL_HOSTED);
        respond(200);
        expect(await storage.check()).toBe(true);
        expect(sent().method).toBe('HEAD');
        expect(sent().url).toBe('https://my-gatekeep.s3.eu-west-1.amazonaws.com/');
        respond(403);
        expect(await storage.check()).toBe(false);
        fetchMock.mockRejectedValue(new TypeError('fetch failed'));
        expect(await storage.check()).toBe(false);
    });
});

describe('attachmentDisposition', () => {
    it('is plain for a plain name', () => {
        expect(attachmentDisposition('report.pdf')).toBe(`attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`);
    });

    it('keeps accents in filename* and falls back to _ for old clients', () => {
        expect(attachmentDisposition('Zoë Ünal.pdf')).toBe(`attachment; filename="Zo_ _nal.pdf"; filename*=UTF-8''Zo%C3%AB%20%C3%9Cnal.pdf`);
    });

    it('cannot be broken out of with quotes, backslashes, newlines or a percent sign', () => {
        const value = attachmentDisposition('a"b\\c\r\nd%e\'f.txt');
        expect(value).toBe(`attachment; filename="a_b_c__d_e'f.txt"; filename*=UTF-8''a%22b%5Cc%0D%0Ad%25e%27f.txt`);
    });
});
