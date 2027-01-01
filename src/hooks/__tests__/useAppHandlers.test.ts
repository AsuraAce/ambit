import React from 'react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { renderHook, act } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { useAppHandlers } from '../useAppHandlers';
import { AIImage, GeneratorTool } from '../../types';
import { countPendingImageFieldWritesForTests } from '../../utils/imageFieldWrites';
import { galleryImageHolder, registerLoadedImages } from '../../utils/loadedImages';
import { OwnerSwitchPendingError } from '../../services/invoke/ownerSwitchGuard';
import { openEveryView } from '../../test/loadedImages';
import { endOwnerSwitchForTest, OWNER_SWITCH_TOAST, startOwnerSwitchForTest } from '../../test/ownerSwitch';

const mockAddToast = vi.fn();
vi.mock('../useToast', () => ({
    useToast: () => ({
        addToast: mockAddToast,
    }),
}));

const mockUpdateImageMetadataFields = vi.fn();
const mockRemoveImagesFromLibrary = vi.fn();
const mockRestoreRemovedImages = vi.fn();
const mockDeleteRemovedImagesFromDisk = vi.fn();
const mockGetImagesByIds = vi.fn();
const mockRebuildFacetCache = vi.fn().mockResolvedValue(0);
const mockRevertImageMetadata = vi.fn();
const mockUpdateImageNotesCol = vi.fn();
const mockRebuildFacetCacheIncremental = vi.fn();
const mockRefreshFacetCacheForResourcesStrict = vi.fn();
const mockIncrementFacetCacheVersion = vi.fn();
const mockResolveExactDuplicateGroups = vi.fn();
const mockToggleImageIntermediate = vi.fn();
const mockRefreshCollections = vi.fn();

const mockRefreshSmartCounts = vi.fn();
const mockFilters: { collectionId: string | null } = { collectionId: null };

vi.mock('../../stores/collectionStore', () => {
    const state = {
        refreshCollections: (...args: unknown[]) => mockRefreshCollections(...args),
        refreshSmartCounts: (...args: unknown[]) => mockRefreshSmartCounts(...args),
    };
    return { useCollectionStore: (selector: (value: typeof state) => unknown) => selector(state) };
});

vi.mock('../../stores/searchStore', () => ({
    useSearchStore: { getState: () => ({ filters: mockFilters }) },
}));

vi.mock('../../services/db/imageRepo', () => ({
    toggleImageIntermediate: (...args: unknown[]) => mockToggleImageIntermediate(...args),
    updateImageMetadataFields: (...args: any[]) => mockUpdateImageMetadataFields(...args),
    removeImagesFromLibrary: (...args: any[]) => mockRemoveImagesFromLibrary(...args),
    restoreRemovedImages: (...args: any[]) => mockRestoreRemovedImages(...args),
    deleteRemovedImagesFromDisk: (...args: any[]) => mockDeleteRemovedImagesFromDisk(...args),
    getImagesByIds: (...args: any[]) => mockGetImagesByIds(...args),
    revertImageMetadata: (...args: any[]) => mockRevertImageMetadata(...args),
    updateImageNotesCol: (...args: any[]) => mockUpdateImageNotesCol(...args),
    rebuildFacetCache: (...args: any[]) => mockRebuildFacetCache(...args),
    rebuildFacetCacheIncremental: (...args: any[]) => mockRebuildFacetCacheIncremental(...args),
    refreshFacetCacheForResourcesStrict: (...args: any[]) => mockRefreshFacetCacheForResourcesStrict(...args),
}));

vi.mock('../../services/db/exactDuplicateRepo', () => ({
    resolveExactDuplicateGroups: (...args: unknown[]) => mockResolveExactDuplicateGroups(...args),
}));

vi.mock('../../stores/libraryStore', () => ({
    useLibraryStore: (selector: (state: Record<string, () => void>) => unknown) =>
        selector({ incrementFacetCacheVersion: mockIncrementFacetCacheVersion, incrementLibraryContentVersion: vi.fn() }),
}));

describe('useAppHandlers', () => {
    const mockSetImages = vi.fn();
    const mockRefreshMaintenanceCounts = vi.fn();
    const mockRefreshHiddenAvailability = vi.fn();
    let queryClient: QueryClient;
    let dispatchedImages: AIImage[];

    const mockImages: AIImage[] = [
        {
            id: 'img1',
            timestamp: 100,
            url: 'url1',
            thumbnailUrl: 'thumb1',
            filename: 'img1.png',
            width: 512,
            height: 512,
            isFavorite: false,
            metadata: {
                positivePrompt: 'A cat',
                negativePrompt: 'low res',
                model: 'Model A',
                tool: GeneratorTool.AUTOMATIC1111,
                steps: 20,
            } as any,
        },
    ];

    const props = {
        refreshMaintenanceCounts: mockRefreshMaintenanceCounts,
        refreshHiddenAvailability: mockRefreshHiddenAvailability,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        dispatchedImages = [...mockImages];
        mockSetImages.mockImplementation((update: AIImage[] | ((previous: AIImage[]) => AIImage[])) => {
            dispatchedImages = typeof update === 'function' ? update(dispatchedImages) : update;
        });
        queryClient = new QueryClient();
        registerLoadedImages(
            'gallery',
            galleryImageHolder(queryClient, () => dispatchedImages, mockSetImages)
        );
        mockGetImagesByIds.mockResolvedValue([mockImages[0]]);
        mockRevertImageMetadata.mockResolvedValue(undefined);
        mockUpdateImageMetadataFields.mockResolvedValue(undefined);
        mockUpdateImageNotesCol.mockResolvedValue(undefined);
        mockRebuildFacetCache.mockResolvedValue(0);
        mockRebuildFacetCacheIncremental.mockResolvedValue(0);
        mockRefreshFacetCacheForResourcesStrict.mockResolvedValue(0);
        const lifecycleResult = (ids: string[]) => ({
            affectedIds: ids,
            notFoundIds: [],
            membershipWarningIds: [],
            touchedResources: {
                checkpoints: ['Unknown'],
                loras: [],
                embeddings: [],
                hypernetworks: [],
                controlNets: [],
                ipAdapters: [],
                tools: ['Unknown'],
            },
        });
        mockRemoveImagesFromLibrary.mockImplementation(async (ids: string[]) => lifecycleResult(ids));
        mockRestoreRemovedImages.mockImplementation(async (ids: string[]) => lifecycleResult(ids));
        mockRefreshHiddenAvailability.mockResolvedValue(undefined);
        mockToggleImageIntermediate.mockResolvedValue(undefined);
        mockRefreshCollections.mockResolvedValue(undefined);
        mockRefreshSmartCounts.mockResolvedValue(undefined);
        mockFilters.collectionId = null;
        mockResolveExactDuplicateGroups.mockResolvedValue({
            resolvedGroups: 1,
            removedIds: ['img2'],
            keepers: [{ id: 'img1', isFavorite: true, isPinned: true, userMasked: null }],
        });
        mockDeleteRemovedImagesFromDisk.mockResolvedValue({
            clearedIds: ['img1'],
            trashedIds: ['img1'],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
    });

    const renderHandlers = () =>
        renderHook(() => useAppHandlers(props), {
            wrapper: ({ children }: { children: React.ReactNode }) =>
                React.createElement(QueryClientProvider, { client: queryClient }, children),
        });

    it('should update positive prompt and call DB', async () => {
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleUpdatePrompt('img1', 'A cool cat');
        });

        expect(mockSetImages).toHaveBeenCalled();
        expect(mockUpdateImageMetadataFields).toHaveBeenCalledWith('img1', { positivePrompt: 'A cool cat' });
        expect(mockAddToast).toHaveBeenCalledWith('Updated', 'success');
    });

    // The screen must match the saved record, whose mark keeps the edit through a refresh (#686).
    it('marks an edited image field as set by the user', async () => {
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleUpdateModel('img1', 'Model B');
        });

        expect(dispatchedImages[0].metadata.fieldSources).toEqual({ model: 'user_override', overrideModel: 'user_override' });
    });

    it('ignores unchanged prompt, model, and note values', async () => {
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleUpdatePrompt('img1', 'A cat');
            await result.current.handleUpdateNegativePrompt('img1', 'low res');
            await result.current.handleUpdateModel('img1', 'Model A');
            await result.current.handleUpdateModel('img1', '   ');
            await result.current.handleUpdateTool('img1', GeneratorTool.AUTOMATIC1111);
            await result.current.handleUpdateNotes('img1', '');
        });

        expect(mockSetImages).not.toHaveBeenCalled();
        expect(mockUpdateImageMetadataFields).not.toHaveBeenCalled();
        expect(mockUpdateImageNotesCol).not.toHaveBeenCalled();
        expect(mockRebuildFacetCacheIncremental).not.toHaveBeenCalled();
        expect(mockAddToast).not.toHaveBeenCalled();
    });

    it('should handle remove from library', async () => {
        const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
        const queryKey = ['images', { scope: 'library' }] as const;
        queryClient.setQueryData(queryKey, {
            pages: [{ images: mockImages }],
            pageParams: [undefined],
        });
        queryClient.setQueryData([...queryKey, 'counts'], { totalCount: 1, globalCount: 1 });
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleRemoveFromLibrary(['img1']);
        });

        expect(mockRemoveImagesFromLibrary).toHaveBeenCalledWith(['img1']);
        expect(mockSetImages).toHaveBeenCalled();
        expect(mockRefreshMaintenanceCounts).toHaveBeenCalled();
        expect(queryClient.getQueryData<{ pages: Array<{ images: AIImage[] }> }>(queryKey)?.pages[0].images).toEqual([]);
        expect(queryClient.getQueryData([...queryKey, 'counts'])).toEqual({ totalCount: 0, globalCount: 0 });
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['images'] });
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['invoke-image-references'] });
    });

    it('does not change local state when remove persistence fails', async () => {
        const failure = new Error('database unavailable');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockRemoveImagesFromLibrary.mockRejectedValueOnce(failure);
        const { result } = renderHandlers();

        try {
            await act(async () => {
                await expect(result.current.handleRemoveFromLibrary(['img1'])).rejects.toThrow(failure);
            });

            expect(mockSetImages).not.toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith('Could not remove the selected items. The library was left unchanged.', 'error');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('keeps a committed removal successful when reference refresh fails', async () => {
        const refreshError = new Error('refresh unavailable');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(queryClient, 'invalidateQueries').mockRejectedValueOnce(refreshError);
        const { result } = renderHandlers();

        try {
            await act(async () => result.current.handleRemoveFromLibrary(['img1']));

            expect(dispatchedImages).toEqual([]);
            expect(mockAddToast).toHaveBeenCalledWith('Removed 1 item from the library', 'success');
            expect(mockAddToast).toHaveBeenCalledWith('Items were removed, but some views may need a refresh.', 'warning');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it.each([false, true])(
        'refetches restored images through the active query when InvokeAI asset visibility is %s',
        async (showInvokeImageAssets) => {
            dispatchedImages = [];
            const restoredAsset: AIImage = {
                ...mockImages[0],
                id: 'invoke-control',
                invokeImageCategory: 'control',
            };
            let isRestored = false;
            mockRestoreRemovedImages.mockImplementationOnce(async (ids: string[]) => {
                isRestored = true;
                return {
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
                };
            });
            const queryKey = ['images', { showInvokeImageAssets }] as const;
            const emptyResult: {
                pages: Array<{ images: AIImage[]; totalCount: number; globalCount: number }>;
                pageParams: undefined[];
            } = {
                pages: [{ images: [], totalCount: 0, globalCount: 0 }],
                pageParams: [undefined],
            };
            const observer = new QueryObserver(queryClient, {
                queryKey,
                queryFn: async () => ({
                    pages: [
                        {
                            images: isRestored && showInvokeImageAssets ? [restoredAsset] : [],
                            totalCount: isRestored && showInvokeImageAssets ? 1 : 0,
                            globalCount: 1,
                        },
                    ],
                    pageParams: [undefined],
                }),
                initialData: emptyResult,
                staleTime: Infinity,
            });
            const unsubscribe = observer.subscribe(() => undefined);
            const { result } = renderHandlers();

            try {
                await act(async () => {
                    await result.current.handleRestoreImages(['invoke-control']);
                });

                const refreshed = queryClient.getQueryData<typeof emptyResult>(queryKey);
                expect(mockRestoreRemovedImages).toHaveBeenCalledWith(['invoke-control']);
                expect(refreshed?.pages[0].images.map((image) => image.id)).toEqual(showInvokeImageAssets ? ['invoke-control'] : []);
                expect(mockSetImages).not.toHaveBeenCalled();
                expect(mockRefreshHiddenAvailability).toHaveBeenCalledOnce();
            } finally {
                unsubscribe();
            }
        }
    );

    // The mark lives only in the database, which nothing watches, so every view that depends on it must be
    // told to read again (#703).
    it.each([true, false])('updates the gallery and counts when the intermediate mark becomes %s', async (isIntermediate) => {
        let marked = !isIntermediate;
        mockToggleImageIntermediate.mockImplementation(async (_id: string, next: boolean) => {
            marked = next;
        });
        const readGallery = () => (marked ? [] : ['img1']);
        const subscriptions = [['images', 'gallery'], ['libraryStats'], ['parameterRanges']].map((queryKey) =>
            new QueryObserver(queryClient, {
                queryKey,
                queryFn: async () => readGallery(),
                initialData: readGallery(),
                staleTime: Infinity,
            }).subscribe(() => undefined)
        );
        const { result } = renderHandlers();

        try {
            await act(async () => {
                await expect(result.current.handleSetIntermediate(['img1'], isIntermediate)).resolves.toBe(true);
            });

            expect(mockToggleImageIntermediate).toHaveBeenCalledWith('img1', isIntermediate);
            const expected = isIntermediate ? [] : ['img1'];
            await vi.waitFor(() => {
                expect(queryClient.getQueryData(['images', 'gallery'])).toEqual(expected);
                expect(queryClient.getQueryData(['libraryStats'])).toEqual(expected);
                expect(queryClient.getQueryData(['parameterRanges'])).toEqual(expected);
            });
            expect(mockRefreshHiddenAvailability).toHaveBeenCalledOnce();
            expect(mockRefreshMaintenanceCounts).toHaveBeenCalledOnce();
            expect(mockRefreshCollections).toHaveBeenCalledOnce();
        } finally {
            subscriptions.forEach((unsubscribe) => unsubscribe());
        }
    });

    // refreshCollections leaves archived and prompt-search smart collections uncounted.
    it('recounts the open collection after the intermediate mark changes', async () => {
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleSetIntermediate(['img1'], true);
        });
        expect(mockRefreshSmartCounts).not.toHaveBeenCalled();

        mockFilters.collectionId = 'smart-1';
        await act(async () => {
            await result.current.handleSetIntermediate(['img1'], false);
        });
        expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
            collectionIds: ['smart-1'],
            includeArchived: true,
            includePromptSearch: true,
            markPending: true,
        });
    });

    it('reports a failed intermediate mark and still refreshes for the images saved before it', async () => {
        const failure = new Error('database is locked');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHandlers();

        try {
            mockToggleImageIntermediate.mockRejectedValueOnce(failure);
            await act(async () => {
                await expect(result.current.handleSetIntermediate(['img1'], true)).resolves.toBe(false);
            });
            expect(mockAddToast).toHaveBeenCalledWith('Failed to update the intermediate mark', 'error');
            expect(mockRefreshMaintenanceCounts).not.toHaveBeenCalled();

            mockToggleImageIntermediate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
            await act(async () => {
                await expect(result.current.handleSetIntermediate(['img1', 'img2'], false)).resolves.toBe(false);
            });
            expect(mockRefreshMaintenanceCounts).toHaveBeenCalledOnce();
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('should handle delete file for removed items', async () => {
        const queryKey = ['images', { scope: 'stale-library' }] as const;
        queryClient.setQueryData(queryKey, {
            pages: [{ images: mockImages }],
            pageParams: [undefined],
        });
        queryClient.setQueryData([...queryKey, 'counts'], { totalCount: 1, globalCount: 1 });
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleDeleteFile(['img1']);
        });

        expect(mockDeleteRemovedImagesFromDisk).toHaveBeenCalledWith(['img1']);
        expect(dispatchedImages).toEqual([]);
        expect(queryClient.getQueryData<{ pages: Array<{ images: AIImage[] }> }>(queryKey)?.pages[0].images).toEqual([]);
        expect(queryClient.getQueryData([...queryKey, 'counts'])).toEqual({ totalCount: 0, globalCount: 0 });
    });

    it('keeps a committed disk deletion successful when gallery refresh fails', async () => {
        const refreshError = new Error('refresh unavailable');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(queryClient, 'invalidateQueries').mockRejectedValueOnce(refreshError);
        const { result } = renderHandlers();

        try {
            await act(async () => {
                await expect(result.current.handleDeleteFile(['img1'])).resolves.toMatchObject({
                    clearedIds: ['img1'],
                });
            });

            expect(dispatchedImages).toEqual([]);
            expect(mockAddToast).toHaveBeenCalledWith('Moved 1 file to OS trash and removed it from Ambit', 'success');
            expect(mockAddToast).toHaveBeenCalledWith('Files were deleted, but some views may need a refresh.', 'warning');
            expect(mockAddToast).not.toHaveBeenCalledWith(
                'Could not finish deleting the selected files. The Removed entries were kept.',
                'error'
            );
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('should show warning toast when removed delete partially fails', async () => {
        mockDeleteRemovedImagesFromDisk.mockResolvedValue({
            clearedIds: ['img1'],
            trashedIds: ['img1'],
            alreadyMissingIds: [],
            failedIds: ['img2'],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleDeleteFile(['img1', 'img2']);
        });

        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('still need attention'), 'warning');
    });

    it('reloads the reverted image into local state and query caches', async () => {
        const recoveredImage: AIImage = {
            ...mockImages[0],
            metadata: {
                ...mockImages[0].metadata,
                positivePrompt: 'Recovered prompt',
            },
        };
        const revertedImage: AIImage = {
            ...mockImages[0],
            metadata: {
                ...mockImages[0].metadata,
                positivePrompt: 'A cat',
            },
            originalMetadata: mockImages[0].metadata,
        };
        mockGetImagesByIds.mockResolvedValue([revertedImage]);
        queryClient.setQueryData(['images', { scope: 'library' }], {
            pages: [{ images: [recoveredImage], totalCount: 1, globalCount: 1 }],
            pageParams: [undefined],
        });
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleRevertMetadata('img1');
        });

        expect(mockRevertImageMetadata).toHaveBeenCalledWith('img1');
        expect(mockGetImagesByIds).toHaveBeenCalledWith(['img1']);

        const updater = mockSetImages.mock.calls[0][0] as (images: AIImage[]) => AIImage[];
        expect(updater([recoveredImage])[0].metadata.positivePrompt).toBe('A cat');

        const cached = queryClient.getQueryData<{
            pages: Array<{ images: AIImage[] }>;
        }>(['images', { scope: 'library' }]);
        expect(cached?.pages[0].images[0].metadata.positivePrompt).toBe('A cat');
        expect(mockAddToast).toHaveBeenCalledWith('Reverted to original', 'success');
    });

    it('updates negative prompts while preserving existing original metadata', async () => {
        const originalMetadata = { ...mockImages[0].metadata, positivePrompt: 'Original' };
        dispatchedImages = [{ ...mockImages[0], originalMetadata }];
        const { result } = renderHandlers();
        await act(async () => result.current.handleUpdateNegativePrompt('img1', 'new negative'));
        expect(dispatchedImages[0].metadata.negativePrompt).toBe('new negative');
        expect(dispatchedImages[0].originalMetadata).toBe(originalMetadata);
        expect(mockUpdateImageMetadataFields).toHaveBeenCalledWith('img1', { negativePrompt: 'new negative' });
    });

    it('updates model and tool metadata and refreshes their facet caches', async () => {
        const { result } = renderHandlers();
        await act(async () => result.current.handleUpdateModel('img1', 'Model B'));
        await act(async () => Promise.resolve());
        expect(dispatchedImages[0].metadata.overrideModel).toBe('Model B');
        expect(mockRebuildFacetCacheIncremental).toHaveBeenCalledWith('checkpoints');

        await act(async () => result.current.handleUpdateTool('img1', GeneratorTool.COMFYUI));
        await act(async () => Promise.resolve());
        expect(dispatchedImages[0].metadata.tool).toBe(GeneratorTool.COMFYUI);
        expect(mockRebuildFacetCacheIncremental).toHaveBeenCalledWith('tools');
        expect(mockIncrementFacetCacheVersion).toHaveBeenCalled();
    });

    it('ignores metadata and note updates for missing images', async () => {
        const { result } = renderHandlers();
        await act(async () => {
            await result.current.handleUpdatePrompt('missing', 'x');
            await result.current.handleUpdateNegativePrompt('missing', 'x');
            await result.current.handleUpdateModel('missing', 'x');
            await result.current.handleUpdateTool('missing', GeneratorTool.COMFYUI);
            await result.current.handleUpdateNotes('missing', 'x');
        });
        expect(mockUpdateImageMetadataFields).not.toHaveBeenCalled();
        expect(mockUpdateImageNotesCol).not.toHaveBeenCalled();
    });

    it('updates notes and leaves unrelated images unchanged', async () => {
        dispatchedImages = [mockImages[0], { ...mockImages[0], id: 'img2' }];
        const { result } = renderHandlers();
        await act(async () => result.current.handleUpdateNotes('img1', 'note'));
        expect(dispatchedImages.map((image) => image.notes)).toEqual(['note', undefined]);
        expect(mockUpdateImageNotesCol).toHaveBeenCalledWith('img1', 'note');
        expect(mockAddToast).toHaveBeenCalledWith('Saved', 'success');
    });

    // A failed notes write reverts only the notes: a pin that landed meanwhile is in the database (#492).
    it('keeps a pin that landed while a notes write was pending when the notes write fails', async () => {
        let failNotes: (error: Error) => void = () => undefined;
        mockUpdateImageNotesCol.mockReturnValueOnce(new Promise((_, reject) => (failNotes = reject)));
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHandlers();

        let notesWrite: Promise<void> = Promise.resolve();
        act(() => {
            notesWrite = result.current.handleUpdateNotes('img1', 'note');
        });
        dispatchedImages = dispatchedImages.map((image) => (image.id === 'img1' ? { ...image, isPinned: true } : image));
        await act(async () => {
            failNotes(new Error('database is locked'));
            await notesWrite;
        });

        expect(mockAddToast).toHaveBeenCalledWith('Failed to save notes', 'error');
        expect(dispatchedImages[0].notes).toBeUndefined();
        expect(dispatchedImages[0].isPinned).toBe(true);
        expect(countPendingImageFieldWritesForTests()).toBe(0);
        error.mockRestore();
    });

    it('rolls back notes and reports an error when persistence fails', async () => {
        dispatchedImages = [mockImages[0], { ...mockImages[0], id: 'img2' }];
        mockUpdateImageNotesCol.mockRejectedValueOnce(new Error('missing row'));
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHandlers();

        await act(async () => result.current.handleUpdateNotes('img1', 'note'));

        expect(dispatchedImages.map((image) => image.notes)).toEqual([undefined, undefined]);
        expect(mockAddToast).toHaveBeenCalledWith('Failed to save notes', 'error');
        expect(error).toHaveBeenCalledWith('[Notes] Failed to persist notes', expect.any(Error));
        error.mockRestore();
    });

    // An edit the database refused must not keep showing as saved (#498).
    describe('failed metadata edits', () => {
        type Handlers = ReturnType<typeof useAppHandlers>;
        const video: AIImage = {
            ...mockImages[0],
            mediaType: 'video',
            metadata: {
                ...mockImages[0].metadata,
                generationMode: 'text_to_video',
                fieldSources: { positivePrompt: 'embedded', model: 'embedded', generationMode: 'embedded' },
            },
        };
        const edits: [string, (h: Handlers) => Promise<void>, string][] = [
            ['prompt', (h) => h.handleUpdatePrompt('img1', 'A dog'), 'Failed to save the prompt'],
            ['negative prompt', (h) => h.handleUpdateNegativePrompt('img1', 'blurry'), 'Failed to save the negative prompt'],
            ['model', (h) => h.handleUpdateModel('img1', 'Model B'), 'Failed to save the model'],
            ['generator', (h) => h.handleUpdateTool('img1', GeneratorTool.COMFYUI), 'Failed to save the generator'],
            ['generation mode', (h) => h.handleUpdateVideoGenerationMode('img1', 'image_to_video'), 'Failed to save the generation mode'],
        ];
        let errorSpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
            errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        });
        afterEach(() => errorSpy.mockRestore());

        const renderFor = (image: AIImage) => {
            dispatchedImages = [image];
            return renderHandlers().result;
        };
        const deferWrite = () => {
            let fail: (error: Error) => void = () => undefined;
            let land: () => void = () => undefined;
            mockUpdateImageMetadataFields.mockReturnValueOnce(
                new Promise<void>((resolve, reject) => {
                    land = resolve;
                    fail = reject;
                })
            );
            return { land: () => land(), fail: () => fail(new Error('database is locked')) };
        };

        it.each(edits)('puts the %s back and says it was not saved', async (_name, edit, message) => {
            const write = deferWrite();
            const result = renderFor(video);

            let saving: Promise<void> = Promise.resolve();
            act(() => {
                saving = edit(result.current);
            });
            expect(dispatchedImages[0]).not.toEqual(video);
            await act(async () => {
                write.fail();
                await saving;
            });

            // Strict: a leftover `undefined` would hide the value and source of the viewer's full record.
            expect(dispatchedImages[0].metadata).toStrictEqual(video.metadata);
            expect(dispatchedImages[0].originalMetadata).toBeUndefined();
            expect(mockAddToast.mock.calls).toEqual([[message, 'error']]);
            expect(mockRebuildFacetCacheIncremental).not.toHaveBeenCalled();
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });

        it('keeps a favorite set while the edit was being saved', async () => {
            const write = deferWrite();
            const result = renderFor(mockImages[0]);

            let saving: Promise<void> = Promise.resolve();
            act(() => {
                saving = result.current.handleUpdatePrompt('img1', 'A dog');
            });
            dispatchedImages = dispatchedImages.map((image) => ({ ...image, isFavorite: true }));
            await act(async () => {
                write.fail();
                await saving;
            });

            expect(dispatchedImages[0].metadata.positivePrompt).toBe('A cat');
            expect(dispatchedImages[0].isFavorite).toBe(true);
        });

        // Pasting parameters saves both prompts at once, before the screen updates in between.
        it('keeps the other prompt, and what it was edited from, when one of two edits fails', async () => {
            const prompt = deferWrite();
            const negative = deferWrite();
            const result = renderFor(mockImages[0]);

            let saving: Promise<void>[] = [];
            act(() => {
                saving = [result.current.handleUpdatePrompt('img1', 'A dog'), result.current.handleUpdateNegativePrompt('img1', 'blurry')];
            });
            expect(dispatchedImages[0].metadata).toMatchObject({ positivePrompt: 'A dog', negativePrompt: 'blurry' });
            await act(async () => {
                prompt.fail();
                negative.land();
                await Promise.all(saving);
            });

            expect(dispatchedImages[0].metadata).toMatchObject({ positivePrompt: 'A cat', negativePrompt: 'blurry' });
            expect(dispatchedImages[0].originalMetadata).toEqual(mockImages[0].metadata);
        });

        it('keeps a newer prompt when an older one fails late', async () => {
            const older = deferWrite();
            const newer = deferWrite();
            const result = renderFor(mockImages[0]);

            let saving: Promise<void>[] = [];
            act(() => {
                saving = [result.current.handleUpdatePrompt('img1', 'A dog'), result.current.handleUpdatePrompt('img1', 'A fox')];
            });
            await act(async () => {
                newer.land();
                older.fail();
                await Promise.all(saving);
            });

            expect(dispatchedImages[0].metadata.positivePrompt).toBe('A fox');
        });

        it('returns to the image from before both when two edits fail', async () => {
            const prompt = deferWrite();
            const negative = deferWrite();
            const result = renderFor(mockImages[0]);

            let saving: Promise<void>[] = [];
            act(() => {
                saving = [result.current.handleUpdatePrompt('img1', 'A dog'), result.current.handleUpdateNegativePrompt('img1', 'blurry')];
            });
            await act(async () => {
                prompt.fail();
                negative.fail();
                await Promise.all(saving);
            });

            expect(dispatchedImages[0]).toEqual(mockImages[0]);
        });

        it('keeps the original an earlier saved edit was made from', async () => {
            const originalMetadata = { ...mockImages[0].metadata, positivePrompt: 'Original' };
            mockUpdateImageMetadataFields.mockRejectedValueOnce(new Error('database is locked'));
            const result = renderFor({ ...mockImages[0], originalMetadata });

            await act(async () => result.current.handleUpdatePrompt('img1', 'A dog'));

            expect(dispatchedImages[0].metadata.positivePrompt).toBe('A cat');
            expect(dispatchedImages[0].originalMetadata).toBe(originalMetadata);
        });
    });

    it('applies metadata edits to a directly opened asset outside the gallery', async () => {
        let directImage: AIImage = {
            ...mockImages[0],
            id: 'hidden-control',
            filename: 'hidden-control.png',
        };
        const closeViewer = registerLoadedImages('viewer', {
            find: (id) => (id === directImage.id ? directImage : undefined),
            update: (change) => {
                directImage = change(directImage);
            },
            remove: vi.fn(),
        });
        const { result } = renderHandlers();

        await act(async () => result.current.handleUpdatePrompt(directImage.id, 'Direct prompt'));
        await act(async () => result.current.handleUpdateModel(directImage.id, 'Direct model'));
        await act(async () => result.current.handleUpdateTool(directImage.id, GeneratorTool.INVOKEAI));
        await act(async () => result.current.handleUpdateNotes(directImage.id, 'Direct note'));

        expect(directImage.metadata).toEqual(
            expect.objectContaining({
                positivePrompt: 'Direct prompt',
                overrideModel: 'Direct model',
                tool: GeneratorTool.INVOKEAI,
            })
        );
        expect(directImage.notes).toBe('Direct note');
        expect(dispatchedImages).toEqual(mockImages);
        closeViewer();
    });

    // Each open view shows its own copy of an image, so a change that misses one looks as if it failed (#707, #711).
    describe('in every open view', () => {
        type Handlers = ReturnType<typeof useAppHandlers>;
        const views = ['maintenance', 'gallery', 'viewer'] as const;
        const saved = { ...mockImages[0], metadata: { ...mockImages[0].metadata, generationMode: 'unknown' as const } };
        let shown: Map<string, AIImage>;
        let closeViews: () => void;
        let errorSpy: ReturnType<typeof vi.spyOn>;

        const openViews = (image: AIImage) => {
            dispatchedImages = [];
            // Another field differs per view: a change must never copy one view's image over another's.
            shown = new Map(views.map((view) => [view, { ...image, groupId: view }]));
            const closers = views.map((view) =>
                registerLoadedImages(view, {
                    find: (id) => (id === image.id ? shown.get(view) : undefined),
                    update: (change) => shown.set(view, change(shown.get(view) as AIImage)),
                    remove: vi.fn(),
                })
            );
            closeViews = () => closers.forEach((close) => close());
        };
        const asShown = (image: AIImage) => views.map((view) => ({ ...image, groupId: view }));

        beforeEach(() => {
            errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        });
        afterEach(() => {
            closeViews();
            errorSpy.mockRestore();
        });

        const changes: [string, (handlers: Handlers) => Promise<void>, Record<string, unknown>][] = [
            ['prompt', (h) => h.handleUpdatePrompt('img1', 'A dog'), { metadata: { positivePrompt: 'A dog' } }],
            ['negative prompt', (h) => h.handleUpdateNegativePrompt('img1', 'blurry'), { metadata: { negativePrompt: 'blurry' } }],
            ['model', (h) => h.handleUpdateModel('img1', 'Model B'), { metadata: { overrideModel: 'Model B' } }],
            ['generator', (h) => h.handleUpdateTool('img1', GeneratorTool.COMFYUI), { metadata: { tool: GeneratorTool.COMFYUI } }],
            [
                'generation mode',
                (h) => h.handleUpdateVideoGenerationMode('img1', 'image_to_video'),
                { metadata: { generationMode: 'image_to_video' } },
            ],
            ['notes', (h) => h.handleUpdateNotes('img1', 'A note'), { notes: 'A note' }],
        ];

        it.each(changes)('shows a saved %s change', async (_name, change, expected) => {
            openViews(saved);
            const { result } = renderHandlers();
            await act(async () => change(result.current));
            for (const view of views) expect(shown.get(view)).toMatchObject({ ...expected, groupId: view });
        });

        it.each(changes)('takes back a %s change that was not saved', async (name, change) => {
            const save = name === 'notes' ? mockUpdateImageNotesCol : mockUpdateImageMetadataFields;
            save.mockRejectedValueOnce(new Error('database is locked'));
            openViews(saved);
            const { result } = renderHandlers();
            await act(async () => change(result.current));
            expect([...shown.values()]).toEqual(asShown(saved));
        });

        // A list row can hold an empty prompt while the viewer shows the full record's.
        const prompts: [string, 'positivePrompt' | 'negativePrompt', (handlers: Handlers) => Promise<void>][] = [
            ['prompt', 'positivePrompt', (h) => h.handleUpdatePrompt('img1', '')],
            ['negative prompt', 'negativePrompt', (h) => h.handleUpdateNegativePrompt('img1', '')],
        ];
        const openWithEmptyRow = (field: 'positivePrompt' | 'negativePrompt') => {
            openViews(saved);
            const row = shown.get('maintenance') as AIImage;
            shown.set('maintenance', { ...row, metadata: { ...row.metadata, [field]: '' } });
        };

        it.each(prompts)('clears a %s that only the viewer shows', async (_name, field, clear) => {
            openWithEmptyRow(field);
            const { result } = renderHandlers();
            await act(async () => clear(result.current));
            expect(mockUpdateImageMetadataFields).toHaveBeenCalledWith('img1', { [field]: '' });
            for (const view of views) expect(shown.get(view)?.metadata[field]).toBe('');
        });

        it.each(prompts)('shows a %s again when clearing it was not saved', async (_name, field, clear) => {
            mockUpdateImageMetadataFields.mockRejectedValueOnce(new Error('database is locked'));
            openWithEmptyRow(field);
            const { result } = renderHandlers();
            await act(async () => clear(result.current));
            expect(shown.get('viewer')?.metadata[field]).toBe(saved.metadata[field]);
        });

        // The viewer shows the full record of an image opened through a reference, whatever its row holds (#731).
        it.each<[string, 'positivePrompt' | 'negativePrompt', (handlers: Handlers) => Promise<void>]>([
            ['prompt', 'positivePrompt', (h) => h.handleUpdatePrompt('img1', 'A dog')],
            ['negative prompt', 'negativePrompt', (h) => h.handleUpdateNegativePrompt('img1', 'blurry')],
        ])('shows the %s of the opened record again when changing it was not saved', async (_name, field, change) => {
            mockUpdateImageMetadataFields.mockRejectedValueOnce(new Error('database is locked'));
            openWithEmptyRow(field);
            let opened: AIImage = saved;
            const closeReference = registerLoadedImages('reference', {
                find: (id) => (id === opened.id ? opened : undefined),
                update: (imageChange) => {
                    opened = imageChange(opened);
                },
                remove: vi.fn(),
            });
            const { result } = renderHandlers();
            await act(async () => change(result.current));
            closeReference();
            expect(opened).toEqual(saved);
        });

        it('shows the original after a revert', async () => {
            const original = { ...saved.metadata, positivePrompt: 'Original' };
            mockGetImagesByIds.mockResolvedValue([{ ...saved, metadata: original, originalMetadata: original }]);
            openViews({ ...saved, metadata: { ...saved.metadata, fieldSources: { positivePrompt: 'user_override' } } });
            const { result } = renderHandlers();
            await act(async () => result.current.handleRevertMetadata('img1'));
            expect([...shown.values()]).toEqual(asShown({ ...saved, metadata: original, originalMetadata: original }));
        });
    });

    describe('removing images from every open view', () => {
        type Handlers = ReturnType<typeof useAppHandlers>;
        const kept = { ...mockImages[0], id: 'kept' };
        const removals: [string, (handlers: Handlers) => Promise<unknown>, ReturnType<typeof vi.fn>][] = [
            ['removed from the library', (h) => h.handleRemoveFromLibrary(['img1']), mockRemoveImagesFromLibrary],
            ['deleted from disk', (h) => h.handleDeleteFile(['img1']), mockDeleteRemovedImagesFromDisk],
            [
                'resolved as a duplicate',
                (h) => h.handleResolveDuplicate([{ keepId: 'kept', removeIds: ['img1'] }]),
                mockResolveExactDuplicateGroups,
            ],
        ];
        let views: ReturnType<typeof openEveryView>;

        beforeEach(() => {
            mockResolveExactDuplicateGroups.mockResolvedValue({
                resolvedGroups: 1,
                removedIds: ['img1'],
                keepers: [{ id: 'kept', isFavorite: true, isPinned: true, userMasked: true }],
            });
            views = openEveryView(queryClient, [mockImages[0], kept]);
        });
        afterEach(() => views.close());

        it.each(removals)('takes out an image that was %s', async (_name, remove) => {
            const { result } = renderHandlers();
            await act(async () => remove(result.current));
            for (const images of Object.values(views.shown())) expect(images.map((image) => image.id)).toEqual(['kept']);
        });

        it.each(removals)('keeps an image that could not be %s', async (_name, remove, write) => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            write.mockRejectedValueOnce(new Error('database is locked'));
            const before = views.shown();
            const { result } = renderHandlers();
            await act(async () => remove(result.current).catch(() => undefined));
            expect(views.shown()).toEqual(before);
            errorSpy.mockRestore();
        });

        it.each([
            ['the library', (h: Handlers) => h.handleRemoveFromLibrary(['img1', 'kept']), mockRemoveImagesFromLibrary],
            ['disk', (h: Handlers) => h.handleDeleteFile(['img1', 'kept']), mockDeleteRemovedImagesFromDisk],
        ])('takes out only the images that were really removed from %s', async (_name, remove, write) => {
            const removeAll = write.getMockImplementation();
            write.mockImplementationOnce(() => removeAll?.(['img1']));
            const { result } = renderHandlers();
            await act(async () => remove(result.current));
            for (const images of Object.values(views.shown())) expect(images.map((image) => image.id)).toEqual(['kept']);
        });

        it('shows the flags the kept duplicate took over', async () => {
            const { result } = renderHandlers();
            await act(async () => result.current.handleResolveDuplicate([{ keepId: 'kept', removeIds: ['img1'] }]));
            const { pages, ...open } = views.shown();
            for (const [view, images] of Object.entries(open))
                expect(images).toEqual([{ ...kept, notes: view, isFavorite: true, isPinned: true, userMasked: true }]);
            expect(pages).toEqual(open.gallery);
        });
    });

    it('applies the transactional duplicate result', async () => {
        const duplicate = { ...mockImages[0], id: 'img2' };
        dispatchedImages = [mockImages[0], duplicate];
        const queryKey = ['images', { scope: 'library' }] as const;
        queryClient.setQueryData(queryKey, {
            pages: [{ images: [mockImages[0], duplicate] }],
            pageParams: [undefined],
        });
        queryClient.setQueryData([...queryKey, 'counts'], { totalCount: 2, globalCount: 2 });
        const { result } = renderHandlers();
        const resolutions = [{ keepId: 'img1', removeIds: ['img2'] }];
        await act(async () => result.current.handleResolveDuplicate(resolutions));
        expect(mockResolveExactDuplicateGroups).toHaveBeenCalledWith(resolutions);
        expect(dispatchedImages).toHaveLength(1);
        expect(dispatchedImages[0]).toMatchObject({ id: 'img1', isFavorite: true, isPinned: true, userMasked: undefined });
        expect(
            queryClient.getQueryData<{
                pages: Array<{ images: AIImage[]; totalCount: number; globalCount: number }>;
            }>(queryKey)?.pages[0]
        ).toMatchObject({
            images: [expect.objectContaining({ id: 'img1', isFavorite: true, isPinned: true, userMasked: undefined })],
        });
        expect(queryClient.getQueryData([...queryKey, 'counts'])).toEqual({ totalCount: 1, globalCount: 1 });
        expect(mockAddToast).toHaveBeenCalledWith('Moved 1 duplicate to Removed', 'success');
        expect(mockRefreshMaintenanceCounts).toHaveBeenCalled();
    });

    it('uses plural duplicate and existing removal messages', async () => {
        mockResolveExactDuplicateGroups.mockResolvedValueOnce({
            resolvedGroups: 1,
            removedIds: ['img2', 'img3'],
            keepers: [{ id: 'img1', isFavorite: false, isPinned: false, userMasked: false }],
        });
        const { result } = renderHandlers();
        await act(async () => result.current.handleResolveDuplicate([{ keepId: 'img1', removeIds: ['img2', 'img3'] }]));
        expect(mockAddToast).toHaveBeenCalledWith('Moved 2 duplicates to Removed', 'success');
        await act(async () => result.current.handleRemoveFromLibrary(['img1', 'img2']));
        expect(mockAddToast).toHaveBeenCalledWith('Removed 2 items from the library', 'success');
    });

    it('keeps local images unchanged and reports a failed duplicate transaction', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockResolveExactDuplicateGroups.mockRejectedValueOnce(new Error('stale group'));
        const { result } = renderHandlers();

        await act(async () => {
            await expect(result.current.handleResolveDuplicate([{ keepId: 'img1', removeIds: ['img2'] }])).rejects.toThrow('stale group');
        });

        expect(dispatchedImages).toEqual(mockImages);
        expect(mockAddToast).toHaveBeenCalledWith('Could not resolve duplicates. Run the scan again and retry.', 'error');
        error.mockRestore();
    });

    it('keeps a committed duplicate resolution successful when query invalidation fails', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(queryClient, 'invalidateQueries').mockRejectedValueOnce(new Error('refresh failed'));
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleResolveDuplicate([{ keepId: 'img1', removeIds: ['img2'] }]);
        });

        expect(dispatchedImages).toEqual([expect.objectContaining({ id: 'img1', isFavorite: true })]);
        expect(mockAddToast).toHaveBeenCalledWith('Moved 1 duplicate to Removed', 'success');
        expect(error).toHaveBeenCalledWith('Failed to refresh image queries after resolving duplicates', expect.any(Error));
        error.mockRestore();
    });

    it('contains facet refresh failures after a committed duplicate resolution', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockRebuildFacetCache.mockRejectedValueOnce(new Error('facet refresh failed'));
        const { result } = renderHandlers();

        await act(async () => {
            await result.current.handleResolveDuplicate([{ keepId: 'img1', removeIds: ['img2'] }]);
            await Promise.resolve();
        });

        expect(mockAddToast).toHaveBeenCalledWith('Moved 1 duplicate to Removed', 'success');
        expect(error).toHaveBeenCalledWith('Failed to refresh facet cache', expect.any(Error));
        error.mockRestore();
    });

    it('refreshes hidden availability when restoring the first active asset', async () => {
        dispatchedImages = [];
        const { result } = renderHandlers();
        await act(async () => result.current.handleRestoreImages(['img1']));
        expect(mockRefreshHiddenAvailability).toHaveBeenCalledOnce();
        expect(mockSetImages).not.toHaveBeenCalled();
        expect(mockAddToast).toHaveBeenCalledWith('Restored 1 item to the library', 'success');
    });

    it('completes restore updates when hidden availability refresh fails', async () => {
        const refreshError = new Error('availability unavailable');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockRefreshHiddenAvailability.mockRejectedValueOnce(refreshError);
        const { result } = renderHandlers();

        try {
            await act(async () => result.current.handleRestoreImages(['img1']));

            expect(mockRestoreRemovedImages).toHaveBeenCalledWith(['img1']);
            expect(mockAddToast).toHaveBeenCalledWith('Restored 1 item to the library', 'success');
            expect(mockRefreshMaintenanceCounts).toHaveBeenCalledOnce();
            expect(mockRefreshFacetCacheForResourcesStrict).toHaveBeenCalledOnce();
            expect(errorSpy).toHaveBeenCalledWith('[Restore] Restored images, but failed to refresh dependent views', refreshError);
            expect(mockAddToast).toHaveBeenCalledWith('Items were restored, but some views may need a refresh.', 'warning');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('reports restore persistence failures without running committed-state refreshes', async () => {
        const failure = new Error('restore blocked');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockRestoreRemovedImages.mockRejectedValueOnce(failure);
        const { result } = renderHandlers();

        try {
            await act(async () => {
                await expect(result.current.handleRestoreImages(['img1'])).rejects.toThrow(failure);
            });

            expect(mockRefreshMaintenanceCounts).not.toHaveBeenCalled();
            expect(mockRefreshFacetCacheForResourcesStrict).not.toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith('Could not restore the selected items. Their Removed entries were kept.', 'error');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('covers successful plural deletion, warning cleanup, and total failure', async () => {
        const { result } = renderHandlers();
        mockDeleteRemovedImagesFromDisk.mockResolvedValueOnce({
            clearedIds: ['a', 'b'],
            trashedIds: ['a', 'b'],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        await act(async () => result.current.handleDeleteFile(['a', 'b']));
        expect(mockAddToast).toHaveBeenCalledWith('Moved 2 files to OS trash and removed them from Ambit', 'success');

        mockDeleteRemovedImagesFromDisk.mockResolvedValueOnce({
            clearedIds: ['a'],
            trashedIds: ['a'],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: ['a'],
            notFoundIds: [],
        });
        await act(async () => result.current.handleDeleteFile(['a']));
        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('thumbnail cleanup warnings'), 'warning');

        mockDeleteRemovedImagesFromDisk.mockResolvedValueOnce({
            clearedIds: [],
            trashedIds: [],
            alreadyMissingIds: [],
            failedIds: ['a'],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        await act(async () => result.current.handleDeleteFile(['a']));
        expect(mockAddToast).toHaveBeenCalledWith('Failed to move selected files to OS trash. The Removed entries were kept.', 'error');
    });

    it('does not report success when the selected Removed entries no longer exist', async () => {
        mockDeleteRemovedImagesFromDisk.mockResolvedValueOnce({
            clearedIds: [],
            trashedIds: [],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: ['stale-entry'],
        });
        const { result } = renderHandlers();

        await act(async () => result.current.handleDeleteFile(['stale-entry']));

        expect(mockAddToast).toHaveBeenCalledWith('Removed 0 entries from Ambit; 1 selected entry was already unavailable.', 'warning');
    });

    it('explains the Removed-tab trash workflow', async () => {
        const { result } = renderHandlers();
        await act(async () => result.current.handleEmptyTrash());
        expect(mockAddToast).toHaveBeenCalledWith('Removed items are now handled through the Removed tab actions.', 'info');
        expect(mockRefreshMaintenanceCounts).toHaveBeenCalled();
    });

    it('warns when reverted metadata cannot be reloaded', async () => {
        mockGetImagesByIds.mockResolvedValueOnce([]);
        const { result } = renderHandlers();
        await act(async () => result.current.handleRevertMetadata('img1'));
        expect(mockAddToast).toHaveBeenCalledWith('Metadata reverted, but the image could not be refreshed.', 'warning');
        expect(mockSetImages).not.toHaveBeenCalled();
    });

    // The screen must end up showing what the database holds, whatever overlaps a revert (#672).
    describe('reverts that fail or overlap an edit', () => {
        const original = { ...mockImages[0].metadata, positivePrompt: 'Original' };
        const edited: AIImage = { ...mockImages[0], originalMetadata: original };
        let stored: AIImage;
        let errorSpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
            stored = edited;
            mockGetImagesByIds.mockImplementation(async () => [stored]);
            errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        });
        afterEach(() => errorSpy.mockRestore());

        const renderEdited = () => {
            dispatchedImages = [edited];
            return renderHandlers().result;
        };
        const defer = (write: ReturnType<typeof vi.fn>, metadata: AIImage['metadata']) => {
            let land: () => void = () => undefined;
            let fail: () => void = () => undefined;
            write.mockReturnValueOnce(
                new Promise<void>((resolve, reject) => {
                    land = () => {
                        stored = { ...stored, metadata };
                        resolve();
                    };
                    fail = () => reject(new Error('database is locked'));
                })
            );
            return { land: () => act(async () => land()), fail: () => act(async () => fail()) };
        };

        it('says so when the database refuses the revert, and changes nothing', async () => {
            mockRevertImageMetadata.mockRejectedValueOnce(new Error('database is locked'));
            const result = renderEdited();

            await act(async () => result.current.handleRevertMetadata('img1'));

            expect(mockAddToast.mock.calls).toEqual([['Failed to revert to the original', 'error']]);
            expect(dispatchedImages).toEqual([edited]);
            expect(mockRebuildFacetCacheIncremental).not.toHaveBeenCalled();
        });

        it('warns when the reverted image cannot be read back', async () => {
            mockGetImagesByIds.mockRejectedValueOnce(new Error('database is locked'));
            const result = renderEdited();

            await act(async () => result.current.handleRevertMetadata('img1'));

            expect(mockAddToast.mock.calls).toEqual([['Metadata reverted, but the image could not be refreshed.', 'warning']]);
        });

        it.each([
            ['is saved', 'land', 'A dog'],
            ['fails', 'fail', 'Original'],
        ] as const)('shows what is stored when an edit made during the revert %s', async (_name, end, expected) => {
            const revert = defer(mockRevertImageMetadata, original);
            const edit = defer(mockUpdateImageMetadataFields, { ...original, positivePrompt: 'A dog' });
            const result = renderEdited();

            let running: Promise<void>[] = [];
            act(() => {
                running = [result.current.handleRevertMetadata('img1'), result.current.handleUpdatePrompt('img1', 'A dog')];
            });
            await revert.land();
            await edit[end]();
            await act(async () => {
                await Promise.all(running);
            });

            expect(stored.metadata.positivePrompt).toBe(expected);
            expect(dispatchedImages[0].metadata).toEqual(stored.metadata);
            expect(dispatchedImages[0].originalMetadata).toEqual(original);
        });

        it('keeps an edit that is saved while the reverted image is being read back', async () => {
            const revert = defer(mockRevertImageMetadata, original);
            const edit = defer(mockUpdateImageMetadataFields, { ...original, positivePrompt: 'A dog' });
            let finishRead: () => void = () => undefined;
            mockGetImagesByIds.mockImplementationOnce(() => {
                const read = [stored];
                return new Promise((resolve) => (finishRead = () => resolve(read)));
            });
            const result = renderEdited();

            let running: Promise<void>[] = [];
            act(() => {
                running = [result.current.handleRevertMetadata('img1')];
            });
            await revert.land();
            act(() => {
                running.push(result.current.handleUpdatePrompt('img1', 'A dog'));
            });
            await edit.land();
            await act(async () => {
                finishRead();
                await Promise.all(running);
            });

            expect(dispatchedImages[0].metadata.positivePrompt).toBe('A dog');
        });

        it('keeps notes and flags changed while the revert was running', async () => {
            const revert = defer(mockRevertImageMetadata, original);
            const result = renderEdited();

            let reverting: Promise<void> = Promise.resolve();
            act(() => {
                reverting = result.current.handleRevertMetadata('img1');
            });
            const changes = { notes: 'new note', isFavorite: true, isPinned: true, userMasked: true };
            dispatchedImages = dispatchedImages.map((image) => ({ ...image, ...changes }));
            await revert.land();
            await act(async () => reverting);

            expect(dispatchedImages[0]).toMatchObject({ ...changes, metadata: original });
        });

        // The gallery takes its rows from the query cache again whenever that changes, as a revert does.
        it.each([
            ['the saved note', () => Promise.resolve(), 'new note'],
            ['the earlier note when the new one was refused', () => Promise.reject(new Error('database is locked')), 'old note'],
        ])('keeps %s in the gallery cache', async (_name, saveNote, expected) => {
            const noted = { ...edited, notes: 'old note' };
            const queryKey = ['images', { scope: 'library' }];
            queryClient.setQueryData(queryKey, { pages: [{ images: [noted] }], pageParams: [undefined] });
            mockUpdateImageNotesCol.mockImplementationOnce(saveNote);
            dispatchedImages = [noted];
            const { result } = renderHandlers();

            await act(async () => result.current.handleUpdateNotes('img1', 'new note'));
            await act(async () => result.current.handleRevertMetadata('img1'));

            const cached = queryClient.getQueryData<{ pages: Array<{ images: AIImage[] }> }>(queryKey);
            expect(cached?.pages[0].images[0].notes).toBe(expected);
        });

        it('keeps the saved prompt of another image in the gallery cache', async () => {
            const other: AIImage = { ...mockImages[0], id: 'img2' };
            const queryKey = ['images', { scope: 'library' }];
            queryClient.setQueryData(queryKey, { pages: [{ images: [edited, other] }], pageParams: [undefined] });
            dispatchedImages = [edited, other];
            const { result } = renderHandlers();

            await act(async () => result.current.handleUpdatePrompt('img2', 'A dog'));
            await act(async () => result.current.handleRevertMetadata('img1'));

            const cached = queryClient.getQueryData<{ pages: Array<{ images: AIImage[] }> }>(queryKey);
            expect(cached?.pages[0].images.map((image) => image.metadata.positivePrompt)).toEqual(['A cat', 'A dog']);
        });

        it.each([
            ['while the first is still running', false],
            ['while the first is read back', true],
        ])('shows the original when a second revert starts %s and fails', async (_name, duringRead) => {
            const first = defer(mockRevertImageMetadata, original);
            const second = defer(mockRevertImageMetadata, original);
            let finishRead: () => void = () => undefined;
            if (duringRead) {
                mockGetImagesByIds.mockImplementationOnce(() => new Promise((resolve) => (finishRead = () => resolve([stored]))));
            }
            const result = renderEdited();
            const running: Promise<void>[] = [];
            const revertAgain = () => act(() => void running.push(result.current.handleRevertMetadata('img1')));

            revertAgain();
            if (!duringRead) revertAgain();
            await first.land();
            if (duringRead) revertAgain();
            await second.fail();
            await act(async () => {
                finishRead();
                await Promise.all(running);
            });

            expect(dispatchedImages[0].metadata).toEqual(original);
        });

        it('leaves later edits alone once a revert is finished', async () => {
            const result = renderEdited();
            await act(async () => result.current.handleRevertMetadata('img1'));
            mockGetImagesByIds.mockClear();

            await act(async () => result.current.handleUpdatePrompt('img1', 'A fox'));

            expect(mockGetImagesByIds).not.toHaveBeenCalled();
            expect(dispatchedImages[0].metadata.positivePrompt).toBe('A fox');
        });
    });

    it('preserves stack data from current state when applying reverted metadata', async () => {
        const current: AIImage = { ...mockImages[0], stack: [{ ...mockImages[0], id: 'stack-child' }] };
        dispatchedImages = [current, { ...mockImages[0], id: 'other' }];
        mockGetImagesByIds.mockResolvedValueOnce([{ ...mockImages[0], originalMetadata: mockImages[0].metadata }]);
        const { result } = renderHandlers();
        await act(async () => result.current.handleRevertMetadata('img1'));
        expect(dispatchedImages[0].stack).toEqual(current.stack);
        expect(dispatchedImages[1].id).toBe('other');
    });

    it('preserves unrelated images through every metadata updater and snapshots negative metadata', async () => {
        const other = { ...mockImages[0], id: 'other' };
        dispatchedImages = [mockImages[0], other];
        const { result } = renderHandlers();
        await act(async () => result.current.handleUpdatePrompt('img1', 'prompt'));
        await act(async () => result.current.handleUpdateNegativePrompt('img1', 'negative'));
        await act(async () => result.current.handleUpdateModel('img1', 'model'));
        await act(async () => result.current.handleUpdateTool('img1', GeneratorTool.COMFYUI));
        expect(dispatchedImages[1]).toBe(other);
        expect(dispatchedImages[0].originalMetadata).toEqual(mockImages[0].metadata);
    });

    it('uses plural warning wording for partially deleted multiple files', async () => {
        mockDeleteRemovedImagesFromDisk.mockResolvedValueOnce({
            clearedIds: ['a', 'b'],
            trashedIds: ['a', 'b'],
            alreadyMissingIds: [],
            failedIds: ['c'],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        const { result } = renderHandlers();
        await act(async () => result.current.handleDeleteFile(['a', 'b', 'c']));
        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('Removed 2 entries from Ambit'), 'warning');
    });
    // #527: during a user owner switch the backend scope already belongs to the target owner, so an edit
    // or a library change now would land in the wrong owner's view.
    describe('while an InvokeAI owner switch is pending', () => {
        beforeEach(startOwnerSwitchForTest);
        afterEach(endOwnerSwitchForTest);

        type Handlers = ReturnType<typeof useAppHandlers>;
        const expectNoWrite = () => {
            expect(mockAddToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
            expect(mockSetImages).not.toHaveBeenCalled();
            expect(mockUpdateImageMetadataFields).not.toHaveBeenCalled();
            expect(mockUpdateImageNotesCol).not.toHaveBeenCalled();
            expect(mockRevertImageMetadata).not.toHaveBeenCalled();
            expect(mockRemoveImagesFromLibrary).not.toHaveBeenCalled();
            expect(mockRestoreRemovedImages).not.toHaveBeenCalled();
            expect(mockDeleteRemovedImagesFromDisk).not.toHaveBeenCalled();
            expect(mockResolveExactDuplicateGroups).not.toHaveBeenCalled();
            expect(mockToggleImageIntermediate).not.toHaveBeenCalled();
        };

        it.each([
            ['handleUpdatePrompt', (h: Handlers) => h.handleUpdatePrompt('img1', 'A dog')],
            ['handleUpdateNegativePrompt', (h: Handlers) => h.handleUpdateNegativePrompt('img1', 'blurry')],
            ['handleUpdateModel', (h: Handlers) => h.handleUpdateModel('img1', 'Model B')],
            ['handleUpdateTool', (h: Handlers) => h.handleUpdateTool('img1', GeneratorTool.COMFYUI)],
            ['handleUpdateVideoGenerationMode', (h: Handlers) => h.handleUpdateVideoGenerationMode('img1', 'i2v')],
            ['handleUpdateNotes', (h: Handlers) => h.handleUpdateNotes('img1', 'a note')],
            ['handleSetIntermediate', (h: Handlers) => h.handleSetIntermediate(['img1'], true)],
            ['handleRevertMetadata', (h: Handlers) => h.handleRevertMetadata('img1')],
        ])('%s refuses with a notice and edits nothing', async (_name, run) => {
            const { result } = renderHandlers();

            await act(async () => {
                await run(result.current);
            });

            expectNoWrite();
        });

        // These callers report a failure by catching a throw, so the refusal must throw rather than look like success.
        it.each([
            ['handleResolveDuplicate', (h: Handlers) => h.handleResolveDuplicate([{ keepId: 'img1', removeIds: ['img2'] }])],
            ['handleRestoreImages', (h: Handlers) => h.handleRestoreImages(['img1'])],
            ['handleRemoveFromLibrary', (h: Handlers) => h.handleRemoveFromLibrary(['img1'])],
            ['handleDeleteFile', (h: Handlers) => h.handleDeleteFile(['img1'])],
        ])('%s throws OwnerSwitchPendingError and changes nothing', async (_name, run) => {
            const { result } = renderHandlers();

            await act(async () => {
                await expect(run(result.current)).rejects.toBeInstanceOf(OwnerSwitchPendingError);
            });

            expectNoWrite();
        });
    });
});
