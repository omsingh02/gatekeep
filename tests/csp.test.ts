import { afterEach, describe, expect, it, vi } from 'vitest';

/** The Content-Security-Policy that next.config.ts produces for a given NEXT_PUBLIC_SUPABASE_URL */
async function policyFor(supabaseUrl: string | undefined): Promise<Record<string, string[]>> {
    vi.resetModules();
    if (supabaseUrl === undefined) vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    else vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', supabaseUrl);
    const config = (await import('@/next.config')).default;
    const rules = await config.headers!();
    const csp = rules[0].headers.find((h) => h.key === 'Content-Security-Policy')!.value;
    return Object.fromEntries(csp.split('; ').map((d) => { const [name, ...values] = d.split(' '); return [name, values]; }));
}

afterEach(() => vi.unstubAllEnvs());

describe('Content-Security-Policy and the Supabase URL', () => {
    it('allows the hosted project it was built for, and no other Supabase project', async () => {
        const csp = await policyFor('https://abcdefgh.supabase.co');
        expect(csp['connect-src']).toEqual(["'self'", 'https://abcdefgh.supabase.co', 'wss://abcdefgh.supabase.co']);
        expect(csp['media-src']).toContain('https://abcdefgh.supabase.co');
        expect(csp['frame-src']).toContain('https://abcdefgh.supabase.co');
        for (const directive of ['connect-src', 'media-src', 'frame-src']) expect(csp[directive]).not.toContain('https://*.supabase.co');
    });

    it('allows a self-hosted Supabase on its own domain, including a port', async () => {
        const csp = await policyFor('https://supabase.example.org:8443/');
        expect(csp['connect-src']).toEqual(["'self'", 'https://supabase.example.org:8443', 'wss://supabase.example.org:8443']);
        expect(csp['frame-src']).toContain('https://supabase.example.org:8443');
    });

    it('allows a local Supabase over http', async () => {
        const csp = await policyFor('http://127.0.0.1:54321');
        expect(csp['connect-src']).toEqual(["'self'", 'http://127.0.0.1:54321', 'ws://127.0.0.1:54321']);
    });

    it('falls back to supabase.co when the URL is missing or not a URL', async () => {
        for (const value of [undefined, 'your_supabase_project_url']) {
            const csp = await policyFor(value);
            expect(csp['connect-src']).toEqual(["'self'", 'https://*.supabase.co', 'wss://*.supabase.co']);
        }
    });

    it('keeps the rest of the policy', async () => {
        const csp = await policyFor('https://abcdefgh.supabase.co');
        expect(csp['default-src']).toEqual(["'self'"]);
        expect(csp['frame-ancestors']).toEqual(["'none'"]);
        expect(csp['frame-src']).toContain('https://view.officeapps.live.com');
    });
});
