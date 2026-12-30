// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSqlWhereClause } from '../../../utils/sqlHelpers';
import { createDefaultFilters } from '../../../utils/filterState';
import { createImagePrompts } from '../../../test/imagePrompts';
import type { AppSettings, Collection, FilterState } from '../../../types';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));

vi.mock('../../../bindings', () => ({
    commands: {
        getStartupLaunch: vi.fn().mockResolvedValue({ launchId: 'a0', processElapsedMs: 0 }),
        recordStartupDiagnostic: vi.fn().mockResolvedValue(undefined),
    },
}));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => `asset://${path}`, invoke: vi.fn() }));
vi.mock('../../runtime', () => ({ isTauriRuntime: () => true, isBrowserMockMode: () => false }));
vi.mock('../connection', () => ({
    getDb: mocks.getDb,
    dbMutex: { dispatch: async (fn: () => Promise<unknown>) => fn() },
}));
vi.mock('../readonlySelect', async () => {
    const { getDb } = await import('../connection');
    return {
        selectReadonly: async (sql: string, params: unknown[] = []) => (await getDb()).select(sql, params),
    };
});

type Privacy = { privacyEnabled: boolean; maskingMode: AppSettings['maskingMode'] };
const SHOW_ALL: Privacy = { privacyEnabled: false, maskingMode: 'blur' };
const HIDE: Privacy = { privacyEnabled: true, maskingMode: 'hide' };

const CASTLE = createDefaultFilters({ searchQuery: 'castle' });
const collection = (id: string, filters?: FilterState, manualExclusions?: string[]): Collection => ({
    id,
    name: id,
    createdAt: 1,
    source: 'ambit',
    imageIds: [],
    filters,
    manualExclusions,
});

/**
 * The editor warns with this number before it switches a collection between normal and smart. A number that is
 * too low, or 0, lets images disappear from a collection without a question.
 */
describe('countImagesLeavingCollection', () => {
    let sqlite: DatabaseSync;

    beforeEach(() => {
        sqlite = new DatabaseSync(':memory:');
        sqlite.exec(`
            CREATE TABLE images (
                id TEXT PRIMARY KEY, positive_prompt TEXT, is_deleted INTEGER DEFAULT 0, privacy_hidden INTEGER DEFAULT 0,
                invoke_scope_hidden INTEGER DEFAULT 0, is_intermediate_gen INTEGER DEFAULT 0, is_grid_gen INTEGER DEFAULT 0,
                is_invoke_asset_gen INTEGER DEFAULT 0
            );
            CREATE VIEW scoped_images AS SELECT * FROM images;
            CREATE TABLE collection_images (collection_id TEXT NOT NULL, image_id TEXT NOT NULL,
                PRIMARY KEY (collection_id, image_id));
            CREATE TABLE image_loras (image_id TEXT, lora_name TEXT);
            INSERT INTO images (id, positive_prompt) VALUES
                ('castle-in', 'a castle'), ('castle-out-1', 'castle at night'), ('castle-out-2', 'old castle'), ('boat-in', 'a boat');
            INSERT INTO images (id, positive_prompt, privacy_hidden) VALUES ('hidden-in', 'a boat', 1);
            INSERT INTO images (id, positive_prompt, is_grid_gen) VALUES ('grid-in', 'a boat', 1);
            INSERT INTO images (id, positive_prompt, is_deleted) VALUES ('deleted-in', 'a boat', 1);
            INSERT INTO images (id, positive_prompt) VALUES ('no-prompt-in', NULL);
            INSERT INTO collection_images VALUES
                ('mine', 'castle-in'), ('mine', 'boat-in'), ('mine', 'hidden-in'), ('mine', 'grid-in'),
                ('mine', 'deleted-in'), ('mine', 'no-prompt-in'), ('only-castles', 'castle-in');
        `);
        createImagePrompts(sqlite);
        mocks.getDb.mockResolvedValue({
            select: async (sql: string, params: SQLInputValue[] = []) => sqlite.prepare(sql).all(...params),
        });
    });
    afterEach(() => sqlite.close());

    it('counts the hand-added images that new rules would not show', async () => {
        const { countImagesLeavingCollection } = await import('../collectionRepo');

        // boat-in, hidden-in, grid-in and no-prompt-in; a deleted image was not shown before either.
        await expect(countImagesLeavingCollection(collection('mine'), CASTLE, SHOW_ALL)).resolves.toBe(4);
        await expect(countImagesLeavingCollection(collection('only-castles'), CASTLE, SHOW_ALL)).resolves.toBe(0);
    });

    it('counts the images that only the rules bring in when the rules go', async () => {
        const { countImagesLeavingCollection } = await import('../collectionRepo');

        await expect(countImagesLeavingCollection(collection('mine', CASTLE), undefined, SHOW_ALL)).resolves.toBe(2);
        await expect(countImagesLeavingCollection(collection('never-filled', CASTLE), undefined, SHOW_ALL)).resolves.toBe(3);
    });

    it('does not count images the user already took out of the smart collection', async () => {
        const { countImagesLeavingCollection } = await import('../collectionRepo');

        await expect(countImagesLeavingCollection(collection('mine', CASTLE, ['castle-out-1']), undefined, SHOW_ALL)).resolves.toBe(1);
    });

    it('does not reveal hidden images in the number when privacy hides them', async () => {
        const { countImagesLeavingCollection } = await import('../collectionRepo');

        await expect(countImagesLeavingCollection(collection('mine'), CASTLE, HIDE)).resolves.toBe(3);
    });

    it('agrees with the gallery that a smart collection does not show a hand-added image outside its rules', () => {
        const smart = collection('mine', CASTLE);
        const { where, params } = buildSqlWhereClause(createDefaultFilters({ collectionId: 'mine' }), false, 'blur', [], [smart]);
        const shown = sqlite.prepare(`SELECT id FROM scoped_images ${where} ORDER BY id`).all(...(params as SQLInputValue[]));

        expect(shown.map((row) => row.id)).toEqual(['castle-in', 'castle-out-1', 'castle-out-2']);
    });
});
