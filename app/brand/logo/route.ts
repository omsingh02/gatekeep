import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getStorage } from '@/lib/storage';

// Reads the database on every request
export const dynamic = 'force-dynamic';

/**
 * GET /brand/logo → the owner's logo, for drivers whose storage has no public URL (see logoUrl() in
 * lib/deliveries/settings.ts). Public like the logo itself: recipients see it before they sign in, and
 * emails link to it. It is the same logo `/` shows, the first owner's.
 *
 * Links carry `?v=` with the stored file's name, which changes with every new logo, so browsers can keep
 * a versioned link for a year. Without `v` the logo is cached for five minutes.
 */
export async function GET(request: NextRequest) {
    try {
        const { data } = await createAdminClient()
            .from('owner_settings')
            .select('logo_path')
            .order('created_at', { ascending: true })
            .limit(1)
            .maybeSingle();
        if (!data?.logo_path) return new NextResponse(null, { status: 404 });

        const logo = await getStorage().brand.get(data.logo_path);
        if (!logo) return new NextResponse(null, { status: 404 });

        const versioned = request.nextUrl.searchParams.has('v');
        return new NextResponse(logo.bytes as BodyInit, {
            headers: {
                'Content-Type': logo.contentType,
                'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
            },
        });
    } catch {
        return new NextResponse(null, { status: 502 });
    }
}
