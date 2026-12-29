// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSqlWhereClause } from '../../../utils/sqlHelpers';
import { createDefaultFilters } from '../../../utils/filterState';
import { createImagePrompts } from '../../../test/imagePrompts';
import type { Collection } from '../../../types';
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
            CREATE INDEX idx_images_display_timestamp ON images(display_timestamp DESC, id DESC);
            CREATE VIEW scoped_images AS SELECT * FROM images;
            CREATE VIEW scoped_collections AS SELECT 'board' AS id;
            CREATE TABLE collection_images (collection_id TEXT, image_id TEXT);
            CREATE TABLE image_loras (image_id TEXT, lora_name TEXT);
        `);
        createImagePrompts(sqlite);
        const insert = sqlite.prepare(
            'INSERT INTO images (id, path, display_timestamp, positive_prompt, steps, is_pinned) VALUES (?, ?, ?, ?, ?, ?)'
        );
        Object.entries(PROMPTS).forEach(([id, prompt], index) => {
            insert.run(id, `C:/${id}.png`, index, prompt, id === 'fox' ? 20 : 30, id === 'owl' ? 1 : 0);
            sqlite.prepare("INSERT INTO collection_images VALUES ('board', ?)").run(id);
            sqlite.prepare("INSERT INTO image_loras VALUES (?, 'detail')").run(id);
        });
        // The tests read only which images come back, so the gallery's long column list is cut to the ID.
        mocks.select.mockImplementation(async (sql: string, params: SQLInputValue[] = []) =>
            sqlite.prepare(sql.replace(/SELECT\s+images\.id[\s\S]*?\sFROM/, 'SELECT images.id FROM')).all(...params)
        );
    });
    afterEach(() => {
        sqlite.close();
        vi.restoreAllMocks();
    });

    const whereFor = (searchQuery: string) => buildSqlWhereClause(createDefaultFilters({ searchQuery }), false, 'blur', []);
    const ids = async (...args: Parameters<typeof searchImages>) => (await searchImages(...args)).map(({ id }) => id);

    it.each(SEARCHES)('finds the same images as before for %s', async (search, found) => {
        const { where, params } = whereFor(search);

        expect((await ids(where, params, 100, 'display_timestamp')).sort()).toEqual(found);
        expect(await countImages(where, params)).toBe(found.length);
    });

    it.each([
        ['a collection', 'board', undefined],
        ['a LoRA', undefined, 'detail'],
        ['a collection and a LoRA', 'board', 'detail'],
    ])('searches inside %s', async (_name, collectionId, loraName) => {
        const { where, params } = whereFor('fox OR owl -red');

        expect((await ids(where, params, 100, 'display_timestamp', 'DESC', true, collectionId, loraName)).sort()).toEqual([
            'owl',
            'owlOther',
        ]);
        expect(await countImages(where, params, collectionId, loraName)).toBe(2);
    });

    it('combines the search of a smart collection with the search in the header', async () => {
        const smart = { id: 'smart', name: 'smart', filters: createDefaultFilters({ searchQuery: 'red' }) } as Collection;
        const filters = createDefaultFilters({ collectionId: 'smart', searchQuery: 'steps:>20 snow' });
        const { where, params } = buildSqlWhereClause(filters, false, 'blur', [], [smart]);

        expect(await ids(where, params, 100, 'display_timestamp', 'DESC', true)).toEqual(['upper']);
    });

    it('pages through a search in gallery order', async () => {
        const { where, params } = whereFor('snow');

        const first = await ids(where, params, 2, 'display_timestamp');
        const rest = await ids(where, params, 2, 'display_timestamp', 'DESC', false, undefined, undefined, { val: 2, id: 'owl' });

        expect([first, rest]).toEqual([['owlOther', 'owl'], ['upper']]);
    });

    it('reads the prompts once, however many words the search has', () => {
        const { where, params } = whereFor('fox OR owl -red snow');
        const plan = sqlite
            .prepare(`EXPLAIN QUERY PLAN SELECT count(*) FROM scoped_images AS images ${where}`)
            .all(...(params as string[]));

        expect(plan.filter(({ detail }) => detail === 'SCAN image_prompts')).toHaveLength(1);
    });

    // A common word fills the page within the first rows of the sort index. Starting from the list of
    // all its matches instead reads and sorts every one of them first.
    it('reads a gallery page along its sort order', async () => {
        const { where, params } = whereFor('a');
        await ids(where, params, 1000, 'display_timestamp');
        const [sql] = mocks.select.mock.calls.at(-1) as [string];
        const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/SELECT\s+images\.id[\s\S]*?\sFROM/, 'SELECT images.id FROM')}`);

        const steps = plan.all(...(params as string[])).map(({ detail }) => String(detail));
        expect(steps.some((step) => step.includes('USING INDEX idx_images_display_timestamp'))).toBe(true);
        expect(steps).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    });
});
