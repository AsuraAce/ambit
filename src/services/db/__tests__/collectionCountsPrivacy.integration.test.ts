// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSqlWhereClause } from '../../../utils/sqlHelpers';
import { createDefaultFilters } from '../../../utils/filterState';
import { createImagePrompts } from '../../../test/imagePrompts';
import { GeneratorTool, type AppSettings, type Collection } from '../../../types';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), execute: vi.fn() }));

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
        selectReadonly: vi.fn(async (sql: string, params?: unknown[]) => {
            const db = await getDb();
            return params === undefined ? db.select(sql) : db.select(sql, params);
        }),
    };
});

type Privacy = { privacyEnabled: boolean; maskingMode: AppSettings['maskingMode'] };
const HIDE: Privacy = { privacyEnabled: true, maskingMode: 'hide' };
const BLUR: Privacy = { privacyEnabled: true, maskingMode: 'blur' };
const OFF: Privacy = { privacyEnabled: false, maskingMode: 'hide' };

// The smart collection matches every ComfyUI image: three visible, two privacy-hidden.
const SMART_FILTERS = createDefaultFilters({ tools: [GeneratorTool.COMFYUI] });
const smartCollection: Collection = {
    id: 'smart',
    name: 'ComfyUI',
    createdAt: 1,
    updatedAt: 1,
    source: 'ambit',
    imageIds: [],
    filters: SMART_FILTERS,
};
const ordinaryCollection = (id: string): Collection => ({ id, name: id, createdAt: 1, source: 'ambit', imageIds: [] });

/**
 * Issue #573. In privacy hide mode, a count that includes hidden images both disagrees with the grid ("0 / 16")
 * and reveals that hidden images exist. Each count must equal the number of rows the gallery shows.
 */
describe('collection counts under privacy hide mode', () => {
    let sqlite: DatabaseSync;

    beforeEach(() => {
        vi.resetModules();
        mocks.execute.mockReset();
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
            INSERT INTO images (id, path, tool, timestamp, privacy_hidden) VALUES
                ('v1', 'C:/lib/v1.png', 'ComfyUI', 1, 0),
                ('v2', 'C:/lib/v2.png', 'ComfyUI', 2, 0),
                ('v3', 'C:/lib/v3.png', 'ComfyUI', 3, 0),
                ('h1', 'C:/lib/h1.png', 'ComfyUI', 4, 1),
                ('h2', 'C:/lib/h2.png', 'ComfyUI', 5, 1);
            INSERT INTO collections (id, name, created_at, updated_at, filter_state, dynamic_count) VALUES
                ('mixed', 'Mixed', 1, 1, NULL, NULL),
                ('all-hidden', 'All hidden', 1, 1, NULL, NULL),
                -- The cached count is the unfiltered one, as the cache holds it today. An owner-scope swap
                -- restores this same column from invoke_scope_collection_cache.
                ('smart', 'ComfyUI', 1, 1, '${JSON.stringify(SMART_FILTERS)}', 5);
            INSERT INTO collection_images VALUES
                ('mixed', 'v1'), ('mixed', 'v2'), ('mixed', 'h1'),
                ('all-hidden', 'h1'), ('all-hidden', 'h2');
        `);
        createImagePrompts(sqlite);
        mocks.getDb.mockResolvedValue({
            select: async (sql: string, params: SQLInputValue[] = []) => sqlite.prepare(sql).all(...params),
            execute: mocks.execute,
        });
    });
    afterEach(() => sqlite.close());

    /** The number of rows the gallery shows for a collection, read the way the gallery reads it. */
    const visibleRows = async (collection: Collection, privacy: Privacy): Promise<number> => {
        const { countImages } = await import('../searchRepo');
        const filters = createDefaultFilters({ collectionId: collection.id });
        const { where, params, collectionId } = buildSqlWhereClause(filters, privacy.privacyEnabled, privacy.maskingMode, [], [collection]);
        return countImages(where, params, collectionId);
    };

    it('counts only visible members of ordinary collections in hide mode, including a fully hidden one as 0', async () => {
        const { getOrdinaryCollectionCounts } = await import('../collectionRepo');
        const counts = await getOrdinaryCollectionCounts(HIDE);

        expect(counts.get('mixed') ?? 0).toBe(await visibleRows(ordinaryCollection('mixed'), HIDE));
        expect(counts.get('mixed') ?? 0).toBe(2);
        expect(counts.get('all-hidden') ?? 0).toBe(await visibleRows(ordinaryCollection('all-hidden'), HIDE));
        expect(counts.get('all-hidden') ?? 0).toBe(0);
    });

    it.each([
        ['blur mode', BLUR],
        ['privacy off', OFF],
    ])('keeps hidden members in ordinary counts in %s, as the gallery shows them', async (_label, privacy) => {
        const { getOrdinaryCollectionCounts } = await import('../collectionRepo');
        const counts = await getOrdinaryCollectionCounts(privacy);

        expect(counts.get('mixed')).toBe(await visibleRows(ordinaryCollection('mixed'), privacy));
        expect(counts.get('mixed')).toBe(3);
        expect(counts.get('all-hidden')).toBe(2);
    });

    it('counts only visible matches of a smart collection in hide mode', async () => {
        const { getSmartCollectionSummaries } = await import('../collectionRepo');
        const summaries = await getSmartCollectionSummaries([smartCollection], { includeThumbnails: false, privacy: HIDE });

        expect(summaries.smart.count).toBe(await visibleRows(smartCollection, HIDE));
        expect(summaries.smart.count).toBe(3);
    });

    it.each([
        ['blur mode', BLUR],
        ['privacy off', OFF],
    ])('keeps hidden matches in smart counts in %s', async (_label, privacy) => {
        const { getSmartCollectionSummaries } = await import('../collectionRepo');
        const summaries = await getSmartCollectionSummaries([smartCollection], { includeThumbnails: false, privacy });

        expect(summaries.smart.count).toBe(await visibleRows(smartCollection, privacy));
        expect(summaries.smart.count).toBe(5);
    });

    it('never hands out the cached smart count in hide mode, and uses hide-mode ordinary counts', async () => {
        const { getAllCollectionsWithStats } = await import('../collectionRepo');
        const rows = await getAllCollectionsWithStats({ includeThumbnails: false, privacy: HIDE });
        const byId = new Map(rows.map((row) => [row.id, row]));

        expect(byId.get('smart')?.count).toBeUndefined();
        expect(byId.get('mixed')?.count).toBe(2);
        expect(byId.get('all-hidden')?.count).toBe(0);
    });

    it('shows the cached unfiltered smart count again outside hide mode', async () => {
        const { getAllCollectionsWithStats } = await import('../collectionRepo');
        const rows = await getAllCollectionsWithStats({ includeThumbnails: false, privacy: BLUR });
        const byId = new Map(rows.map((row) => [row.id, row]));

        expect(byId.get('smart')?.count).toBe(5);
        expect(byId.get('mixed')?.count).toBe(3);
    });
});
