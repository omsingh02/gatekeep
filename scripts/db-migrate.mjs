#!/usr/bin/env node
// Applies db/migrations/*.sql to DATABASE_URL, one transaction per file.
// A Gatekeep 2.1.1 (Supabase) database gets the upgrade script in place of the baseline.
// Usage: npm run db:migrate            (reads .env.local / .env)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

const BASELINE = '0001_baseline.sql';
const UPGRADE = '0001_from_supabase_2x.sql';
const SCHEMA_2_1_1 = '20261214000100';

export async function migrate(client, dir, log = console.log) {
    const files = readdirSync(dir).filter((file) => file.endsWith('.sql') && file !== UPGRADE).sort();
    let applied = 0;
    for (const file of files) {
        if (await applyFile(client, dir, file, log)) applied += 1;
    }
    return applied;
}

async function applyFile(client, dir, file, log) {
    await client.query('BEGIN');
    try {
        // A transaction-level lock also holds behind a transaction pooler; a session lock does not
        await client.query("SELECT pg_advisory_xact_lock(hashtext('gatekeep_migrations'))");
        await client.query(`CREATE TABLE IF NOT EXISTS public.gatekeep_migrations (
            name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
        const done = await client.query('SELECT 1 FROM public.gatekeep_migrations WHERE name = $1', [file]);
        if (done.rowCount) {
            await client.query('COMMIT');
            return false;
        }
        const source = file === BASELINE && (await is2x(client)) ? UPGRADE : file;
        // 2.x decided who the owner was by OWNER_EMAILS as well as by app_metadata
        if (source === UPGRADE) {
            await client.query("SELECT set_config('gatekeep.owner_emails', $1, true)", [process.env.OWNER_EMAILS || '']);
        }
        await client.query(readFileSync(join(dir, source), 'utf8'));
        // The upgrade also counts as the baseline
        await client.query('INSERT INTO public.gatekeep_migrations (name) SELECT unnest($1::text[])', [
            [...new Set([file, source])],
        ]);
        await client.query('COMMIT');
        log(`Applied ${source}`);
        return true;
    } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`${file}: ${error.message}`, { cause: error });
    }
}

async function is2x(client) {
    const { rows: [found] } = await client.query(`SELECT
        to_regclass('public.files') IS NOT NULL AS has_files,
        to_regnamespace('auth') IS NOT NULL AS has_auth,
        to_regprocedure('public.gatekeep_schema_version()') IS NOT NULL AS versioned`);
    if (!found.has_files) return false;
    if (found.has_auth && found.versioned) {
        const { rows: [{ version }] } = await client.query('SELECT public.gatekeep_schema_version() AS version');
        if (version >= SCHEMA_2_1_1) return true;
    }
    throw new Error('public.files exists but this is not a 2.1.1 schema. Upgrade to 2.1.1 first, then run this again.');
}

async function main() {
    for (const file of ['.env.local', '.env']) {
        if (!existsSync(file)) continue;
        for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
            const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
            if (match && !(match[1] in process.env)) process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
        }
    }
    if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL (in .env.local or the environment) first.');

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    // The upgrade reports what it could not carry over with RAISE NOTICE (code 00000); skip Postgres's own
    // notices such as "relation already exists, skipping"
    client.on('notice', (notice) => {
        if (notice.code === '00000') console.log(notice.message);
    });
    await client.connect();
    try {
        const applied = await migrate(client, fileURLToPath(new URL('../db/migrations', import.meta.url)));
        if (!applied) console.log('Database is up to date.');
    } finally {
        await client.end();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
