import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '@/lib/db';
import { findInstanceBranding, findOwnerSettings, saveOwnerSettings } from '@/lib/db/settings';
import { createUser, deleteAllUsers } from './helpers';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(deleteAllUsers);
afterAll(closeDb);

describe('findOwnerSettings', () => {
    it('is null for an owner who has saved nothing', async () => {
        const owner = await createUser();
        expect(await findOwnerSettings(owner)).toBeNull();
        expect(await findOwnerSettings(randomUUID())).toBeNull();
    });

    it('returns only the row of the owner asked for', async () => {
        const [a, b] = [await createUser(), await createUser()];
        await saveOwnerSettings(a, { display_name: 'Ada' });
        await saveOwnerSettings(b, { display_name: 'Bo' });
        expect((await findOwnerSettings(a))?.display_name).toBe('Ada');
        expect((await findOwnerSettings(b))?.display_name).toBe('Bo');
    });
});

describe('saveOwnerSettings', () => {
    it('creates the row with the column defaults on the first save', async () => {
        const owner = await createUser();
        await saveOwnerSettings(owner, { display_name: 'Ada' });
        expect(await findOwnerSettings(owner)).toMatchObject({
            owner_id: owner,
            display_name: 'Ada',
            organization: null,
            logo_path: null,
            recipient_message: null,
            default_method: 'email_code',
            default_ends_in_days: null,
            default_download_limit: null,
            notify_opened: true,
            notify_downloaded: false,
            notify_denied: true,
            notify_uploaded: true,
            homepage: 'branded',
        });
    });

    it('changes only the columns it is given', async () => {
        const owner = await createUser();
        await saveOwnerSettings(owner, { display_name: 'Ada', organization: 'Analytical Engines', notify_downloaded: true });
        await saveOwnerSettings(owner, { organization: null, default_ends_in_days: 14 });
        expect(await findOwnerSettings(owner)).toMatchObject({
            display_name: 'Ada',
            organization: null,
            default_ends_in_days: 14,
            notify_downloaded: true,
        });
    });

    it('treats an undefined value as not given', async () => {
        const owner = await createUser();
        await saveOwnerSettings(owner, { display_name: 'Ada' });
        await saveOwnerSettings(owner, { display_name: undefined, homepage: 'landing' });
        expect(await findOwnerSettings(owner)).toMatchObject({ display_name: 'Ada', homepage: 'landing' });
    });

    it('with nothing to save creates the defaults and leaves an existing row alone', async () => {
        const fresh = await createUser();
        await saveOwnerSettings(fresh, {});
        expect(await findOwnerSettings(fresh)).toMatchObject({ display_name: null, homepage: 'branded' });

        const existing = await createUser();
        await saveOwnerSettings(existing, { display_name: 'Ada' });
        const before = await findOwnerSettings(existing);
        await wait(10);
        await saveOwnerSettings(existing, {});
        expect(await findOwnerSettings(existing)).toEqual(before);
    });

    it('moves updated_at forward on a change and keeps created_at', async () => {
        const owner = await createUser();
        await saveOwnerSettings(owner, { display_name: 'Ada' });
        const first = await findOwnerSettings(owner);
        await wait(10);
        await saveOwnerSettings(owner, { display_name: 'Ada L.' });
        const second = await findOwnerSettings(owner);
        expect(second?.created_at).toBe(first?.created_at);
        expect(Date.parse(second!.updated_at)).toBeGreaterThan(Date.parse(first!.updated_at));
    });

    it('returns timestamps as ISO 8601 strings with an offset, the shape the app already reads', async () => {
        const owner = await createUser();
        await saveOwnerSettings(owner, { display_name: 'Ada' });
        const row = await findOwnerSettings(owner);
        expect(row?.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?[+-]\d\d:\d\d$/);
        expect(Number.isNaN(Date.parse(row!.created_at))).toBe(false);
    });

    it('rejects values the table forbids, and keeps what was there', async () => {
        const owner = await createUser();
        await saveOwnerSettings(owner, { display_name: 'Ada' });
        await expect(saveOwnerSettings(owner, { display_name: 'x'.repeat(81) })).rejects.toThrow(/owner_settings_display_name_check/);
        await expect(saveOwnerSettings(owner, { recipient_message: 'x'.repeat(501) })).rejects.toThrow(/owner_settings_recipient_message_check/);
        await expect(saveOwnerSettings(owner, { default_download_limit: 0 })).rejects.toThrow(/owner_settings_default_download_limit_check/);
        // @ts-expect-error not a method the app offers: the check constraint is the last line of defence
        await expect(saveOwnerSettings(owner, { default_method: 'carrier-pigeon' })).rejects.toThrow(/owner_settings_default_method_check/);
        expect((await findOwnerSettings(owner))?.display_name).toBe('Ada');
    });

    it('refuses an owner that is not a user', async () => {
        await expect(saveOwnerSettings(randomUUID(), { display_name: 'Ghost' })).rejects.toThrow(/owner_settings_owner_id_fkey/);
    });

    it('keeps text as text, including quotes and statement-like input', async () => {
        const owner = await createUser();
        const hostile = `Robert'); DROP TABLE owner_settings;--`;
        await saveOwnerSettings(owner, { display_name: hostile });
        expect((await findOwnerSettings(owner))?.display_name).toBe(hostile);
        expect((await db().selectFrom('owner_settings').select('owner_id').execute()).length).toBe(1);
    });

    it('is the same row when two saves race', async () => {
        const owner = await createUser();
        await Promise.all([
            saveOwnerSettings(owner, { display_name: 'One' }),
            saveOwnerSettings(owner, { organization: 'Two' }),
            saveOwnerSettings(owner, { homepage: 'landing' }),
        ]);
        expect(await findOwnerSettings(owner)).toMatchObject({ display_name: 'One', organization: 'Two', homepage: 'landing' });
        expect((await db().selectFrom('owner_settings').select('owner_id').execute()).length).toBe(1);
    });
});

describe('findInstanceBranding', () => {
    it('is null while nobody has saved settings', async () => {
        expect(await findInstanceBranding()).toBeNull();
    });

    it('is the oldest row, and only the public columns', async () => {
        const first = await createUser();
        await saveOwnerSettings(first, { display_name: 'Ada', organization: 'Analytical Engines', logo_path: 'a/logo-1.png', recipient_message: 'private note' });
        await wait(10);
        const second = await createUser();
        await saveOwnerSettings(second, { display_name: 'Bo', homepage: 'landing' });

        const branding = await findInstanceBranding();
        expect(branding).toEqual({ homepage: 'branded', display_name: 'Ada', organization: 'Analytical Engines', logo_path: 'a/logo-1.png' });
    });
});
