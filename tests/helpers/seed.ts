import { NextRequest } from 'next/server';
import * as fake from './fakeDb';
import type { Row } from './fakeDb';
import { generateAccessToken, hashToken } from '@/lib/utils/tokens';

export const CODE = 'ABC123';
export const OWNER = '00000000-0000-4000-8000-000000000001';
export const DID = '00000000-0000-4000-8000-0000000000d1';
export const FID = '00000000-0000-4000-8000-0000000000f1';

export const recipientBase = {
    removed_at: null, ends_at: null, download_limit: null, download_count: 0, open_count: 0, last_opened_at: null,
    session_token_hash: null, session_expires_at: null, password_hash: null, ending_notice_sent_at: null,
};

/** An empty database with one delivery (CODE) holding one file. */
export function seedDelivery(mime = 'application/zip') {
    fake.reset();
    fake.table('deliveries').push({ id: DID, owner_id: OWNER, short_code: CODE, kind: 'send', title: 'T', message: null, deleted_at: null });
    fake.table('files').push({ id: FID, filename: 'owner/secret.zip', original_filename: 'secret.zip', mime_type: mime, file_size: 10, deleted_at: null });
    fake.table('delivery_files').push({ delivery_id: DID, file_id: FID, position: 0 });
}

/** A named person who is already signed in (their cookie token is returned). */
export async function seedSignedInPerson(over: Row = {}) {
    const token = generateAccessToken();
    const row = {
        id: crypto.randomUUID(), delivery_id: DID, kind: 'person', identifier: 'maya@acme.co', identifier_type: 'email', method: 'email_code',
        ...recipientBase, session_token_hash: await hashToken(token), session_expires_at: new Date(Date.now() + 3600e3).toISOString(), ...over,
    };
    fake.table('delivery_recipients').push(row);
    return { row, token };
}

export const routeContext = <T extends Record<string, string> = Record<never, never>>(extra?: T) => ({
    params: Promise.resolve({ code: CODE, ...(extra ?? ({} as T)) }),
});

export function postRequest(path: string, body: unknown, o: { ip?: string; token?: string; xff?: string } = {}) {
    return new NextRequest('http://localhost' + path, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-forwarded-for': o.xff ?? o.ip ?? '1.1.1.1',
            ...(o.token ? { cookie: `gk_${CODE}=${o.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

export function getRequest(path: string, token?: string) {
    return new NextRequest('http://localhost' + path, { headers: token ? { cookie: `gk_${CODE}=${token}` } : {} });
}

type WithCookies = { cookies: { get(name: string): { value: string } | undefined } };
export const cookieOf = (res: Response): string | undefined => (res as unknown as WithCookies).cookies.get(`gk_${CODE}`)?.value;
