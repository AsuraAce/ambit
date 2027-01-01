import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    LIVE_WATCH_IMPORT_THUMBNAIL_CAP,
    processFoldersUnified,
    processNativePaths,
    processTargetedFiles,
    IMPORT_DATABASE_WAIT_NOTICE_MS,
    processWebFiles,
    scanResourceThumbnails,
    WEB_IMAGE_LOAD_TIMEOUT_MS,
} from '../importService';
import { AIImage, GeneratorTool } from '../../types';
import { normalizePath } from '../../utils/pathUtils';

const mocks = vi.hoisted(() => ({
    listen: vi.fn(),
    scanDirectoryWithStats: vi.fn(),
    getFileSizesBulk: vi.fn(),
    scanModelThumbnails: vi.fn(),
    scanImagesBulk: vi.fn(),
    parseImageFile: vi.fn(),
    insertImagesBatch: vi.fn(),
    getExistingMetadata: vi.fn(),
    rebuildFacetCache: vi.fn(),
    dbSelect: vi.fn(),
    libraryPathsExist: vi.fn(),
    incrementFacetCacheVersion: vi.fn(),
    importVideoPaths: vi.fn(),
    cancelVideoImport: vi.fn(),
    ensureFolderAccessible: vi.fn(async (_path: string) => true),
    filterAccessibleFolders: vi.fn(async (paths: string[]) => paths),
    getThumbnailDir: vi.fn(),
}));

const APP_THUMBNAIL_DIR = 'C:/AppData/ambit/.thumbnails';

vi.mock('../thumbnailService', () => ({
    getThumbnailDir: mocks.getThumbnailDir,
}));

vi.mock('../assetScope', () => ({
    ensureFolderAccessible: mocks.ensureFolderAccessible,
    filterAccessibleFolders: mocks.filterAccessibleFolders,
    // #415: sidecars sit in library folders, which only Rust may check.
    libraryPathsExist: mocks.libraryPathsExist,
}));

const abortSignalOnRead = (abortOnRead: number): AbortSignal => {
    let reads = 0;
    return {
        get aborted() {
            reads += 1;
            return reads >= abortOnRead;
        },
    } as AbortSignal;
};

vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: vi.fn((path: string) => `asset://${path}`),
    invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: mocks.listen,
}));

vi.mock('../../bindings', () => ({
    commands: {
        scanDirectoryWithStats: mocks.scanDirectoryWithStats,
        getFileSizesBulk: mocks.getFileSizesBulk,
        scanModelThumbnails: mocks.scanModelThumbnails,
    },
}));

vi.mock('../metadataParser', () => ({
    parseImageFile: mocks.parseImageFile,
    scanImageNative: vi.fn(),
    scanImagesBulk: mocks.scanImagesBulk,
}));

vi.mock('../db/imageRepo', () => ({
    insertImage: vi.fn(),
    insertImagesBatch: mocks.insertImagesBatch,
    getExistingMetadata: mocks.getExistingMetadata,
    rebuildFacetCache: mocks.rebuildFacetCache,
}));

vi.mock('../db/connection', () => ({
    getDb: vi.fn(async () => ({
        select: mocks.dbSelect,
    })),
}));

vi.mock('../videoService', () => ({
    importVideoPaths: mocks.importVideoPaths,
    cancelVideoImport: mocks.cancelVideoImport,
}));

vi.mock('../../stores/libraryStore', () => ({
    useLibraryStore: {
        getState: vi.fn(() => ({
            incrementFacetCacheVersion: mocks.incrementFacetCacheVersion,
        })),
    },
}));

describe('processTargetedFiles', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.listen.mockResolvedValue(vi.fn());
        mocks.getThumbnailDir.mockResolvedValue(APP_THUMBNAIL_DIR);
        mocks.insertImagesBatch.mockResolvedValue(0);
        mocks.rebuildFacetCache.mockResolvedValue(0);
        mocks.dbSelect.mockResolvedValue([]);
        mocks.libraryPathsExist.mockImplementation(async (paths: string[]) => paths.map(() => false));
        mocks.getFileSizesBulk.mockResolvedValue([100]);
        mocks.scanModelThumbnails.mockResolvedValue({
            status: 'ok',
            data: {
                scanned: 0,
                matched: 0,
                updated: 0,
                missing: [],
            },
        });
        mocks.scanDirectoryWithStats.mockResolvedValue({
            status: 'ok',
            data: [
                {
                    path: 'C:/library/new-image.png',
                    modified: 3000,
                    size: 333,
                },
            ],
        });
        mocks.importVideoPaths.mockResolvedValue({
            imported: 0,
            duplicate: 0,
            rejected: 0,
            cancelled: 0,
            posterFailures: 0,
            assets: [],
            handledPaths: [],
            failedPaths: [],
        });
        mocks.getExistingMetadata.mockResolvedValue(
            new Map([
                [
                    'C:/library/updated-image.png',
                    {
                        timestamp: 1000,
                        fileSize: 111,
                        metadataJson: JSON.stringify({
                            tool: 'ComfyUI',
                            model: 'Old Model',
                            loras: ['OldLora'],
                            embeddings: ['OldEmbedding'],
                            controlNets: ['OldControl'],
                        }),
                        isFavorite: false,
                        isPinned: false,
                    },
                ],
            ])
        );
        mocks.scanImagesBulk.mockResolvedValue([
            {
                metadata: {
                    tool: 'ComfyUI',
                    model: 'Updated Model',
                    loras: ['NewLora'],
                    ipAdapters: ['Face Adapter'],
                },
                timestamp: 2000,
                width: 1024,
                height: 1024,
                fileSize: 222,
                thumbnail: 'C:/thumbs/updated.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-updated',
                originalChunks: {},
            },
            {
                metadata: {
                    tool: 'InvokeAI',
                    model: 'Fresh Model',
                    hypernetworks: ['Hyper One'],
                },
                timestamp: 3000,
                width: 768,
                height: 768,
                fileSize: 333,
                thumbnail: 'C:/thumbs/new.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-new',
                originalChunks: {},
            },
        ]);
    });

    it('maps an exact workflow sidecar event back to its existing video for forced re-import', async () => {
        mocks.dbSelect.mockResolvedValueOnce([{ id: 'C:/library/clip.MP4' }, { id: 'C:/library/clip.webm' }]);
        mocks.importVideoPaths.mockResolvedValueOnce({
            imported: 1,
            duplicate: 0,
            rejected: 0,
            cancelled: 0,
            posterFailures: 0,
            assets: [],
            handledPaths: ['C:/library/clip.MP4', 'C:/library/clip.webm'],
            failedPaths: [],
        });

        await processTargetedFiles(['C:/library/clip.workflow.json'], { forceRescan: true });

        expect(mocks.importVideoPaths).toHaveBeenCalledWith(
            ['C:/library/clip.MP4', 'C:/library/clip.webm'],
            expect.any(Function),
            expect.any(Function),
            expect.any(Function)
        );
        expect(mocks.dbSelect).toHaveBeenCalledWith(
            expect.stringContaining('id COLLATE NOCASE IN'),
            expect.arrayContaining(['C:/library/clip.mp4', 'C:/library/clip.webm'])
        );
    });

    it('waits for an existing workflow sidecar to stabilize before resolving its video', async () => {
        vi.useFakeTimers();
        mocks.libraryPathsExist.mockResolvedValueOnce([true]);
        mocks.dbSelect.mockResolvedValueOnce([{ id: 'C:/library/clip.mp4' }]);
        mocks.getFileSizesBulk
            .mockResolvedValueOnce({ status: 'ok', data: [100] })
            .mockResolvedValueOnce({ status: 'ok', data: [100] })
            .mockResolvedValueOnce({ status: 'ok', data: [100] })
            .mockResolvedValueOnce({ status: 'ok', data: [200] })
            .mockResolvedValueOnce({ status: 'ok', data: [200] })
            .mockResolvedValueOnce({ status: 'ok', data: [200] });
        mocks.importVideoPaths.mockResolvedValueOnce({
            imported: 0,
            duplicate: 1,
            rejected: 0,
            cancelled: 0,
            posterFailures: 0,
            assets: [],
            handledPaths: ['C:/library/clip.mp4'],
            failedPaths: [],
        });

        const resultPromise = processTargetedFiles(['C:/library/clip.workflow.json'], { forceRescan: true, waitForStableFiles: true });
        await vi.runAllTimersAsync();
        await resultPromise;
        vi.useRealTimers();

        expect(mocks.getFileSizesBulk.mock.calls.slice(0, 3)).toEqual([
            [['C:/library/clip.workflow.json']],
            [['C:/library/clip.workflow.json']],
            [['C:/library/clip.workflow.json']],
        ]);
        expect(mocks.getFileSizesBulk.mock.calls.slice(3)).toEqual([
            [['C:/library/clip.mp4']],
            [['C:/library/clip.mp4']],
            [['C:/library/clip.mp4']],
        ]);
        expect(mocks.importVideoPaths).toHaveBeenCalledWith(
            ['C:/library/clip.mp4'],
            expect.any(Function),
            expect.any(Function),
            expect.any(Function)
        );
    });

    it('resolves a removed workflow sidecar without waiting for the absent file', async () => {
        vi.useFakeTimers();
        mocks.libraryPathsExist.mockResolvedValueOnce([false]);
        mocks.dbSelect.mockResolvedValueOnce([{ id: 'C:/library/clip.mp4' }]);
        mocks.getFileSizesBulk
            .mockResolvedValueOnce({ status: 'ok', data: [200] })
            .mockResolvedValueOnce({ status: 'ok', data: [200] })
            .mockResolvedValueOnce({ status: 'ok', data: [200] });
        mocks.importVideoPaths.mockResolvedValueOnce({
            imported: 0,
            duplicate: 1,
            rejected: 0,
            cancelled: 0,
            posterFailures: 0,
            assets: [],
            handledPaths: ['C:/library/clip.mp4'],
            failedPaths: [],
        });

        const resultPromise = processTargetedFiles(['C:/library/clip.workflow.json'], { forceRescan: true, waitForStableFiles: true });
        await vi.runAllTimersAsync();
        await resultPromise;
        vi.useRealTimers();

        expect(mocks.getFileSizesBulk).toHaveBeenCalledTimes(3);
        expect(mocks.getFileSizesBulk).toHaveBeenNthCalledWith(1, ['C:/library/clip.mp4']);
    });

    it('returns video metadata and removed resources as touched facets', async () => {
        mocks.getExistingMetadata
            .mockResolvedValueOnce(
                new Map([
                    [
                        'C:/library/clip.mp4',
                        {
                            timestamp: 1000,
                            fileSize: 200,
                            metadataJson: JSON.stringify({
                                tool: 'ComfyUI',
                                model: 'Old Video Model',
                                loras: ['Removed Motion (0.5)'],
                                controlNets: ['Old Guide'],
                            }),
                            isFavorite: false,
                            isPinned: false,
                        },
                    ],
                ])
            )
            .mockResolvedValueOnce(
                new Map([
                    [
                        'C:/library/clip.mp4',
                        {
                            timestamp: 1000,
                            fileSize: 200,
                            metadataJson: JSON.stringify({
                                tool: 'Other',
                                model: 'New Video Model',
                                ipAdapters: ['Face Adapter'],
                            }),
                            isFavorite: false,
                            isPinned: false,
                        },
                    ],
                ])
            );
        mocks.importVideoPaths.mockResolvedValueOnce({
            imported: 0,
            duplicate: 1,
            rejected: 0,
            cancelled: 0,
            posterFailures: 0,
            assets: [],
            handledPaths: ['C:/library/clip.mp4'],
            failedPaths: [],
        });

        const result = await processTargetedFiles(['C:/library/clip.mp4'], { forceRescan: true });

        expect(result.touchedFacetTypes).toEqual(['checkpoints', 'loras', 'controlNets', 'ipAdapters', 'tools']);
        expect(result.touchedFacetResources).toEqual({
            checkpoints: ['Old Video Model', 'New Video Model'],
            loras: ['Removed Motion'],
            embeddings: [],
            hypernetworks: [],
            controlNets: ['Old Guide'],
            ipAdapters: ['Face Adapter'],
            tools: ['ComfyUI', 'Other'],
        });
    });

    it('skips database duplicates before scanning so rescans do not rewrite unchanged paths', async () => {
        mocks.dbSelect.mockResolvedValueOnce([{ id: 'C:/library/existing.png' }]);
        mocks.getExistingMetadata.mockResolvedValueOnce(new Map());
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: { tool: 'ComfyUI', model: 'Fresh Model' },
                timestamp: 5000,
                width: 512,
                height: 512,
                fileSize: 555,
                thumbnail: 'C:/thumbs/fresh.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-fresh',
                originalChunks: {},
            },
        ]);

        const result = await processTargetedFiles(['C:/library/existing.png', 'C:/library/fresh.png']);

        expect(result.stats.skipped).toBe(1);
        expect(result.stats.imported).toBe(1);
        expect(result.handledPaths).toEqual(['C:/library/fresh.png']);
        expect(mocks.scanImagesBulk).toHaveBeenCalledWith(
            ['C:/library/fresh.png'],
            APP_THUMBNAIL_DIR,
            false,
            true,
            undefined,
            expect.any(String)
        );
    });

    it('preserves user row state and avoids upsert when timestamp and size are unchanged', async () => {
        mocks.getExistingMetadata.mockResolvedValueOnce(
            new Map([
                [
                    'C:/library/unchanged.png',
                    {
                        timestamp: 7000,
                        fileSize: 777,
                        metadataJson: JSON.stringify({ tool: 'ComfyUI', model: 'Stable Model' }),
                        isFavorite: true,
                        isPinned: true,
                        boardId: 'board-1',
                        groupId: 'group-1',
                        notes: 'keep me',
                    },
                ],
            ])
        );
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: { tool: 'ComfyUI', model: 'Stable Model' },
                timestamp: 7000,
                width: 1024,
                height: 768,
                fileSize: 777,
                thumbnail: 'C:/thumbs/unchanged.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-unchanged',
                originalChunks: {},
            },
        ]);

        const result = await processTargetedFiles(['C:/library/unchanged.png'], { forceRescan: true });

        expect(result.stats.imported).toBe(0);
        expect(result.handledPaths).toEqual(['C:/library/unchanged.png']);
        expect(result.images[0]).toMatchObject({
            isFavorite: true,
            isPinned: true,
            boardId: 'board-1',
            groupId: 'group-1',
            notes: 'keep me',
        });
        expect(mocks.insertImagesBatch).not.toHaveBeenCalled();
    });

    it('persists unchanged files with failed EXIF probes while preserving indexed photo state', async () => {
        const existingPhotoMetadata = {
            capturedAt: { local: '2024-06-15T14:30:00', offset: '+02:00', subsecond: null },
            captureTimeRaw: '2024:06:15 14:30:00',
            cameraMake: 'FUJIFILM',
            cameraModel: 'X-T5',
            lensMake: null,
            lensModel: 'XF35mmF1.4 R',
            focalLengthMm: 35,
            focalLength35Mm: 53,
            apertureFNumber: 2.8,
            exposureTimeSeconds: 0.004,
            iso: 200,
            orientation: 1,
            artist: null,
            copyright: null,
            gpsLatitude: null,
            gpsLongitude: null,
        };
        mocks.getExistingMetadata.mockResolvedValueOnce(
            new Map([
                [
                    'C:/library/photo.jpg',
                    {
                        timestamp: 7000,
                        fileSize: 777,
                        metadataJson: '{}',
                        isFavorite: false,
                        isPinned: false,
                        detectedSourceKind: 'photograph',
                        sourceKindOverride: 'other',
                        photoMetadata: existingPhotoMetadata,
                        captureWallTimeMs: 1718461800000,
                    },
                ],
            ])
        );
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: {},
                timestamp: 7000,
                width: 6240,
                height: 4160,
                fileSize: 777,
                thumbnail: 'C:/thumbs/photo.webp',
                thumbnailSource: 'ambit',
                thumbnailVersion: 2,
                microThumbnail: 'mini-photo',
                originalChunks: {},
                detectedSourceKind: 'other',
                photoMetadataError: 'Malformed EXIF directory',
            },
        ]);

        const result = await processTargetedFiles(['C:/library/photo.jpg'], { forceRescan: true });

        expect(result.images[0]).toMatchObject({
            detectedSourceKind: 'photograph',
            sourceKind: 'other',
            photoMetadata: existingPhotoMetadata,
            captureWallTimeMs: 1718461800000,
            displayTimestamp: 7000,
            photoMetadataError: 'Malformed EXIF directory',
        });
        expect(result.stats.imported).toBe(1);
        expect(mocks.insertImagesBatch).toHaveBeenCalledWith([
            expect.objectContaining({
                id: 'C:/library/photo.jpg',
                detectedSourceKind: 'photograph',
                sourceKindOverride: 'other',
                photoMetadata: existingPhotoMetadata,
                captureWallTimeMs: 1718461800000,
                photoMetadataError: 'Malformed EXIF directory',
            }),
        ]);
    });

    it('accounts failed metadata batches as failed paths without pretending import succeeded', async () => {
        mocks.scanImagesBulk.mockRejectedValueOnce(new Error('native scanner failed'));

        const result = await processTargetedFiles(['C:/library/a.png', 'C:/library/b.png'], { forceRescan: true });

        expect(result.stats.errors).toBe(2);
        expect(result.stats.imported).toBe(0);
        expect(result.failedPaths).toEqual(expect.arrayContaining(['C:/library/a.png', 'C:/library/b.png']));
        expect(result.failedPaths).toHaveLength(2);
        expect(result.completedSourcePaths).toEqual([]);
    });

    // #547: the native insert fails with "database is locked" while a background job holds the
    // write lock. The paths must come back as failed with that reason, so Live Watch retries them.
    it('returns a write-locked batch as failed paths with the error as the failure reason', async () => {
        mocks.insertImagesBatch.mockRejectedValueOnce('database is locked');

        const result = await processTargetedFiles(['C:/library/updated-image.png', 'C:/library/new-image.png'], { forceRescan: true });

        expect(result.handledPaths).toEqual([]);
        expect(result.failedPaths).toEqual(['C:/library/updated-image.png', 'C:/library/new-image.png']);
        expect(result.failureKind).toBe('db_locked');
        expect(result.completedSourcePaths).toEqual([]);
    });

    it('reports the first scan error as the failure reason', async () => {
        mocks.scanImagesBulk.mockResolvedValueOnce([{ errorReason: 'Failed to read C:/library/broken.png: truncated PNG' }]);

        const result = await processTargetedFiles(['C:/library/broken.png'], { forceRescan: true });

        expect(result.failedPaths).toEqual(['C:/library/broken.png']);
        expect(result.failureKind).toBe('scan_error');
    });

    // A cycle where only a video failed must still say why in Ambit.log, not fall back to "other".
    it('reports a failed video import as video_error', async () => {
        mocks.importVideoPaths.mockResolvedValueOnce({
            imported: 0,
            duplicate: 0,
            rejected: 0,
            cancelled: 0,
            posterFailures: 0,
            assets: [],
            handledPaths: [],
            failedPaths: ['C:/library/clip.mp4'],
        });

        const result = await processTargetedFiles(['C:/library/clip.mp4'], { forceRescan: true });

        expect(result.failedPaths).toEqual(['C:/library/clip.mp4']);
        expect(result.failureKind).toBe('video_error');
    });

    it('returns touched facet types for new and updated live imports', async () => {
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(2000);
        const result = await processTargetedFiles(['C:/library/updated-image.png', 'C:/library/new-image.png'], { forceRescan: true });
        nowSpy.mockRestore();

        expect(result.stats.imported).toBe(2);
        expect(result.wasCancelled).toBe(false);
        expect(result.failedPaths).toEqual([]);
        expect(result.handledPaths).toEqual(['C:/library/updated-image.png', 'C:/library/new-image.png']);
        expect(result.touchedFacetTypes).toEqual([
            'checkpoints',
            'loras',
            'embeddings',
            'hypernetworks',
            'controlNets',
            'ipAdapters',
            'tools',
        ]);
        expect(result.touchedFacetResources).toEqual({
            checkpoints: ['Old Model', 'Updated Model', 'Fresh Model'],
            loras: ['OldLora', 'NewLora'],
            embeddings: ['OldEmbedding'],
            hypernetworks: ['Hyper One'],
            controlNets: ['OldControl'],
            ipAdapters: ['Face Adapter'],
            tools: ['ComfyUI', 'InvokeAI'],
        });
        expect(mocks.insertImagesBatch).toHaveBeenCalledTimes(1);
        expect(mocks.insertImagesBatch).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({ id: 'C:/library/updated-image.png' }),
                expect.objectContaining({ id: 'C:/library/new-image.png' }),
            ])
        );
    });

    it('can defer folder-import facet cleanup for startup coordination', async () => {
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        mocks.getExistingMetadata.mockResolvedValue(new Map());
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: {
                    tool: 'ComfyUI',
                    model: 'Startup Model',
                    loras: ['StartupLora'],
                },
                timestamp: 3000,
                width: 768,
                height: 768,
                fileSize: 333,
                thumbnail: 'C:/thumbs/startup.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-startup',
                originalChunks: {},
            },
        ]);

        const result = await processFoldersUnified([{ path: 'C:/library' }], {
            forceRescan: true,
            deferFacetCacheRefresh: true,
        });

        expect(result.stats.imported).toBe(1);
        expect(result.wasCancelled).toBe(false);
        expect(result.completedSourcePaths).toEqual(['C:/library']);
        expect(result.cancelledSourcePaths).toEqual([]);
        expect(result.touchedFacetTypes).toEqual(['checkpoints', 'loras', 'tools']);
        expect(result.touchedFacetResources).toEqual({
            checkpoints: ['Startup Model'],
            loras: ['StartupLora'],
            embeddings: [],
            hypernetworks: [],
            controlNets: [],
            ipAdapters: [],
            tools: ['ComfyUI'],
        });
        expect(mocks.rebuildFacetCache).not.toHaveBeenCalled();
        expect(infoSpy).toHaveBeenCalledWith('[ImportUnified] Deferred facet cache refresh to startup catch-up coordinator.', {
            processed: 1,
            imported: 1,
            touchedFacetTypes: ['checkpoints', 'loras', 'tools'],
        });
        infoSpy.mockRestore();
    });

    // #609: a batch insert held past the notice delay is reported through the folder import's progress callback,
    // and cleared when the insert ends. Dropping the wrap or the progress adapter's flag fails this.
    it('reports a held batch insert as waiting for the library database, then clears it', async () => {
        vi.useFakeTimers();
        try {
            mocks.getExistingMetadata.mockResolvedValue(new Map());
            mocks.scanImagesBulk.mockResolvedValueOnce([
                { metadata: {}, timestamp: 1, width: 1, height: 1, fileSize: 1, thumbnail: 'C:/thumbs/a.webp', originalChunks: {} },
            ]);
            let releaseInsert!: () => void;
            mocks.insertImagesBatch.mockReturnValueOnce(new Promise<void>((resolve) => (releaseInsert = resolve)));
            const onProgress = vi.fn();

            const run = processFoldersUnified([{ path: 'C:/library' }], { onProgress, forceRescan: true, deferFacetCacheRefresh: true });
            await vi.advanceTimersByTimeAsync(IMPORT_DATABASE_WAIT_NOTICE_MS - 1);
            expect(onProgress.mock.calls.some(([, , , meta]) => meta?.waitingForDatabase === true)).toBe(false);

            await vi.advanceTimersByTimeAsync(1);
            expect(onProgress).toHaveBeenCalledWith(
                expect.any(Number),
                expect.any(Number),
                'Waiting for the library database...',
                expect.objectContaining({ waitingForDatabase: true })
            );

            releaseInsert();
            await run;
            expect(onProgress).toHaveBeenCalledWith(
                expect.any(Number),
                expect.any(Number),
                'Importing images...',
                expect.objectContaining({ waitingForDatabase: false })
            );
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    // #384: the folder scan refuses a folder outside the scope, and a typed folder
    // may not be registered yet when the import starts.
    it('registers each folder before scanning it', async () => {
        mocks.scanDirectoryWithStats.mockResolvedValue({ status: 'ok', data: [] });

        await processFoldersUnified([{ path: 'C:/new-folder' }, { path: 'D:/second' }], {});

        expect(mocks.ensureFolderAccessible.mock.calls.map(([path]) => path)).toEqual(['C:/new-folder', 'D:/second']);
        expect(mocks.scanDirectoryWithStats.mock.calls.map(([path]) => path)).toEqual(['C:/new-folder', 'D:/second']);
        mocks.ensureFolderAccessible.mock.invocationCallOrder.forEach((registeredAt, index) => {
            expect(registeredAt).toBeLessThan(mocks.scanDirectoryWithStats.mock.invocationCallOrder[index]);
        });
    });

    // Review of #402: registration accepts only folders and does not cache a failure,
    // so registering each picked file cost one failed call and one logged error per file.
    it('does not register picked files, which the dialog already granted', async () => {
        mocks.scanDirectoryWithStats.mockResolvedValue({ status: 'ok', data: [] });

        await processFoldersUnified([{ path: 'C:/picked/a.png' }, { path: 'C:/picked/b.mp4' }, { path: 'C:/folder' }], {});

        expect(mocks.ensureFolderAccessible.mock.calls.map(([path]) => path)).toEqual(['C:/folder']);
    });

    // Review of #402: a drive root cannot be registered, so its scan is refused. It
    // must be reported, not dropped silently. It must not be marked complete either:
    // the folder monitor would set its scan cursor, and every later launch would take
    // the incremental scan, which fails with no warning.
    it.each(['D:\\', 'D:/', 'E:', '/', '\\\\server\\share'])('reports the filesystem root %s instead of scanning it', async (root) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.scanDirectoryWithStats.mockResolvedValue({ status: 'ok', data: [] });

        const result = await processFoldersUnified([{ path: root }, { path: 'C:/folder' }], {});

        expect(result.unscannableRootPaths).toEqual([normalizePath(root)]);
        expect(result.completedSourcePaths).toEqual(['C:/folder']);
        expect(mocks.ensureFolderAccessible).not.toHaveBeenCalledWith(root);
        expect(mocks.scanDirectoryWithStats.mock.calls.map(([path]) => path)).toEqual(['C:/folder']);
        warn.mockRestore();
    });

    it('returns a cancelled result and skips work when aborted before discovery', async () => {
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const abortCtrl = new AbortController();
        abortCtrl.abort();

        const result = await processFoldersUnified([{ path: 'C:/library' }], {
            abortSignal: abortCtrl.signal,
        });

        expect(result.wasCancelled).toBe(true);
        expect(result.completedSourcePaths).toEqual([]);
        expect(result.cancelledSourcePaths).toEqual(['C:/library']);
        expect(result.failedPaths).toEqual([]);
        expect(mocks.scanDirectoryWithStats).not.toHaveBeenCalled();
        expect(mocks.scanImagesBulk).not.toHaveBeenCalled();
        expect(mocks.insertImagesBatch).not.toHaveBeenCalled();
        expect(mocks.rebuildFacetCache).not.toHaveBeenCalled();
        expect(infoSpy).toHaveBeenCalledWith('[ImportUnified] Import cancelled before processing.', {
            sourceCount: 1,
            completedSourceCount: 0,
            cancelledSourceCount: 1,
        });
        infoSpy.mockRestore();
    });

    it('returns a cancelled result and skips facet cleanup when aborted after metadata scan', async () => {
        const abortCtrl = new AbortController();
        mocks.getExistingMetadata.mockResolvedValue(new Map());
        mocks.scanImagesBulk.mockImplementationOnce(async () => {
            abortCtrl.abort();
            return [
                {
                    metadata: {
                        tool: 'ComfyUI',
                        model: 'Cancelled Model',
                    },
                    timestamp: 3000,
                    width: 768,
                    height: 768,
                    fileSize: 333,
                    thumbnail: 'C:/thumbs/cancelled.webp',
                    thumbnailSource: 'ambit',
                    microThumbnail: 'mini-cancelled',
                    originalChunks: {},
                },
            ];
        });

        const result = await processFoldersUnified([{ path: 'C:/library' }], {
            forceRescan: true,
            abortSignal: abortCtrl.signal,
        });

        expect(result.wasCancelled).toBe(true);
        expect(result.completedSourcePaths).toEqual([]);
        expect(result.cancelledSourcePaths).toEqual(['C:/library']);
        expect(result.failedPaths).toEqual([]);
        expect(mocks.insertImagesBatch).not.toHaveBeenCalled();
        expect(mocks.rebuildFacetCache).not.toHaveBeenCalled();
    });

    it('processes multi-folder imports in source order without merging by variant', async () => {
        mocks.getExistingMetadata.mockResolvedValue(new Map());
        mocks.scanDirectoryWithStats
            .mockResolvedValueOnce({
                status: 'ok',
                data: [{ path: 'C:/library-a/a.png', modified: 1000, size: 100 }],
            })
            .mockResolvedValueOnce({
                status: 'ok',
                data: [{ path: 'C:/library-b/b.png', modified: 2000, size: 200 }],
            });
        mocks.scanImagesBulk
            .mockResolvedValueOnce([
                {
                    metadata: { tool: 'ComfyUI', model: 'Model A' },
                    timestamp: 1000,
                    width: 512,
                    height: 512,
                    fileSize: 100,
                    thumbnail: 'C:/thumbs/a.webp',
                    thumbnailSource: 'ambit',
                    microThumbnail: 'mini-a',
                    originalChunks: {},
                },
            ])
            .mockResolvedValueOnce([
                {
                    metadata: { tool: 'ComfyUI', model: 'Model B' },
                    timestamp: 2000,
                    width: 512,
                    height: 512,
                    fileSize: 200,
                    thumbnail: 'C:/thumbs/b.webp',
                    thumbnailSource: 'ambit',
                    microThumbnail: 'mini-b',
                    originalChunks: {},
                },
            ]);

        const result = await processFoldersUnified(
            [
                { path: 'C:/library-a', variant: GeneratorTool.COMFYUI },
                { path: 'C:/library-b', variant: GeneratorTool.COMFYUI },
            ],
            { forceRescan: true }
        );

        expect(mocks.scanImagesBulk).toHaveBeenCalledTimes(2);
        expect(mocks.scanImagesBulk).toHaveBeenNthCalledWith(
            1,
            ['C:/library-a/a.png'],
            '',
            true,
            true,
            GeneratorTool.COMFYUI,
            expect.any(String)
        );
        expect(mocks.scanImagesBulk).toHaveBeenNthCalledWith(
            2,
            ['C:/library-b/b.png'],
            '',
            true,
            true,
            GeneratorTool.COMFYUI,
            expect.any(String)
        );
        expect(result.completedSourcePaths).toEqual(['C:/library-a', 'C:/library-b']);
        expect(result.cancelledSourcePaths).toEqual([]);
    });

    it('marks completed and unfinished source folders when cancellation happens mid-import', async () => {
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const abortCtrl = new AbortController();
        mocks.getExistingMetadata.mockResolvedValue(new Map());
        mocks.scanDirectoryWithStats
            .mockResolvedValueOnce({
                status: 'ok',
                data: [{ path: 'C:/library-a/a.png', modified: 1000, size: 100 }],
            })
            .mockResolvedValueOnce({
                status: 'ok',
                data: [{ path: 'C:/library-b/b.png', modified: 2000, size: 200 }],
            })
            .mockResolvedValueOnce({
                status: 'ok',
                data: [{ path: 'C:/library-c/c.png', modified: 3000, size: 300 }],
            });
        mocks.scanImagesBulk
            .mockResolvedValueOnce([
                {
                    metadata: { tool: 'ComfyUI', model: 'Model A' },
                    timestamp: 1000,
                    width: 512,
                    height: 512,
                    fileSize: 100,
                    thumbnail: 'C:/thumbs/a.webp',
                    thumbnailSource: 'ambit',
                    microThumbnail: 'mini-a',
                    originalChunks: {},
                },
            ])
            .mockImplementationOnce(async () => {
                abortCtrl.abort();
                return [
                    {
                        metadata: { tool: 'ComfyUI', model: 'Model B' },
                        timestamp: 2000,
                        width: 512,
                        height: 512,
                        fileSize: 200,
                        thumbnail: 'C:/thumbs/b.webp',
                        thumbnailSource: 'ambit',
                        microThumbnail: 'mini-b',
                        originalChunks: {},
                    },
                ];
            });

        const result = await processFoldersUnified([{ path: 'C:/library-a' }, { path: 'C:/library-b' }, { path: 'C:/library-c' }], {
            forceRescan: true,
            abortSignal: abortCtrl.signal,
        });

        expect(result.wasCancelled).toBe(true);
        expect(result.completedSourcePaths).toEqual(['C:/library-a']);
        expect(result.cancelledSourcePaths).toEqual(['C:/library-b', 'C:/library-c']);
        expect(mocks.insertImagesBatch).toHaveBeenCalledTimes(1);
        expect(infoSpy).toHaveBeenCalledWith('[ImportUnified] Import cancelled during processing.', {
            sourceCount: 3,
            completedSourceCount: 1,
            cancelledSourceCount: 2,
            processed: 1,
            imported: 1,
            failed: 0,
        });
        infoSpy.mockRestore();
    });

    it('keeps partial-failure sources retryable without marking them cancelled', async () => {
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({
            status: 'ok',
            data: [{ path: 'C:/library/bad.png', modified: 1000, size: 100 }],
        });
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: {},
                timestamp: 1000,
                width: 0,
                height: 0,
                fileSize: 100,
                thumbnail: '',
                thumbnailSource: 'ambit',
                microThumbnail: '',
                originalChunks: {},
                errorReason: 'bad metadata',
            },
        ]);

        const result = await processFoldersUnified([{ path: 'C:/library' }], { forceRescan: true });

        expect(result.wasCancelled).toBe(false);
        expect(result.failedPaths).toEqual(['C:/library/bad.png']);
        expect(result.completedSourcePaths).toEqual([]);
        expect(result.cancelledSourcePaths).toEqual([]);
    });

    it('keeps native path imports batched instead of forcing one metadata scan per source path', async () => {
        mocks.getExistingMetadata.mockResolvedValue(new Map());
        mocks.scanDirectoryWithStats
            .mockResolvedValueOnce({
                status: 'ok',
                data: [{ path: 'C:/drop/a.png', modified: 1000, size: 100 }],
            })
            .mockResolvedValueOnce({
                status: 'ok',
                data: [{ path: 'C:/drop/b.png', modified: 2000, size: 200 }],
            });
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: { tool: 'ComfyUI', model: 'Model A' },
                timestamp: 1000,
                width: 512,
                height: 512,
                fileSize: 100,
                thumbnail: 'C:/thumbs/a.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-a',
                originalChunks: {},
            },
            {
                metadata: { tool: 'ComfyUI', model: 'Model B' },
                timestamp: 2000,
                width: 512,
                height: 512,
                fileSize: 200,
                thumbnail: 'C:/thumbs/b.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-b',
                originalChunks: {},
            },
        ]);

        await processNativePaths(['C:/drop/a.png', 'C:/drop/b.png'], undefined, undefined, undefined, undefined, false, true);

        expect(mocks.scanImagesBulk).toHaveBeenCalledTimes(1);
        expect(mocks.scanImagesBulk).toHaveBeenCalledWith(
            ['C:/drop/b.png', 'C:/drop/a.png'],
            '',
            true,
            true,
            undefined,
            expect.any(String)
        );
    });

    it('ignores native metadata progress events from a different run id', async () => {
        type NativeProgressEvent = {
            payload: {
                current: number;
                total: number;
                message: string;
                progressRunId?: string;
            };
        };
        let progressListener: ((event: NativeProgressEvent) => void) | undefined;
        const progressMessages: string[] = [];

        mocks.listen.mockImplementationOnce((_event: string, callback: (event: NativeProgressEvent) => void) => {
            progressListener = callback;
            return Promise.resolve(vi.fn());
        });
        mocks.getExistingMetadata.mockResolvedValue(new Map());
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({
            status: 'ok',
            data: [{ path: 'C:/library/a.png', modified: 1000, size: 100 }],
        });
        mocks.scanImagesBulk.mockImplementationOnce(
            async (
                _paths: string[],
                _thumbnailDir: string,
                _skipThumbnail: boolean,
                _extractWorkflow: boolean,
                _defaultTool: GeneratorTool | undefined,
                progressRunId: string
            ) => {
                progressListener?.({
                    payload: {
                        current: 1,
                        total: 1,
                        message: 'Stale metadata progress',
                        progressRunId: 'old-run',
                    },
                });
                progressListener?.({
                    payload: {
                        current: 1,
                        total: 1,
                        message: 'Matching metadata progress',
                        progressRunId,
                    },
                });
                progressListener?.({
                    payload: { current: 1, total: 1, message: '', progressRunId },
                });
                return [
                    {
                        metadata: { tool: 'ComfyUI', model: 'Model A' },
                        timestamp: 1000,
                        width: 512,
                        height: 512,
                        fileSize: 100,
                        thumbnail: 'C:/thumbs/a.webp',
                        thumbnailSource: 'ambit',
                        microThumbnail: 'mini-a',
                        originalChunks: {},
                    },
                ];
            }
        );

        await processFoldersUnified([{ path: 'C:/library', variant: GeneratorTool.COMFYUI }], {
            forceRescan: true,
            onProgress: (_current, _total, message) => {
                if (message) progressMessages.push(message);
            },
        });

        expect(progressMessages).toContain('Matching metadata progress');
        expect(progressMessages).toContain('Importing images...');
        expect(progressMessages).not.toContain('Stale metadata progress');
    });

    it('imports image and video candidates from one folder through the shared queue', async () => {
        mocks.getExistingMetadata.mockResolvedValueOnce(new Map());
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({
            status: 'ok',
            data: [
                { path: 'C:/library/still.png', modified: 2000, size: 100, mediaType: 'image' },
                { path: 'C:/library/clip.mp4', modified: 1000, size: 200, mediaType: 'video' },
            ],
        });
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: { tool: 'ComfyUI', model: 'Still Model' },
                timestamp: 2000,
                width: 512,
                height: 512,
                fileSize: 100,
                thumbnail: 'C:/thumbs/still.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-still',
                originalChunks: {},
            },
        ]);
        mocks.importVideoPaths.mockResolvedValueOnce({
            imported: 1,
            duplicate: 0,
            rejected: 0,
            cancelled: 0,
            posterFailures: 0,
            assets: [
                {
                    mediaType: 'video',
                    id: 'C:/library/clip.mp4',
                    url: 'asset://C:/library/clip.mp4',
                    thumbnailUrl: 'asset://C:/thumbs/clip.webp',
                    filename: 'clip.mp4',
                    fileSize: 200,
                    timestamp: 1000,
                    width: 1280,
                    height: 720,
                    isFavorite: false,
                    isPinned: false,
                    metadata: {
                        tool: GeneratorTool.UNKNOWN,
                        model: 'Unknown',
                        steps: 0,
                        cfg: 0,
                        sampler: 'Unknown',
                        positivePrompt: '',
                        negativePrompt: '',
                        generationType: 'unknown',
                    },
                    durationMs: 1000,
                    videoCodec: 'h264',
                    audioPresent: false,
                    rotationDegrees: 0,
                    probeStatus: 'ready',
                    playbackStatus: 'unknown',
                },
            ],
            handledPaths: ['C:/library/clip.mp4'],
            failedPaths: [],
        });

        const result = await processFoldersUnified([{ path: 'C:/library', variant: GeneratorTool.COMFYUI }], { forceRescan: true });

        expect(mocks.scanImagesBulk).toHaveBeenCalledWith(
            ['C:/library/still.png'],
            '',
            true,
            true,
            GeneratorTool.COMFYUI,
            expect.any(String)
        );
        expect(mocks.importVideoPaths).toHaveBeenCalledWith(
            ['C:/library/clip.mp4'],
            expect.any(Function),
            expect.any(Function),
            expect.any(Function)
        );
        expect(result.images.map((asset) => asset.mediaType ?? 'image')).toEqual(['image', 'video']);
        expect(result.stats).toEqual({ processed: 2, imported: 2, skipped: 0, errors: 0 });
        expect(result.videoSummary).toMatchObject({ imported: 1, rejected: 0, posterFailures: 0 });
        expect(result.completedSourcePaths).toEqual(['C:/library']);
    });

    it('falls back to treating a failed directory scan as a direct image file', async () => {
        mocks.scanDirectoryWithStats.mockRejectedValueOnce(new Error('not a directory'));
        mocks.getExistingMetadata.mockResolvedValueOnce(new Map());
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                metadata: { tool: 'ComfyUI', model: 'Direct Model' },
                timestamp: 9000,
                width: 640,
                height: 640,
                fileSize: 999,
                thumbnail: 'C:/thumbs/direct.webp',
                thumbnailSource: 'ambit',
                microThumbnail: 'mini-direct',
                originalChunks: {},
            },
        ]);

        const result = await processFoldersUnified([{ path: 'C:/drop/direct.png', variant: GeneratorTool.COMFYUI }], { forceRescan: true });

        expect(result.completedSourcePaths).toEqual(['C:/drop/direct.png']);
        expect(mocks.scanImagesBulk).toHaveBeenCalledWith(
            ['C:/drop/direct.png'],
            '',
            true,
            true,
            GeneratorTool.COMFYUI,
            expect.any(String)
        );
    });

    it('marks empty non-image sources complete and reports no valid images', async () => {
        const progressMessages: string[] = [];
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({
            status: 'ok',
            data: [],
        });

        const result = await processFoldersUnified([{ path: 'C:/library/readme.txt' }], {
            onProgress: (_current, _total, message) => {
                if (message) progressMessages.push(message);
            },
        });

        expect(result.stats.processed).toBe(0);
        expect(result.completedSourcePaths).toEqual(['C:/library/readme.txt']);
        expect(progressMessages).toContain('No supported media found.');
        expect(mocks.scanImagesBulk).not.toHaveBeenCalled();
    });

    it('imports browser files with metadata defaults and counts parse errors', async () => {
        const originalCreateObjectUrl = URL.createObjectURL;
        const originalImage = globalThis.Image;
        class TestImage {
            width = 321;
            height = 654;
            onload: (() => void) | null = null;

            set src(_value: string) {
                queueMicrotask(() => this.onload?.());
            }
        }
        URL.createObjectURL = vi.fn((file: Blob) => `blob://${(file as File).name}`);
        vi.stubGlobal('Image', TestImage);
        mocks.parseImageFile
            .mockResolvedValueOnce({
                metadata: { positivePrompt: 'browser prompt' },
                extra: { isFavorite: true },
            })
            .mockRejectedValueOnce(new Error('bad browser file'));

        try {
            const result = await processWebFiles([
                new File(['ok'], 'ok.png', { type: 'image/png', lastModified: 1234 }),
                new File(['bad'], 'bad.jpg', { type: 'image/jpeg', lastModified: 5678 }),
                new File(['skip'], 'notes.txt', { type: 'text/plain' }),
            ]);

            expect(result.stats).toEqual({
                processed: 3,
                imported: 1,
                skipped: 0,
                errors: 1,
            });
            expect(result.images[0].id).toMatch(/^imported_\d+_0$/);
            expect(result.images[0]).toMatchObject({
                url: 'blob://ok.png',
                thumbnailUrl: 'blob://ok.png',
                filename: 'ok.png',
                width: 321,
                height: 654,
                isFavorite: true,
                metadata: {
                    tool: GeneratorTool.UNKNOWN,
                    model: 'Unknown',
                    steps: 0,
                    cfg: 0,
                    sampler: 'Unknown',
                    positivePrompt: 'browser prompt',
                    negativePrompt: '',
                    generationType: 'unknown',
                },
            });
        } finally {
            URL.createObjectURL = originalCreateObjectUrl;
            vi.stubGlobal('Image', originalImage);
        }
    });

    // #493: a browser image that fails or never loads (the desktop CSP blocked blob: images) used to
    // leave the import waiting forever, holding the import run. It must settle and count as failed.
    it('settles when a browser image fails or never loads, and stops when cancelled', async () => {
        const originalCreateObjectUrl = URL.createObjectURL;
        const originalImage = globalThis.Image;
        class StuckImage {
            width = 0;
            height = 0;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;

            set src(value: string) {
                if (value.includes('broken')) queueMicrotask(() => this.onerror?.());
                // Any other image never loads.
            }
        }
        URL.createObjectURL = vi.fn((file: Blob) => `blob://${(file as File).name}`);
        vi.stubGlobal('Image', StuckImage);
        mocks.parseImageFile.mockResolvedValue({ metadata: {}, extra: {} });
        vi.useFakeTimers();

        try {
            const pending = processWebFiles([
                new File(['x'], 'broken.png', { type: 'image/png' }),
                new File(['x'], 'stuck.png', { type: 'image/png' }),
            ]);
            await vi.advanceTimersByTimeAsync(WEB_IMAGE_LOAD_TIMEOUT_MS);
            const result = await pending;

            expect(result.stats).toEqual({ processed: 2, imported: 0, skipped: 0, errors: 2 });
            expect(result.wasCancelled).toBe(false);

            const controller = new AbortController();
            controller.abort();
            const cancelled = await processWebFiles([new File(['x'], 'stuck.png', { type: 'image/png' })], controller.signal);
            expect(cancelled.wasCancelled).toBe(true);
            expect(cancelled.stats.errors).toBe(0);
        } finally {
            vi.useRealTimers();
            mocks.parseImageFile.mockReset();
            URL.createObjectURL = originalCreateObjectUrl;
            vi.stubGlobal('Image', originalImage);
        }
    });

    // #384: the scan refuses resource folders outside the scope, and a folder that
    // cannot be registered is missing, which the scan used to skip.
    it('scans only the resource folders that could be registered', async () => {
        mocks.filterAccessibleFolders.mockResolvedValueOnce(['C:/models']);
        mocks.scanModelThumbnails.mockResolvedValueOnce({
            status: 'ok',
            data: { scanned: 0, matched: 0, updated: 0, missing: [] },
        });

        await scanResourceThumbnails(['C:/models', 'D:/unplugged']);

        expect(mocks.filterAccessibleFolders).toHaveBeenCalledWith(['C:/models', 'D:/unplugged']);
        expect(mocks.scanModelThumbnails).toHaveBeenCalledWith(['C:/models']);
    });

    it('delegates resource thumbnail scans through the generated command wrapper', async () => {
        mocks.scanModelThumbnails.mockResolvedValueOnce({
            status: 'ok',
            data: {
                scanned: 2,
                matched: 1,
                updated: 1,
                missing: ['C:/models/missing.safetensors'],
            },
        });

        await expect(scanResourceThumbnails(['C:/models/a.safetensors'])).resolves.toEqual({
            scanned: 2,
            matched: 1,
            updated: 1,
            missing: ['C:/models/missing.safetensors'],
        });
        expect(mocks.scanModelThumbnails).toHaveBeenCalledWith(['C:/models/a.safetensors']);
    });

    it('rethrows resource thumbnail scan failures for the maintenance UI to surface', async () => {
        const failure = new Error('thumbnail scan failed');
        mocks.scanModelThumbnails.mockResolvedValueOnce({
            status: 'error',
            error: failure,
        });

        await expect(scanResourceThumbnails(['C:/models/a.safetensors'])).rejects.toThrow(failure);
    });

    it('waits for targeted files to report stable nonzero sizes before scanning', async () => {
        vi.useFakeTimers();
        const onProgress = vi.fn();
        mocks.getFileSizesBulk
            .mockResolvedValueOnce({ status: 'ok', data: [] })
            .mockResolvedValueOnce({ status: 'ok', data: [100] })
            .mockResolvedValueOnce({ status: 'ok', data: [100] })
            .mockResolvedValueOnce({ status: 'ok', data: [100] });
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/new-image.png',
                metadata: { tool: 'ComfyUI', model: 'Stable Model' },
                timestamp: 3000,
                width: 512,
                height: 512,
                fileSize: 100,
                originalChunks: {},
            },
        ]);
        const resultPromise = processTargetedFiles(['C:/library/new-image.png'], {
            waitForStableFiles: true,
            forceRescan: true,
            onProgress,
        });
        await vi.runAllTimersAsync();
        const result = await resultPromise;
        vi.useRealTimers();

        expect(result.wasCancelled).toBe(false);
        expect(result.stats.imported).toBe(1);
        expect(mocks.getFileSizesBulk).toHaveBeenCalledTimes(4);
        expect(onProgress).toHaveBeenCalledWith(0, 1, 'Waiting for 1 file(s) to finish writing...');
    });

    it('continues after file stability probes repeatedly fail', async () => {
        vi.useFakeTimers();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.getFileSizesBulk.mockRejectedValue(new Error('probe failed'));
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/new-image.png',
                metadata: { tool: 'ComfyUI', model: 'Fallback Model' },
                timestamp: 3000,
                width: 512,
                height: 512,
                fileSize: 100,
                originalChunks: {},
            },
        ]);
        const resultPromise = processTargetedFiles(['C:/library/new-image.png'], { waitForStableFiles: true, forceRescan: true });
        await vi.runAllTimersAsync();
        const result = await resultPromise;
        vi.useRealTimers();

        expect(result.wasCancelled).toBe(false);
        expect(result.stats.imported).toBe(1);
        expect(warnSpy).toHaveBeenCalledWith('[Import] File stability probe failed; retrying before import.', expect.any(Error));
        expect(warnSpy).toHaveBeenCalledWith('[Import] 1 file(s) did not stabilize before import; continuing.');
        warnSpy.mockRestore();
    });

    it('cancels when aborted immediately after a file stability probe', async () => {
        const controller = new AbortController();
        mocks.getFileSizesBulk.mockImplementation(async () => {
            controller.abort();
            return { status: 'ok', data: [100] };
        });
        const result = await processTargetedFiles(['C:/library/new-image.png'], {
            waitForStableFiles: true,
            forceRescan: true,
            abortSignal: controller.signal,
        });

        expect(result.wasCancelled).toBe(true);
        expect(result.cancelledSourcePaths).toEqual(['C:/library/new-image.png']);
        expect(mocks.scanImagesBulk).not.toHaveBeenCalled();
    });

    it('returns the empty targeted result without starting import work', async () => {
        const result = await processTargetedFiles([]);
        expect(result).toMatchObject({
            images: [],
            stats: { processed: 0, imported: 0, skipped: 0, errors: 0 },
            wasCancelled: false,
        });
        expect(mocks.scanImagesBulk).not.toHaveBeenCalled();
    });

    it('treats an image path with an empty directory scan as a direct file', async () => {
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({ status: 'ok', data: [] });
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/direct.webp',
                metadata: {},
                timestamp: 1,
                width: 10,
                height: 10,
                fileSize: 5,
                originalChunks: {},
            },
        ]);
        const result = await processFoldersUnified([{ path: 'C:/library/direct.webp', variant: GeneratorTool.UNKNOWN }], {
            forceRescan: true,
        });

        expect(result.stats.imported).toBe(1);
        expect(result.completedSourcePaths).toContain('C:/library/direct.webp');
    });

    it('accounts an empty metadata batch without inserting rows', async () => {
        mocks.scanImagesBulk.mockResolvedValueOnce([]);
        const result = await processTargetedFiles(['C:/library/empty.png'], { forceRescan: true });
        expect(result.stats.processed).toBe(1);
        expect(result.stats.imported).toBe(0);
        expect(mocks.insertImagesBatch).not.toHaveBeenCalled();
    });

    it('warns and continues when stored metadata JSON is malformed', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/updated-image.png',
                metadata: { model: 'Changed' },
                timestamp: 2,
                width: 10,
                height: 10,
                fileSize: 2,
                originalChunks: {},
            },
        ]);
        mocks.getExistingMetadata.mockResolvedValueOnce(
            new Map([
                ['C:/library/updated-image.png', { timestamp: 1, fileSize: 1, metadataJson: '{bad', isFavorite: false, isPinned: false }],
            ])
        );

        const result = await processTargetedFiles(['C:/library/updated-image.png'], { forceRescan: true });
        expect(result.stats.imported).toBe(1);
        expect(warnSpy).toHaveBeenCalledWith('[Import] Failed to parse existing metadata during facet diff', expect.any(Error));
        warnSpy.mockRestore();
    });

    it('logs asynchronous facet cleanup failures after folder import', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mocks.rebuildFacetCache.mockRejectedValueOnce(new Error('cleanup failed'));
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/new-image.png',
                metadata: {},
                timestamp: 1,
                width: 10,
                height: 10,
                fileSize: 5,
                originalChunks: {},
            },
        ]);
        await processFoldersUnified([{ path: 'C:/library', variant: GeneratorTool.UNKNOWN }], { forceRescan: true });
        await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith('[Import] Failed cleanup', expect.any(Error)));
        errorSpy.mockRestore();
    });

    it('cancels when aborted after native scanning, metadata lookup, or upsert', async () => {
        const scanAbort = new AbortController();
        mocks.scanImagesBulk.mockImplementationOnce(async () => {
            scanAbort.abort();
            return [
                {
                    path: 'C:/library/scan-abort.png',
                    metadata: {},
                    timestamp: 1,
                    width: 10,
                    height: 10,
                    fileSize: 5,
                    originalChunks: {},
                },
            ];
        });
        await expect(
            processTargetedFiles(['C:/library/scan-abort.png'], { forceRescan: true, abortSignal: scanAbort.signal })
        ).resolves.toMatchObject({ wasCancelled: true });

        const lookupAbort = new AbortController();
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/lookup-abort.png',
                metadata: {},
                timestamp: 1,
                width: 10,
                height: 10,
                fileSize: 5,
                originalChunks: {},
            },
        ]);
        mocks.getExistingMetadata.mockImplementationOnce(async () => {
            lookupAbort.abort();
            return new Map();
        });
        await expect(
            processTargetedFiles(['C:/library/lookup-abort.png'], { forceRescan: true, abortSignal: lookupAbort.signal })
        ).resolves.toMatchObject({ wasCancelled: true });

        const upsertAbort = new AbortController();
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/upsert-abort.png',
                metadata: {},
                timestamp: 1,
                width: 10,
                height: 10,
                fileSize: 5,
                originalChunks: {},
            },
        ]);
        mocks.insertImagesBatch.mockImplementationOnce(async () => {
            upsertAbort.abort();
        });
        await expect(
            processTargetedFiles(['C:/library/upsert-abort.png'], { forceRescan: true, abortSignal: upsertAbort.signal })
        ).resolves.toMatchObject({ wasCancelled: true });
    });

    it('covers targeted cancellation and duplicate-check boundaries', async () => {
        await expect(processTargetedFiles(['C:/library/pre-abort.png'], { abortSignal: abortSignalOnRead(1) })).resolves.toMatchObject({
            wasCancelled: true,
        });

        const duplicateProgress = vi.fn();
        mocks.dbSelect.mockResolvedValueOnce([{ id: 'C:/library/duplicate.png' }]);
        const duplicate = await processTargetedFiles(['C:/library/duplicate.png'], { onProgress: duplicateProgress });
        expect(duplicate.stats.skipped).toBe(1);
        expect(duplicateProgress).toHaveBeenCalledWith(0, 1, 'Checking for duplicates...');

        mocks.dbSelect.mockResolvedValueOnce([]);
        await expect(processTargetedFiles(['C:/library/lookup-cancel.png'], { abortSignal: abortSignalOnRead(2) })).resolves.toMatchObject({
            wasCancelled: true,
        });

        await expect(
            processTargetedFiles(['C:/library/batch-cancel.png'], { forceRescan: true, abortSignal: abortSignalOnRead(2) })
        ).resolves.toMatchObject({ wasCancelled: true });
    });

    it('covers cancellation before metadata lookup, before upsert, and inside batch errors', async () => {
        const scanResult = (path: string) => ({
            path,
            metadata: {},
            timestamp: 1,
            width: 10,
            height: 10,
            fileSize: 5,
            originalChunks: {},
        });
        mocks.scanImagesBulk.mockResolvedValueOnce([scanResult('C:/library/pre-meta.png')]);
        await expect(
            processTargetedFiles(['C:/library/pre-meta.png'], { forceRescan: true, abortSignal: abortSignalOnRead(4) })
        ).resolves.toMatchObject({ wasCancelled: true });

        mocks.scanImagesBulk.mockResolvedValueOnce([scanResult('C:/library/pre-upsert.png')]);
        mocks.getExistingMetadata.mockResolvedValueOnce(new Map());
        await expect(
            processTargetedFiles(['C:/library/pre-upsert.png'], { forceRescan: true, abortSignal: abortSignalOnRead(6) })
        ).resolves.toMatchObject({ wasCancelled: true });

        mocks.scanImagesBulk.mockRejectedValueOnce(new Error('scan failed'));
        await expect(
            processTargetedFiles(['C:/library/error-abort.png'], { forceRescan: true, abortSignal: abortSignalOnRead(3) })
        ).resolves.toMatchObject({ wasCancelled: true });
    });

    it('covers folder cancellation after scan, during scan failure, and before task processing', async () => {
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({
            status: 'ok',
            data: [
                {
                    path: 'C:/library/after-scan.png',
                    modified: 1,
                    size: 1,
                },
            ],
        });
        await expect(
            processFoldersUnified([{ path: 'C:/library/source-a' }], { abortSignal: abortSignalOnRead(2) })
        ).resolves.toMatchObject({ wasCancelled: true });

        mocks.scanDirectoryWithStats.mockRejectedValueOnce(new Error('directory failed'));
        await expect(
            processFoldersUnified([{ path: 'C:/library/source-b' }], { abortSignal: abortSignalOnRead(2) })
        ).resolves.toMatchObject({ wasCancelled: true });

        mocks.scanDirectoryWithStats.mockResolvedValueOnce({
            status: 'ok',
            data: [
                {
                    path: 'C:/library/task.png',
                    modified: 1,
                    size: 1,
                },
            ],
        });
        const beforeTask = await processFoldersUnified([{ path: 'C:/library/source-c' }], { abortSignal: abortSignalOnRead(3) });
        expect(beforeTask.wasCancelled).toBe(true);
        expect(beforeTask.cancelledSourcePaths).toContain('C:/library/source-c');
    });

    it('points an imported tile with no thumbnail at its original so it can load (#597)', async () => {
        // React 19 drops an empty src, so '' leaves the tile on the shimmer forever.
        // thumbnailUrl === url is how database rows mark "no own thumbnail".
        mocks.scanImagesBulk.mockResolvedValueOnce([
            { path: 'C:/library/fresh.png', metadata: {}, thumbnail: '', width: 1, height: 1, fileSize: 1 },
        ]);

        const result = await processTargetedFiles(['C:/library/fresh.png'], { forceRescan: true });

        expect(result.images[0].thumbnailUrl).not.toBe('');
        expect(result.images[0].thumbnailUrl).toBe(result.images[0].url);
    });

    it('persists no thumbnail path for an import without one, so a stored thumbnail survives re-import (#597)', async () => {
        mocks.scanImagesBulk.mockResolvedValueOnce([
            { path: 'C:/library/fresh.png', metadata: {}, thumbnail: '', width: 1, height: 1, fileSize: 1 },
        ]);

        const result = await processTargetedFiles(['C:/library/fresh.png'], { forceRescan: true });

        expect(mocks.insertImagesBatch).toHaveBeenCalledTimes(1);
        const persisted = mocks.insertImagesBatch.mock.calls[0][0] as AIImage[];
        expect(persisted[0].thumbnailUrl).toBe('');
        expect(result.images[0].thumbnailUrl).toBe(result.images[0].url);
    });

    describe('thumbnails during import', () => {
        const scannedWithThumbnail = (path: string) => ({
            path,
            metadata: { tool: 'ComfyUI', model: 'Live Model' },
            timestamp: 9000,
            width: 1024,
            height: 1024,
            fileSize: 4_000_000,
            thumbnail: `${APP_THUMBNAIL_DIR}/live.webp`,
            thumbnailSource: 'ambit',
            thumbnailVersion: 2,
            microThumbnail: 'mini-live',
            originalChunks: {},
        });

        it('makes Live Watch thumbnails in the row insert, so a new image never waits for the healer', async () => {
            mocks.getExistingMetadata.mockResolvedValueOnce(new Map());
            mocks.scanImagesBulk.mockResolvedValueOnce([scannedWithThumbnail('C:/library/live.png')]);

            await processTargetedFiles(['C:/library/live.png'], { forceRescan: true, waitForStableFiles: false });

            expect(mocks.scanImagesBulk).toHaveBeenCalledWith(
                ['C:/library/live.png'],
                APP_THUMBNAIL_DIR,
                false,
                true,
                undefined,
                expect.any(String)
            );
            // One insert carries the row and its thumbnail; no second write dirties the owner cache.
            expect(mocks.insertImagesBatch).toHaveBeenCalledTimes(1);
            const [persisted] = mocks.insertImagesBatch.mock.calls[0][0] as AIImage[];
            expect(persisted.thumbnailUrl).toBe(`asset://${APP_THUMBNAIL_DIR}/live.webp`);
            expect(persisted.thumbnailSource).toBe('ambit');
            expect(persisted.thumbnailVersion).toBe(2);
            expect(persisted.microThumbnail).toBe('mini-live');
        });

        it('still imports a Live Watch image whose thumbnail failed, leaving the thumbnail to the healer', async () => {
            mocks.getExistingMetadata.mockResolvedValueOnce(new Map());
            mocks.scanImagesBulk.mockResolvedValueOnce([
                {
                    ...scannedWithThumbnail('C:/library/live.png'),
                    thumbnail: '',
                    thumbnailSource: undefined,
                    thumbnailVersion: 0,
                    microThumbnail: undefined,
                    thumbnailError: 'Failed to save thumbnail: disk full',
                },
            ]);
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

            const result = await processTargetedFiles(['C:/library/live.png'], { forceRescan: true });

            expect(result.failedPaths).toEqual([]);
            expect(result.handledPaths).toEqual(['C:/library/live.png']);
            expect(mocks.insertImagesBatch).toHaveBeenCalledTimes(1);
            const [persisted] = mocks.insertImagesBatch.mock.calls[0][0] as AIImage[];
            expect(persisted.thumbnailUrl).toBe('');
            expect(persisted.metadata.model).toBe('Live Model');
            // The log names the reason, not the file.
            const thumbnailWarning = warn.mock.calls.find(([message]) => String(message).includes('Thumbnail not made'));
            expect(thumbnailWarning).toBeDefined();
            expect(thumbnailWarning?.join(' ')).not.toContain('live.png');
            warn.mockRestore();
        });

        const existingRow = (path: string, timestamp: number) =>
            new Map([[path, { timestamp, fileSize: 4_000_000, metadataJson: '{}', isFavorite: false, isPinned: false }]]);
        const noThumbnail = { thumbnail: undefined, thumbnailSource: undefined, thumbnailVersion: 0, microThumbnail: undefined };

        // The scan makes an Ambit thumbnail for an image that has one from InvokeAI. Saving it would
        // switch the row to Ambit's although nothing about the image changed.
        it('keeps the thumbnail of an unchanged image when the scan made another one', async () => {
            mocks.getExistingMetadata.mockResolvedValueOnce(existingRow('C:/library/live.png', 9000));
            mocks.scanImagesBulk.mockResolvedValueOnce([scannedWithThumbnail('C:/library/live.png')]);

            const result = await processTargetedFiles(['C:/library/live.png'], { forceRescan: true });

            expect(mocks.insertImagesBatch).not.toHaveBeenCalled();
            expect(result.needsThumbnailRepair).toBe(false);
        });

        // #627: nothing else starts the healer after a Live Watch import, so the old thumbnail
        // would stay on screen until the next app start.
        it('asks for the healer when an overwritten image got no new thumbnail', async () => {
            mocks.getExistingMetadata.mockResolvedValueOnce(existingRow('C:/library/live.png', 1000));
            mocks.scanImagesBulk.mockResolvedValueOnce([{ ...scannedWithThumbnail('C:/library/live.png'), ...noThumbnail }]);
            mocks.insertImagesBatch.mockResolvedValueOnce(1);

            const result = await processTargetedFiles(['C:/library/live.png'], { forceRescan: true });

            expect(result.needsThumbnailRepair).toBe(true);
        });

        // The save decides with the rule that queues the thumbnail (2 s tolerance, unknown values are
        // never a change). A stricter check here would start a healer run that finds nothing.
        it.each([
            ['a time rounded by less than 2 s', { timestamp: 7500 }],
            ['no stored size', { fileSize: undefined }],
        ])('does not ask for the healer for %s', async (_case, stored) => {
            const path = 'C:/library/live.png';
            mocks.getExistingMetadata.mockResolvedValueOnce(new Map([[path, { ...existingRow(path, 9000).get(path), ...stored }]]));
            mocks.scanImagesBulk.mockResolvedValueOnce([{ ...scannedWithThumbnail(path), ...noThumbnail }]);
            mocks.insertImagesBatch.mockResolvedValueOnce(0);

            const result = await processTargetedFiles([path], { forceRescan: true });

            expect(mocks.insertImagesBatch).toHaveBeenCalledTimes(1);
            expect(result.needsThumbnailRepair).toBe(false);
        });

        it('does not ask for the healer when the image is unchanged', async () => {
            mocks.getExistingMetadata.mockResolvedValueOnce(existingRow('C:/library/live.png', 9000));
            mocks.scanImagesBulk.mockResolvedValueOnce([{ ...scannedWithThumbnail('C:/library/live.png'), thumbnailVersion: 0 }]);

            const result = await processTargetedFiles(['C:/library/live.png'], { forceRescan: true });

            expect(mocks.insertImagesBatch).not.toHaveBeenCalled();
            expect(result.needsThumbnailRepair).toBe(false);
        });

        it('leaves a Live Watch burst over the cap to the healer, so a large drop imports as fast as before', async () => {
            const paths = Array.from({ length: LIVE_WATCH_IMPORT_THUMBNAIL_CAP + 1 }, (_, index) => `C:/library/burst-${index}.png`);
            mocks.getExistingMetadata.mockResolvedValueOnce(new Map());
            mocks.scanImagesBulk.mockResolvedValueOnce([]);

            await processTargetedFiles(paths, { forceRescan: true });

            expect(mocks.getThumbnailDir).not.toHaveBeenCalled();
            expect(mocks.scanImagesBulk).toHaveBeenCalledWith(expect.any(Array), '', true, true, undefined, expect.any(String));
        });

        it('still imports a Live Watch batch when the thumbnail folder cannot be resolved', async () => {
            mocks.getThumbnailDir.mockResolvedValueOnce(undefined);
            mocks.getExistingMetadata.mockResolvedValueOnce(new Map());

            await processTargetedFiles(['C:/library/live.png'], { forceRescan: true });

            expect(mocks.scanImagesBulk).toHaveBeenCalledWith(['C:/library/live.png'], '', true, true, undefined, expect.any(String));
        });

        it('keeps folder imports and catch-ups background-only, so their speed does not change', async () => {
            mocks.getExistingMetadata.mockResolvedValue(new Map());
            mocks.scanDirectoryWithStats.mockResolvedValue({
                status: 'ok',
                data: [{ path: 'C:/library/folder.png', modified: 1000, size: 100 }],
            });
            mocks.scanImagesBulk.mockResolvedValue([scannedWithThumbnail('C:/library/folder.png')]);

            await processNativePaths(['C:/library'], undefined, undefined, undefined, undefined, false, true);
            await processFoldersUnified([{ path: 'C:/library' }], { forceRescan: true });

            expect(mocks.getThumbnailDir).not.toHaveBeenCalled();
            expect(mocks.scanImagesBulk).toHaveBeenCalledTimes(2);
            for (const call of mocks.scanImagesBulk.mock.calls) {
                expect(call[1]).toBe('');
                expect(call[2]).toBe(true);
            }
        });
    });

    it('maps sparse native metadata to safe image defaults', async () => {
        mocks.scanImagesBulk.mockResolvedValueOnce([
            {
                path: 'C:/library/sparse.png',
                metadata: {},
                timestamp: undefined,
                width: undefined,
                height: undefined,
                fileSize: undefined,
                thumbnail: undefined,
                isIntermediate: undefined,
                originalChunks: undefined,
            },
        ]);

        const result = await processTargetedFiles(['C:/library/sparse.png'], { forceRescan: true });
        expect(result.images[0]).toMatchObject({
            filename: 'sparse.png',
            width: 0,
            height: 0,
            thumbnailUrl: 'asset://C:/library/sparse.png',
            isIntermediate: false,
            metadata: {
                tool: GeneratorTool.UNKNOWN,
                model: 'Unknown',
                steps: 0,
                cfg: 0,
                sampler: 'Unknown',
                positivePrompt: '',
                negativePrompt: '',
                generationType: 'unknown',
            },
        });
        expect(result.images[0].timestamp).toBeGreaterThan(0);
    });

    it('uses native-wrapper defaults and reports an empty folder without a progress callback', async () => {
        await expect(processNativePaths([])).resolves.toMatchObject({ images: [], wasCancelled: false });
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({ status: 'ok', data: [] });
        await expect(processFoldersUnified([{ path: 'C:/library/no-images' }])).resolves.toMatchObject({
            images: [],
            completedSourcePaths: ['C:/library/no-images'],
        });
    });

    it('deduplicates repeated empty source paths', async () => {
        mocks.scanDirectoryWithStats.mockResolvedValueOnce({ status: 'ok', data: [] }).mockResolvedValueOnce({ status: 'ok', data: [] });
        const result = await processFoldersUnified([{ path: 'C:/library/repeated-empty' }, { path: 'C:/library/repeated-empty' }]);
        expect(result.completedSourcePaths).toEqual(['C:/library/repeated-empty']);
    });

    it('ignores matching native progress when no progress callback is registered', async () => {
        type NativeProgressEvent = { payload: { current: number; total: number; message: string; progressRunId?: string } };
        let listener: ((event: NativeProgressEvent) => void) | undefined;
        mocks.listen.mockImplementationOnce((_event: string, callback: (event: NativeProgressEvent) => void) => {
            listener = callback;
            return Promise.resolve(vi.fn());
        });
        mocks.scanImagesBulk.mockImplementationOnce(
            async (
                paths: string[],
                _thumb: string,
                _skip: boolean,
                _workflow: boolean,
                _tool: GeneratorTool | undefined,
                runId: string
            ) => {
                listener?.({ payload: { current: 1, total: 1, message: 'progress', progressRunId: runId } });
                return [
                    {
                        path: paths[0],
                        metadata: {},
                        timestamp: 1,
                        width: 10,
                        height: 10,
                        fileSize: 5,
                        originalChunks: {},
                    },
                ];
            }
        );

        const result = await processTargetedFiles(['C:/library/no-progress.png'], { forceRescan: true });
        expect(result.stats.imported).toBe(1);
    });
});
