import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../scripts/db-migrate.mjs';

declare module 'vitest' {
    export interface ProvidedContext {
        databaseUrl: string;
    }
}

/**
 * Makes one scratch database on the server in GATEKEEP_TEST_DATABASE_URL, applies db/migrations to it with the
 * real migration runner, and drops it when the run ends. The tests get its URL and never touch another database.
 */
export default async function setup(project: TestProject) {
    const server = process.env.GATEKEEP_TEST_DATABASE_URL;
    if (!server) {
        throw new Error(
            'Set GATEKEEP_TEST_DATABASE_URL to a Postgres server where the tests may create and drop a database, ' +
                'for example postgres://postgres:postgres@127.0.0.1:5432/postgres.',
        );
    }
    const name = `gk_test_${randomBytes(4).toString('hex')}`;
    const admin = new pg.Client({ connectionString: server });
    await admin.connect();
    try {
        await admin.query(`CREATE DATABASE ${name}`);
        const url = new URL(server);
        url.pathname = `/${name}`;

        const client = new pg.Client({ connectionString: url.toString() });
        await client.connect();
        try {
            await migrate(client, fileURLToPath(new URL('../../db/migrations', import.meta.url)), () => undefined);
        } finally {
            await client.end();
        }
        project.provide('databaseUrl', url.toString());
    } catch (error) {
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
        await admin.end();
        throw error;
    }
    return async () => {
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        await admin.end();
    };
}
