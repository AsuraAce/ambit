// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FacetType } from '../../../types';
import { getFacets, type FacetItem, type GetFacetsOptions } from '../searchRepo';

const mocks = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('../../../bindings', () => ({ commands: {} }));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => path, invoke: vi.fn() }));
vi.mock('../connection', () => ({ getDb: async () => ({ select: mocks.select }) }));
vi.mock('../readonlySelect', () => ({ selectReadonly: mocks.select }));

const ALL_TYPES: FacetType[] = ['checkpoints', 'loras', 'embeddings', 'hypernetworks', 'controlNets', 'ipAdapters', 'tools'];
const LIVE = 'WHERE is_deleted = 0';

describe('filter panel counts over SQLite', () => {
    let sqlite: DatabaseSync;

    beforeEach(() => {
        vi.spyOn(console, 'info').mockImplementation(() => {});
        sqlite = new DatabaseSync(':memory:');
        sqlite.exec(`
            CREATE TABLE images (
                id TEXT PRIMARY KEY, resolved_model_name TEXT, model_name TEXT, tool TEXT, steps INTEGER, is_deleted INTEGER DEFAULT 0
            );
            CREATE VIEW scoped_images AS SELECT * FROM images;
            CREATE INDEX scope_counts ON images(is_deleted, resolved_model_name, model_name, tool);
            CREATE VIEW scoped_count_images AS SELECT * FROM images INDEXED BY scope_counts;
            CREATE VIEW scoped_collections AS SELECT 'board' AS id;
            CREATE TABLE collection_images (collection_id TEXT, image_id TEXT);
            CREATE TABLE image_loras (image_id TEXT, lora_name TEXT);
            CREATE TABLE image_embeddings (image_id TEXT, embedding_name TEXT);
            CREATE TABLE image_hypernetworks (image_id TEXT, hypernetwork_name TEXT);
            CREATE TABLE image_controlnets (image_id TEXT, controlnet_name TEXT);
            CREATE TABLE image_ipadapters (image_id TEXT, ipadapter_name TEXT);
            CREATE TABLE models (resource_type TEXT, name TEXT, hash TEXT, scanned_at INTEGER, lookup_source TEXT);
            CREATE TABLE scanned_files (hash TEXT, modified INTEGER);
            CREATE TABLE facet_cache (
                facet_type TEXT, resource_name TEXT, resource_hash TEXT, count INTEGER, thumbnail_path TEXT, preview_url TEXT,
                last_used_at INTEGER, created_at INTEGER, is_manual INTEGER, has_sidecar INTEGER, is_user_override INTEGER,
                safe_thumbnail_path TEXT, thumbnail_image_id TEXT, thumbnail_is_sensitive INTEGER, thumbnail_sensitivity_override INTEGER
            );
            INSERT INTO images VALUES
                ('a', 'Flux', NULL, 'ComfyUI', 30, 0), ('b', 'Flux', NULL, 'InvokeAI', 30, 0),
                ('c', NULL, 'Pony', NULL, 30, 0), ('d', 'Flux', NULL, 'ComfyUI', 10, 0), ('gone', 'Flux', NULL, 'ComfyUI', 30, 1);
            INSERT INTO collection_images VALUES ('board', 'a'), ('board', 'c');
            -- 'a' holds Ink twice, at two weights: one image, so one use.
            INSERT INTO image_loras VALUES
                ('a', 'Ink (0.5)'), ('a', 'Ink (0.9)'), ('b', 'Ink'), ('b', 'Wash'), ('c', 'Wash'), ('d', 'Ink'), ('gone', 'Ink');
            INSERT INTO image_embeddings VALUES ('a', 'Glow'), ('c', 'Glow'), ('d', 'Haze');
            INSERT INTO image_hypernetworks VALUES ('b', 'Hyper');
            INSERT INTO image_controlnets VALUES ('c', 'Canny'), ('gone', 'Canny');
            INSERT INTO image_ipadapters VALUES ('a', 'Face');
            INSERT INTO facet_cache (facet_type, resource_name, count) VALUES
                ('checkpoints', 'Flux', 90), ('checkpoints', 'Pony', 90), ('loras', 'Ink', 90), ('loras', 'Wash', 90),
                ('embeddings', 'Glow', 90), ('embeddings', 'Haze', 90), ('hypernetworks', 'Hyper', 90),
                ('control_nets', 'Canny', 90), ('ip_adapters', 'Face', 90),
                ('tools', 'ComfyUI', 90), ('tools', 'InvokeAI', 90), ('tools', 'Unknown', 90);
        `);
        mocks.select.mockReset();
        mocks.select.mockImplementation(async (sql: string, params: SQLInputValue[] = []) => sqlite.prepare(sql).all(...params));
    });
    afterEach(() => {
        sqlite.close();
        vi.restoreAllMocks();
    });

    const countsOf = async (where: string, params: unknown[], options: GetFacetsOptions = {}) => {
        const { tools, ...facets } = await getFacets(where, params, ALL_TYPES, options);
        const used = Object.entries(facets).map(([type, items]) => [
            type,
            Object.fromEntries((items as FacetItem[]).filter(({ count }) => count > 0).map(({ name, count }) => [name, count])),
        ]);
        return { ...Object.fromEntries(used), tools };
    };
    const librarySearches = () => mocks.select.mock.calls.filter(([sql]) => /scoped_(?:count_)?images AS images/.test(String(sql)));

    it('counts every list from one search of the library', async () => {
        expect(await countsOf(`${LIVE} AND steps >= ?`, [20])).toEqual({
            checkpoints: { Flux: 2, Pony: 1 },
            loras: { Ink: 2, Wash: 2 },
            embeddings: { Glow: 2 },
            hypernetworks: { Hyper: 1 },
            controlNets: { Canny: 1 },
            ipAdapters: { Face: 1 },
            tools: expect.arrayContaining(['ComfyUI', 'InvokeAI', 'Unknown']),
        });
        expect(librarySearches()).toHaveLength(1);
    });

    it.each([
        ['a collection', { collectionId: 'board' }, { Flux: 1, Pony: 1 }, { Ink: 1, Wash: 1 }],
        ['one LoRA', { loraName: 'Wash' }, { Flux: 1, Pony: 1 }, { Ink: 1, Wash: 2 }],
        ['a collection and one LoRA', { collectionId: 'board', loraName: 'Wash' }, { Pony: 1 }, { Wash: 1 }],
    ])('counts inside %s from one search', async (_name, options, checkpoints, loras) => {
        expect(await countsOf(LIVE, [], options)).toMatchObject({ checkpoints, loras });
        expect(librarySearches()).toHaveLength(1);
    });

    it('searches once more for a list whose own choice must not narrow it', async () => {
        const options = { scopedCountOverrides: { checkpoints: { whereClause: `${LIVE} AND steps >= ?`, params: [20] } } };

        expect(await countsOf(`${LIVE} AND steps >= ? AND resolved_model_name = ?`, [20, 'Flux'], options)).toMatchObject({
            checkpoints: { Flux: 2, Pony: 1 },
            loras: { Ink: 2, Wash: 1 },
            embeddings: { Glow: 1 },
        });
        expect(librarySearches()).toHaveLength(2);
    });

    // An `images` row carries large metadata text: reading every row to count models takes seconds, the index does not.
    it.each<[string, FacetType, Record<string, number> | string[]]>([
        ['models', 'checkpoints', { Flux: 3, Pony: 1 }],
        ['tools', 'tools', ['ComfyUI', 'InvokeAI', 'Unknown']],
    ])('counts %s in the whole library from the count index alone', async (_name, type, expected) => {
        const options = { scopedCountOverrides: { [type]: { whereClause: LIVE, params: [] } } };

        const counts = await countsOf(`${LIVE} AND resolved_model_name = ?`, ['Flux'], options);

        expect(counts[type]).toEqual(Array.isArray(expected) ? expect.arrayContaining(expected) : expected);
        const [sql] = librarySearches().find(([search]) => String(search).includes('scoped_count_images')) ?? [];
        const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${String(sql)}`).all();
        expect(plan.map(({ detail }) => detail)).toContainEqual(expect.stringContaining('USING COVERING INDEX scope_counts'));
    });
});
