// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSqlWhereClause } from '../../../utils/sqlHelpers';
import { createDefaultFilters } from '../../../utils/filterState';
import { createImagePrompts } from '../../../test/imagePrompts';
import type { Collection, FilterState } from '../../../types';
import { countImages, searchImages } from '../searchRepo';

const mocks = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('../../../bindings', () => ({ commands: {} }));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => path, invoke: vi.fn() }));
vi.mock('../connection', () => ({ getDb: async () => ({ select: mocks.select }) }));
vi.mock('../readonlySelect', () => ({ selectReadonly: mocks.select }));

const PROMPTS: Record<string, string | null> = {
    fox: 'a red fox, (masterpiece:1.2)',
    upper: 'A RED FOX in snow',
    owl: 'snowy owl_v2, 50% grey',
    owlOther: 'snowy owlXv2, 50 grey',
    umlaut: 'Ein GROSSER Hügel, 猫',
    quote: `an artist's "golden hour"`,
    empty: '',
    none: null,
};

// What each search found before the prompts had their own table (#437).
const SEARCHES: Array<[search: string, found: string[]]> = [
    ['fox', ['fox', 'upper']],
    ['ox', ['fox', 'upper']],
    ['a', ['fox', 'quote', 'upper']],
    ['fox snow', ['upper']],
    ['fox OR owl', ['fox', 'owl', 'owlOther', 'upper']],
    ['fox OR owl -red', ['owl', 'owlOther']],
    ['fox steps:>20 snow', ['upper']],
    ['-fox', ['empty', 'owl', 'owlOther', 'quote', 'umlaut']],
    ['-fox -owl', ['empty', 'quote', 'umlaut']],
    ['owl_v2', ['owl', 'owlOther']],
    ['50%', ['owl', 'owlOther']],
    ['50%g', ['owl', 'owlOther']],
    ['hügel', ['umlaut']],
    ['HÜGEL', []],
    ['猫', ['umlaut']],
    ['"golden hour"', ['quote']],
    ["artist's", ['quote']],
    ['""', ['empty', 'fox', 'owl', 'owlOther', 'quote', 'umlaut', 'upper']],
    ['nothing-like-this', []],
];

// The tests read only which images come back, so the gallery's long column list is cut to the ID.
const shortenColumns = (sql: string) => sql.replace(/SELECT\s+images\.id[\s\S]*?\sFROM/, 'SELECT images.id FROM');

describe('prompt search over SQLite', () => {
    let sqlite: DatabaseSync;

    beforeEach(() => {
        vi.spyOn(console, 'info').mockImplementation(() => {});
        sqlite = new DatabaseSync(':memory:');
        sqlite.exec(`
            CREATE TABLE images (
                id TEXT PRIMARY KEY, path TEXT, width INTEGER, height INTEGER, file_size INTEGER, timestamp INTEGER,
                display_timestamp INTEGER, positive_prompt TEXT, negative_prompt TEXT, steps INTEGER,
                is_pinned INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0, invoke_scope_hidden INTEGER DEFAULT 0,
                is_intermediate_gen INTEGER DEFAULT 0, is_grid_gen INTEGER DEFAULT 0, is_invoke_asset_gen INTEGER DEFAULT 0
            );
            CREATE INDEX idx_images_display_timestamp ON images(display_timestamp DESC, id);
            CREATE INDEX idx_images_name_sort_v1
                ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), path ASC, id ASC);
            CREATE INDEX idx_images_size_sort_v1
                ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), file_size DESC, id DESC);
            CREATE VIEW scoped_images AS SELECT * FROM images;
            CREATE VIEW scoped_collections AS SELECT 'board' AS id;
            CREATE TABLE collection_images (collection_id TEXT, image_id TEXT);
            CREATE TABLE image_loras (image_id TEXT, lora_name TEXT);
        `);
        createImagePrompts(sqlite);
        const insert = sqlite.prepare(
            `INSERT INTO images (id, path, file_size, display_timestamp, positive_prompt, steps, is_pinned)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        Object.entries(PROMPTS).forEach(([id, prompt], index) => {
            // Two images share each size and each date, so the order must also follow the ID.
            insert.run(id, `C:/${id}.png`, index % 4, index >> 1, prompt, id === 'fox' ? 20 : 30, id === 'owl' ? 1 : 0);
            sqlite.prepare("INSERT INTO collection_images VALUES ('board', ?)").run(id);
            sqlite.prepare("INSERT INTO image_loras VALUES (?, 'detail')").run(id);
        });
        sqlite.exec(`
            INSERT INTO images (id, path, file_size, display_timestamp, positive_prompt, is_intermediate_gen)
                VALUES ('step', 'C:/step.png', 1, 1, 'an early step', 1);
        `);
        mocks.select.mockImplementation(async (sql: string, params: SQLInputValue[] = []) =>
            sqlite.prepare(shortenColumns(sql)).all(...params)
        );
    });
    afterEach(() => {
        sqlite.close();
        vi.restoreAllMocks();
    });

    const where = (overrides: Partial<FilterState>, collections: Collection[] = []) =>
        buildSqlWhereClause(createDefaultFilters(overrides), false, 'blur', [], collections);
    const ids = async (...args: Parameters<typeof searchImages>) => (await searchImages(...args)).map(({ id }) => id);
    const planOf = (sql: string) =>
        sqlite
            .prepare(`EXPLAIN QUERY PLAN ${shortenColumns(sql)}`)
            .all()
            .map(({ detail }) => String(detail));
    const lastPlan = () => planOf(String(mocks.select.mock.calls.at(-1)?.[0]));

    it.each(SEARCHES)('finds the same images as before for %s', async (searchQuery, found) => {
        const { where: sql, params } = where({ searchQuery });

        expect((await ids(sql, params, 100, 'display_timestamp')).sort()).toEqual(found);
        expect((await ids(sql, params, 100, 'display_timestamp', 'DESC', true)).sort()).toEqual(found);
        expect(await countImages(sql, params)).toBe(found.length);
    });

    // A collection or a LoRA can hold a few images of a large library, so a search inside it must not
    // read every prompt of the library first.
    it.each([
        ['a collection', { collectionId: 'board' }],
        ['a LoRA', { loras: ['detail'] }],
        ['a collection and a LoRA', { collectionId: 'board', loras: ['detail'] }],
    ])('searches only the prompts inside %s', async (_name, scope) => {
        const { where: sql, params, collectionId, loraName } = where({ searchQuery: 'fox OR owl -red', ...scope });

        expect((await ids(sql, params, 100, 'display_timestamp', 'DESC', true, collectionId, loraName)).sort()).toEqual([
            'owl',
            'owlOther',
        ]);
        expect(lastPlan()).not.toContain('SCAN image_prompts');
        expect(await countImages(sql, params, collectionId, loraName)).toBe(2);
        expect(lastPlan()).not.toContain('SCAN image_prompts');
    });

    it('combines the search of a smart collection with the search in the header', async () => {
        const smart = { id: 'smart', name: 'smart', filters: createDefaultFilters({ searchQuery: 'red' }) } as Collection;
        const { where: sql, params } = where({ collectionId: 'smart', searchQuery: 'steps:>20 snow' }, [smart]);

        expect(await ids(sql, params, 100, 'display_timestamp', 'DESC', true)).toEqual(['upper']);
        expect(await ids(sql, params, 100, 'display_timestamp')).toEqual(['upper']);
    });

    // The readers join only the LoRA picked in the panel, so the collection must bring its own condition.
    it.each([
        ['alone', {}, ['fox', 'owl']],
        ['with a word', { searchQuery: 'fox' }, ['fox']],
        ['with a LoRA picked in the panel', { loras: ['wash'] }, ['owl']],
    ] as Array<[string, Partial<FilterState>, string[]]>)('keeps a smart collection to its one LoRA %s', async (_name, filters, found) => {
        sqlite.exec("INSERT INTO image_loras VALUES ('fox', 'ink'), ('owl', 'ink'), ('owl', 'wash'), ('upper', 'wash')");
        const smart = { id: 'smart', name: 'smart', filters: createDefaultFilters({ loras: ['ink'] }) } as Collection;
        const { where: sql, params, collectionId, loraName } = where({ collectionId: 'smart', ...filters }, [smart]);

        expect((await ids(sql, params, 100, 'display_timestamp', 'DESC', false, collectionId, loraName)).sort()).toEqual(found);
        expect(await countImages(sql, params, collectionId, loraName)).toBe(found.length);
    });

    it('reads the prompts once, however many words the search has', async () => {
        const { where: sql, params } = where({ searchQuery: 'fox OR owl -red snow' });
        await countImages(sql, params);

        expect(lastPlan().filter((step) => step === 'SCAN image_prompts')).toHaveLength(1);
    });

    // A filter that leaves less than a page of matches would make the walk along the sort index pass over every
    // image of the library, so SQLite must stay free to start from the filter's own index.
    it.each([
        ['pinned images', { searchQuery: 'a', pinnedOnly: true }, []],
        ['a field in the search', { searchQuery: 'a steps:20' }, ['fox']],
        ['a filter inside a smart collection', { searchQuery: 'a', collectionId: 'smart' }, ['fox']],
    ] as Array<[string, Partial<FilterState>, string[]]>)('does not walk the library for a word with %s', async (_name, filters, found) => {
        sqlite.exec(`
            CREATE INDEX idx_test_steps ON images(steps, display_timestamp DESC, id);
            CREATE INDEX idx_test_pinned ON images(is_pinned, display_timestamp DESC, id);
        `);
        const smart = { id: 'smart', name: 'smart', filters: createDefaultFilters({ searchQuery: 'steps:20' }) } as Collection;
        const { where: sql, params } = where(filters, [smart]);

        expect(await ids(sql, params, 1000, 'display_timestamp')).toEqual(found);
        expect(lastPlan()[0]).toMatch(/^SEARCH images USING INDEX idx_test_/);
        expect(lastPlan()).toContainEqual(expect.stringMatching(/^SEARCH image_prompts .*image_id=\?/));
    });

    it('walks the sort index for a smart collection that only searches words', async () => {
        const smart = { id: 'smart', name: 'smart', filters: createDefaultFilters({ searchQuery: 'fox OR owl -red' }) } as Collection;
        const { where: sql, params } = where({ collectionId: 'smart', searchQuery: 'snowy' }, [smart]);

        expect((await ids(sql, params, 1000, 'display_timestamp')).sort()).toEqual(['owl', 'owlOther']);
        expect(lastPlan()[0]).toContain('USING COVERING INDEX idx_images_display_timestamp');
    });

    // A common word fills the page within the first rows of the sort index. Starting from the list of all
    // its matches, or reading an image row before its prompt matches, takes far longer in a large library.
    describe.each([
        ['display_timestamp', 'idx_images_display_timestamp'],
        ['path', 'idx_images_name_sort_v1'],
        ['file_size', 'idx_images_size_sort_v1'],
    ] as const)('a gallery page sorted by %s', (sortField, index) => {
        it.each(['ASC', 'DESC'] as const)('walks the sort index and reads images only for matching prompts (%s)', async (order) => {
            const { where: sql, params } = where({ searchQuery: 'a' });
            await ids(sql, params, 1000, sortField, order);

            const steps = lastPlan();
            expect(steps[0]).toContain(`USING COVERING INDEX ${index}`);
            expect(steps[1]).toBe('SEARCH image_prompts USING PRIMARY KEY (image_id=?)');
            expect(steps).not.toContain('USE TEMP B-TREE FOR ORDER BY');
        });

        it.each(['ASC', 'DESC'] as const)('gives every match once and in order over its pages (%s)', async (order) => {
            for (const showIntermediates of [false, true]) {
                const { where: sql, params } = where({ searchQuery: '-nothing', showIntermediates });
                const expected = sqlite
                    .prepare(
                        `SELECT id, ${sortField} AS val FROM images
                         WHERE positive_prompt IS NOT NULL ${showIntermediates ? '' : 'AND is_intermediate_gen = 0'}
                         ORDER BY ${sortField} ${order}, id ${order}`
                    )
                    .all() as Array<{ id: string; val: number | string }>;

                const read: string[] = [];
                for (let page = 0; page <= expected.length / 2; page++) {
                    const cursor = expected[read.length - 1];
                    read.push(...(await ids(sql, params, 2, sortField, order, false, undefined, undefined, cursor)));
                }

                expect(read).toEqual(expected.map(({ id }) => id));
            }
        });
    });
});
