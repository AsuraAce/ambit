// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultFilters } from '../../../utils/filterState';
import { createImagePrompts } from '../../../test/imagePrompts';
import { GeneratorTool, type Collection } from '../../../types';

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

const RULES = createDefaultFilters({ tools: [GeneratorTool.COMFYUI] });

/**
 * A smart collection's cover comes from the images its rules match. Without rules the collection shows only the
 * images added by hand, so a kept cover would show an image that is not in the collection.
 */
describe('collection cover when the rules change', () => {
    let sqlite: DatabaseSync;

    beforeEach(() => {
        sqlite = new DatabaseSync(':memory:');
        sqlite.exec(`
            CREATE TABLE images (
                id TEXT PRIMARY KEY, path TEXT, positive_prompt TEXT DEFAULT '', negative_prompt TEXT, metadata_json TEXT,
                tool TEXT, resolved_model_name TEXT, timestamp INTEGER DEFAULT 0, is_pinned INTEGER DEFAULT 0,
                is_favorite INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0, privacy_hidden INTEGER DEFAULT 0,
                invoke_scope_hidden INTEGER DEFAULT 0, is_intermediate_gen INTEGER DEFAULT 0, is_grid_gen INTEGER DEFAULT 0,
                is_invoke_asset_gen INTEGER DEFAULT 0, media_type TEXT DEFAULT 'image', source_kind TEXT DEFAULT 'generated',
                thumbnail_path TEXT, invoke_source_id TEXT, invoke_owner_id TEXT
            );
            CREATE VIEW scoped_images AS SELECT * FROM images;
            CREATE VIEW scoped_count_images AS SELECT * FROM images;
            CREATE TABLE collections (
                id TEXT PRIMARY KEY, name TEXT, color TEXT, is_archived INTEGER DEFAULT 0, is_pinned INTEGER DEFAULT 0,
                created_at INTEGER, updated_at INTEGER, filter_state TEXT, manual_exclusions TEXT, custom_thumbnail TEXT,
                source TEXT DEFAULT 'ambit', invoke_owner_id TEXT, invoke_source_id TEXT, invoke_source_name TEXT,
                invoke_name_overridden INTEGER, invoke_source_present INTEGER, invoke_suppressed INTEGER,
                dynamic_thumbnail_path TEXT, dynamic_safe_thumbnail_path TEXT, dynamic_thumbnail_is_sensitive INTEGER,
                dynamic_thumbnail_cached_at INTEGER, dynamic_count INTEGER
            );
            CREATE VIEW scoped_collections AS SELECT * FROM collections;
            CREATE TABLE collection_images (collection_id TEXT NOT NULL, image_id TEXT NOT NULL,
                PRIMARY KEY (collection_id, image_id));
            CREATE TABLE image_loras (image_id TEXT, lora_name TEXT);
            INSERT INTO images (id, path, tool, timestamp, thumbnail_path) VALUES
                ('matched', 'C:/lib/matched.png', 'ComfyUI', 2, 'matched.webp'),
                ('by-hand', 'C:/lib/by-hand.png', 'InvokeAI', 1, 'by-hand.webp');
            INSERT INTO collections (id, name, created_at, updated_at, filter_state) VALUES
                ('with-images', 'With images', 1, 1, '${JSON.stringify(RULES)}'),
                ('empty', 'Empty', 1, 1, '${JSON.stringify(RULES)}');
            INSERT INTO collection_images VALUES ('with-images', 'by-hand');
        `);
        createImagePrompts(sqlite);
        mocks.getDb.mockResolvedValue({
            select: async (sql: string, params: SQLInputValue[] = []) => sqlite.prepare(sql).all(...params),
            execute: async (sql: string, params: SQLInputValue[] = []) => ({
                rowsAffected: Number(sqlite.prepare(sql).run(...params).changes),
            }),
        });
    });
    afterEach(() => sqlite.close());

    const readCollection = async (id: string): Promise<Collection> => {
        const { getAllCollectionsWithStats } = await import('../collectionRepo');
        const collection = (await getAllCollectionsWithStats()).find((item) => item.id === id);
        if (!collection) throw new Error(`Collection ${id} not found`);
        return collection;
    };

    /** The collection as the sidebar holds it once its smart count and cover have been read. */
    const openSmartCollection = async (id: string): Promise<Collection> => {
        const { getSmartCollectionSummaries } = await import('../collectionRepo');
        await getSmartCollectionSummaries([await readCollection(id)]);
        const collection = await readCollection(id);
        expect(collection.thumbnail).toBe('asset://matched.webp');
        return collection;
    };

    it('takes the cover from the images added by hand once the rules are removed', async () => {
        const { upsertCollection } = await import('../collectionRepo');
        const smart = await openSmartCollection('with-images');

        await upsertCollection({ ...smart, filters: undefined });

        await expect(readCollection('with-images')).resolves.toMatchObject({ count: 1, thumbnail: 'asset://by-hand.webp' });
    });

    it('shows no cover when no images were added by hand', async () => {
        const { upsertCollection } = await import('../collectionRepo');
        const smart = await openSmartCollection('empty');

        await upsertCollection({ ...smart, filters: undefined });

        const collection = await readCollection('empty');
        expect(collection.count).toBe(0);
        expect(collection.thumbnail).toBeUndefined();
        expect(collection.safeThumbnail).toBeUndefined();
    });

    it('ignores a cover that a running smart count finds after the rules are removed', async () => {
        const { getSmartCollectionSummaries, upsertCollection } = await import('../collectionRepo');
        const smart = await openSmartCollection('empty');

        await upsertCollection({ ...smart, filters: undefined });
        await getSmartCollectionSummaries([smart]);

        expect((await readCollection('empty')).thumbnail).toBeUndefined();
    });

    it('keeps a cover the user chose', async () => {
        const { upsertCollection } = await import('../collectionRepo');
        const smart = await openSmartCollection('empty');

        await upsertCollection({ ...smart, customThumbnail: 'matched', filters: undefined });

        await expect(readCollection('empty')).resolves.toMatchObject({
            customThumbnail: 'matched',
            thumbnail: 'asset://matched.webp',
        });
    });

    it('keeps the last cover while changed rules are counted, so the sidebar does not flash a placeholder', async () => {
        const { upsertCollection } = await import('../collectionRepo');
        const smart = await openSmartCollection('with-images');

        await upsertCollection({ ...smart, filters: createDefaultFilters({ tools: [GeneratorTool.INVOKEAI] }) });

        expect((await readCollection('with-images')).thumbnail).toBe('asset://matched.webp');
    });
});
