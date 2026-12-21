import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';

/** A user row, for the tables that belong to an owner. */
export async function createUser(): Promise<string> {
    const row = await db()
        .insertInto('users')
        .values({ email: `${randomUUID()}@example.test`, password_hash: 'not-a-real-hash' })
        .returning('id')
        .executeTakeFirstOrThrow();
    return row.id;
}

/** Empties every owner table: deleting the users cascades to what they own. */
export async function deleteAllUsers(): Promise<void> {
    await db().deleteFrom('users').execute();
}
