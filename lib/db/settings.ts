import type { Selectable, Updateable } from 'kysely';
import { db } from './index';
import type { Database } from './types';

export type OwnerSettingsRow = Selectable<Database['owner_settings']>;

/** What the owner can change. The owner and the timestamps are not theirs to set. */
export type OwnerSettingsChanges = Omit<Updateable<Database['owner_settings']>, 'owner_id' | 'created_at' | 'updated_at'>;

/** The part of the settings the public pages show: the homepage and the logo. */
export type InstanceBranding = Pick<OwnerSettingsRow, 'homepage' | 'display_name' | 'organization' | 'logo_path'>;

/** One owner's saved settings, or null when they haven't saved any. */
export async function findOwnerSettings(ownerId: string): Promise<OwnerSettingsRow | null> {
    const row = await db().selectFrom('owner_settings').selectAll().where('owner_id', '=', ownerId).executeTakeFirst();
    return row ?? null;
}

/**
 * The branding of the oldest settings row: Gatekeep has one owner, and `/` and the logo show theirs
 * before anyone signs in. Never selects anything private.
 */
export async function findInstanceBranding(): Promise<InstanceBranding | null> {
    const row = await db()
        .selectFrom('owner_settings')
        .select(['homepage', 'display_name', 'organization', 'logo_path'])
        .orderBy('created_at', 'asc')
        .orderBy('owner_id', 'asc')
        .limit(1)
        .executeTakeFirst();
    return row ?? null;
}

/**
 * Saves the given settings for an owner and leaves the rest as it was. The first save creates the row with
 * the column defaults. Saving nothing creates that row if it is missing and changes nothing else.
 */
export async function saveOwnerSettings(ownerId: string, changes: OwnerSettingsChanges): Promise<void> {
    const present = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as OwnerSettingsChanges;
    const insert = db().insertInto('owner_settings').values({ owner_id: ownerId, ...present });
    await (Object.keys(present).length > 0
        ? insert.onConflict((conflict) => conflict.column('owner_id').doUpdateSet(present))
        : insert.onConflict((conflict) => conflict.column('owner_id').doNothing())
    ).execute();
}
