#!/usr/bin/env node
// Applies db/migrations/*.sql to DATABASE_URL, one transaction per file.
// Usage: npm run db:migrate            (reads .env.local / .env)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

export async function migrate(client, dir, log = console.log) {
    const files = readdirSync(dir).filter((file) => file.endsWith('.sql')).sort();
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
        await client.query(readFileSync(join(dir, file), 'utf8'));
        await client.query('INSERT INTO public.gatekeep_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        log(`Applied ${file}`);
        return true;
    } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`${file}: ${error.message}`, { cause: error });
    }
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
