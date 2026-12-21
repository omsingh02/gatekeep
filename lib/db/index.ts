import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './types';

// Keep the value shapes the app already relies on (lib/types.ts): bigint as a number,
// timestamps as ISO 8601 strings. A Date would drop Postgres's microseconds.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) =>
    value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));

// Kept on globalThis so dev reloads reuse the pool
const cache = globalThis as unknown as { gatekeepDb?: Kysely<Database> };

/** The database behind DATABASE_URL. Connects on first use, so builds need no database. */
export function db(): Kysely<Database> {
    if (!cache.gatekeepDb) {
        const connectionString = process.env.DATABASE_URL;
        if (!connectionString) throw new Error('DATABASE_URL is not set');
        const pool = new pg.Pool({ connectionString, max: 5 });
        // Without a listener, a dropped idle connection crashes the process
        pool.on('error', (error) => console.error('Idle database connection failed:', error.message));
        cache.gatekeepDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
    }
    return cache.gatekeepDb;
}

/** Closes the pool, so a script or a test run can exit. The next db() call opens a new one. */
export async function closeDb(): Promise<void> {
    const instance = cache.gatekeepDb;
    cache.gatekeepDb = undefined;
    await instance?.destroy();
}
