// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    getIntermediateImages,
    getUnoptimizedImageEntries,
    getUnoptimizedImages,
    getUnoptimizedImagesCount,
    getUntaggedImages,
} from '../maintenanceRepo';
import { getImageFieldsLight } from '../repoUtils';
import { buildSqlWhereClause } from '../../../utils/sqlHelpers';
import { toStandaloneWhere } from '../../../utils/libraryFilterSql';
import { createDefaultFilters } from '../../../utils/filterState';
import type { FilterState } from '../../../types';
import { createImagePrompts } from '../../../test/imagePrompts';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../connection', () => ({ getDb: mocks.getDb, dbMutex: {} }));
vi.mock('../../runtime', () => ({ isBrowserMockMode: () => false, isTauriRuntime: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));

// The filtered lists feed Select all, Remove from Library and Delete, so an image outside the gallery's
// filter must never be in them.
describe('Maintenance filtered scope over SQLite', () => {
    let db: DatabaseSync;

    beforeEach(() => {
        db = new DatabaseSync(':memory:');
        const columns = new Set([
            ...getImageFieldsLight('')
                .split(',')
                .map((column) => column.trim()),
            'invoke_scope_hidden',
            'privacy_hidden',
            'positive_prompt',
            'steps',
            'is_intermediate_gen',
            'is_grid_gen',
            'is_invoke_asset_gen',
        ]);
        db.exec(`
            CREATE TABLE images (${[...columns].join(',')});
            CREATE VIEW scoped_images AS SELECT * FROM images;
            -- Stands in for the view of the same name, which the Rust migration tests cover.
            CREATE VIEW thumbnail_repair_required AS SELECT * FROM images;
            CREATE TABLE image_loras (image_id TEXT, lora_name TEXT, PRIMARY KEY (image_id, lora_name));
            CREATE TABLE collection_images (collection_id TEXT, image_id TEXT, PRIMARY KEY (collection_id, image_id));
            CREATE VIEW scoped_collections AS SELECT 'picked' AS id;
        `);
        const insert = db.prepare(
            `INSERT INTO images (id, path, timestamp, media_type, source_kind, steps, is_intermediate_gen,
                                 invoke_scope_hidden, privacy_hidden, is_deleted, is_missing)
             VALUES (?, ?, ?, 'image', 'generated', ?, ?, 0, 0, 0, 0)`
        );
        const addLora = db.prepare('INSERT INTO image_loras VALUES (?, ?)');
        const addToCollection = db.prepare('INSERT INTO collection_images VALUES (?, ?)');
        for (const [prefix, isIntermediate] of [
            ['', 0],
            ['step-', 1],
        ] as const) {
            ['both', 'lora', 'collection', 'neither'].forEach((name, index) => {
                insert.run(`${prefix}${name}`, `C:/library/${prefix}${name}.png`, 10 - index, 20, isIntermediate);
            });
            insert.run(`${prefix}few-steps`, `C:/library/${prefix}few-steps.png`, 1, 5, isIntermediate);
            // One image can name the same LoRA with two weights; it must still be listed once.
            addLora.run(`${prefix}both`, 'Ink Style (0.8)');
            addLora.run(`${prefix}both`, 'ink style:0.5');
            addLora.run(`${prefix}lora`, 'Ink Style');
            addLora.run(`${prefix}few-steps`, 'Ink Style');
            addLora.run(`${prefix}neither`, 'Ink Style Two');
            addToCollection.run('picked', `${prefix}both`);
            addToCollection.run('picked', `${prefix}collection`);
            addToCollection.run('picked', `${prefix}few-steps`);
            addToCollection.run('other-owner', `${prefix}neither`);
        }
        mocks.getDb.mockResolvedValue({
            select: async (sql: string, params: SQLInputValue[] = []) => db.prepare(sql).all(...params),
        });
    });
    afterEach(() => db?.close());

    const scopeOf = (filters: Partial<FilterState>) =>
        toStandaloneWhere(buildSqlWhereClause(createDefaultFilters(filters), true, 'hide', [], []));

    const cases: [string, Partial<FilterState>, string[]][] = [
        ['one LoRA', { loras: ['Ink Style'] }, ['both', 'lora']],
        ['a manual collection', { collectionId: 'picked' }, ['both', 'collection']],
        ['a manual collection and one LoRA', { collectionId: 'picked', loras: ['Ink Style'] }, ['both']],
        ['a collection outside the current owner scope', { collectionId: 'other-owner' }, []],
    ];

    // minSteps binds a parameter of its own, so a wrong parameter order also fails.
    it.each(cases)('lists only the images of %s', async (_name, filters, expected) => {
        const { where, params } = scopeOf({ ...filters, minSteps: 10 });
        expect((await getUntaggedImages(where, params)).map(({ id }) => id)).toEqual(expected);
        expect((await getUnoptimizedImages(where, params)).map(({ id }) => id)).toEqual(expected);
        expect(await getUnoptimizedImagesCount(where, params)).toBe(expected.length);

        const intermediates = scopeOf({ ...filters, minSteps: 10, showIntermediates: true });
        expect((await getIntermediateImages(intermediates.where, intermediates.params)).map(({ id }) => id)).toEqual(
            expected.map((id) => `step-${id}`)
        );
    });

    // A LoRA or a collection changes how the word search itself is written.
    it.each([
        ['one LoRA', { loras: ['Ink Style'] }, ['lora']],
        ['a manual collection', { collectionId: 'picked' }, ['collection']],
    ])('combines a word search with %s', async (_name, filters, expected) => {
        db.exec(`UPDATE images SET positive_prompt = CASE WHEN id = 'both' THEN 'a dog' ELSE 'a cat' END`);
        createImagePrompts(db);
        const { where, params } = scopeOf({ ...filters, searchQuery: 'cat', minSteps: 10 });
        expect((await getUnoptimizedImages(where, params)).map(({ id }) => id)).toEqual(expected);
        expect((await getUnoptimizedImageEntries(null, 10, where, params)).map(({ id }) => id)).toEqual(expected);
    });

    it('regenerates only the filtered images, page after page', async () => {
        const { where, params } = scopeOf({ loras: ['Ink Style'], minSteps: 10 });
        const [first, ...rest] = await getUnoptimizedImageEntries(null, 1, where, params);
        expect(rest).toEqual([]);
        expect(first.id).toBe('both');
        expect((await getUnoptimizedImageEntries(first, 10, where, params)).map(({ id }) => id)).toEqual(['lora']);
    });

    it('keeps the global scope on the whole library', async () => {
        const all = ['both', 'lora', 'collection', 'neither', 'few-steps'];
        expect((await getUntaggedImages()).map(({ id }) => id)).toEqual(all);
        expect((await getUnoptimizedImages()).map(({ id }) => id)).toEqual(all);
        expect(await getUnoptimizedImagesCount()).toBe(all.length);
        expect((await getIntermediateImages()).map(({ id }) => id)).toEqual(all.map((id) => `step-${id}`));
    });
});
