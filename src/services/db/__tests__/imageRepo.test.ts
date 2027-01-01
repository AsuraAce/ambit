import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneratorTool, type AIImage } from '../../../types';

const invokeMock = vi.hoisted(() => vi.fn());
const scanImageNativeMock = vi.hoisted(() => vi.fn());
const browserMockModeMock = vi.hoisted(() => vi.fn());
const getBrowserMockImagesMock = vi.hoisted(() => vi.fn());
const updateBrowserMockImageMock = vi.hoisted(() => vi.fn());
const deleteBrowserMockImagesMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: (path: string) => `asset://${path}`,
    invoke: invokeMock,
}));

vi.mock('../../../bindings', () => ({
    commands: {
        saveImagesBatch: vi.fn(),
        moveImagePathIdentities: vi.fn(),
        markImagePathIdentitiesMissing: vi.fn(),
        moveToTrash: vi.fn(),
        deleteRemovedImagesFromDisk: vi.fn(),
        removeImagesFromLibrary: vi.fn(),
        restoreRemovedImages: vi.fn(),
        deleteThumbnail: vi.fn(),
        rebuildFacetCache: vi.fn(),
        rebuildFacetCacheIncremental: vi.fn(),
        stopFacetBuild: vi.fn(),
        purgeDatabase: vi.fn(),
    },
}));

vi.mock('../../metadataParser', () => ({
    scanImageNative: scanImageNativeMock,
}));

vi.mock('../../runtime', () => ({
    isBrowserMockMode: browserMockModeMock,
}));

vi.mock('../../browserMockData', () => ({
    deleteBrowserMockImages: deleteBrowserMockImagesMock,
    getBrowserMockImages: getBrowserMockImagesMock,
    updateBrowserMockImage: updateBrowserMockImageMock,
}));

const dispatchMock = vi.fn(async (fn: () => Promise<unknown>) => fn());
const getDbMock = vi.fn();

const liveImportMetadata = {
    tool: GeneratorTool.INVOKEAI,
    model: 'Checkpoint',
    seed: 1,
    steps: 20,
    cfg: 7,
    sampler: 'euler',
    positivePrompt: 'prompt',
    negativePrompt: '',
};

vi.mock('../connection', () => ({
    dbMutex: {
        dispatch: (...args: unknown[]) => dispatchMock(...(args as [() => Promise<unknown>])),
    },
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

describe('imageRepo batch removal', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        browserMockModeMock.mockReturnValue(false);
        getBrowserMockImagesMock.mockReturnValue([]);
        const { commands } = await import('../../../bindings');
        const lifecycleResult = (ids: string[]) => ({
            affectedIds: ids,
            notFoundIds: [],
            membershipWarningIds: [],
            touchedResources: {
                checkpoints: [],
                loras: [],
                embeddings: [],
                hypernetworks: [],
                controlNets: [],
                ipAdapters: [],
                tools: [],
            },
        });
        vi.mocked(commands.removeImagesFromLibrary).mockImplementation(async (ids) => ({
            status: 'ok',
            data: lifecycleResult(ids),
        }));
        vi.mocked(commands.restoreRemovedImages).mockImplementation(async (ids) => ({
            status: 'ok',
            data: lifecycleResult(ids),
        }));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('surfaces native batch persistence failures so imports do not silently lose images', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const nativeError = new Error('backend refused batch');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockRejectedValue(nativeError);

        const { insertImagesBatch } = await import('../imageRepo');
        await expect(
            insertImagesBatch([
                {
                    id: 'C:/images/fails.png',
                    url: 'C:/images/fails.png',
                    thumbnailUrl: 'C:/thumbs/fails.webp',
                    filename: 'fails.png',
                    width: 512,
                    height: 512,
                    timestamp: 1700000000000,
                    metadata: liveImportMetadata,
                    isFavorite: false,
                },
            ])
        ).rejects.toThrow('backend refused batch');

        expect(errorSpy).toHaveBeenCalledWith('[DB] Rust batch insert failed', nativeError);
        errorSpy.mockRestore();
    });

    it('persists photo metadata probe failures so native retries remain eligible', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });

        const { insertImagesBatch } = await import('../imageRepo');
        await insertImagesBatch([
            {
                id: 'C:/images/photo.jpg',
                url: 'C:/images/photo.jpg',
                thumbnailUrl: 'C:/thumbs/photo.webp',
                filename: 'photo.jpg',
                width: 6240,
                height: 4160,
                timestamp: 1700000000000,
                metadata: liveImportMetadata,
                isFavorite: false,
                detectedSourceKind: 'other',
                photoMetadataError: 'Malformed EXIF directory',
            },
        ]);

        expect(commands.saveImagesBatch).toHaveBeenCalledWith([
            expect.objectContaining({ photoMetadataError: 'Malformed EXIF directory' }),
        ]);
    });

    it('uses browser mock data for repository reads and writes without touching native storage', async () => {
        browserMockModeMock.mockReturnValue(true);
        const promptMetadata = { ...liveImportMetadata, positivePrompt: 'prompt' };
        const makeBrowserImage = (image: Partial<AIImage> & Pick<AIImage, 'id'>): AIImage => ({
            id: image.id,
            url: image.url ?? image.id,
            thumbnailUrl: image.thumbnailUrl ?? '',
            filename: image.filename ?? image.id.split('/').pop() ?? image.id,
            width: image.width ?? 512,
            height: image.height ?? 512,
            timestamp: image.timestamp ?? 0,
            metadata: image.metadata ?? liveImportMetadata,
            isFavorite: image.isFavorite ?? false,
            isPinned: image.isPinned,
            isDeleted: image.isDeleted,
            isIntermediate: image.isIntermediate,
            fileSize: image.fileSize,
            notes: image.notes,
            boardId: image.boardId,
            groupId: image.groupId,
            invokeImageName: image.invokeImageName,
            invokeImageCategory: image.invokeImageCategory,
            invokeImageOrigin: image.invokeImageOrigin,
        });
        const browserImages = [
            makeBrowserImage({
                id: 'regular',
                timestamp: 40,
                fileSize: 123,
                isPinned: false,
                isDeleted: false,
                isIntermediate: false,
                metadata: promptMetadata,
                notes: 'note',
            }),
            makeBrowserImage({
                id: 'pinned',
                timestamp: 10,
                fileSize: 456,
                isFavorite: true,
                isPinned: true,
                isDeleted: false,
                isIntermediate: false,
                metadata: promptMetadata,
            }),
            makeBrowserImage({
                id: 'intermediate',
                timestamp: 60,
                fileSize: 1,
                isPinned: false,
                isDeleted: false,
                isIntermediate: true,
                metadata: promptMetadata,
            }),
            makeBrowserImage({
                id: 'grid',
                timestamp: 70,
                fileSize: 1,
                isPinned: false,
                isDeleted: false,
                isIntermediate: false,
                metadata: { ...promptMetadata, isGrid: true },
            }),
            makeBrowserImage({
                id: 'deleted',
                timestamp: 80,
                fileSize: 1,
                isPinned: false,
                isDeleted: true,
                isIntermediate: false,
                metadata: promptMetadata,
            }),
            makeBrowserImage({
                id: 'D:/Invoke/outputs/images/flat.png',
                timestamp: 5,
                fileSize: 1,
                isPinned: false,
                isDeleted: false,
                isIntermediate: false,
                metadata: promptMetadata,
            }),
            makeBrowserImage({
                id: 'D:/Invoke/outputs/images/sub/nested.png',
                timestamp: 4,
                fileSize: 1,
                isPinned: false,
                isDeleted: false,
                isIntermediate: false,
                metadata: promptMetadata,
            }),
            makeBrowserImage({
                id: 'invoke-control',
                timestamp: 1,
                fileSize: 1,
                isDeleted: false,
                isIntermediate: false,
                metadata: promptMetadata,
                invokeImageName: 'invoke-control.png',
                invokeImageCategory: 'control',
                invokeImageOrigin: 'internal',
            }),
        ];
        getBrowserMockImagesMock.mockReturnValue(browserImages);

        const {
            insertImage,
            insertImagesBatch,
            moveImagePathIdentities,
            rebuildFacetCache,
            rebuildFacetCacheIncremental,
            syncCollectionImages,
            updateImageMetadataFields,
            revertImageMetadata,
            updateImageNotesCol,
            isImageNew,
            getAllImages,
            getImagesByIds,
            getFlatInvokeImageIdsForRoot,
            getImageWithFullMetadata,
            toggleImagePin,
            toggleImageFavorite,
            setImageMasks,
            toggleImageIntermediate,
            updateImageWorkflow,
            updateImageWorkflowHint,
            updateFavorite,
            updatePinned,
            checkHiddenContentAvailability,
            clearAllThumbnailPaths,
            updateThumbnailPath,
            updateThumbnailPathsBatch,
            getExistingMetadata,
        } = await import('../imageRepo');

        await expect(insertImage(browserImages[0])).resolves.toBeUndefined();
        await expect(insertImagesBatch([browserImages[0]])).resolves.toBe(0);
        await expect(
            moveImagePathIdentities([
                { oldId: 'regular', newId: 'moved', thumbnailPath: 'thumb.webp', thumbnailSource: 'ambit' },
                { oldId: 'missing-source', newId: 'unused' },
                { oldId: 'pinned', newId: 'regular' },
            ])
        ).resolves.toEqual({ moved: 1, skippedTargetExists: 1, skippedSourceMissing: 1 });
        await expect(rebuildFacetCache()).resolves.toBe(0);
        await expect(rebuildFacetCacheIncremental('loras')).resolves.toBe(0);
        await expect(syncCollectionImages(['regular'])).resolves.toBeUndefined();
        await expect(updateImageMetadataFields('regular', { model: 'edited' })).resolves.toBeUndefined();
        await expect(updateImageMetadataFields('missing-source', { model: 'ignored' })).resolves.toBeUndefined();
        await expect(revertImageMetadata('regular')).resolves.toBeUndefined();
        await expect(updateImageNotesCol('regular', null)).resolves.toBeUndefined();
        await expect(isImageNew('regular')).resolves.toBe(false);
        await expect(isImageNew('new-image')).resolves.toBe(true);
        await expect(getAllImages(2, 0, true)).resolves.toEqual([browserImages[1], browserImages[0]]);
        await expect(getAllImages(undefined, 0, false, false, false, true)).resolves.toContain(browserImages[7]);
        await expect(getImagesByIds([])).resolves.toEqual([]);
        await expect(getImagesByIds(['regular', 'pinned'])).resolves.toEqual([browserImages[0], browserImages[1]]);
        await expect(getFlatInvokeImageIdsForRoot('D:/Invoke/')).resolves.toEqual(['D:/Invoke/outputs/images/flat.png']);
        await expect(getImageWithFullMetadata('regular')).resolves.toEqual(browserImages[0]);
        await expect(getImageWithFullMetadata('missing-source')).resolves.toBeNull();
        await expect(toggleImagePin('regular', true)).resolves.toBeUndefined();
        await expect(toggleImageFavorite('regular', true)).resolves.toBeUndefined();
        await expect(setImageMasks([{ id: 'regular', userMasked: null }])).resolves.toBeUndefined();
        await expect(toggleImageIntermediate('regular', true)).resolves.toBeUndefined();
        await expect(toggleImageIntermediate('missing-source', true)).resolves.toBeUndefined();
        await expect(updateImageWorkflow('regular', '{"nodes":[]}')).resolves.toBeUndefined();
        await expect(updateImageWorkflow('missing-source', '{"nodes":[]}')).resolves.toBeUndefined();
        await expect(updateImageWorkflowHint('regular', true)).resolves.toBeUndefined();
        await expect(updateImageWorkflowHint('missing-source', true)).resolves.toBeUndefined();
        await expect(updateFavorite('regular', true)).resolves.toBeUndefined();
        await expect(updatePinned('regular', true)).resolves.toBeUndefined();
        await expect(checkHiddenContentAvailability()).resolves.toEqual({
            hasIntermediates: true,
            hasGrids: true,
            hasInvokeImageAssets: true,
        });
        await expect(clearAllThumbnailPaths()).resolves.toBe(0);
        await expect(updateThumbnailPath('regular', 'thumb.webp')).resolves.toBeUndefined();
        await expect(
            updateThumbnailPathsBatch([{ id: 'regular', thumbnailPath: 'thumb.webp', microThumbnail: 'data', thumbnailSource: 'ambit' }])
        ).resolves.toBeUndefined();
        await expect(getExistingMetadata([])).resolves.toEqual(new Map());

        const existingMetadata = await getExistingMetadata(['regular', 'missing-source']);
        expect(existingMetadata.get('regular')).toEqual({
            timestamp: 40,
            fileSize: 123,
            metadataJson: JSON.stringify(promptMetadata),
            isFavorite: false,
            isPinned: false,
            boardId: undefined,
            groupId: undefined,
            notes: 'note',
            detectedSourceKind: 'generated',
            sourceKindOverride: undefined,
            photoMetadata: undefined,
            captureWallTimeMs: undefined,
        });
        expect(existingMetadata.has('missing-source')).toBe(false);

        expect(updateBrowserMockImageMock).toHaveBeenCalledWith('regular', {
            id: 'moved',
            url: 'moved',
            thumbnailUrl: 'thumb.webp',
            thumbnailSource: 'ambit',
            isMissing: false,
        });
        expect(updateBrowserMockImageMock).toHaveBeenCalledWith('regular', {
            metadata: expect.objectContaining({ positivePrompt: 'prompt', model: 'edited' }),
        });
        expect(updateBrowserMockImageMock).toHaveBeenCalledWith('regular', {
            metadata: expect.objectContaining({ positivePrompt: 'prompt', workflowJson: '{"nodes":[]}', hasWorkflowHint: true }),
        });
        expect(updateBrowserMockImageMock).toHaveBeenCalledWith('regular', {
            thumbnailUrl: 'thumb.webp',
            microThumbnail: 'data',
            thumbnailSource: 'ambit',
        });
        expect(getDbMock).not.toHaveBeenCalled();
    });

    it('continues existing-metadata lookups after a chunk query fails', async () => {
        const ids = Array.from({ length: 901 }, (_, index) => `C:/images/${index}.png`);
        const db = {
            select: vi.fn(async (_sql: string, params: string[]) => {
                if (params.includes('C:/images/0.png')) {
                    throw new Error('sqlite busy');
                }
                return [
                    {
                        id: 'C:/images/900.png',
                        timestamp: 1700000000000,
                        file_size: 2048,
                        metadata_json: JSON.stringify(liveImportMetadata),
                        is_favorite: 1,
                        is_pinned: 0,
                        board_id: null,
                        group_id: 'group-a',
                        notes: null,
                    },
                ];
            }),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const { getExistingMetadata } = await import('../imageRepo');
        const metadata = await getExistingMetadata(ids);

        expect(metadata.get('C:/images/900.png')).toEqual({
            timestamp: 1700000000000,
            fileSize: 2048,
            metadataJson: JSON.stringify(liveImportMetadata),
            isFavorite: true,
            isPinned: false,
            boardId: undefined,
            groupId: 'group-a',
            notes: undefined,
        });
        expect(errorSpy).toHaveBeenCalledWith('[DB] Failed to fetch existing metadata', expect.any(Error));
        errorSpy.mockRestore();
    });

    it('skips user_masked cleanup when imported records do not contain default-visible overrides', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.toLowerCase();
                if (normalizedSql.includes('count(*) as count')) return [{ count: 0 }];
                if (normalizedSql.includes('select 1 from images where ifnull(is_intermediate_gen')) return [{ 1: 1 }];
                if (normalizedSql.includes('select 1 from images where ifnull(is_grid_gen')) return [];
                if (normalizedSql.includes('select 1 from images where is_invoke_asset_gen')) return [{ 1: 1 }];
                if (sql.includes('FROM scoped_images')) {
                    return [{ id: 'C:/images/a.png', metadata_json: JSON.stringify(liveImportMetadata), timestamp: 1 }];
                }
                return [];
            }),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });

        const { insertImagesBatch } = await import('../imageRepo');
        await insertImagesBatch([
            {
                id: 'C:/images/live.png',
                url: 'C:/images/live.png',
                thumbnailUrl: 'C:/thumbs/live.webp',
                filename: 'live.png',
                width: 512,
                height: 512,
                timestamp: 1700000000000,
                metadata: liveImportMetadata,
                isFavorite: false,
            },
        ]);

        expect(db.execute).not.toHaveBeenCalled();
    });

    it('does not persist an empty raw chunk map as reparsable metadata', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });

        const { insertImagesBatch } = await import('../imageRepo');
        await insertImagesBatch([
            {
                id: 'C:/images/no-metadata.jpeg',
                url: 'C:/images/no-metadata.jpeg',
                thumbnailUrl: 'C:/thumbs/no-metadata.webp',
                filename: 'no-metadata.jpeg',
                width: 512,
                height: 512,
                timestamp: 1700000000000,
                metadata: {
                    tool: GeneratorTool.UNKNOWN,
                    model: 'Unknown',
                    steps: 0,
                    cfg: 0,
                    sampler: '',
                    positivePrompt: '',
                    negativePrompt: '',
                },
                originalChunks: {},
                isFavorite: false,
            },
        ]);

        const [records] = vi.mocked(commands.saveImagesBatch).mock.calls[0];
        expect(records[0].originalMetadataJson).toBeNull();
    });

    it('keeps the scalar seed synchronized when metadata fields are patched', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { updateImageMetadataFields } = await import('../imageRepo');
        await updateImageMetadataFields('C:/images/zero.png', { seed: 0 });

        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining(', seed = $2'), [0, 0, 'C:/images/zero.png']);
    });

    it('keeps the lightweight video generation mode synchronized with overrides', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { updateImageMetadataFields } = await import('../imageRepo');
        await updateImageMetadataFields('C:/videos/clip.webm', {
            generationMode: 'guided_video',
            generationType: 'guided_video',
        });

        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining(', generation_type = $3'), [
            'guided_video',
            'guided_video',
            'guided_video',
            'C:/videos/clip.webm',
        ]);
    });

    it('restores a genuine zero seed into both JSON and the scalar column', async () => {
        const originalMetadata = {
            ...liveImportMetadata,
            seed: 0,
        };
        const db = {
            select: vi.fn(async () => [
                {
                    original_parsed_json: JSON.stringify(originalMetadata),
                },
            ]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { revertImageMetadata } = await import('../imageRepo');
        await revertImageMetadata('C:/images/zero.png');

        const [, params] = db.execute.mock.calls[0] as [string, unknown[]];
        expect(db.execute.mock.calls[0][0]).toContain('seed = ?');
        expect(params).toContain(0);
    });

    it('restores the scalar video generation mode from the parsed baseline', async () => {
        const db = {
            select: vi.fn(async () => [
                {
                    original_parsed_json: JSON.stringify({
                        ...liveImportMetadata,
                        generationType: 'text_to_video',
                        generationMode: 'text_to_video',
                    }),
                },
            ]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { revertImageMetadata } = await import('../imageRepo');
        await revertImageMetadata('C:/videos/clip.webm');

        const [sql, params] = db.execute.mock.calls[0] as [string, unknown[]];
        expect(sql).toContain('generation_type = ?');
        expect(params.at(-2)).toBe('text_to_video');
    });

    it('limits user_masked cleanup to imported record ids when default-visible overrides are present', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });

        const { insertImagesBatch } = await import('../imageRepo');
        await insertImagesBatch([
            {
                id: 'C:/images/live-visible.png',
                url: 'C:/images/live-visible.png',
                thumbnailUrl: 'C:/thumbs/live-visible.webp',
                filename: 'live-visible.png',
                width: 512,
                height: 512,
                timestamp: 1700000000000,
                metadata: liveImportMetadata,
                isFavorite: false,
                userMasked: false,
            },
        ]);

        expect(db.execute).toHaveBeenCalledTimes(1);
        expect(db.execute).toHaveBeenCalledWith(
            expect.stringContaining('UPDATE images SET user_masked = NULL WHERE user_masked = 0 AND id IN (?)'),
            ['C:/images/live-visible.png']
        );
    });

    it('loads full metadata columns for ID lookups used by sync flows', async () => {
        const id = 'C:/images/synced.png';
        const metadata = {
            tool: 'InvokeAI',
            model: 'Invoke Model',
            seed: 123,
            steps: 24,
            cfg: 6.5,
            sampler: 'dpmpp',
            positivePrompt: 'edited prompt',
            negativePrompt: '',
            workflowJson: '{"nodes":[]}',
            loras: ['detail.safetensors'],
        };
        const originalMetadata = {
            ...metadata,
            positivePrompt: 'original prompt',
            workflowJson: undefined,
            loras: undefined,
        };
        const originalChunks = {
            invokeai_metadata: JSON.stringify({ positive_prompt: 'raw prompt' }),
        };
        const originalState = {
            isFavorite: true,
            isPinned: false,
            boardId: 'board-a',
        };

        const db = {
            select: vi.fn(async () => [
                {
                    id,
                    path: id,
                    width: 512,
                    height: 768,
                    file_size: 2048,
                    file_hash: 'hash-a',
                    timestamp: 1700000000000,
                    thumbnail_path: 'C:/thumbs/synced.webp',
                    micro_thumbnail: null,
                    thumbnail_source: 'ambit',
                    is_favorite: 1,
                    is_pinned: 0,
                    is_deleted: 0,
                    is_missing: 0,
                    is_corrupt: 0,
                    user_masked: null,
                    group_id: null,
                    board_id: 'board-a',
                    notes: null,
                    is_intermediate_gen: 0,
                    is_grid_gen: 0,
                    model_name: 'Invoke Model',
                    model_hash: 'hash-model',
                    tool: 'InvokeAI',
                    resolved_model_name: 'Invoke Model',
                    steps: 24,
                    cfg: 6.5,
                    sampler: 'dpmpp',
                    generation_type: 'txt2img',
                    positive_prompt: 'edited prompt',
                    negative_prompt: '',
                    metadata_json: JSON.stringify(metadata),
                    original_metadata_json: JSON.stringify(originalChunks),
                    original_parsed_json: JSON.stringify(originalMetadata),
                    original_state_json: JSON.stringify(originalState),
                },
            ]),
            execute: vi.fn(),
        };

        getDbMock.mockResolvedValue(db);

        const { getImagesByIds } = await import('../imageRepo');
        const images = await getImagesByIds([id]);

        const selectCalls = db.select.mock.calls as unknown as [string, unknown[]?][];
        const sql = selectCalls[0]?.[0];
        expect(sql).toBeDefined();
        expect(sql).toContain('FROM scoped_images AS images');
        expect(sql).toContain('images.metadata_json');
        expect(sql).toContain('images.original_metadata_json');
        expect(sql).toContain('images.original_parsed_json');
        expect(sql).toContain('images.original_state_json');
        expect(images[0].metadata.positivePrompt).toBe('edited prompt');
        expect(images[0].metadata.workflowJson).toBe('{"nodes":[]}');
        expect(images[0].metadata.loras).toEqual(['detail.safetensors']);
        expect(images[0].originalMetadata?.positivePrompt).toBe('original prompt');
        expect(images[0].originalChunks?.invokeai_metadata).toBe(JSON.stringify({ positive_prompt: 'raw prompt' }));
        expect(images[0].originalState).toEqual(originalState);

        await getImagesByIds([id], { includeOwnerHidden: true });
        expect((db.select.mock.calls as unknown as [string, unknown[]?][])[1]?.[0]).toContain('FROM images AS images');

        // Read for a whole selection at once, so the large metadata must stay out.
        await getImagesByIds([id], { light: true });
        const lightSql = (db.select.mock.calls as unknown as [string, unknown[]?][])[2]?.[0];
        expect(lightSql).toContain('images.is_favorite, images.is_pinned');
        expect(lightSql).not.toContain('metadata_json');
    });

    it('finds only flat InvokeAI image rows for stale path repair', async () => {
        const db = {
            select: vi.fn(async () => [{ id: 'D:/Invoke/outputs/images/old.png' }]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { getFlatInvokeImageIdsForRoot } = await import('../imageRepo');
        const ids = await getFlatInvokeImageIdsForRoot('D:/Invoke');

        expect(ids).toEqual(['D:/Invoke/outputs/images/old.png']);
        expect(db.select).toHaveBeenCalledWith(expect.stringContaining("instr(substr(id, ?), '/') = 0"), [
            'D:/Invoke/outputs/images/%',
            'D:/Invoke/outputs/images/'.length + 1,
        ]);
    });

    it('chunks multi-image library removal so large selections do not exceed sqlite parameter limits', async () => {
        const ids = Array.from({ length: 1001 }, (_, index) => `C:/images/${index}.png`);
        const imageRowsById = new Map(
            ids.map((id, index) => [
                id,
                {
                    id,
                    path: id,
                    width: 512,
                    height: 512,
                    file_size: 1024 + index,
                    timestamp: 1700000000000 + index,
                    metadata_json: JSON.stringify({ model: 'test', tool: 'ComfyUI' }),
                    thumbnail_path: `C:/thumbs/${index}.webp`,
                    micro_thumbnail: null,
                    thumbnail_source: 'ambit',
                    is_favorite: 0,
                    is_pinned: 0,
                    is_missing: 0,
                    user_masked: null,
                    group_id: null,
                    board_id: null,
                    notes: null,
                    original_metadata_json: null,
                    original_parsed_json: null,
                    original_state_json: null,
                    is_corrupt: 0,
                    invoke_image_name: `${index}.png`,
                    invoke_image_category: 'control',
                    invoke_image_origin: 'internal',
                },
            ])
        );
        const membershipRowsById = new Map(ids.map((id) => [id, [{ image_id: id, collection_id: 'collection-a' }]]));
        const removedRows = new Map<
            string,
            {
                id: string;
                invokeImageName: string | null;
                invokeImageCategory: string | null;
                invokeImageOrigin: string | null;
                collectionIdsJson: string | null;
            }
        >();
        const deletedImageIds = new Set<string>();

        const enforceParamLimit = (params: unknown[] = []) => {
            if (params.length > 900) {
                throw new Error(`too many SQL variables: ${params.length}`);
            }
        };

        const db = {
            select: vi.fn(async (sql: string, params: string[] = []) => {
                enforceParamLimit(params);
                if (sql.includes('FROM scoped_images')) {
                    return params.map((id) => imageRowsById.get(id)).filter(Boolean);
                }
                if (sql.includes('FROM collection_images')) {
                    return params.flatMap((id) => membershipRowsById.get(id) ?? []);
                }
                return [];
            }),
            execute: vi.fn(async (sql: string, params: unknown[] = []) => {
                enforceParamLimit(params);

                if (sql.includes('INSERT OR REPLACE INTO removed_images')) {
                    removedRows.set(params[0] as string, {
                        id: params[0] as string,
                        invokeImageName: (params[21] as string | null) ?? null,
                        invokeImageCategory: (params[22] as string | null) ?? null,
                        invokeImageOrigin: (params[23] as string | null) ?? null,
                        collectionIdsJson: (params[27] as string | null) ?? null,
                    });
                    return;
                }

                if (sql.startsWith('DELETE FROM images WHERE id IN')) {
                    for (const id of params as string[]) {
                        deletedImageIds.add(id);
                    }
                }
            }),
        };

        getDbMock.mockResolvedValue(db);

        const { removeImagesFromLibrary } = await import('../imageRepo');

        await expect(removeImagesFromLibrary(ids)).resolves.toMatchObject({ affectedIds: ids });
        const { commands } = await import('../../../bindings');
        expect(commands.removeImagesFromLibrary).toHaveBeenCalledWith(ids);
        expect(dispatchMock).not.toHaveBeenCalled();
        expect(db.select).not.toHaveBeenCalled();
        expect(db.execute).not.toHaveBeenCalled();
    });

    it('never removes requested ids that are outside the active owner scope', async () => {
        const visibleId = 'C:/images/visible.png';
        const hiddenId = 'C:/images/hidden.png';
        const db = {
            select: vi.fn(async (sql: string) => {
                if (sql.includes('FROM scoped_images')) {
                    return [
                        {
                            id: visibleId,
                            path: visibleId,
                            timestamp: 1,
                            metadata_json: '{}',
                            invoke_scope_hidden: 0,
                        },
                    ];
                }
                return [];
            }),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.removeImagesFromLibrary).mockResolvedValueOnce({
            status: 'ok',
            data: {
                affectedIds: [visibleId],
                notFoundIds: [hiddenId],
                membershipWarningIds: [],
                touchedResources: {
                    checkpoints: [],
                    loras: [],
                    embeddings: [],
                    hypernetworks: [],
                    controlNets: [],
                    ipAdapters: [],
                    tools: [],
                },
            },
        });

        const { removeImagesFromLibrary } = await import('../imageRepo');
        const result = await removeImagesFromLibrary([visibleId, hiddenId]);

        expect(result.affectedIds).toEqual([visibleId]);
        expect(result.notFoundIds).toEqual([hiddenId]);
        expect(db.select).not.toHaveBeenCalled();
        expect(db.execute).not.toHaveBeenCalled();
    });

    it('inserts a single image and syncs its board membership', async () => {
        const db = {
            select: vi.fn(async () => []),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });

        const { insertImage } = await import('../imageRepo');
        await insertImage({
            id: 'C:\\images\\boarded.png',
            url: 'C:\\images\\boarded.png',
            thumbnailUrl: 'asset://C:/thumbs/boarded.webp',
            filename: 'boarded.png',
            width: 640,
            height: 480,
            timestamp: 1700000000000,
            metadata: liveImportMetadata,
            isFavorite: true,
            boardId: 'board-a',
        });

        expect(commands.saveImagesBatch).toHaveBeenCalledWith([
            expect.objectContaining({
                id: 'C:/images/boarded.png',
                path: 'C:/images/boarded.png',
                thumbnailPath: 'C:/thumbs/boarded.webp',
                isFavorite: true,
                boardId: 'board-a',
            }),
        ]);
        expect(db.execute).toHaveBeenCalledWith('INSERT OR IGNORE INTO collection_images (collection_id, image_id) VALUES (?, ?)', [
            'board-a',
            'C:/images/boarded.png',
        ]);
    });

    it('skips path identity moves that are empty or normalize to the same path', async () => {
        const { commands } = await import('../../../bindings');
        const { moveImagePathIdentities } = await import('../imageRepo');

        await expect(moveImagePathIdentities([])).resolves.toEqual({
            moved: 0,
            skippedTargetExists: 0,
            skippedSourceMissing: 0,
        });
        await expect(
            moveImagePathIdentities([
                {
                    oldId: 'C:/images/same.png',
                    newId: 'C:\\images\\same.png',
                },
            ])
        ).resolves.toEqual({
            moved: 0,
            skippedTargetExists: 0,
            skippedSourceMissing: 0,
        });

        expect(commands.moveImagePathIdentities).not.toHaveBeenCalled();
    });

    it('normalizes facet type aliases before invoking incremental cache rebuilds', async () => {
        invokeMock.mockResolvedValue(7);

        const { rebuildFacetCacheIncrementalBatchStrict } = await import('../imageRepo');
        await expect(rebuildFacetCacheIncrementalBatchStrict(['ip_adapters', 'control_nets', 'bogus', 'loras'])).resolves.toBe(7);

        expect(invokeMock).toHaveBeenCalledWith('rebuild_facet_cache_incremental_batch', {
            facetTypes: ['loras', 'controlNets', 'ipAdapters'],
            buildId: null,
        });
    });

    // #533: a switch or Cancel must stop the native build, not wait for it to finish.
    it('stops a pending facet build by its id when its signal aborts, and reports the stop as Aborted', async () => {
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.stopFacetBuild).mockResolvedValue(undefined);
        let rejectBuild: (error: Error) => void = () => undefined;
        invokeMock.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectBuild = reject;
                })
        );
        const { rebuildFacetCacheIncrementalBatchStrict } = await import('../imageRepo');
        const controller = new AbortController();

        const build = rebuildFacetCacheIncrementalBatchStrict(['loras'], { signal: controller.signal });
        await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
        const buildId = (invokeMock.mock.calls[0][1] as { buildId: string }).buildId;
        expect(buildId).toEqual(expect.any(String));
        expect(commands.stopFacetBuild).not.toHaveBeenCalled();

        controller.abort();
        expect(commands.stopFacetBuild).toHaveBeenCalledWith(buildId);
        rejectBuild(new Error('Facet build was stopped.'));
        await expect(build).rejects.toThrow('Aborted');
    });

    it('sends no stop for a facet build that already finished, and none without a signal', async () => {
        const { commands } = await import('../../../bindings');
        invokeMock.mockResolvedValue(4);
        const { refreshFacetCacheForResourcesStrict, rebuildFacetCacheIncrementalBatchStrict } = await import('../imageRepo');
        const controller = new AbortController();
        const resources = {
            checkpoints: ['Model'],
            loras: [],
            embeddings: [],
            hypernetworks: [],
            controlNets: [],
            ipAdapters: [],
            tools: [],
        };

        await expect(refreshFacetCacheForResourcesStrict(resources, { signal: controller.signal })).resolves.toBe(4);
        controller.abort();
        expect(commands.stopFacetBuild).not.toHaveBeenCalled();

        await expect(rebuildFacetCacheIncrementalBatchStrict(['loras'])).resolves.toBe(4);
        expect(invokeMock).toHaveBeenLastCalledWith('rebuild_facet_cache_incremental_batch', { facetTypes: ['loras'], buildId: null });
    });

    it('does not start a facet build whose signal has already aborted', async () => {
        const { commands } = await import('../../../bindings');
        const { rebuildFacetCacheStrict } = await import('../imageRepo');
        const controller = new AbortController();
        controller.abort();

        await expect(rebuildFacetCacheStrict({ signal: controller.signal })).rejects.toThrow('Aborted');
        expect(commands.rebuildFacetCache).not.toHaveBeenCalled();
    });

    it('does not invoke incremental cache rebuilds when all requested facet types are invalid', async () => {
        const { rebuildFacetCacheIncrementalBatchStrict } = await import('../imageRepo');

        await expect(rebuildFacetCacheIncrementalBatchStrict(['bogus'])).resolves.toBe(0);

        expect(invokeMock).not.toHaveBeenCalled();
    });

    it('syncs only requested image ids into board collection memberships', async () => {
        const db = {
            select: vi.fn(async () => []),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { syncCollectionImages } = await import('../imageRepo');
        await syncCollectionImages(['C:/images/a.png', 'C:/images/b.png']);

        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining('AND id IN (?,?)'), ['C:/images/a.png', 'C:/images/b.png']);
        expect(db.execute.mock.calls[0][0]).toContain('invoke_scope_hidden = 0');
        expect(db.execute.mock.calls[0][0]).toContain('invoke_board_membership_snapshot');
        expect(db.execute.mock.calls[0][0]).toContain('invoke_board_membership_exclusions');
        expect(db.execute.mock.calls[0][0]).toContain('invoke_board_membership_additions');
        expect(db.execute.mock.calls[0][0]).not.toContain('collection.invoke_owner_id IS images.invoke_owner_id');
        expect(db.execute.mock.calls[0][0]).not.toContain('SELECT board_id, id');
        expect(db.select).toHaveBeenCalledWith(expect.stringContaining('FROM collection_images'), ['C:/images/a.png', 'C:/images/b.png']);
    });

    it('syncs all board-linked images without invalidating smart collection thumbnail caches', async () => {
        const db = {
            select: vi.fn(async () => []),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { syncCollectionImages } = await import('../imageRepo');
        await syncCollectionImages();

        expect(db.execute).toHaveBeenCalledWith(expect.not.stringContaining('AND id IN'), []);
        const cacheUpdateSql = db.execute.mock.calls
            .map(([query]) => query as string)
            .find((query) => query.includes('UPDATE collections'));
        expect(cacheUpdateSql).toContain("source = 'invoke'");
        expect(cacheUpdateSql).toContain('filter_state IS NULL');
        expect(db.select).not.toHaveBeenCalled();
    });

    it('serializes array metadata updates and keeps denormalized columns synchronized', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { updateImageMetadataFields } = await import('../imageRepo');
        await updateImageMetadataFields('C:/images/meta.png', {
            loras: ['detail'],
            tool: GeneratorTool.COMFYUI,
            positivePrompt: 'prompt',
            negative_prompt: '',
            model: 'Checkpoint',
        });

        const [sql, params] = db.execute.mock.calls[0] as [string, unknown[]];
        expect(sql).toContain("json_set(COALESCE(metadata_json, '{}'), '$.loras', json($1))");
        expect(sql).toContain("'$.fieldSources.tool', 'user_override'");
        expect(sql).toContain(', tool = $6');
        expect(sql).toContain(', positive_prompt = $7');
        expect(sql).toContain(', negative_prompt = $8');
        expect(sql).toContain(', resolved_model_name = $9');
        expect(params).toEqual([
            JSON.stringify(['detail']),
            GeneratorTool.COMFYUI,
            'prompt',
            '',
            'Checkpoint',
            GeneratorTool.COMFYUI,
            'prompt',
            null,
            'Checkpoint',
            'C:/images/meta.png',
        ]);
    });

    it('clears metadata overrides when no original parsed metadata is available', async () => {
        const db = {
            select: vi.fn(async () => [{ original_parsed_json: null }]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { revertImageMetadata } = await import('../imageRepo');
        await revertImageMetadata('C:/images/no-original.png');

        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining('SET metadata_json = NULL'), ['C:/images/no-original.png']);
    });

    // What these writes store is covered in scopedImageWrites.integration.test.ts, which runs the SQL.
    it('rejects hidden workflow targets', async () => {
        getDbMock.mockResolvedValue({ execute: vi.fn(async () => ({ rowsAffected: 0 })) });

        const { updateImageWorkflow, updateImageWorkflowHint } = await import('../imageRepo');
        await expect(updateImageWorkflow('C:/images/missing-workflow.png', '{"nodes":[]}')).rejects.toThrow('not found');
        await expect(updateImageWorkflowHint('C:/images/missing-hint.png', true)).rejects.toThrow('not found');
    });

    it('retries thumbnail path updates once when SQLite is briefly locked', async () => {
        const db = {
            select: vi.fn(async () => []),
            execute: vi.fn().mockRejectedValueOnce(new Error('database is locked')).mockResolvedValue(undefined),
        };
        getDbMock.mockResolvedValue(db);

        const { updateThumbnailPathsBatch } = await import('../imageRepo');
        await updateThumbnailPathsBatch([
            {
                id: 'C:/images/thumb.png',
                thumbnailPath: 'C:/thumbs/thumb.webp',
                microThumbnail: 'data:image/webp;base64,abc',
                thumbnailSource: 'ambit',
            },
        ]);

        expect(db.execute).toHaveBeenCalledTimes(2);
        expect(db.execute).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE images'), [
            'C:/thumbs/thumb.webp',
            'data:image/webp;base64,abc',
            'ambit',
            'ambit',
            'ambit',
            'ambit',
            'ambit',
            'C:/images/thumb.png',
        ]);
    });

    it('handles empty and partially failing thumbnail path batches without throwing', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const db = {
            select: vi.fn(async () => []),
            execute: vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined),
        };
        getDbMock.mockResolvedValue(db);

        const { updateThumbnailPathsBatch } = await import('../imageRepo');
        await updateThumbnailPathsBatch([]);
        expect(getDbMock).not.toHaveBeenCalled();

        await updateThumbnailPathsBatch([
            {
                id: 'C:/images/fail.png',
                thumbnailPath: 'C:/thumbs/fail.webp',
                microThumbnail: null,
                thumbnailSource: 'ambit',
            },
            {
                id: 'C:/images/external.png',
                thumbnailPath: 'C:/thumbs/external.webp',
                thumbnailSource: 'external',
            },
        ]);

        expect(db.execute).toHaveBeenCalledTimes(2);
        expect(db.execute).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE images'), [
            'C:/thumbs/external.webp',
            null,
            'external',
            'external',
            'external',
            'external',
            'external',
            'C:/images/external.png',
        ]);
        expect(console.warn).toHaveBeenCalledWith('[DB] Thumbnail update failed for C:/images/fail.png:', 'disk full');
        expect(console.warn).toHaveBeenCalledWith('[DB] 1 thumbnail updates failed');
    });

    it('wraps full and incremental facet rebuild failures for non-strict callers', async () => {
        const { commands } = await import('../../../bindings');
        const {
            rebuildFacetCache,
            rebuildFacetCacheStrict,
            rebuildFacetCacheIncremental,
            rebuildFacetCacheIncrementalBatch,
            refreshFacetCacheForResourcesStrict,
            rebuildThumbnailFacetCache,
        } = await import('../imageRepo');

        vi.mocked(commands.rebuildFacetCache).mockResolvedValueOnce({ status: 'ok', data: 5 });
        await expect(rebuildFacetCache()).resolves.toBe(5);
        await expect(rebuildFacetCacheStrict()).rejects.toThrow();

        invokeMock
            .mockResolvedValueOnce(3)
            .mockRejectedValueOnce(new Error('incremental failed'))
            .mockResolvedValueOnce(2)
            .mockResolvedValueOnce(6);

        await expect(rebuildFacetCacheIncremental('control_nets')).resolves.toBe(3);
        await expect(rebuildFacetCacheIncrementalBatch(['loras'])).resolves.toBe(0);
        await expect(
            refreshFacetCacheForResourcesStrict({
                checkpoints: ['Model'],
                loras: [],
                embeddings: [],
                hypernetworks: [],
                controlNets: [],
                ipAdapters: [],
                tools: [],
            })
        ).resolves.toBe(2);
        await expect(rebuildThumbnailFacetCache()).resolves.toBeUndefined();

        expect(invokeMock).toHaveBeenCalledWith('rebuild_facet_cache_incremental_batch', {
            facetTypes: ['controlNets'],
            buildId: null,
        });
        expect(invokeMock).toHaveBeenCalledWith('refresh_facet_cache_for_resources', {
            touches: {
                checkpoints: ['Model'],
                loras: [],
                embeddings: [],
                hypernetworks: [],
                controlNets: [],
                ipAdapters: [],
                tools: [],
            },
            buildId: null,
        });
    });

    it('updates simple image flags through their narrow SQL helpers', async () => {
        const db = {
            select: vi.fn(async (sql: string) => {
                const normalizedSql = sql.toLowerCase();
                if (normalizedSql.includes('count(*) as count')) return [{ count: 0 }];
                if (normalizedSql.includes('select 1') && normalizedSql.includes('ifnull(is_intermediate_gen')) return [{ 1: 1 }];
                if (normalizedSql.includes('select 1') && normalizedSql.includes('ifnull(is_grid_gen')) return [];
                if (sql.includes('FROM scoped_images')) {
                    return [{ id: 'C:/images/a.png', metadata_json: JSON.stringify(liveImportMetadata), timestamp: 1 }];
                }
                return [];
            }),
            execute: vi.fn().mockResolvedValue({ rowsAffected: 1 }),
        };
        getDbMock.mockResolvedValue(db);

        const {
            updateImageNotesCol,
            isImageNew,
            getAllImages,
            toggleImagePin,
            toggleImageFavorite,
            setImageMasks,
            toggleImageIntermediate,
            updateFavorite,
            updatePinned,
            checkHiddenContentAvailability,
            updateThumbnailPath,
        } = await import('../imageRepo');

        await updateImageNotesCol('C:/images/note.png', 'note');
        await expect(isImageNew('C:/images/new.png')).resolves.toBe(true);
        await expect(getAllImages(10, 5, true, true, false)).resolves.toHaveLength(1);
        await toggleImagePin('C:/images/pin.png', true);
        await toggleImageFavorite('C:/images/fav.png', false);
        await setImageMasks([{ id: 'C:/images/mask.png', userMasked: null }]);
        await toggleImageIntermediate('C:/images/intermediate.png', true);
        await updateFavorite('C:/images/update-fav.png', true);
        await updatePinned('C:/images/update-pin.png', false);
        await expect(checkHiddenContentAvailability()).resolves.toEqual({
            hasIntermediates: true,
            hasGrids: false,
            hasInvokeImageAssets: true,
        });
        await updateThumbnailPath('C:/images/thumb.png', 'C:/thumbs/thumb.webp');

        const sqlCalls = db.execute.mock.calls.map(([sql]) => String(sql));
        expect(sqlCalls).toContain(
            'UPDATE images SET notes = ? WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)'
        );
        expect(sqlCalls).toContain(
            'UPDATE images SET is_pinned = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)'
        );
        expect(sqlCalls).toContain(
            'UPDATE images SET is_favorite = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)'
        );
        expect(
            sqlCalls.some(
                (sql) =>
                    sql.startsWith('UPDATE images SET user_masked = target.value') &&
                    sql.includes('EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)')
            )
        ).toBe(true);
        expect(sqlCalls).toContain(
            "UPDATE images SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.isIntermediate', $1, '$.fieldSources.isIntermediate', 'user_override') WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)"
        );
        expect(sqlCalls).toContain(
            'UPDATE images SET is_favorite = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)'
        );
        expect(sqlCalls).toContain(
            'UPDATE images SET is_pinned = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)'
        );
        expect(sqlCalls.some((sql) => sql.includes('DELETE FROM images'))).toBe(false);
        expect(sqlCalls).toContain(
            'UPDATE images SET thumbnail_path = ?, thumbnail_source = ?, thumbnail_version = 2, thumbnail_failure_count = 0, thumbnail_last_error = NULL, thumbnail_last_attempt_at = NULL WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)'
        );
    });

    it('rejects a thumbnail write when the image became hidden after it was queued', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn().mockResolvedValue({ rowsAffected: 0 }),
        };
        getDbMock.mockResolvedValue(db);

        const { updateThumbnailPath } = await import('../imageRepo');
        await expect(updateThumbnailPath('hidden-owner-image', 'thumb.webp')).rejects.toThrow(
            'Thumbnail update failed because the asset was not found'
        );
        expect(db.execute.mock.calls[0][0]).toContain('EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)');
    });

    it('preserves verbatim video identities for user-facing mutations', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn().mockResolvedValue({ rowsAffected: 1 }),
        };
        getDbMock.mockResolvedValue(db);
        const verbatimId = '\\\\?\\C:\\videos\\clip.mp4';
        const canonicalId = '//?/C:/videos/clip.mp4';
        const { updateImageNotesCol, toggleImagePin, toggleImageFavorite, setImageMasks, updateVideoPlaybackStatus } =
            await import('../imageRepo');

        await updateImageNotesCol(verbatimId, 'motion reference');
        await toggleImagePin(verbatimId, true);
        await toggleImageFavorite(verbatimId, true);
        await setImageMasks([{ id: verbatimId, userMasked: false }]);
        await updateVideoPlaybackStatus(verbatimId, 'playable');

        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET notes = ? WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            ['motion reference', canonicalId]
        );
        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET is_pinned = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            [1, canonicalId]
        );
        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET is_favorite = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            [1, canonicalId]
        );
        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining('UPDATE images SET user_masked = target.value'), [
            JSON.stringify({ [canonicalId]: 0 }),
        ]);
        expect(db.execute).toHaveBeenCalledWith(
            "UPDATE images SET playback_status = ? WHERE id = ? AND media_type = 'video' AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)",
            ['playable', canonicalId]
        );
    });

    it('rejects user-facing mutations when the asset identity matches no row', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn().mockResolvedValue({ rowsAffected: 0 }),
        };
        getDbMock.mockResolvedValue(db);
        const {
            updateImageMetadataFields,
            updateImageNotesCol,
            toggleImagePin,
            toggleImageFavorite,
            setImageMasks,
            toggleImageIntermediate,
            updateVideoPlaybackStatus,
            updateFavorite,
            updatePinned,
        } = await import('../imageRepo');

        await expect(updateImageMetadataFields('C:/hidden.mp4', { model: 'hidden' })).rejects.toThrow('asset was not found');
        await expect(updateImageNotesCol('C:/hidden.mp4', 'note')).rejects.toThrow('asset was not found');
        await expect(toggleImagePin('C:/hidden.mp4', true)).rejects.toThrow('asset was not found');
        await expect(toggleImageFavorite('C:/hidden.mp4', true)).rejects.toThrow('asset was not found');
        await expect(setImageMasks([{ id: 'C:/hidden.mp4', userMasked: true }])).rejects.toThrow('assets were not found');
        await expect(toggleImageIntermediate('C:/hidden.mp4', true)).rejects.toThrow('asset was not found');
        await expect(updateVideoPlaybackStatus('C:/hidden.mp4', 'playable')).rejects.toThrow('asset was not found');
        await expect(updateFavorite('C:/hidden.mp4', true)).rejects.toThrow('asset was not found');
        await expect(updatePinned('C:/hidden.mp4', true)).rejects.toThrow('asset was not found');
        const mutationSql = db.execute.mock.calls.map(([sql]) => String(sql));
        expect(mutationSql).toHaveLength(9);
        mutationSql.forEach((sql) => expect(sql).toContain('scoped_images'));
    });

    it('rejects metadata revert when the scoped source row is unavailable', async () => {
        const db = {
            select: vi.fn(async () => []),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { revertImageMetadata } = await import('../imageRepo');
        await expect(revertImageMetadata('C:/images/missing-original.png')).rejects.toThrow('asset was not found');

        expect(db.execute).not.toHaveBeenCalled();
    });

    it('recovers high-fidelity A1111 metadata only for viewer reads that need it', async () => {
        const db = {
            select: vi.fn(async () => [
                {
                    id: 'C:/images/a1111.png',
                    path: 'C:/images/a1111.png',
                    width: 512,
                    height: 512,
                    file_size: 1024,
                    timestamp: 1700000000000,
                    metadata_json: JSON.stringify({
                        ...liveImportMetadata,
                        tool: GeneratorTool.AUTOMATIC1111,
                        rawParameters: undefined,
                    }),
                    thumbnail_path: null,
                    micro_thumbnail: null,
                    thumbnail_source: null,
                    is_favorite: 0,
                    is_pinned: 0,
                    is_deleted: 0,
                    is_missing: 0,
                    is_corrupt: 0,
                    user_masked: null,
                    group_id: null,
                    board_id: null,
                    notes: null,
                    original_metadata_json: null,
                    original_parsed_json: null,
                    original_state_json: null,
                },
            ]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        scanImageNativeMock.mockResolvedValueOnce({
            metadata: {
                rawParameters: 'prompt\nSteps: 20',
                positivePrompt: 'rescanned prompt',
            },
        });

        const { getImageWithFullMetadata } = await import('../imageRepo');
        const image = await getImageWithFullMetadata('C:/images/a1111.png');

        expect(image?.metadata.rawParameters).toBe('prompt\nSteps: 20');
        expect(image?.metadata.positivePrompt).toBe('rescanned prompt');
        expect(scanImageNativeMock).toHaveBeenCalledWith('C:/images/a1111.png', '', true, true);
        expect(db.execute).not.toHaveBeenCalled();
    });

    // An image opened through a reference link shows this record as it is (#692).
    it('keeps the edited fields when it recovers A1111 metadata from the file', async () => {
        const fieldSources = {
            positivePrompt: 'user_override',
            negativePrompt: 'user_override',
            overrideModel: 'user_override',
            model: 'user_override',
            isIntermediate: 'user_override',
        };
        const db = {
            select: vi.fn(async () => [
                {
                    id: 'C:/images/a1111.png',
                    path: 'C:/images/a1111.png',
                    metadata_json: JSON.stringify({
                        ...liveImportMetadata,
                        tool: GeneratorTool.AUTOMATIC1111,
                        rawParameters: undefined,
                        positivePrompt: 'edited prompt',
                        negativePrompt: '',
                        model: 'stored model',
                        overrideModel: 'edited model',
                        isIntermediate: 1,
                        fieldSources,
                    }),
                },
            ]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        scanImageNativeMock.mockResolvedValueOnce({
            metadata: {
                rawParameters: 'prompt\nSteps: 20',
                positivePrompt: 'file prompt',
                negativePrompt: 'file negative',
                model: 'file model',
                sampler: 'file sampler',
                isIntermediate: false,
            },
        });

        const { getImageWithFullMetadata } = await import('../imageRepo');
        const image = await getImageWithFullMetadata('C:/images/a1111.png');

        expect(image?.metadata).toMatchObject({
            isIntermediate: 1,
            positivePrompt: 'edited prompt',
            negativePrompt: '',
            model: 'stored model',
            overrideModel: 'edited model',
            fieldSources,
            // Not edited, so the file's value is the better one.
            sampler: 'file sampler',
            rawParameters: 'prompt\nSteps: 20',
        });
    });

    it('returns null for missing full-metadata reads and maps removed image lookups in chunks', async () => {
        const ids = Array.from({ length: 901 }, (_, index) => `C:/removed/${index}.png`);
        const db = {
            select: vi
                .fn()
                .mockResolvedValueOnce([])
                .mockImplementation(async (_sql: string, params: string[]) =>
                    params.map((id) => ({
                        id,
                        path: id,
                        width: 128,
                        height: 128,
                        file_size: 256,
                        timestamp: 1700000000000,
                        metadata_json: JSON.stringify(liveImportMetadata),
                        thumbnail_path: null,
                        micro_thumbnail: null,
                        thumbnail_source: null,
                        is_favorite: 0,
                        is_pinned: 0,
                        is_deleted: 0,
                        is_missing: 0,
                        is_corrupt: 0,
                        user_masked: null,
                        group_id: null,
                        board_id: null,
                        notes: null,
                        original_metadata_json: null,
                        original_parsed_json: null,
                        original_state_json: null,
                    }))
                ),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { getImageWithFullMetadata, getRemovedImagesByIds } = await import('../imageRepo');
        await expect(getImageWithFullMetadata('C:/missing.png')).resolves.toBeNull();
        const removed = await getRemovedImagesByIds(ids);

        expect(removed).toHaveLength(901);
        expect(db.select).toHaveBeenCalledTimes(3);
        expect(db.select.mock.calls[1][1] as string[]).toHaveLength(900);
        expect(db.select.mock.calls[2][1] as string[]).toHaveLength(1);
    });

    it('finds removed Invoke images by canonical Windows source identity', async () => {
        const db = {
            select: vi.fn(async () => [
                {
                    invoke_source_id: 'd:\\invoke\\databases\\invokeai.db\\',
                    scope_db_path: 'D:/INVOKE/databases/invokeai.db',
                    invoke_image_name: 'relocated.png',
                },
                {
                    invoke_source_id: 'E:/Other/databases/invokeai.db',
                    scope_db_path: 'D:/INVOKE/databases/invokeai.db',
                    invoke_image_name: 'other-source.png',
                },
            ]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);

        const { getRemovedInvokeImageNames } = await import('../imageRepo');
        const removedNames = await getRemovedInvokeImageNames('D:/Invoke/databases/invokeai.db', ['relocated.png', 'other-source.png']);

        expect(removedNames).toEqual(['relocated.png']);
        expect(db.select).toHaveBeenCalledWith(expect.stringContaining('invoke_source_id IS NOT NULL'), [
            'relocated.png',
            'other-source.png',
        ]);
        const [sql] = db.select.mock.calls[0] as unknown as [string, unknown[]];
        expect(sql).toContain('FROM removed_images AS removed_images');
        expect(sql).toContain("JOIN invoke_owner_scope_state AS scope ON scope.state_key = 'current'");
        expect(sql).toContain("scope.scope_mode IN ('legacy', 'all')");
        expect(sql).toContain('removed_images.invoke_owner_id IS NULL');
        expect(sql).toContain('removed_images.invoke_owner_id = scope.owner_id');
        expect(sql).toContain('invoke_image_name IN (?,?)');
        expect(sql).toContain('invoke_scope_hidden = 0');
    });

    it('chunks removed Invoke identity lookups below the SQLite parameter limit', async () => {
        const db = {
            select: vi.fn(async () => []),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const names = Array.from({ length: 900 }, (_, index) => `image-${index}.png`);

        const { getRemovedInvokeImageNames } = await import('../imageRepo');
        await getRemovedInvokeImageNames('D:/Invoke/databases/invokeai.db', names);

        expect(db.select).toHaveBeenCalledTimes(2);
        const firstParams = (db.select.mock.calls[0] as unknown as [string, unknown[]])[1];
        const secondParams = (db.select.mock.calls[1] as unknown as [string, unknown[]])[1];
        expect(firstParams).toHaveLength(899);
        expect(secondParams).toHaveLength(1);
    });

    it('restores removed images and valid collection memberships before removing tombstones', async () => {
        const db = {
            select: vi.fn(async () => [
                {
                    id: 'C:/removed/restore.png',
                    path: 'C:/removed/restore.png',
                    width: 128,
                    height: 128,
                    file_size: 256,
                    timestamp: 1700000000000,
                    metadata_json: JSON.stringify(liveImportMetadata),
                    thumbnail_path: null,
                    micro_thumbnail: null,
                    thumbnail_source: null,
                    thumbnail_version: 0,
                    detected_source_kind: 'photograph',
                    source_kind_override: 'other',
                    source_kind: 'other',
                    photo_metadata_json: JSON.stringify({
                        capturedAt: null,
                        captureTimeRaw: null,
                        cameraMake: 'Test Camera Co',
                        cameraModel: 'Camera One',
                    }),
                    capture_wall_time_ms: 1699999999000,
                    display_timestamp: 1700000000000,
                    photo_refresh_version: 0,
                    is_favorite: 0,
                    is_pinned: 0,
                    is_deleted: 0,
                    is_missing: 0,
                    is_corrupt: 0,
                    user_masked: null,
                    group_id: null,
                    board_id: null,
                    notes: null,
                    invoke_image_name: 'restore.png',
                    invoke_image_category: 'mask',
                    invoke_image_origin: 'internal',
                    original_metadata_json: null,
                    original_parsed_json: null,
                    original_state_json: null,
                    collection_ids_json: JSON.stringify(['collection-a', 'collection-b']),
                },
            ]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.restoreRemovedImages).mockResolvedValueOnce({
            status: 'ok',
            data: {
                affectedIds: ['C:/removed/restore.png'],
                notFoundIds: [],
                membershipWarningIds: [],
                touchedResources: {
                    checkpoints: ['Checkpoint'],
                    loras: [],
                    embeddings: [],
                    hypernetworks: [],
                    controlNets: [],
                    ipAdapters: [],
                    tools: ['InvokeAI'],
                },
            },
        });

        const { restoreRemovedImages } = await import('../imageRepo');
        const result = await restoreRemovedImages(['C:/removed/restore.png']);

        expect(result.affectedIds).toEqual(['C:/removed/restore.png']);
        expect(commands.restoreRemovedImages).toHaveBeenCalledWith(['C:/removed/restore.png']);
        expect(commands.saveImagesBatch).not.toHaveBeenCalled();
        expect(db.select).not.toHaveBeenCalled();
        expect(db.execute).not.toHaveBeenCalled();
    });

    it('delegates explicit Removed deletion to the retry-safe native command', async () => {
        const { commands } = await import('../../../bindings');
        const nativeResult = {
            clearedIds: ['C:/removed/ok.png', 'C:/removed/already-gone.png'],
            trashedIds: ['C:/removed/ok.png'],
            alreadyMissingIds: ['C:/removed/already-gone.png'],
            failedIds: ['C:/removed/fail.png'],
            cleanupPendingIds: [],
            thumbnailWarningIds: ['C:/removed/ok.png'],
            notFoundIds: ['C:/removed/unknown.png'],
        };
        vi.mocked(commands.deleteRemovedImagesFromDisk).mockResolvedValue({ status: 'ok', data: nativeResult });

        const { deleteRemovedImagesFromDisk, deleteRemovedImageFromDisk } = await import('../imageRepo');
        await expect(deleteRemovedImagesFromDisk([])).resolves.toEqual({
            clearedIds: [],
            trashedIds: [],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        expect(commands.deleteRemovedImagesFromDisk).not.toHaveBeenCalled();

        await expect(
            deleteRemovedImagesFromDisk([
                'C:/removed/ok.png',
                'C:/removed/already-gone.png',
                'C:/removed/fail.png',
                'C:/removed/unknown.png',
            ])
        ).resolves.toEqual(nativeResult);
        expect(commands.deleteRemovedImagesFromDisk).toHaveBeenCalledWith([
            'C:/removed/ok.png',
            'C:/removed/already-gone.png',
            'C:/removed/fail.png',
            'C:/removed/unknown.png',
        ]);

        await deleteRemovedImageFromDisk('C:/removed/absent.png');
        expect(commands.deleteRemovedImagesFromDisk).toHaveBeenLastCalledWith(['C:/removed/absent.png']);
    });

    it('purges final deletions from the browser mock store', async () => {
        browserMockModeMock.mockReturnValue(true);
        getBrowserMockImagesMock.mockReturnValue([
            { id: 'mock_1', isDeleted: true },
            { id: 'mock_2', isDeleted: true },
            { id: 'active', isDeleted: false },
        ]);
        const { commands } = await import('../../../bindings');
        const { deleteRemovedImagesFromDisk } = await import('../imageRepo');

        await expect(deleteRemovedImagesFromDisk(['mock_1', 'mock_1', 'mock_2', 'active', 'missing'])).resolves.toMatchObject({
            clearedIds: ['mock_1', 'mock_2'],
            trashedIds: ['mock_1', 'mock_2'],
            notFoundIds: ['active', 'missing'],
        });

        expect(deleteBrowserMockImagesMock).toHaveBeenCalledWith(['mock_1', 'mock_2']);
        expect(commands.deleteRemovedImagesFromDisk).not.toHaveBeenCalled();
    });

    it('treats targeted facet refresh as a no-op in browser mock mode', async () => {
        browserMockModeMock.mockReturnValue(true);
        const { refreshFacetCacheForResourcesStrict } = await import('../imageRepo');

        await expect(
            refreshFacetCacheForResourcesStrict({
                checkpoints: ['Model'],
                loras: [],
                embeddings: [],
                hypernetworks: [],
                controlNets: [],
                ipAdapters: [],
                tools: [],
            })
        ).resolves.toBe(0);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it('clears all thumbnail paths with retry and updates collection thumbnail caches only after changes', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn().mockRejectedValueOnce(new Error('database is locked')).mockResolvedValueOnce({ rowsAffected: 4 }),
        };
        getDbMock.mockResolvedValue(db);

        const { clearAllThumbnailPaths } = await import('../imageRepo');
        await expect(clearAllThumbnailPaths()).resolves.toBe(4);

        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining('id IN (SELECT id FROM scoped_images)'));
    });

    it('does not clear collection caches when no thumbnail paths changed and surfaces non-lock failures', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const db = {
            select: vi.fn(),
            execute: vi.fn().mockResolvedValueOnce({ rowsAffected: 0 }).mockRejectedValueOnce(new Error('disk full')),
        };
        getDbMock.mockResolvedValue(db);

        const { clearAllThumbnailPaths } = await import('../imageRepo');
        await expect(clearAllThumbnailPaths()).resolves.toBe(0);
        await expect(clearAllThumbnailPaths()).rejects.toThrow('disk full');

        expect(console.error).toHaveBeenCalledWith('[DB] Failed to clear thumbnails', expect.any(Error));
    });

    it('handles empty batches and delegates normalized path identity writes', async () => {
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.moveImagePathIdentities).mockResolvedValue({
            status: 'ok',
            data: { moved: 1, skippedTargetExists: 0, skippedSourceMissing: 0 },
        });
        vi.mocked(commands.markImagePathIdentitiesMissing).mockResolvedValue({
            status: 'ok',
            data: 1,
        });
        const {
            insertImagesBatch,
            markImagePathIdentitiesMissing,
            moveImagePathIdentities,
            moveImagePathIdentity,
            getRemovedImagesByIds,
            removeImagesFromLibrary,
            restoreRemovedImages,
        } = await import('../imageRepo');

        await insertImagesBatch([]);
        await expect(markImagePathIdentitiesMissing([])).resolves.toBe(0);
        await expect(markImagePathIdentitiesMissing(['C:\\gone.webm'])).resolves.toBe(1);
        await expect(moveImagePathIdentities([])).resolves.toEqual({ moved: 0, skippedTargetExists: 0, skippedSourceMissing: 0 });
        await expect(moveImagePathIdentity('C:\\old.png', 'C:\\new.png', 'C:\\thumb.webp', 'source')).resolves.toBe(true);
        await expect(getRemovedImagesByIds([])).resolves.toEqual([]);
        await removeImagesFromLibrary([]);
        await restoreRemovedImages([]);

        expect(commands.moveImagePathIdentities).toHaveBeenCalledWith([
            {
                oldId: 'C:/old.png',
                newId: 'C:/new.png',
                thumbnailPath: 'C:/thumb.webp',
                thumbnailSource: 'source',
            },
        ]);
        expect(commands.markImagePathIdentitiesMissing).toHaveBeenCalledWith(['C:/gone.webm']);
        expect(getDbMock).not.toHaveBeenCalled();
    });

    it('covers strict facet rebuild success and non-strict rebuild failures', async () => {
        const { commands } = await import('../../../bindings');
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.mocked(commands.rebuildFacetCache)
            .mockResolvedValueOnce({ status: 'error', error: 'full failed' })
            .mockResolvedValueOnce({ status: 'ok', data: 7 });
        invokeMock.mockRejectedValueOnce(new Error('incremental failed'));
        const { rebuildFacetCache, rebuildFacetCacheStrict, rebuildFacetCacheIncremental } = await import('../imageRepo');

        await expect(rebuildFacetCache()).resolves.toBe(0);
        await expect(rebuildFacetCacheStrict()).resolves.toBe(7);
        await expect(rebuildFacetCacheIncremental('loras')).resolves.toBe(0);
        expect(console.error).toHaveBeenCalledTimes(2);
    });

    it('covers override-model updates, malformed reverts, visibility filters, and deep-scan failures', async () => {
        const a1111Row = {
            id: 'C:/images/a1111.png',
            path: 'C:/images/a1111.png',
            width: 1,
            height: 1,
            file_size: 1,
            timestamp: 1,
            metadata_json: JSON.stringify({ ...liveImportMetadata, tool: GeneratorTool.AUTOMATIC1111 }),
            thumbnail_path: null,
            micro_thumbnail: null,
            thumbnail_source: null,
            is_favorite: 0,
            is_pinned: 0,
            is_deleted: 0,
            is_missing: 0,
            is_corrupt: 0,
            user_masked: null,
            group_id: null,
            board_id: null,
            notes: null,
            original_metadata_json: null,
            original_parsed_json: null,
            original_state_json: null,
        };
        const db = {
            select: vi
                .fn()
                .mockResolvedValueOnce([{ original_parsed_json: '{bad' }])
                .mockResolvedValueOnce([a1111Row])
                .mockResolvedValueOnce([a1111Row]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        scanImageNativeMock.mockRejectedValue(new Error('scan failed'));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { updateImageMetadataFields, revertImageMetadata, getAllImages, getImageWithFullMetadata } = await import('../imageRepo');

        await updateImageMetadataFields('C:/images/a.png', { overrideModel: 'override' });
        await revertImageMetadata('C:/images/a.png');
        await expect(getAllImages(undefined, 0, false, false, false)).resolves.toHaveLength(1);
        await expect(getImageWithFullMetadata('C:/images/a1111.png')).resolves.toBeTruthy();

        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining('resolved_model_name = $2'), [
            'override',
            'override',
            'C:/images/a.png',
        ]);
        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET metadata_json = NULL, seed = NULL, generation_type = NULL, positive_prompt = NULL, negative_prompt = NULL WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            ['C:/images/a.png']
        );
        expect(db.select.mock.calls[1][0]).toContain('IFNULL(is_intermediate_gen, 0) = 0');
        expect(db.select.mock.calls[1][0]).toContain('IFNULL(is_grid_gen, 0) = 0');
        expect(console.error).toHaveBeenCalledWith('Failed deep scan for', 'C:/images/a1111.png', expect.any(Error));
    });

    it('persists both explicit mask values', async () => {
        const db = { select: vi.fn(), execute: vi.fn().mockResolvedValue({ rowsAffected: 2 }) };
        getDbMock.mockResolvedValue(db);
        const { setImageMasks } = await import('../imageRepo');
        await setImageMasks([
            { id: 'C:/true.png', userMasked: true },
            { id: 'C:/false.png', userMasked: false },
        ]);
        expect(db.execute).toHaveBeenCalledOnce();
        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining('UPDATE images SET user_masked = target.value'), [
            JSON.stringify({ 'C:/true.png': 1, 'C:/false.png': 0 }),
        ]);
    });

    it('returns cleanly when removal or restoration rows are absent and skips empty membership payloads', async () => {
        const removedRow = {
            id: 'C:/removed/a.png',
            path: 'C:/removed/a.png',
            width: 1,
            height: 1,
            file_size: 1,
            timestamp: 1,
            metadata_json: JSON.stringify(liveImportMetadata),
            thumbnail_path: null,
            micro_thumbnail: null,
            thumbnail_source: null,
            is_favorite: 0,
            is_pinned: 0,
            is_deleted: 1,
            is_missing: 0,
            is_corrupt: 0,
            user_masked: null,
            group_id: null,
            board_id: null,
            notes: null,
            original_metadata_json: null,
            original_parsed_json: null,
            original_state_json: null,
            collection_ids_json: null,
        };
        const restoreRows = [[], [removedRow], [{ ...removedRow, collection_ids_json: '{bad' }]];
        const db = {
            select: vi.fn(async (sql: string) => {
                if (!sql.includes('FROM scoped_removed_images')) return [];
                return restoreRows.shift() ?? [];
            }),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { removeImagesFromLibrary, restoreRemovedImages } = await import('../imageRepo');

        await expect(removeImagesFromLibrary(['C:/missing.png'])).resolves.toEqual(
            expect.objectContaining({
                affectedIds: ['C:/missing.png'],
            })
        );
        await expect(restoreRemovedImages(['C:/missing.png'])).resolves.toEqual(
            expect.objectContaining({
                affectedIds: ['C:/missing.png'],
            })
        );
        await restoreRemovedImages(['C:/removed/a.png']);
        await restoreRemovedImages(['C:/removed/bad.png']);
        const { commands: lifecycleCommands } = await import('../../../bindings');
        expect(lifecycleCommands.removeImagesFromLibrary).toHaveBeenCalledWith(['C:/missing.png']);
        expect(lifecycleCommands.restoreRemovedImages).toHaveBeenCalledTimes(3);
        expect(console.warn).not.toHaveBeenCalled();
    });

    it('persists minimal images and browser path moves using default record values', async () => {
        const db = { select: vi.fn(), execute: vi.fn() };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });
        const { insertImage, moveImagePathIdentities } = await import('../imageRepo');
        const minimal = {
            id: 'C:/minimal.png',
            url: 'C:/minimal.png',
            thumbnailUrl: '',
            filename: 'minimal.png',
            width: 1,
            height: 1,
            timestamp: 1,
            metadata: liveImportMetadata,
            isFavorite: false,
        } as AIImage;
        await insertImage(minimal);
        const record = vi.mocked(commands.saveImagesBatch).mock.calls[0][0][0];
        expect(record).toMatchObject({
            fileSize: 0,
            fileHash: null,
            thumbnailPath: '',
            microThumbnail: null,
            thumbnailSource: null,
            isPinned: false,
            isDeleted: false,
            isMissing: false,
            userMasked: null,
            groupId: null,
            boardId: null,
            notes: null,
            originalMetadataJson: null,
            originalStateJson: null,
            isCorrupt: false,
            invokeImageName: null,
            invokeImageCategory: null,
            invokeImageOrigin: null,
        });
        expect(db.execute).not.toHaveBeenCalled();

        browserMockModeMock.mockReturnValue(true);
        getBrowserMockImagesMock.mockReturnValue([minimal]);
        await expect(moveImagePathIdentities([{ oldId: minimal.id, newId: 'C:/moved.png' }])).resolves.toMatchObject({ moved: 1 });
        expect(updateBrowserMockImageMock).toHaveBeenCalledWith(
            minimal.id,
            expect.objectContaining({
                thumbnailUrl: 'C:/moved.png',
                thumbnailSource: undefined,
            })
        );
    });

    it('covers opposite boolean writes, default reads, empty workflow JSON, and board removal', async () => {
        const row = {
            id: 'C:/a.png',
            path: 'C:/a.png',
            width: 1,
            height: 1,
            file_size: 1,
            timestamp: 1,
            metadata_json: null,
            thumbnail_path: null,
            micro_thumbnail: null,
            thumbnail_source: null,
            is_favorite: 0,
            is_pinned: 0,
            is_deleted: 0,
            is_missing: 0,
            is_corrupt: 0,
            user_masked: null,
            group_id: null,
            board_id: null,
            notes: null,
            original_metadata_json: null,
            original_parsed_json: null,
            original_state_json: null,
        };
        const db = {
            select: vi.fn(async (sql: string) => (sql.includes('SELECT metadata_json') ? [{ metadata_json: null }] : [row])),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const {
            getAllImages,
            toggleImagePin,
            toggleImageFavorite,
            toggleImageIntermediate,
            updateFavorite,
            updatePinned,
            updateImageWorkflow,
            updateImageWorkflowHint,
        } = await import('../imageRepo');

        await expect(getAllImages()).resolves.toHaveLength(1);
        await toggleImagePin('C:/a.png', false);
        await toggleImageFavorite('C:/a.png', true);
        await toggleImageIntermediate('C:/a.png', false);
        await updateFavorite('C:/a.png', false);
        await updatePinned('C:/a.png', true);
        await updateImageWorkflow('C:/a.png', '{}');
        await updateImageWorkflowHint('C:/a.png', false);

        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET is_pinned = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            [0, 'C:/a.png']
        );
        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET is_favorite = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            [1, 'C:/a.png']
        );
        expect(db.execute).toHaveBeenCalledWith(
            "UPDATE images SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.isIntermediate', $1, '$.fieldSources.isIntermediate', 'user_override') WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)",
            [0, 'C:/a.png']
        );
        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET is_favorite = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            [0, 'C:/a.png']
        );
        expect(db.execute).toHaveBeenCalledWith(
            'UPDATE images SET is_pinned = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            [1, 'C:/a.png']
        );
    });

    it('passes null-heavy removal records to native lifecycle handling and deletes pathless tombstones', async () => {
        const tombstone = {
            id: 'C:/nulls.png',
            path: '',
            timestamp: 1,
            width: null,
            height: null,
            file_size: null,
            metadata_json: null,
            thumbnail_path: null,
            micro_thumbnail: null,
            thumbnail_source: null,
            is_favorite: null,
            is_pinned: null,
            is_missing: null,
            user_masked: null,
            group_id: null,
            board_id: null,
            notes: null,
            original_metadata_json: null,
            original_parsed_json: null,
            original_state_json: null,
            is_corrupt: null,
        };
        const db = {
            select: vi.fn(async (sql: string) => {
                if (sql.includes('FROM scoped_images')) return [tombstone];
                if (sql.includes('FROM collection_images')) return [];
                if (sql.includes('FROM scoped_removed_images')) return [{ id: tombstone.id, path: '', thumbnail_path: null }];
                return [];
            }),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.deleteRemovedImagesFromDisk).mockResolvedValue({
            status: 'ok',
            data: {
                clearedIds: [tombstone.id],
                trashedIds: [],
                alreadyMissingIds: [tombstone.id],
                failedIds: [],
                cleanupPendingIds: [],
                thumbnailWarningIds: [],
                notFoundIds: [],
            },
        });
        const { removeImagesFromLibrary, deleteRemovedImagesFromDisk } = await import('../imageRepo');
        await removeImagesFromLibrary([tombstone.id]);
        expect(commands.removeImagesFromLibrary).toHaveBeenCalledWith([tombstone.id]);
        expect(db.execute).not.toHaveBeenCalled();

        const result = await deleteRemovedImagesFromDisk([tombstone.id]);
        expect(result.clearedIds).toEqual([tombstone.id]);
    });

    it('maps nullable existing metadata fields and browser thumbnail batch defaults', async () => {
        const db = {
            select: vi.fn(async () => [
                {
                    id: 'C:/a.png',
                    timestamp: 1,
                    file_size: 0,
                    metadata_json: '{}',
                    is_favorite: 0,
                    is_pinned: 0,
                    board_id: null,
                    group_id: null,
                    notes: null,
                },
            ]),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { getExistingMetadata, updateThumbnailPathsBatch } = await import('../imageRepo');
        const metadata = await getExistingMetadata(['C:/a.png']);
        expect(metadata.get('C:/a.png')).toMatchObject({
            isFavorite: false,
            isPinned: false,
            boardId: undefined,
            groupId: undefined,
            notes: undefined,
        });

        browserMockModeMock.mockReturnValue(true);
        await updateThumbnailPathsBatch([{ id: 'C:/a.png', thumbnailPath: 'C:/thumb.webp' }]);
        expect(updateBrowserMockImageMock).toHaveBeenCalledWith('C:/a.png', {
            thumbnailUrl: 'C:/thumb.webp',
            microThumbnail: undefined,
            thumbnailSource: undefined,
        });
    });

    it('persists every rich optional image field and explicit masking states', async () => {
        const db = { select: vi.fn(), execute: vi.fn() };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 2, outdatedThumbnails: 1 } });
        const { insertImagesBatch } = await import('../imageRepo');
        const rich = (id: string, userMasked: boolean): AIImage => ({
            id,
            url: id,
            thumbnailUrl: 'asset://localhost/C:/thumb.webp',
            filename: 'rich.png',
            width: 2,
            height: 3,
            fileSize: 4,
            fileHash: 'hash',
            timestamp: 5,
            metadata: liveImportMetadata,
            microThumbnail: 'micro',
            thumbnailSource: 'ambit',
            isFavorite: true,
            isPinned: true,
            isDeleted: true,
            isMissing: true,
            userMasked,
            groupId: 'group',
            boardId: 'board',
            notes: 'notes',
            originalChunks: { parameters: 'raw' },
            originalMetadata: liveImportMetadata,
            originalState: { isFavorite: true },
            isCorrupt: true,
        });
        // The import starts the healer from this count.
        await expect(insertImagesBatch([rich('C:/true.png', true), rich('C:/false.png', false)])).resolves.toBe(1);
        const records = vi.mocked(commands.saveImagesBatch).mock.calls[0][0];
        expect(records[0]).toMatchObject({
            fileSize: 4,
            fileHash: 'hash',
            microThumbnail: 'micro',
            thumbnailSource: 'ambit',
            isFavorite: true,
            isPinned: true,
            isDeleted: true,
            isMissing: true,
            userMasked: true,
            groupId: 'group',
            boardId: 'board',
            notes: 'notes',
            isCorrupt: true,
        });
        expect(records[0].originalMetadataJson).toBe(JSON.stringify({ parameters: 'raw' }));
        expect(records[0].originalStateJson).toBe(JSON.stringify({ isFavorite: true }));
        expect(records[1].userMasked).toBe(false);
    });

    it('delegates membership preservation natively and reports all-trash-failed deletion batches', async () => {
        const row = {
            id: 'C:/member.png',
            path: 'C:/member.png',
            width: 1,
            height: 1,
            file_size: 1,
            timestamp: 1,
            metadata_json: '{}',
            thumbnail_path: null,
            micro_thumbnail: null,
            thumbnail_source: null,
            photo_refresh_version: 1,
            is_favorite: 0,
            is_pinned: 0,
            is_missing: 0,
            user_masked: null,
            group_id: null,
            board_id: null,
            notes: null,
            original_metadata_json: null,
            original_parsed_json: null,
            original_state_json: null,
            is_corrupt: 0,
        };
        let removalDone = false;
        const db = {
            select: vi.fn(async (sql: string) => {
                if (sql.includes('FROM collection_images'))
                    return [
                        { image_id: row.id, collection_id: 'one' },
                        { image_id: row.id, collection_id: 'two' },
                    ];
                if (sql.includes('FROM scoped_removed_images')) return [{ id: row.id, path: row.path, thumbnail_path: null }];
                if (sql.includes('FROM scoped_images') && !removalDone) {
                    removalDone = true;
                    return [row];
                }
                return [];
            }),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.deleteRemovedImagesFromDisk).mockResolvedValue({
            status: 'ok',
            data: {
                clearedIds: [],
                trashedIds: [],
                alreadyMissingIds: [],
                failedIds: [row.id],
                cleanupPendingIds: [],
                thumbnailWarningIds: [],
                notFoundIds: [],
            },
        });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { removeImagesFromLibrary, deleteRemovedImagesFromDisk } = await import('../imageRepo');
        await removeImagesFromLibrary([row.id]);
        expect(commands.removeImagesFromLibrary).toHaveBeenCalledWith([row.id]);
        expect(db.execute).not.toHaveBeenCalled();

        const result = await deleteRemovedImagesFromDisk([row.id]);
        expect(result.failedIds).toEqual([row.id]);
    });

    it('handles string lock failures, repeated thumbnail failures, and truthy browser metadata fields', async () => {
        const db = {
            select: vi.fn(),
            execute: vi.fn().mockRejectedValueOnce('database is locked').mockResolvedValueOnce({ rowsAffected: 0 }),
        };
        getDbMock.mockResolvedValue(db);
        const { clearAllThumbnailPaths, updateThumbnailPathsBatch, getExistingMetadata } = await import('../imageRepo');
        await expect(clearAllThumbnailPaths()).resolves.toBe(0);

        db.execute.mockReset();
        db.execute.mockRejectedValue('disk full');
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const updates = Array.from({ length: 5 }, (_, index) => ({
            id: `C:/image-${index}.png`,
            thumbnailPath: `C:/thumb-${index}.webp`,
            microThumbnail: index === 0 ? 'micro' : undefined,
            thumbnailSource: index === 0 ? 'ambit' : undefined,
        }));
        await updateThumbnailPathsBatch(updates);
        expect(console.warn).toHaveBeenCalledWith('[DB] 5 thumbnail updates failed');

        browserMockModeMock.mockReturnValue(true);
        getBrowserMockImagesMock.mockReturnValue([
            {
                id: 'C:/browser.png',
                timestamp: 1,
                fileSize: 9,
                metadata: liveImportMetadata,
                isFavorite: true,
                isPinned: true,
                boardId: 'board',
                groupId: 'group',
                notes: 'note',
            },
        ]);
        const existing = await getExistingMetadata(['C:/browser.png']);
        expect(existing.get('C:/browser.png')).toMatchObject({ fileSize: 9, isPinned: true });
    });

    it('covers legacy metadata persistence, snake-case null updates, sparse reverts, and read fallbacks', async () => {
        const baseRow = {
            id: 'C:/read.png',
            path: 'C:/read.png',
            width: 1,
            height: 1,
            file_size: 1,
            timestamp: 1,
            metadata_json: JSON.stringify(liveImportMetadata),
            thumbnail_path: null,
            micro_thumbnail: null,
            thumbnail_source: null,
            is_favorite: 0,
            is_pinned: 0,
            is_deleted: 0,
            is_missing: 0,
            is_corrupt: 0,
            user_masked: null,
            group_id: null,
            board_id: null,
            notes: null,
            original_metadata_json: null,
            original_parsed_json: null,
            original_state_json: null,
        };
        const db = {
            select: vi.fn(async (sql: string, params?: string[]) => {
                if (sql.includes('original_parsed_json')) {
                    return [
                        { original_parsed_json: JSON.stringify({ positive_prompt: 'snake positive', negative_prompt: 'snake negative' }) },
                    ];
                }
                if (sql.includes('WHERE id = ?') && params?.[0] === 'C:/a1111.png') {
                    return [
                        {
                            ...baseRow,
                            id: 'C:/a1111.png',
                            path: 'C:/a1111.png',
                            metadata_json: JSON.stringify({ ...liveImportMetadata, tool: GeneratorTool.AUTOMATIC1111 }),
                        },
                    ];
                }
                return [baseRow];
            }),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        scanImageNativeMock.mockResolvedValue(null);
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.saveImagesBatch).mockResolvedValue({ status: 'ok', data: { saved: 1, outdatedThumbnails: 0 } });
        const { insertImage, updateImageMetadataFields, revertImageMetadata, getAllImages, getImageWithFullMetadata } =
            await import('../imageRepo');

        await insertImage({
            id: 'C:/legacy.png',
            url: 'C:/legacy.png',
            thumbnailUrl: '',
            filename: 'legacy.png',
            width: 1,
            height: 1,
            timestamp: 1,
            metadata: liveImportMetadata,
            isFavorite: false,
            originalMetadata: liveImportMetadata,
        });
        expect(vi.mocked(commands.saveImagesBatch).mock.calls[0][0][0].originalMetadataJson).toBe(JSON.stringify(liveImportMetadata));

        await updateImageMetadataFields('C:/read.png', {
            positivePrompt: null,
            positive_prompt: 'snake',
            negativePrompt: null,
            negative_prompt: null,
            seed: null,
        });
        await revertImageMetadata('C:/read.png');
        await expect(getAllImages(undefined, 0, true, true, false)).resolves.toHaveLength(1);
        await expect(getImageWithFullMetadata('C:/read.png')).resolves.toBeTruthy();
        await expect(getImageWithFullMetadata('C:/a1111.png')).resolves.toBeTruthy();

        expect(db.execute).toHaveBeenCalledWith(expect.stringContaining('positive_prompt = $6'), [
            null,
            'snake',
            null,
            null,
            null,
            'snake',
            null,
            null,
            'C:/read.png',
        ]);
        const revertCall = db.execute.mock.calls.find(([sql]) => String(sql).includes('SET metadata_json = ?'));
        expect(revertCall?.[1]).toEqual(expect.arrayContaining(['snake positive', 'snake negative', GeneratorTool.UNKNOWN]));
        expect(scanImageNativeMock).toHaveBeenCalledTimes(1);
    });

    it('covers browser ordering, unlimited reads, and absent existing-metadata defaults', async () => {
        browserMockModeMock.mockReturnValue(true);
        const first = {
            id: 'first',
            url: 'first',
            thumbnailUrl: '',
            filename: 'first',
            width: 1,
            height: 1,
            timestamp: 1,
            metadata: liveImportMetadata,
            isFavorite: false,
            isPinned: true,
        } as AIImage;
        const second = {
            ...first,
            id: 'second',
            url: 'second',
            filename: 'second',
            timestamp: 2,
            fileSize: undefined,
            isPinned: undefined,
        } as AIImage;
        getBrowserMockImagesMock.mockReturnValue([first, second]);
        const { getAllImages, getExistingMetadata } = await import('../imageRepo');

        await expect(getAllImages(undefined, 0, true, true, true)).resolves.toEqual([first, second]);
        await expect(getAllImages(1, 0, true, true, false)).resolves.toHaveLength(1);
        const existing = await getExistingMetadata(['second']);
        expect(existing.get('second')).toMatchObject({ fileSize: 0, isPinned: false });
    });

    it('persists null prompt fallbacks and reads native grids when explicitly enabled', async () => {
        const row = {
            id: 'C:/grid.png',
            path: 'C:/grid.png',
            width: 1,
            height: 1,
            file_size: 1,
            timestamp: 1,
            metadata_json: '{}',
            thumbnail_path: null,
            micro_thumbnail: null,
            thumbnail_source: null,
            is_favorite: 0,
            is_pinned: 0,
            is_deleted: 0,
            is_missing: 0,
            is_corrupt: 0,
            user_masked: null,
            group_id: null,
            board_id: null,
            notes: null,
            original_metadata_json: null,
            original_parsed_json: null,
            original_state_json: null,
        };
        const db = {
            select: vi.fn(async (sql: string) => (sql.includes('original_parsed_json') ? [{ original_parsed_json: '{}' }] : [row])),
            execute: vi.fn(),
        };
        getDbMock.mockResolvedValue(db);
        const { updateImageMetadataFields, revertImageMetadata, getAllImages } = await import('../imageRepo');
        await updateImageMetadataFields('C:/grid.png', { positivePrompt: null, positive_prompt: null });
        await revertImageMetadata('C:/grid.png');
        await expect(getAllImages(undefined, 0, false, true, true)).resolves.toHaveLength(1);

        const updateCall = db.execute.mock.calls[0];
        expect(updateCall[1]).toEqual([null, null, null, 'C:/grid.png']);
        const revertCall = db.execute.mock.calls[1];
        expect(revertCall[1][6]).toBeNull();
        expect(revertCall[1][7]).toBeNull();
        expect(db.select.mock.calls[1][0]).not.toContain('AND IFNULL(is_grid_gen');
    });
});

describe('rebuildThumbnailFacetCache', () => {
    // #464: each rebuild takes 30-40 s on a large library. Three masks in a row queued three
    // of them; a mask during a rebuild must still get a rebuild that sees its change.
    it('gives masks made during a rebuild one shared rebuild that starts after them', async () => {
        vi.clearAllMocks();
        const releases: Array<() => void> = [];
        invokeMock.mockImplementation(async (command: string) => {
            if (command !== 'rebuild_facet_cache_incremental_batch') return undefined;
            await new Promise<void>((resolve) => releases.push(resolve));
            return 10;
        });
        const { rebuildThumbnailFacetCache } = await import('../imageRepo');
        const settled: string[] = [];

        const first = rebuildThumbnailFacetCache().then(() => settled.push('first'));
        await vi.waitFor(() => expect(releases).toHaveLength(1));
        const second = rebuildThumbnailFacetCache().then(() => settled.push('second'));
        const third = rebuildThumbnailFacetCache().then(() => settled.push('third'));

        releases[0]();
        await first;
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        // The first rebuild may have read the database before the later masks were written.
        expect(settled).toEqual(['first']);

        releases[1]();
        await Promise.all([second, third]);
        expect(settled).toEqual(['first', 'second', 'third']);
        expect(invokeMock).toHaveBeenCalledTimes(2);
        expect(invokeMock).toHaveBeenCalledWith('rebuild_facet_cache_incremental_batch', {
            facetTypes: expect.arrayContaining(['checkpoints', 'loras', 'embeddings', 'hypernetworks', 'controlNets', 'ipAdapters']),
            buildId: expect.any(String),
        });

        // With nothing running, the next mask starts its own rebuild at once.
        const next = rebuildThumbnailFacetCache();
        await vi.waitFor(() => expect(releases).toHaveLength(3));
        releases[2]();
        await next;
        expect(invokeMock).toHaveBeenCalledTimes(3);
    });

    // An owner switch stops the thumbnail queue's background refresh (#578), but a mask or
    // Maintenance caller sharing that rebuild passes no signal and must still get it.
    it('keeps a shared rebuild running while a caller without a signal waits on it', async () => {
        vi.clearAllMocks();
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.stopFacetBuild).mockResolvedValue(undefined);
        const releases: Array<() => void> = [];
        invokeMock.mockImplementation(async (command: string) => {
            if (command !== 'rebuild_facet_cache_incremental_batch') return undefined;
            await new Promise<void>((resolve) => releases.push(resolve));
            return 10;
        });
        const { rebuildThumbnailFacetCache } = await import('../imageRepo');
        const background = new AbortController();

        const earlier = rebuildThumbnailFacetCache();
        await vi.waitFor(() => expect(releases).toHaveLength(1));
        // Both join the one rebuild queued behind the running one.
        const stoppable = rebuildThumbnailFacetCache({ signal: background.signal });
        const mask = rebuildThumbnailFacetCache();
        background.abort();

        releases[0]();
        await earlier;
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        expect(commands.stopFacetBuild).not.toHaveBeenCalled();
        releases[1]();
        await expect(Promise.all([stoppable, mask])).resolves.toBeDefined();
        expect(invokeMock).toHaveBeenCalledTimes(2);
    });

    it('stops a shared rebuild once every caller waiting on it has aborted', async () => {
        vi.clearAllMocks();
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.stopFacetBuild).mockResolvedValue(undefined);
        const releases: Array<() => void> = [];
        const rejects: Array<(error: Error) => void> = [];
        invokeMock.mockImplementation((command: string) =>
            command === 'rebuild_facet_cache_incremental_batch'
                ? new Promise((resolve, reject) => {
                      releases.push(() => resolve(10));
                      rejects.push(reject);
                  })
                : Promise.resolve(undefined)
        );
        const { rebuildThumbnailFacetCache } = await import('../imageRepo');
        const first = new AbortController();
        const second = new AbortController();

        const earlier = rebuildThumbnailFacetCache();
        await vi.waitFor(() => expect(releases).toHaveLength(1));
        const firstCall = rebuildThumbnailFacetCache({ signal: first.signal });
        const secondCall = rebuildThumbnailFacetCache({ signal: second.signal });
        releases[0]();
        await earlier;
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        const buildId = (invokeMock.mock.calls[1][1] as { buildId: string }).buildId;

        first.abort();
        expect(commands.stopFacetBuild).not.toHaveBeenCalled();
        second.abort();
        expect(commands.stopFacetBuild).toHaveBeenCalledWith(buildId);
        rejects[1](new Error('Facet build was stopped.'));
        await expect(firstCall).rejects.toThrow('Aborted');
        await expect(secondCall).rejects.toThrow('Aborted');
    });

    // A mask after the background refresh aborted must not join that stopped rebuild: it would
    // reject, and the mask would skip its facet bump and toast (#591 review).
    it('gives a caller without a signal a fresh rebuild when the queued one was stopped', async () => {
        vi.clearAllMocks();
        const { commands } = await import('../../../bindings');
        vi.mocked(commands.stopFacetBuild).mockResolvedValue(undefined);
        const releases: Array<() => void> = [];
        invokeMock.mockImplementation(async (command: string) => {
            if (command !== 'rebuild_facet_cache_incremental_batch') return undefined;
            await new Promise<void>((resolve) => releases.push(resolve));
            return 10;
        });
        const { rebuildThumbnailFacetCache } = await import('../imageRepo');
        const background = new AbortController();

        const earlier = rebuildThumbnailFacetCache();
        await vi.waitFor(() => expect(releases).toHaveLength(1));
        const stopped = expect(rebuildThumbnailFacetCache({ signal: background.signal })).rejects.toThrow('Aborted');
        background.abort();
        const mask = rebuildThumbnailFacetCache();

        releases[0]();
        await earlier;
        await stopped;
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        releases[1]();
        await expect(mask).resolves.toBeUndefined();
    });
});
