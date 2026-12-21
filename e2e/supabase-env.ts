import { execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/** What `supabase status -o env` reports for the running local stack. */
function supabaseStatus(): Record<string, string> {
    // CI installs the `supabase` binary; locally `npx supabase` works without a global install
    for (const cli of ['supabase', 'npx supabase']) {
        try {
            const out = execSync(`${cli} status -o env`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
            return Object.fromEntries([...out.matchAll(/^([A-Z0-9_]+)="?([^"\n]*)"?$/gm)].map((m) => [m[1], m[2]]));
        } catch {
            // try the next way of running the CLI
        }
    }
    return {};
}

/**
 * URL and keys of the local Supabase stack (`npx supabase start`). These are the
 * well-known local development keys, not secrets. Values already in the
 * environment win, so CI or a custom stack can override them.
 */
export function localSupabaseEnv() {
    let status: Record<string, string> = {};
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.DATABASE_URL) {
        status = supabaseStatus();
        if (!status.API_URL) {
            throw new Error('Local Supabase is not running. Start it with `npx supabase start` (see CONTRIBUTING.md).');
        }
    }
    const env = {
        NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL || status.API_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || status.ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || status.SERVICE_ROLE_KEY,
        // The app reads and writes its data through this connection (lib/db), the stack's own Postgres
        DATABASE_URL: process.env.DATABASE_URL || status.DB_URL,
    };
    if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(env.NEXT_PUBLIC_SUPABASE_URL ?? '')) {
        // The global setup wipes and reseeds the demo admin — never point it at a real project
        throw new Error(`Refusing to run e2e tests against a non-local Supabase: ${env.NEXT_PUBLIC_SUPABASE_URL}`);
    }
    if (!/^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1)(:\d+)?\//.test(env.DATABASE_URL ?? '')) {
        // Same reason: the tests wipe and reseed the data
        throw new Error('Refusing to run e2e tests against a database that is not on this machine. Set DATABASE_URL to the local Supabase database or leave it unset.');
    }
    return env as Record<keyof typeof env, string>;
}

/**
 * With STORAGE_DRIVER=s3, the app and the seed script keep files in an S3 bucket. Settings already in the
 * environment win; otherwise it is the local Supabase stack's own S3 endpoint and its `files` bucket.
 * With STORAGE_DRIVER=local they are files in a directory on this machine.
 */
export function localStorageEnv(): Record<string, string> {
    if (process.env.STORAGE_DRIVER?.trim() === 'local') {
        // A fixed directory, because the app and the seed script are separate processes that share it
        return {
            STORAGE_DRIVER: 'local',
            GATEKEEP_DATA_DIR: process.env.GATEKEEP_DATA_DIR || path.join(os.tmpdir(), 'gatekeep-e2e-data'),
            GATEKEEP_SECRET: process.env.GATEKEEP_SECRET || 'e2e-only-secret-e2e-only-secret-e2e-only-secret',
        };
    }
    if (process.env.STORAGE_DRIVER?.trim() !== 's3') return {};
    const status: Record<string, string> = process.env.S3_ENDPOINT ? {} : supabaseStatus();
    const env: Record<string, string | undefined> = {
        STORAGE_DRIVER: 's3',
        S3_ENDPOINT: process.env.S3_ENDPOINT || status.STORAGE_S3_URL,
        S3_REGION: process.env.S3_REGION || status.S3_PROTOCOL_REGION,
        S3_BUCKET: process.env.S3_BUCKET || 'files',
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID || status.S3_PROTOCOL_ACCESS_KEY_ID,
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY || status.S3_PROTOCOL_ACCESS_KEY_SECRET,
        S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE || 'true',
    };
    const missing = Object.entries(env).filter(([, value]) => !value).map(([name]) => name);
    if (missing.length > 0) {
        throw new Error(`STORAGE_DRIVER=s3 needs ${missing.join(', ')}: set them, or run a local Supabase whose \`supabase status\` lists its S3 endpoint.`);
    }
    return env as Record<string, string>;
}
