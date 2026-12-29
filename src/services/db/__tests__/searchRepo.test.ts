import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FacetType } from '../../../types';

const getDbMock = vi.hoisted(() => vi.fn());
const getValidFacetNamesMock = vi.hoisted(() => vi.fn());
vi.mock('../connection', () => ({
    getDb: () => getDbMock(),
}));

// Held reads run on select_readonly's own connection; in these tests they reach the same fake database.
vi.mock('../readonlySelect', async () => {
    const { getDb } = await import('../connection');
    return {
        selectReadonly: vi.fn(async (sql: string, params?: unknown[]) => {
            const db = await getDb();
            return params === undefined ? db.select(sql) : db.select(sql, params);
        }),
    };
});

vi.mock('../../../bindings', () => ({
    commands: {
        getValidFacetNames: getValidFacetNamesMock,
    },
}));

const deriveScopedRows = (cacheRows: Record<string, unknown>[], facetType: string) =>
    cacheRows
        .filter((row) => row.facet_type === facetType && typeof row.resource_name === 'string')
        .map((row) => ({
            name: row.resource_name as string,
            count: Number(row.count ?? 0),
        }));

const createFacetDb = (
    cacheRows: Record<string, unknown>[],
    diskRows: Record<string, unknown>[] = [],
    scopedRows: Partial<Record<string, Record<string, unknown>[]>> = {}
) => ({
    select: vi.fn(async (sql: string) => {
        const normalizedSql = sql.replace(/\s+/g, ' ').trim();
        if (normalizedSql.startsWith('SELECT m.resource_type, m.name, m.hash,')) {
            return diskRows;
        }
        if (/scoped_(?:count_)?images AS images/.test(normalizedSql)) {
            if (normalizedSql.includes("COALESCE(tool, 'Unknown')")) return scopedRows.tools ?? deriveScopedRows(cacheRows, 'tools');
            if (normalizedSql.includes('JOIN image_loras')) return scopedRows.loras ?? deriveScopedRows(cacheRows, 'loras');
            if (normalizedSql.includes('JOIN image_embeddings')) return scopedRows.embeddings ?? deriveScopedRows(cacheRows, 'embeddings');
            if (normalizedSql.includes('JOIN image_hypernetworks'))
                return scopedRows.hypernetworks ?? deriveScopedRows(cacheRows, 'hypernetworks');
            if (normalizedSql.includes('JOIN image_controlnets'))
                return scopedRows.control_nets ?? deriveScopedRows(cacheRows, 'control_nets');
            if (normalizedSql.includes('JOIN image_ipadapters'))
                return scopedRows.ip_adapters ?? deriveScopedRows(cacheRows, 'ip_adapters');
            return scopedRows.checkpoints ?? deriveScopedRows(cacheRows, 'checkpoints');
        }
        return cacheRows;
    }),
});

const findSelectCall = (db: { select: ReturnType<typeof vi.fn> }, predicate: (sql: string) => boolean) =>
    db.select.mock.calls.find(([sql]) => predicate(sql as string)) as [string, unknown[]] | undefined;

describe('searchRepo basic queries', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('counts globally visible images with the fast query and falls back to zero', async () => {
        const db = {
            select: vi
                .fn()
                .mockResolvedValueOnce([{ count: 7 }])
                .mockResolvedValueOnce([]),
        };
        getDbMock.mockResolvedValue(db);
        const { countGlobalImages } = await import('../searchRepo');

        await expect(countGlobalImages()).resolves.toBe(7);
        await expect(countGlobalImages()).resolves.toBe(0);
        expect(db.select).toHaveBeenCalledWith(
            'SELECT count(*) as count FROM scoped_images WHERE invoke_scope_hidden = 0 AND is_deleted = 0'
        );
    });

    it('searches image IDs with explicit and default visibility predicates', async () => {
        const db = {
            select: vi
                .fn()
                .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
                .mockResolvedValueOnce([]),
        };
        getDbMock.mockResolvedValue(db);
        const { searchImageIds } = await import('../searchRepo');

        await expect(searchImageIds('WHERE is_deleted = ?', [0])).resolves.toEqual(['a', 'b']);
        await expect(searchImageIds('', [])).resolves.toEqual([]);
        expect(db.select).toHaveBeenNthCalledWith(1, 'SELECT id FROM scoped_images AS images WHERE is_deleted = ?', [0]);
        expect(db.select.mock.calls[1]?.[0]).toContain('IFNULL(is_intermediate_gen, 0) = 0');
    });

    it('returns zero when scoped and unscoped count queries have no row', async () => {
        const db = { select: vi.fn().mockResolvedValue([]) };
        getDbMock.mockResolvedValue(db);
        const { countImages } = await import('../searchRepo');

        await expect(countImages('WHERE is_deleted = ?', [0], 'collection-1')).resolves.toBe(0);
        await expect(countImages('WHERE is_deleted = ?', [0], undefined, 'Detailer')).resolves.toBe(0);
        await expect(countImages('WHERE is_deleted = ?', [0])).resolves.toBe(0);
    });

    it.each([
        ['global', undefined, undefined, 'FROM scoped_images AS images'],
        ['collection', 'collection-1', undefined, 'CROSS JOIN scoped_images AS images ON images.id = ci.image_id'],
        ['LoRA', undefined, 'Detailer', 'CROSS JOIN scoped_images AS images ON images.id = il.image_id'],
        ['collection and LoRA', 'collection-1', 'Detailer', 'JOIN scoped_images AS images ON images.id = ci.image_id'],
    ])('keeps %s source-kind counts inside the active owner scope', async (_, collectionId, loraName, scopedSource) => {
        const db = { select: vi.fn().mockResolvedValue([]) };
        getDbMock.mockResolvedValue(db);
        const { countLibraryScopes } = await import('../searchRepo');

        await countLibraryScopes('WHERE is_deleted = ?', [0], collectionId, loraName);

        const sql = db.select.mock.calls[0]?.[0] as string;
        expect(sql).toContain(scopedSource);
        expect(sql).not.toMatch(/\b(?:FROM|JOIN|CROSS JOIN)\s+images\b/);
    });

    it('reads unfiltered counts from the count index view and keeps every other filter on scoped_images', async () => {
        // The view names the m86 index, which holds only these terms: a count with
        // any other term must keep the planner's own plan over the full rows.
        const db = { select: vi.fn().mockResolvedValue([{ count: 1 }]) };
        getDbMock.mockResolvedValue(db);
        const { countImages, countLibraryScopes } = await import('../searchRepo');
        const visible =
            'WHERE invoke_scope_hidden = 0 AND is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0';

        await countImages('', []);
        await countImages(`${visible} AND privacy_hidden = 0`, []);
        await countLibraryScopes(`${visible} AND (media_type = ? OR media_type IS NULL) AND source_kind = ?`, ['image', 'photograph']);
        await countImages(`${visible} AND id IN (SELECT image_id FROM image_prompts WHERE prompt_text LIKE ?)`, ['%cat%']);
        await countLibraryScopes(`${visible} AND privacy_hidden = 0`, [], 'collection-1');

        const sources = db.select.mock.calls.map(([sql]) => /FROM (\S+) AS images|JOIN (\S+) AS images/.exec(sql as string));
        expect(sources.map((match) => match?.[1] ?? match?.[2])).toEqual([
            'scoped_count_images',
            'scoped_count_images',
            'scoped_count_images',
            'scoped_images',
            'scoped_images',
        ]);
    });

    it('runs the held count and stats reads on the stoppable read-only connection', async () => {
        // Exit and reload stop only reads on select_readonly's connection; a count left on the
        // plugin pool keeps the app open until it finishes (minutes on a large library).
        const db = { select: vi.fn().mockResolvedValue([{ count: 1 }]) };
        getDbMock.mockResolvedValue(db);
        const { selectReadonly } = await import('../readonlySelect');
        vi.mocked(selectReadonly).mockClear();
        const { countGlobalImages, countImages, countLibraryScopes, getLibraryStatsSummary } = await import('../searchRepo');

        await countImages('', []);
        await countImages('WHERE is_deleted = 0', [], 'collection-1');
        await countLibraryScopes('', []);
        await countGlobalImages();
        await getLibraryStatsSummary('WHERE is_deleted = 0', []);

        expect(vi.mocked(selectReadonly).mock.calls.map(([sql]) => sql)).toEqual(db.select.mock.calls.map(([sql]) => sql));
        expect(selectReadonly).toHaveBeenCalledTimes(7);
    });

    it('sends each selected-filter count directly with unchanged query arguments', async () => {
        const db = { select: vi.fn().mockResolvedValue([{ count: 1 }]) };
        getDbMock.mockResolvedValue(db);
        const { countGlobalImages, countImages } = await import('../searchRepo');

        await countImages('WHERE is_deleted = ?', [0], 'collection-1', 'Detailer');
        await countImages('WHERE is_deleted = ?', [0], 'collection-1');
        await countImages('WHERE is_deleted = ?', [0], undefined, 'Detailer');
        await countImages('WHERE is_deleted = ?', [0]);
        await countGlobalImages();

        expect(db.select.mock.calls.map(([query, values]) => ({ query, values }))).toEqual([
            expect.objectContaining({ values: ['collection-1', 'Detailer', 0] }),
            expect.objectContaining({ values: ['collection-1', 0] }),
            expect.objectContaining({ values: ['Detailer', 0] }),
            expect.objectContaining({ values: [0] }),
            expect.objectContaining({ values: undefined }),
        ]);
        expect(db.select.mock.calls.slice(0, 4).every(([query]) => query.includes('SELECT count(*) as count'))).toBe(true);
        expect(db.select.mock.calls[4]?.[0]).toBe(
            'SELECT count(*) as count FROM scoped_images WHERE invoke_scope_hidden = 0 AND is_deleted = 0'
        );
    });

    it('uses default search ordering and supports an ascending pinned cursor without a pin value', async () => {
        const db = { select: vi.fn().mockResolvedValue([]) };
        getDbMock.mockResolvedValue(db);
        const { searchImages } = await import('../searchRepo');

        await searchImages('', [], 10);
        await searchImages('WHERE is_deleted = ?', [0], 10, 'path', 'ASC', true, undefined, undefined, {
            val: 'image.png',
            id: 'image-1',
        });
        await searchImages('WHERE is_deleted = ?', [0], 10, 'timestamp', 'DESC', true, undefined, undefined, {
            val: 100,
            id: 'image-2',
            isPinned: 1,
        });

        expect(db.select.mock.calls[0]?.[0]).toContain('ORDER BY images.timestamp DESC, images.id DESC');
        expect(db.select.mock.calls[0]?.[0]).toContain('FROM scoped_images AS images');
        expect(db.select.mock.calls[1]?.[0]).toContain('ORDER BY images.is_pinned DESC, images.path ASC, images.id ASC');
        expect(db.select.mock.calls[1]?.[1]).toEqual([0, 0, 0, 'image.png', 0, 'image.png', 'image-1']);
        expect(db.select.mock.calls[2]?.[0]).toContain('ORDER BY images.is_pinned DESC, images.timestamp DESC, images.id DESC');
        expect(db.select.mock.calls[2]?.[1]).toEqual([0, 1, 1, 100, 1, 100, 'image-2']);
    });

    it.each([
        ['timestamp', ''],
        ['timestamp', ' AND privacy_hidden = 0'],
        ['timestamp', ' AND IFNULL(is_invoke_asset_gen, 0) = 0'],
        ['path', ''],
        ['file_size', ''],
        ['width', ''],
    ])('uses the owner-scoped view for %s sorting', async (sortField, suffix) => {
        const db = { select: vi.fn().mockResolvedValue([]) };
        getDbMock.mockResolvedValue(db);
        const { searchImages } = await import('../searchRepo');
        const whereClause = `WHERE is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0${suffix}`;

        await searchImages(whereClause, [], 25, sortField, 'DESC');

        const sql = db.select.mock.calls[0]?.[0] as string;
        expect(sql).toContain('FROM scoped_images AS images');
        expect(sql).not.toContain('INDEXED BY');
    });
});

describe('searchRepo valid facet names', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returns valid facets and serializes command arguments', async () => {
        const data = {
            checkpoints: ['Flux'],
            loras: ['Detailer'],
            embeddings: [],
            hypernetworks: [],
            tools: ['ComfyUI'],
            controlNets: [],
            ipAdapters: [],
        };
        getValidFacetNamesMock.mockResolvedValue({ status: 'ok', data });
        const { getValidFacetNames } = await import('../searchRepo');

        await expect(getValidFacetNames('WHERE is_deleted = ?', [0], 'collection-1', 'Detailer')).resolves.toEqual(data);
        expect(getValidFacetNamesMock).toHaveBeenCalledWith('WHERE is_deleted = ?', '[0]', 'collection-1', 'Detailer');
    });

    it('passes null scopes and returns null for command and transport failures', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        getValidFacetNamesMock
            .mockResolvedValueOnce({ status: 'error', error: 'query failed' })
            .mockRejectedValueOnce(new Error('transport failed'));
        const { getValidFacetNames } = await import('../searchRepo');

        await expect(getValidFacetNames('WHERE 1 = 1', [])).resolves.toBeNull();
        expect(getValidFacetNamesMock).toHaveBeenNthCalledWith(1, 'WHERE 1 = 1', '[]', null, null);
        await expect(getValidFacetNames('WHERE 1 = 1', [])).resolves.toBeNull();
        expect(errorSpy).toHaveBeenCalledTimes(2);
        errorSpy.mockRestore();
    });
});

describe('searchRepo fallbacks and caching', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        const { clearLibraryStatsCache } = await import('../searchRepo');
        clearLibraryStatsCache();
    });

    it('reuses the unscoped library summary until the cache is cleared', async () => {
        const db = {
            select: vi.fn(async (sql: string) => (sql.includes('count(*) as count') ? [{ count: 4 }] : [])),
        };
        getDbMock.mockResolvedValue(db);
        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');

        const first = await getLibraryStatsSummary();
        const callsAfterFirst = db.select.mock.calls.length;
        await expect(getLibraryStatsSummary()).resolves.toBe(first);
        expect(db.select).toHaveBeenCalledTimes(callsAfterFirst);

        clearLibraryStatsCache();
        await getLibraryStatsSummary();
        expect(db.select.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    });

    it('returns an empty summary when a stats query fails', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        getDbMock.mockResolvedValue({ select: vi.fn().mockRejectedValue(new Error('query failed')) });
        const { getLibraryStatsSummary } = await import('../searchRepo');

        await expect(getLibraryStatsSummary('WHERE is_deleted = ?', [0])).resolves.toEqual({
            totalItems: 0,
            totalImages: 0,
            totalVideos: 0,
            totalBytes: 0,
            totalGenerations: 0,
            avgSteps: 0,
            estSizeMB: '0',
            modelStats: [],
        });
        expect(errorSpy).toHaveBeenCalledWith('[DB] Failed to get library stats summary', expect.any(Error));
        errorSpy.mockRestore();
    });

    it('returns empty keyword and facet collections when their queries fail', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        getDbMock.mockResolvedValue({ select: vi.fn().mockRejectedValue(new Error('query failed')) });
        const { getFacets, getKeywordStats } = await import('../searchRepo');

        await expect(getKeywordStats()).resolves.toEqual([]);
        await expect(getFacets()).resolves.toEqual({
            checkpoints: [],
            loras: [],
            embeddings: [],
            hypernetworks: [],
            tools: [],
            controlNets: [],
            ipAdapters: [],
        });
        expect(errorSpy).toHaveBeenCalledTimes(2);
        errorSpy.mockRestore();
    });

    it('returns empty library stats when database acquisition fails', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        getDbMock.mockRejectedValue(new Error('database unavailable'));
        const { getLibraryStats } = await import('../searchRepo');

        await expect(getLibraryStats()).resolves.toEqual({
            totalItems: 0,
            totalImages: 0,
            totalVideos: 0,
            totalBytes: 0,
            totalGenerations: 0,
            avgSteps: 0,
            estSizeMB: '0',
            modelStats: [],
            keywordStats: [],
        });
        // The held reads now open the database inside each stats reader, which logs and returns its own empty result.
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[DB] Failed to get library stats'), expect.any(Error));
        errorSpy.mockRestore();
    });

    it('reports scoped image/video counts and actual file bytes', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                if (sql.includes('AS total_items')) {
                    return [{ total_items: 3, total_images: 1, total_videos: 2, total_bytes: 3 * 1024 * 1024 }];
                }
                if (sql.includes('AVG(steps)')) return [{ avg_steps: 24 }];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);
        const { getLibraryStatsSummary } = await import('../searchRepo');

        await expect(getLibraryStatsSummary('WHERE is_deleted = ?', [0])).resolves.toMatchObject({
            totalItems: 3,
            totalImages: 1,
            totalVideos: 2,
            totalBytes: 3 * 1024 * 1024,
            totalGenerations: 3,
            avgSteps: 24,
            estSizeMB: '3.0',
        });

        const mediaQuery = db.select.mock.calls.find(([sql]) => (sql as string).includes('AS total_items'))?.[0] as string;
        expect(mediaQuery).toContain("media_type = 'image'");
        expect(mediaQuery).toContain("media_type = 'video'");
        expect(mediaQuery).toContain('SUM(file_size)');
        expect(mediaQuery).toContain('SELECT DISTINCT rowid, media_type, file_size');
    });
});

describe('searchRepo getFacets', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('maps tool cache rows and labels unnamed tools as unknown', async () => {
        const db = createFacetDb([
            { facet_type: 'tools', resource_name: 'ComfyUI', count: 4 },
            { facet_type: 'tools', resource_name: null, count: 1 },
        ]);
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        const facets = await getFacets('', [], ['tools']);

        expect(facets.tools).toEqual(['ComfyUI', 'Unknown']);
        expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('hides asset-only cached tools by default and restores them when revealed regardless of resource scope', async () => {
        const db = createFacetDb(
            [
                { facet_type: 'tools', resource_name: 'ComfyUI', count: 4 },
                { facet_type: 'tools', resource_name: 'AssetOnlyTool', count: 0 },
            ],
            [],
            {
                tools: [
                    { name: 'ComfyUI', count: 4 },
                    { name: 'AssetOnlyTool', count: 1 },
                ],
            }
        );
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        const hidden = await getFacets('', [], ['tools']);
        const revealed = await getFacets(
            'WHERE is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0',
            [],
            ['tools']
        );
        const revealedWithLocalResources = await getFacets(
            'WHERE is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0',
            [],
            ['tools'],
            { assetScope: 'local' }
        );

        expect(hidden.tools).toEqual(['ComfyUI']);
        expect(revealed.tools).toEqual(['ComfyUI', 'AssetOnlyTool']);
        expect(revealedWithLocalResources.tools).toEqual(['ComfyUI', 'AssetOnlyTool']);
        expect(db.select.mock.calls.some(([sql]) => (sql as string).includes("COALESCE(tool, 'Unknown') AS name"))).toBe(true);
    });

    it('ignores unsupported runtime facet types during scoped counting', async () => {
        const db = createFacetDb([]);
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        const facets = await getFacets('WHERE privacy_hidden = ?', [0], ['unsupported' as FacetType]);

        expect(facets).toEqual({
            checkpoints: [],
            loras: [],
            embeddings: [],
            hypernetworks: [],
            tools: [],
            controlNets: [],
            ipAdapters: [],
        });
    });

    it('handles mixed cache and partial disk metadata without inventing local assets', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Pony Diffusion V6 XL',
                    count: 3,
                    created_at: 200,
                    last_used_at: 300,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'ponyDiffusionV6XL',
                    count: 2,
                    created_at: null,
                    last_used_at: null,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'Remote',
                    count: 1,
                    thumbnail_path: 'https://example.test/remote.webp',
                    preview_url: 'https://example.test/remote.webp',
                },
                { facet_type: 'unknown_type', resource_name: 'Ignored', count: 1 },
            ],
            [
                { resource_type: null, name: 'No Type', hash: 'none' },
                { resource_type: 'embeddings', name: 'Embed', hash: 'embed-hash' },
                { resource_type: 'hypernetworks', name: 'Hyper', hash: 'hyper-hash' },
                { resource_type: 'loras', name: null, hash: null },
            ]
        );
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        const facets = await getFacets('', [], ['checkpoints', 'loras', 'embeddings', 'hypernetworks'], { assetScope: 'all' });

        expect(facets.checkpoints[0]).toMatchObject({ count: 5, createdAt: 200, lastUsedAt: 300 });
        expect(facets.loras[0]).toMatchObject({ thumbnailSource: 'remote', isLocalDisk: false });
        expect(facets.embeddings).toEqual([]);
        expect(facets.hypernetworks).toEqual([]);
    });

    it('maps preview-only and unnamed facet rows with partial local metadata', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: null,
                    resource_hash: 'local-hash',
                    count: 2,
                    preview_url: 'https://example.test/preview.webp',
                },
                { facet_type: 'loras', resource_name: null, resource_hash: null, count: 1 },
                { facet_type: 'loras', resource_name: 'NameOnly', resource_hash: null, count: 1 },
                { facet_type: 'loras', resource_name: 'EmptyCount', resource_hash: null, count: null },
            ],
            [
                { resource_type: 'loras', name: null, hash: 'local-hash', scanned_at: 1_700_000_000 },
                { resource_type: 'loras', name: 'NameOnly', hash: null, scanned_at: 1_700_000_100 },
            ]
        );
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        const facets = await getFacets('', [], ['loras'], { assetScope: 'all' });

        expect(facets.loras).toHaveLength(2);
        expect(facets.loras.find((item) => item.name === 'Unknown')).toMatchObject({
            name: 'Unknown',
            count: 3,
            previewUrl: 'https://example.test/preview.webp',
            thumbnailSource: 'remote',
            isLocalDisk: true,
            localModifiedAt: 1_700_000_000_000,
        });
        expect(facets.loras.find((item) => item.name === 'NameOnly')).toMatchObject({
            count: 1,
            isLocalDisk: true,
            localModifiedAt: 1_700_000_100_000,
        });
    });

    it('normalizes missing scoped facet names to the unknown group', async () => {
        const db = createFacetDb([{ facet_type: 'checkpoints', resource_name: null, count: 8 }], [], {
            checkpoints: [{ name: null, count: 2 }],
        });
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        const facets = await getFacets('WHERE privacy_hidden = ?', [0], ['checkpoints']);

        expect(facets.checkpoints[0]).toMatchObject({ name: 'Unknown', count: 2 });
    });

    it.each([
        { countOneTypeAtATime: true, mostAtOnce: 1 },
        { countOneTypeAtATime: false, mostAtOnce: 3 },
    ])(
        'runs at most $mostAtOnce of three scoped counts at once with countOneTypeAtATime=$countOneTypeAtATime',
        async ({ countOneTypeAtATime, mostAtOnce }) => {
            const rows = [
                { facet_type: 'checkpoints', resource_name: 'Flux', count: 8 },
                { facet_type: 'loras', resource_name: 'Detail', count: 6 },
                { facet_type: 'embeddings', resource_name: 'Glow', count: 4 },
            ];
            const db = createFacetDb(rows);
            let running = 0;
            let peak = 0;
            getDbMock.mockResolvedValue({
                select: async (sql: string) => {
                    const isScopedCount = /scoped_(?:count_)?images AS images/.test(sql);
                    if (isScopedCount) peak = Math.max(peak, ++running);
                    await new Promise((resolve) => setTimeout(resolve, 1));
                    if (isScopedCount) running--;
                    return db.select(sql);
                },
            });
            const { getFacets } = await import('../searchRepo');

            const facets = await getFacets('WHERE privacy_hidden = ?', [0], ['checkpoints', 'loras', 'embeddings'], {
                countOneTypeAtATime,
            });

            expect(peak).toBe(mostAtOnce);
            expect([facets.checkpoints[0].count, facets.loras[0].count, facets.embeddings[0].count]).toEqual([8, 6, 4]);
        }
    );

    it('returns immediately when no facet types are requested', async () => {
        const db = createFacetDb([]);
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        await expect(getFacets('', [], [])).resolves.toEqual({
            checkpoints: [],
            loras: [],
            embeddings: [],
            hypernetworks: [],
            tools: [],
            controlNets: [],
            ipAdapters: [],
        });
        expect(db.select).not.toHaveBeenCalled();
    });

    it('overlays scoped counts for every resource-backed facet type', async () => {
        const cacheRows = [
            { facet_type: 'embeddings', resource_name: 'Embed', count: 9 },
            { facet_type: 'hypernetworks', resource_name: 'Hyper', count: 8 },
            { facet_type: 'control_nets', resource_name: 'Canny', count: 7 },
            { facet_type: 'ip_adapters', resource_name: 'FaceID', count: 6 },
        ];
        const db = createFacetDb(cacheRows, [], {
            embeddings: [{ name: 'Embed', count: 4 }],
            hypernetworks: [{ name: 'Hyper', count: 3 }],
            control_nets: [{ name: 'Canny', count: 2 }],
            ip_adapters: [{ name: 'FaceID', count: 1 }],
        });
        getDbMock.mockResolvedValue(db);
        const { getFacets } = await import('../searchRepo');

        const facets = await getFacets(
            'WHERE is_deleted = ? AND privacy_hidden = ?',
            [0, 0],
            ['embeddings', 'hypernetworks', 'controlNets', 'ipAdapters']
        );

        expect(facets.embeddings[0]?.count).toBe(4);
        expect(facets.hypernetworks[0]?.count).toBe(3);
        expect(facets.controlNets[0]?.count).toBe(2);
        expect(facets.ipAdapters[0]?.count).toBe(1);
        const scopedSql = db.select.mock.calls.map(([sql]) => sql as string).join('\n');
        expect(scopedSql).toContain('JOIN image_embeddings');
        expect(scopedSql).toContain('JOIN image_hypernetworks');
        expect(scopedSql).toContain('JOIN image_controlnets');
        expect(scopedSql).toContain('JOIN image_ipadapters');
    });

    it('marks disk-scanned resources as local disk assets', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'LocalLora',
                    resource_hash: 'file:C:/models/LocalLora.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'HarvestedLora',
                    resource_hash: 'lora_HarvestedLora',
                    count: 4,
                    is_local_disk: 0,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'LocalLora',
                    hash: 'file:C:/models/LocalLora.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'all' });

        expect(facets.loras.find((item) => item.name === 'LocalLora')).toMatchObject({
            name: 'LocalLora',
            count: 0,
            isLocalDisk: true,
        });
        expect(facets.loras.find((item) => item.name === 'HarvestedLora')).toMatchObject({
            name: 'HarvestedLora',
            count: 4,
            isLocalDisk: false,
        });
    });

    it('queries local source metadata and maps frontend resource type names to cache names', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'control_nets',
                    resource_name: 'Canny',
                    resource_hash: 'cnet_Canny',
                    count: 2,
                    is_local_disk: 1,
                },
                {
                    facet_type: 'ip_adapters',
                    resource_name: 'IP Plus',
                    resource_hash: 'ipad_IP Plus',
                    count: 1,
                    is_local_disk: 0,
                },
            ],
            [
                {
                    resource_type: 'control_nets',
                    name: 'Canny',
                    hash: 'cnet_Canny',
                },
                {
                    resource_type: 'ip_adapters',
                    name: 'IP Plus',
                    hash: 'ipad_IP Plus',
                },
                {
                    resource_type: 'unsupported',
                    name: 'Ignored',
                    hash: 'ignored',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['controlNets', 'ipAdapters'], { assetScope: 'all' });

        const [sql, params] = findSelectCall(db, (value) => value.includes('FROM facet_cache fc')) as [string, string[]];
        const [diskSql, diskParams] = findSelectCall(db, (value) => value.includes('FROM models m')) as [string, string[]];
        expect(sql).not.toContain('EXISTS');
        expect(sql).not.toContain('FROM models m');
        expect(sql).not.toContain('LOWER(m.name)');
        expect(params).toEqual(['control_nets', 'ip_adapters']);
        expect(diskSql).toContain("lookup_source = 'disk_scan'");
        expect(diskParams).toEqual(['control_nets', 'ip_adapters']);
        expect(facets.controlNets[0].isLocalDisk).toBe(true);
        expect(facets.ipAdapters[0].isLocalDisk).toBe(true);
    });

    it('merges disk and image-found assets by asset match key', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Pony Diffusion V6 XL',
                    resource_hash: 'metadata-hash',
                    count: 8,
                    thumbnail_path: 'used.webp',
                    created_at: 200,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'ponyDiffusionV6XL',
                    resource_hash: 'file:C:/models/ponyDiffusionV6XL.safetensors',
                    count: 0,
                    thumbnail_path: 'local.webp',
                    created_at: 100,
                    is_local_disk: 1,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Other Model',
                    resource_hash: 'other-hash',
                    count: 2,
                    is_local_disk: 0,
                },
            ],
            [
                {
                    resource_type: 'checkpoint',
                    name: 'ponyDiffusionV6XL',
                    hash: 'file:C:/models/ponyDiffusionV6XL.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['checkpoints'], { assetScope: 'all' });

        expect(facets.checkpoints).toHaveLength(2);
        expect(facets.checkpoints[0]).toMatchObject({
            name: 'Pony Diffusion V6 XL',
            count: 8,
            isLocalDisk: true,
            createdAt: 100,
            assetMatchKey: 'ponydiffusionv6xl',
            filterAliases: ['Pony Diffusion V6 XL', 'ponyDiffusionV6XL'],
        });
    });

    it('merges InvokeAI display labels with matching local disk resource suffixes', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'Flux Style - watercolor_flux_v1.1_rank_16_bf16 ',
                    resource_hash: 'lora_Flux Style - watercolor_flux_v1.1_rank_16_bf16 ',
                    count: 2,
                    thumbnail_path: 'used.webp',
                    is_local_disk: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'watercolor_flux_v1.1_rank_16_bf16 ',
                    resource_hash: 'file:C:/models/watercolor_flux_v1.1_rank_16_bf16.safetensors',
                    count: 0,
                    thumbnail_path: 'local.webp',
                    has_sidecar: 1,
                    is_manual: 1,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'watercolor_flux_v1.1_rank_16_bf16 ',
                    hash: 'file:C:/models/watercolor_flux_v1.1_rank_16_bf16.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'all' });

        expect(facets.loras).toHaveLength(1);
        expect(facets.loras[0]).toMatchObject({
            name: 'Flux Style - watercolor_flux_v1.1_rank_16_bf16 ',
            count: 2,
            isLocalDisk: true,
            assetMatchKey: 'watercolorfluxv11rank16bf16',
            thumbnailPath: 'used.webp',
            hasSidecar: 1,
            filterAliases: ['Flux Style - watercolor_flux_v1.1_rank_16_bf16', 'watercolor_flux_v1.1_rank_16_bf16'],
        });
    });

    it('uses merged aliases when overlaying filtered counts', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'Pony Style - Gothic Neon, g0th1cPXL',
                    resource_hash: 'lora_Pony Style - Gothic Neon, g0th1cPXL',
                    count: 38,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'g0th1cPXL',
                    resource_hash: 'file:C:/models/g0th1cPXL.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'g0th1cPXL',
                    hash: 'file:C:/models/g0th1cPXL.safetensors',
                },
            ],
            {
                loras: [{ name: 'Pony Style - Gothic Neon, g0th1cPXL', count: 5 }],
            }
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('WHERE resolved_model_name = ?', ['Flux'], ['loras'], { assetScope: 'used' });

        expect(facets.loras).toHaveLength(1);
        expect(facets.loras[0]).toMatchObject({
            name: 'Pony Style - Gothic Neon, g0th1cPXL',
            count: 5,
            isLocalDisk: true,
            assetMatchKey: 'g0th1cpxl',
        });
    });

    it('merges comma display labels with multi-word local disk suffixes', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'Pony Style - Gothic Neon, g0th1cPXL',
                    resource_hash: 'lora_Pony Style - Gothic Neon, g0th1cPXL',
                    count: 6,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'Gothic_Neon_g0th1cPXL',
                    resource_hash: 'file:C:/models/Gothic_Neon_g0th1cPXL.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'Gothic_Neon_g0th1cPXL',
                    hash: 'file:C:/models/Gothic_Neon_g0th1cPXL.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'all' });

        expect(facets.loras).toHaveLength(1);
        expect(facets.loras[0]).toMatchObject({
            name: 'Pony Style - Gothic Neon, g0th1cPXL',
            count: 6,
            isLocalDisk: true,
            assetMatchKey: 'gothicneong0th1cpxl',
            filterAliases: ['Pony Style - Gothic Neon, g0th1cPXL', 'Gothic_Neon_g0th1cPXL'],
        });
    });

    it('keeps thumbnail provenance paired with the thumbnail selected during alias merging', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'Detailer Style',
                    resource_hash: 'used-hash',
                    count: 4,
                    thumbnail_path: null,
                    preview_url: null,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'detailer_style',
                    resource_hash: 'file:C:/models/detailer_style.safetensors',
                    count: 0,
                    thumbnail_path: 'manual.webp',
                    has_sidecar: 1,
                    is_manual: 1,
                    is_user_override: 1,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'detailer_style',
                    hash: 'file:C:/models/detailer_style.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'all' });

        expect(facets.loras[0]).toMatchObject({
            name: 'Detailer Style',
            thumbnailPath: 'manual.webp',
            thumbnailSource: 'manual',
            hasSidecar: 1,
        });
    });

    it('identifies a selected sidecar separately from sidecar availability', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'SidecarSelected',
                    resource_hash: 'file:C:/models/SidecarSelected.safetensors',
                    count: 0,
                    thumbnail_path: 'sidecar.webp',
                    has_sidecar: 1,
                    is_manual: 1,
                    is_user_override: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'LibrarySelected',
                    resource_hash: 'library-hash',
                    count: 1,
                    thumbnail_path: 'library.webp',
                    thumbnail_image_id: 'image-1',
                    has_sidecar: 1,
                    is_manual: 0,
                    is_user_override: 0,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'SidecarSelected',
                    hash: 'file:C:/models/SidecarSelected.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'all' });

        expect(facets.loras.find((item) => item.name === 'SidecarSelected')?.thumbnailSource).toBe('sidecar');
        expect(facets.loras.find((item) => item.name === 'LibrarySelected')?.thumbnailSource).toBe('library');
    });

    it('combines image-used aliases under one local-aware row', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'detailer style',
                    resource_hash: 'lora_detailer style',
                    count: 3,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'Detailer-Style',
                    resource_hash: 'lora_Detailer-Style',
                    count: 4,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'detailer_style',
                    resource_hash: 'file:C:/models/detailer_style.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'detailer_style',
                    hash: 'file:C:/models/detailer_style.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'all' });

        expect(facets.loras).toHaveLength(1);
        expect(facets.loras[0]).toMatchObject({
            name: 'Detailer-Style',
            count: 7,
            isLocalDisk: true,
            filterAliases: ['Detailer-Style', 'detailer style', 'detailer_style'],
        });
    });

    it('excludes zero-count local-only assets from used scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'UsedLora',
                    resource_hash: 'lora_UsedLora',
                    count: 2,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'UnusedLocalLora',
                    resource_hash: 'file:C:/models/UnusedLocalLora.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'UnusedLocalLora',
                    hash: 'file:C:/models/UnusedLocalLora.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'used' });

        const [sql] = findSelectCall(db, (value) => value.includes('FROM facet_cache fc')) as [string, string[]];
        expect(sql).not.toContain('fc.count > 0');
        expect(sql).not.toContain('EXISTS');
        expect(sql).not.toContain('FROM models m');
        expect(sql).not.toContain('LOWER(m.name)');
        expect(facets.loras.map((item) => item.name)).toEqual(['UsedLora']);
    });

    it('skips scoped facet overlays for the default unfiltered used scope', async () => {
        const db = createFacetDb([
            {
                facet_type: 'checkpoints',
                resource_name: 'Model A',
                resource_hash: 'hash-a',
                count: 5,
            },
            {
                facet_type: 'checkpoints',
                resource_name: 'Model B',
                resource_hash: 'hash-b',
                count: 2,
            },
        ]);
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['checkpoints'], { assetScope: 'used' });

        expect(facets.checkpoints).toEqual([
            expect.objectContaining({ name: 'Model A', count: 5 }),
            expect.objectContaining({ name: 'Model B', count: 2 }),
        ]);
        expect(db.select.mock.calls.some(([sql]) => (sql as string).includes('scoped_images AS images'))).toBe(false);
    });

    it('skips scoped facet overlays for the default unfiltered all scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Model A',
                    resource_hash: 'hash-a',
                    count: 5,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Unused Local',
                    resource_hash: 'file:C:/models/Unused Local.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'checkpoint',
                    name: 'Unused Local',
                    hash: 'file:C:/models/Unused Local.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['checkpoints'], { assetScope: 'all' });

        expect(facets.checkpoints).toEqual([
            expect.objectContaining({ name: 'Model A', count: 5 }),
            expect.objectContaining({ name: 'Unused Local', count: 0, isLocalDisk: true }),
        ]);
        expect(db.select.mock.calls.some(([sql]) => (sql as string).includes('scoped_images AS images'))).toBe(false);
    });

    it('preserves zero-count disk aliases for used assets in used scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Pony Diffusion V6 XL',
                    resource_hash: 'metadata-hash',
                    count: 8,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'ponyDiffusionV6XL',
                    resource_hash: 'file:C:/models/ponyDiffusionV6XL.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'checkpoint',
                    name: 'ponyDiffusionV6XL',
                    hash: 'file:C:/models/ponyDiffusionV6XL.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['checkpoints'], { assetScope: 'used' });

        expect(facets.checkpoints).toHaveLength(1);
        expect(facets.checkpoints[0]).toMatchObject({
            name: 'Pony Diffusion V6 XL',
            count: 8,
            isLocalDisk: true,
            filterAliases: ['Pony Diffusion V6 XL', 'ponyDiffusionV6XL'],
        });
    });

    it('uses filter-scoped counts for checkpoints in the used scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Model A',
                    resource_hash: 'hash-a',
                    count: 10,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Model B',
                    resource_hash: 'hash-b',
                    count: 5,
                },
            ],
            [],
            {
                checkpoints: [{ name: 'Model B', count: 1 }],
            }
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('WHERE resolved_model_name = ?', ['Model B'], ['checkpoints'], { assetScope: 'used' });

        expect(facets.checkpoints).toEqual([
            expect.objectContaining({
                name: 'Model B',
                count: 1,
            }),
        ]);
        expect(db.select.mock.calls.some(([sql]) => (sql as string).includes('scoped_images AS images'))).toBe(true);
    });

    it('uses self-excluded scoped count overrides to keep Match Any lora alternatives visible', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'LoraA',
                    resource_hash: 'hash-a',
                    count: 10,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'LoraB',
                    resource_hash: 'hash-b',
                    count: 8,
                },
            ],
            [],
            {
                loras: [{ name: 'LoraA', count: 1 }],
            }
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('WHERE is_deleted = 0', [], ['loras'], {
            assetScope: 'used',
            loraName: 'LoraA',
            scopedCountOverrides: {
                loras: {
                    whereClause: '',
                    params: [],
                },
            },
        });

        expect(facets.loras).toEqual([
            expect.objectContaining({ name: 'LoraA', count: 10 }),
            expect.objectContaining({ name: 'LoraB', count: 8 }),
        ]);
        expect(db.select.mock.calls.some(([sql]) => (sql as string).includes('scoped_images AS images'))).toBe(false);
    });

    it('keeps narrowed scoped lora counts when Match All does not provide an override', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'LoraA',
                    resource_hash: 'hash-a',
                    count: 10,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'LoraB',
                    resource_hash: 'hash-b',
                    count: 8,
                },
            ],
            [],
            {
                loras: [{ name: 'LoraA', count: 1 }],
            }
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('WHERE is_deleted = 0', [], ['loras'], {
            assetScope: 'used',
            loraName: 'LoraA',
        });

        expect(facets.loras).toEqual([expect.objectContaining({ name: 'LoraA', count: 1 })]);
        expect(db.select.mock.calls.some(([sql]) => (sql as string).includes('scoped_images AS images'))).toBe(true);
    });

    it('normalizes scoped checkpoint counts across merged aliases in used scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Foo.safetensors',
                    resource_hash: 'hash-foo-a',
                    count: 1,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Foo',
                    resource_hash: 'hash-foo-b',
                    count: 1,
                },
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Bar',
                    resource_hash: 'hash-bar',
                    count: 100,
                },
            ],
            [],
            {
                checkpoints: [
                    { name: 'Foo', count: 4 },
                    { name: 'Bar', count: 1 },
                ],
            }
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('WHERE resolved_model_name IN (?, ?)', ['Foo', 'Bar'], ['checkpoints'], { assetScope: 'used' });

        expect(facets.checkpoints).toEqual([
            expect.objectContaining({
                name: 'Foo.safetensors',
                count: 4,
                filterAliases: ['Foo.safetensors', 'Foo'],
            }),
            expect.objectContaining({
                name: 'Bar',
                count: 1,
            }),
        ]);
    });

    it('keeps local inventory markers while applying scoped used counts in all scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Pony Diffusion V6 XL',
                    resource_hash: 'metadata-hash',
                    count: 8,
                },
            ],
            [
                {
                    resource_type: 'checkpoint',
                    name: 'ponyDiffusionV6XL',
                    hash: 'file:C:/models/ponyDiffusionV6XL.safetensors',
                },
            ],
            {
                checkpoints: [{ name: 'Pony Diffusion V6 XL', count: 2 }],
            }
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('WHERE resolved_model_name = ?', ['Pony Diffusion V6 XL'], ['checkpoints'], { assetScope: 'all' });

        expect(facets.checkpoints).toEqual([
            expect.objectContaining({
                name: 'Pony Diffusion V6 XL',
                count: 2,
                isLocalDisk: true,
            }),
        ]);
    });

    it('keeps local disk markers while applying normalized scoped alias counts in all scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'checkpoints',
                    resource_name: 'Foo Model.safetensors',
                    resource_hash: 'metadata-hash',
                    count: 8,
                },
            ],
            [
                {
                    resource_type: 'checkpoint',
                    name: 'foo_model',
                    hash: 'file:C:/models/Foo Model.safetensors',
                },
            ],
            {
                checkpoints: [{ name: 'Foo Model', count: 2 }],
            }
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('WHERE resolved_model_name = ?', ['Foo Model'], ['checkpoints'], { assetScope: 'all' });

        expect(facets.checkpoints).toEqual([
            expect.objectContaining({
                name: 'Foo Model.safetensors',
                count: 2,
                isLocalDisk: true,
            }),
        ]);
    });

    it('includes unused disk assets in local scope', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'UnusedLocalLora',
                    resource_hash: 'file:C:/models/UnusedLocalLora.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'UsedRemoteLora',
                    resource_hash: 'lora_UsedRemoteLora',
                    count: 5,
                    is_local_disk: 0,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'UnusedRemoteLora',
                    resource_hash: 'lora_UnusedRemoteLora',
                    count: 0,
                    is_local_disk: 0,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'UnusedLocalLora',
                    hash: 'file:C:/models/UnusedLocalLora.safetensors',
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'local' });

        const [sql] = db.select.mock.calls[0] as unknown as [string, string[]];
        expect(sql).not.toContain('EXISTS');
        expect(sql).not.toContain('FROM models m');
        expect(facets.loras).toHaveLength(1);
        expect(facets.loras[0]).toMatchObject({
            name: 'UnusedLocalLora',
            count: 0,
            isLocalDisk: true,
        });
    });

    it('normalizes disk file modified time onto unused local assets for newest sorting', async () => {
        const db = createFacetDb(
            [
                {
                    facet_type: 'loras',
                    resource_name: 'OlderLocalLora',
                    resource_hash: 'file:C:/models/OlderLocalLora.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'NewestLocalLora',
                    resource_hash: 'file:C:/models/NewestLocalLora.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
                {
                    facet_type: 'loras',
                    resource_name: 'MillisecondLocalLora',
                    resource_hash: 'file:C:/models/MillisecondLocalLora.safetensors',
                    count: 0,
                    is_local_disk: 1,
                },
            ],
            [
                {
                    resource_type: 'loras',
                    name: 'OlderLocalLora',
                    hash: 'file:C:/models/OlderLocalLora.safetensors',
                    local_modified_at: 1_700_000_000,
                    scanned_at: 1_700_000_300,
                },
                {
                    resource_type: 'loras',
                    name: 'NewestLocalLora',
                    hash: 'file:C:/models/NewestLocalLora.safetensors',
                    local_modified_at: null,
                    scanned_at: 1_700_000_500,
                },
                {
                    resource_type: 'loras',
                    name: 'MillisecondLocalLora',
                    hash: 'file:C:/models/MillisecondLocalLora.safetensors',
                    local_modified_at: 1_700_001_000_000,
                    scanned_at: 1_700_000_600,
                },
            ]
        );
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        const facets = await getFacets('', [], ['loras'], { assetScope: 'local' });

        expect(facets.loras.find((item) => item.name === 'NewestLocalLora')).toMatchObject({
            createdAt: 1_700_000_500_000,
            localModifiedAt: 1_700_000_500_000,
        });
        expect(facets.loras.find((item) => item.name === 'OlderLocalLora')).toMatchObject({
            createdAt: 1_700_000_000_000,
            localModifiedAt: 1_700_000_000_000,
        });
        expect(facets.loras.find((item) => item.name === 'MillisecondLocalLora')).toMatchObject({
            createdAt: 1_700_001_000_000,
            localModifiedAt: 1_700_001_000_000,
        });
    });
});

describe('searchRepo scoped stats queries', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('binds collection and lora values instead of interpolating them into stats SQL', async () => {
        const collectionId = "col' OR 1=1 --";
        const loraName = "lora' OR 1=1 --";
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('AS total_items')) {
                    return [{ total_items: 0, total_images: 0, total_videos: 0, total_bytes: 0 }];
                }
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStats } = await import('../searchRepo');
        clearLibraryStatsCache();

        await getLibraryStats('WHERE is_deleted = ?', [0], collectionId, loraName);

        const [statsSql, statsParams] = findSelectCall(db, (value) => value.includes('AS total_items')) as [string, unknown[]];
        const [averageSql, averageParams] = findSelectCall(db, (value) => value.includes('AVG(steps) AS avg_steps')) as [string, unknown[]];
        const [keywordSql, keywordParams] = findSelectCall(db, (value) => value.includes('JOIN images_fts')) as [string, unknown[]];

        expect(statsSql).toContain('FROM collection_images ci');
        expect(statsSql).toContain('JOIN image_loras il ON il.image_id = ci.image_id');
        expect(statsSql).toContain('JOIN scoped_images AS images ON images.id = ci.image_id');
        expect(statsSql).toContain('ci.collection_id = ?');
        expect(statsSql).toContain("instr(il.lora_name, ' (')");
        expect(statsSql).toContain('COLLATE NOCASE = ?');
        expect(statsSql).not.toContain(collectionId);
        expect(statsSql).not.toContain(loraName);
        expect(statsParams).toEqual([collectionId, loraName, 0]);

        expect(averageSql).toContain('FROM collection_images ci');
        expect(averageSql).toContain('JOIN image_loras il ON il.image_id = ci.image_id');
        expect(averageSql).toContain('ci.collection_id = ?');
        expect(averageSql).toContain('COLLATE NOCASE = ?');
        expect(averageSql).not.toContain(collectionId);
        expect(averageSql).not.toContain(loraName);
        expect(averageParams).toEqual([collectionId, loraName, 0]);

        expect(keywordSql).toContain('FROM collection_images ci');
        expect(keywordSql).toContain('JOIN image_loras il ON il.image_id = ci.image_id');
        expect(keywordSql).toContain('JOIN scoped_images AS images ON images.id = ci.image_id');
        expect(keywordSql).toContain('ci.collection_id = ?');
        expect(keywordSql).toContain("instr(il.lora_name, ' (')");
        expect(keywordSql).toContain('COLLATE NOCASE = ?');
        expect(keywordSql).toContain('images.rowid > ?');
        expect(keywordSql).not.toContain('WHERE si.rowid > ?');
        expect(keywordSql).not.toContain(collectionId);
        expect(keywordSql).not.toContain(loraName);
        expect(keywordParams).toEqual([collectionId, loraName, 0, 0]);
    });

    it('uses collection_images as the scoped source for collection-only summary stats', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('AS total_items')) return [{ total_items: 3, total_images: 3, total_videos: 0, total_bytes: 0 }];
                if (normalizedSql.includes('GROUP BY name')) return [];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');
        clearLibraryStatsCache();

        await getLibraryStatsSummary('WHERE is_deleted = ?', [0], 'collection-1');

        const [statsSql, statsParams] = findSelectCall(db, (value) => value.includes('AS total_items')) as [string, unknown[]];
        const [modelSql, modelParams] = findSelectCall(db, (value) => value.includes('GROUP BY name')) as [string, unknown[]];

        expect(statsSql).toContain('FROM collection_images ci');
        expect(statsSql).toContain('CROSS JOIN scoped_images AS images ON images.id = ci.image_id');
        expect(statsSql).not.toContain('FROM images INDEXED BY');
        expect(statsParams).toEqual(['collection-1', 0]);

        expect(modelSql).toContain('FROM collection_images ci');
        expect(modelSql).toContain('CROSS JOIN scoped_images AS images ON images.id = ci.image_id');
        expect(modelSql).not.toContain('FROM images INDEXED BY');
        expect(modelParams).toEqual(['collection-1', 0]);
    });

    it('uses image_loras as the scoped source for lora-only summary and keyword stats', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('AS total_items')) return [{ total_items: 2, total_images: 2, total_videos: 0, total_bytes: 0 }];
                if (normalizedSql.includes('GROUP BY name')) return [];
                if (normalizedSql.includes('JOIN images_fts')) return [];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStats } = await import('../searchRepo');
        clearLibraryStatsCache();

        await getLibraryStats('WHERE is_deleted = ?', [0], undefined, 'Detailer');

        const [statsSql, statsParams] = findSelectCall(db, (value) => value.includes('AS total_items')) as [string, unknown[]];
        const [keywordSql, keywordParams] = findSelectCall(db, (value) => value.includes('JOIN images_fts')) as [string, unknown[]];

        expect(statsSql).toContain('FROM image_loras il');
        expect(statsSql).toContain('CROSS JOIN scoped_images AS images ON images.id = il.image_id');
        expect(statsSql).toContain("instr(il.lora_name, ' (')");
        expect(statsSql).toContain('COLLATE NOCASE = ?');
        expect(statsSql).not.toContain('FROM images INDEXED BY');
        expect(statsParams).toEqual(['Detailer', 0]);

        expect(keywordSql).toContain('FROM image_loras il');
        expect(keywordSql).toContain('CROSS JOIN scoped_images AS images ON images.id = il.image_id');
        expect(keywordSql).toContain("instr(il.lora_name, ' (')");
        expect(keywordSql).toContain('COLLATE NOCASE = ?');
        expect(keywordSql).toContain('images.rowid > ?');
        expect(keywordSql).not.toContain('WHERE si.rowid > ?');
        expect(keywordSql).not.toContain('FROM images INDEXED BY');
        expect(keywordParams).toEqual(['Detailer', 0, 0]);
    });

    it.each([
        {
            label: 'default image search',
            args: [undefined, undefined] as const,
            expectedSql: 'FROM scoped_images',
            expectedParams: [0, "x' OR 1=1 --", "id' OR 1=1 --"],
        },
        {
            label: 'collection search',
            args: ["collection' OR 1=1 --", undefined] as const,
            expectedSql: 'FROM collection_images ci',
            expectedParams: ["collection' OR 1=1 --", 0, "x' OR 1=1 --", "id' OR 1=1 --"],
        },
        {
            label: 'lora search',
            args: [undefined, "lora' OR 1=1 --"] as const,
            expectedSql: 'FROM image_loras il',
            expectedParams: ["lora' OR 1=1 --", 0, "x' OR 1=1 --", "id' OR 1=1 --"],
        },
        {
            label: 'collection and lora search',
            args: ["collection' OR 1=1 --", "lora' OR 1=1 --"] as const,
            expectedSql: 'FROM collection_images ci',
            expectedParams: ["collection' OR 1=1 --", "lora' OR 1=1 --", 0, "x' OR 1=1 --", "id' OR 1=1 --"],
        },
    ])('binds image pagination cursor values for $label', async ({ args, expectedSql, expectedParams }) => {
        const db = { select: vi.fn(async () => []) };
        getDbMock.mockResolvedValue(db);

        const { searchImages } = await import('../searchRepo');
        await searchImages('WHERE is_deleted = ?', [0], 100, 'path', 'ASC', false, args[0], args[1], {
            val: "x' OR 1=1 --",
            id: "id' OR 1=1 --",
        });

        const [searchSql, searchParams] = findSelectCall(db, (value) => value.includes(expectedSql)) as [string, unknown[]];
        const normalizedSql = searchSql.replace(/\s+/g, ' ').trim();

        expect(normalizedSql).toContain('AND (images.path, images.id) > (?, ?)');
        expect(searchSql).not.toContain("x' OR 1=1 --");
        expect(searchSql).not.toContain("id' OR 1=1 --");
        expect(searchParams).toEqual(expectedParams);
    });

    it('binds pinned-priority cursor values without interpolating filename or id', async () => {
        const db = { select: vi.fn(async () => []) };
        getDbMock.mockResolvedValue(db);

        const { searchImages } = await import('../searchRepo');
        await searchImages('WHERE is_deleted = ?', [0], 100, 'path', 'ASC', true, "collection' OR 1=1 --", undefined, {
            val: "x' OR 1=1 --",
            id: "id' OR 1=1 --",
            isPinned: 1,
        });

        const [searchSql, searchParams] = findSelectCall(db, (value) => value.includes('FROM collection_images ci')) as [string, unknown[]];
        const normalizedSql = searchSql.replace(/\s+/g, ' ').trim();

        expect(normalizedSql).toContain('images.is_pinned < ?');
        expect(normalizedSql).toContain('images.is_pinned = ? AND images.path > ?');
        expect(normalizedSql).toContain('images.is_pinned = ? AND images.path = ? AND images.id > ?');
        expect(searchSql).not.toContain("x' OR 1=1 --");
        expect(searchSql).not.toContain("id' OR 1=1 --");
        expect(searchParams).toEqual(["collection' OR 1=1 --", 0, 1, 1, "x' OR 1=1 --", 1, "x' OR 1=1 --", "id' OR 1=1 --"]);
    });

    it('uses canonical LoRA references for optimized image count and search', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('count(*) as count')) return [{ count: 1 }];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { countImages, searchImages } = await import('../searchRepo');

        await countImages('WHERE is_deleted = ?', [0], undefined, 'detail___add_detail');
        await searchImages('WHERE is_deleted = ?', [0], 100, 'timestamp', 'DESC', false, undefined, 'detail___add_detail');

        const [countSql, countParams] = findSelectCall(db, (value) => value.includes('count(*) as count')) as [string, unknown[]];
        const [searchSql, searchParams] = findSelectCall(
            db,
            (value) => value.includes('SELECT') && value.includes('FROM image_loras il') && !value.includes('count(*) as count')
        ) as [string, unknown[]];

        expect(countSql).toContain("instr(il.lora_name, ' (')");
        expect(countSql).toContain('COLLATE NOCASE = ?');
        expect(countParams).toEqual(['detail___add_detail', 0]);
        expect(searchSql).toContain("instr(il.lora_name, ' (')");
        expect(searchSql).toContain('COLLATE NOCASE = ?');
        expect(searchParams).toEqual(['detail___add_detail', 0]);
    });

    it('groups scoped LoRA facet counts by canonical resource reference', async () => {
        const db = createFacetDb([
            {
                facet_type: 'loras',
                resource_name: 'detail___add_detail',
                resource_hash: 'lora_detail___add_detail',
                count: 1,
            },
        ]);
        getDbMock.mockResolvedValue(db);

        const { getFacets } = await import('../searchRepo');
        await getFacets('WHERE is_deleted = 0', [], ['loras'], { assetScope: 'used' });

        const [scopedSql] = findSelectCall(
            db,
            (value) => value.includes('scoped_count_images AS images') && value.includes('JOIN image_loras')
        ) as [string, unknown[]];
        expect(scopedSql).toContain("instr(il.lora_name, ' (')");
        expect(scopedSql).toContain('GROUP BY CASE');
    });

    it('returns full model names without a top-20 cap for scoped stats', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('count(*) as total')) return [{ total: 22 }];
                if (normalizedSql.includes('GROUP BY name')) {
                    return Array.from({ length: 22 }, (_, index) => ({
                        name: `Flux Variant ${index + 1}`,
                        count: 22 - index,
                    }));
                }
                if (normalizedSql.includes('JOIN images_fts')) return [];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');
        clearLibraryStatsCache();

        const stats = await getLibraryStatsSummary('WHERE is_deleted = ?', [0], 'collection-1', 'Detailer');

        expect(stats.modelStats).toHaveLength(22);
        expect(stats.modelStats[0]).toEqual({
            name: 'Flux Variant 1',
            fullName: 'Flux Variant 1',
            count: 22,
        });

        const [modelSql, modelParams] = findSelectCall(db, (value) => value.includes('GROUP BY name')) as [string, unknown[]];
        expect(modelSql).toContain('WITH filtered_images');
        expect(modelSql).toContain('ci.collection_id = ?');
        expect(modelSql).toContain("instr(il.lora_name, ' (')");
        expect(modelSql).toContain('COLLATE NOCASE = ?');
        expect(modelSql).not.toContain('LIMIT 20');
        expect(modelParams).toEqual(['collection-1', 'Detailer', 0]);
    });

    it('returns the positive-only average from the already filtered owner scope', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('count(*) as count')) return [{ count: 4 }];
                if (normalizedSql.includes('AVG(steps) AS avg_steps')) return [{ avg_steps: 25 }];
                if (normalizedSql.includes('GROUP BY name')) return [];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');
        clearLibraryStatsCache();

        const stats = await getLibraryStatsSummary('WHERE is_deleted = ?', [0]);

        expect(stats.avgSteps).toBe(25);
        const [averageSql, averageParams] = findSelectCall(db, (value) => value.includes('AVG(steps) AS avg_steps')) as [string, unknown[]];
        expect(averageSql).toContain('WITH filtered_images AS');
        expect(averageSql).toContain('images.steps AS steps');
        expect(averageSql).toContain('FROM scoped_images AS images');
        expect(averageSql).toContain('FROM filtered_images');
        expect(averageSql).toContain('WHERE steps > 0');
        expect(averageSql).not.toContain('images.rowid IN');
        expect(averageSql).not.toMatch(/json_extract/i);
        expect(averageParams).toEqual([0]);
    });

    it.each([
        { databaseAverage: 25.5, expectedAverage: 26, label: 'rounds a fractional average' },
        { databaseAverage: null, expectedAverage: 0, label: 'maps an empty positive-step scope to zero' },
    ])('$label', async ({ databaseAverage, expectedAverage }) => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('count(*) as count')) return [{ count: 2 }];
                if (normalizedSql.includes('AVG(steps) AS avg_steps')) return [{ avg_steps: databaseAverage }];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');
        clearLibraryStatsCache();

        await expect(getLibraryStatsSummary('WHERE is_deleted = ?', [0])).resolves.toMatchObject({ avgSteps: expectedAverage });
    });

    it('keeps every summary scope behind the owner-scoped view', async () => {
        const db = { select: vi.fn(async (_sql: string, _params: unknown[] = []) => []) };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');
        clearLibraryStatsCache();

        const baseWhere =
            'WHERE invoke_scope_hidden = 0 AND is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0';
        const defaultWhere = `${baseWhere} AND IFNULL(is_invoke_asset_gen, 0) = 0`;
        const privacyWhere = `${defaultWhere} AND privacy_hidden = 0`;
        await getLibraryStatsSummary(defaultWhere, []);
        await getLibraryStatsSummary(privacyWhere, []);
        await getLibraryStatsSummary(baseWhere, []);
        await getLibraryStatsSummary(`${baseWhere} AND privacy_hidden = 0`, []);
        await getLibraryStatsSummary(`${privacyWhere} AND sampler = ?`, ['Euler']);

        const averageCalls = db.select.mock.calls.filter(([sql]) => (sql as string).includes('AVG(steps) AS avg_steps'));
        expect(averageCalls).toHaveLength(5);
        averageCalls.forEach(([sql]) => {
            expect(sql).toContain('FROM scoped_images AS images');
            expect(sql).not.toContain('INDEXED BY');
        });
        expect(averageCalls[4]?.[1]).toEqual(['Euler']);
    });

    it('uses the owner-scoped view for unscoped model summaries', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('count(*) as count')) return [{ count: 1 }];
                if (normalizedSql.includes('GROUP BY name')) return [];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');
        clearLibraryStatsCache();

        await getLibraryStatsSummary(
            'WHERE invoke_scope_hidden = 0 AND is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0',
            []
        );
        await getLibraryStatsSummary(
            'WHERE invoke_scope_hidden = 0 AND is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0 AND privacy_hidden = 0',
            []
        );

        const modelCalls = db.select.mock.calls.filter(([sql]) => (sql as string).includes('GROUP BY name'));

        expect(modelCalls).toHaveLength(2);
        expect(modelCalls[0]?.[0]).toContain('FROM scoped_images AS images');
        expect(modelCalls[1]?.[0]).toContain('FROM scoped_images AS images');
    });

    it('uses one scoped aggregation for unscoped media counts and storage', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('AS total_items')) {
                    return [{ total_items: 3, total_images: 2, total_videos: 1, total_bytes: 4096 }];
                }
                if (normalizedSql.includes('GROUP BY name')) return [];
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearLibraryStatsCache, getLibraryStatsSummary } = await import('../searchRepo');
        clearLibraryStatsCache();

        const summary = await getLibraryStatsSummary('', []);

        expect(summary).toMatchObject({ totalItems: 3, totalImages: 2, totalVideos: 1, totalBytes: 4096 });
        const [statsSql, statsParams] = findSelectCall(db, (value) => value.includes('AS total_items')) as [string, unknown[]];
        expect(statsSql).toContain('WITH filtered_images AS');
        expect(statsSql).toContain('FROM scoped_images AS images');
        expect(statsSql).toContain('FROM filtered_images');
        expect(statsSql).not.toContain('INDEXED BY');
        expect(statsParams).toEqual([]);
    });

    it('includes prompts beyond the old 2000-row limit when building keyword stats', async () => {
        const promptBatches = [
            Array.from({ length: 500 }, (_, index) => ({ rowid: index + 1, positive_prompt: 'alpha alpha' })),
            Array.from({ length: 500 }, (_, index) => ({ rowid: index + 501, positive_prompt: 'alpha alpha' })),
            Array.from({ length: 500 }, (_, index) => ({ rowid: index + 1001, positive_prompt: 'alpha alpha' })),
            Array.from({ length: 500 }, (_, index) => ({ rowid: index + 1501, positive_prompt: 'alpha alpha' })),
            [{ rowid: 2001, positive_prompt: 'sentinelword alpha' }],
        ];
        let promptBatchIndex = 0;

        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.replace(/\s+/g, ' ').trim();
                if (normalizedSql.includes('JOIN images_fts')) {
                    const batch = promptBatches[promptBatchIndex] ?? [];
                    promptBatchIndex += 1;
                    return batch;
                }
                return [];
            }),
        };
        getDbMock.mockResolvedValue(db);

        const { getKeywordStats } = await import('../searchRepo');
        const keywords = await getKeywordStats('WHERE is_deleted = ?', [0]);

        expect(keywords.some((item) => item.text === 'sentinelword')).toBe(true);
        const keywordCalls = db.select.mock.calls
            .filter(([sql]) => (sql as string).includes('JOIN images_fts'))
            .map((call) => [call[0] as string, ((call as unknown[])[1] ?? []) as unknown[]] as [string, unknown[]]);

        expect(keywordCalls).toHaveLength(5);
        expect(keywordCalls.map(([, params]) => params)).toEqual([
            [0, 0],
            [0, 500],
            [0, 1000],
            [0, 1500],
            [0, 2000],
        ]);
        keywordCalls.forEach(([sql]) => {
            expect(sql).toContain('images.rowid > ?');
            expect(sql).not.toContain('WHERE si.rowid > ?');
            expect(sql).not.toContain('OFFSET');
        });
    });

    it('stops keyword batching when the query signal is cancelled', async () => {
        const controller = new AbortController();
        const promptRows = Array.from({ length: 500 }, (_, index) => ({
            rowid: index + 1,
            positive_prompt: 'alpha',
        }));
        const db = {
            select: vi.fn(async () => {
                controller.abort();
                return promptRows;
            }),
        };
        getDbMock.mockResolvedValue(db);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { getKeywordStats } = await import('../searchRepo');

        await expect(getKeywordStats('', [], undefined, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(db.select).toHaveBeenCalledOnce();
        expect(errorSpy).not.toHaveBeenCalled();
        errorSpy.mockRestore();
    });

    it('excludes short, numeric, and configured stop-word tokens from keyword stats', async () => {
        const db = {
            select: vi.fn().mockResolvedValue([
                { rowid: 1, positive_prompt: 'the cat 123 validword validword' },
                { rowid: 2, positive_prompt: null },
            ]),
        };
        getDbMock.mockResolvedValue(db);
        const { getKeywordStats } = await import('../searchRepo');

        await expect(getKeywordStats()).resolves.toEqual([{ text: 'validword', value: 2 }]);
    });
});
