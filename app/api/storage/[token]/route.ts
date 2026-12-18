import { NextRequest, NextResponse } from 'next/server';
import { getLocalStorage } from '@/lib/storage';
import { logError } from '@/lib/utils/logger';

// Files are streamed from and to disk, which needs Node
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ROUTE = '/api/storage/[token]';

type Context = { params: Promise<{ token: string }> };

/**
 * The signed upload and download URLs of STORAGE_DRIVER=local (lib/storage/local.ts). The token in the URL
 * is the whole authorization: it names one object and one operation, and expires. With any other driver
 * there is nothing here.
 */
async function handle(request: NextRequest, { params }: Context, action: 'receive' | 'send') {
    try {
        const local = getLocalStorage();
        if (!local) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
        const { token } = await params;
        return await local[action](token, request);
    } catch (err) {
        logError(ROUTE, undefined, action, err);
        return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
    }
}

export const PUT = (request: NextRequest, context: Context) => handle(request, context, 'receive');
export const GET = (request: NextRequest, context: Context) => handle(request, context, 'send');
export const HEAD = (request: NextRequest, context: Context) => handle(request, context, 'send');
