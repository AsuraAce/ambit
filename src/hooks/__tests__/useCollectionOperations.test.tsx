import { renderHook, act } from '../../test/testUtils';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { useCollectionOperations } from '../useCollectionOperations';
import { AIImage, Collection, FilterState, SmartCollection } from '../../types';
import { createDefaultFilters } from '../../utils/filterState';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { renderHook as renderHookWithWrapper } from '@testing-library/react';
import { useSettingsStore } from '../../stores/settingsStore';
import { endOwnerSwitchForTest, OWNER_SWITCH_TOAST, startOwnerSwitchForTest } from '../../test/ownerSwitch';

// --- Mocks ---

const mockAddToast = vi.fn();
const mockRefreshCollectionThumbnails = vi.fn();
const mockRefreshSmartCounts = vi.fn();
const collectionStoreState = {
    refreshCollectionThumbnails: mockRefreshCollectionThumbnails,
    refreshSmartCounts: mockRefreshSmartCounts,
};
vi.mock('../useToast', () => ({
    useToast: () => ({
        addToast: mockAddToast,
    }),
}));

vi.mock('../../stores/collectionStore', () => {
    const useCollectionStore = Object.assign(
        (
            selector: (state: {
                refreshCollectionThumbnails: typeof mockRefreshCollectionThumbnails;
                refreshSmartCounts: typeof mockRefreshSmartCounts;
            }) => unknown
        ) => selector(collectionStoreState),
        {
            getState: () => collectionStoreState,
        }
    );

    return { useCollectionStore };
});

vi.mock('../../services/db/collectionRepo', () => ({
    upsertCollection: vi.fn(),
    renameCollectionInDb: vi.fn(),
    deleteCollectionFromDb: vi.fn(),
    addImagesToCollection: vi.fn(),
    removeImagesFromCollection: vi.fn(),
    moveImagesBetweenCollections: vi.fn(),
    setCollectionCustomThumbnail: vi.fn(),
    resetInvokeCollection: vi.fn(),
    countImagesLeavingCollection: vi.fn(),
}));

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

type Ops = ReturnType<typeof useCollectionOperations>;

describe('useCollectionOperations', () => {
    const mockSetAllCollections = vi.fn();
    const mockRefreshCollections = vi.fn();
    const mockSetFilters = vi.fn();
    let dispatchedCollections: Collection[];
    let dispatchedFilters: FilterState;

    const mockCollections: Collection[] = [
        { id: 'col1', name: 'Collection 1', createdAt: 100, source: 'ambit', count: 5, imageIds: ['img1'] },
    ];
    const smartFilters: FilterState = createDefaultFilters({ searchQuery: 'portrait' });

    const makeImage = (overrides: Partial<AIImage> = {}): AIImage => ({
        id: 'img2',
        url: 'asset://C:/images/img2.png',
        thumbnailUrl: 'asset://C:/thumbs/img2.webp',
        filename: 'img2.png',
        timestamp: 1,
        width: 512,
        height: 512,
        isFavorite: false,
        metadata: {
            tool: 'Unknown' as AIImage['metadata']['tool'],
            model: '',
            seed: 0,
            steps: 0,
            cfg: 0,
            sampler: '',
            positivePrompt: '',
            negativePrompt: '',
        },
        ...overrides,
    });

    /** The gallery's saved pages of the Library (null) and of each given collection, each showing img1 and img2. */
    const openSavedPages = (...collectionIds: string[]) => {
        const queryClient = new QueryClient();
        const keyOf = (collectionId: string | null) => ['images', createDefaultFilters({ collectionId })] as const;
        [null, ...collectionIds].forEach((collectionId) =>
            queryClient.setQueryData(keyOf(collectionId), {
                pages: [{ images: [makeImage({ id: 'img1' }), makeImage({ id: 'img2' })] }],
                pageParams: [undefined],
            })
        );
        return {
            wrapper: ({ children }: { children: React.ReactNode }) => (
                <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
            ),
            shownIds: (collectionId: string | null) =>
                queryClient
                    .getQueryData<{ pages: { images: AIImage[] }[] }>(keyOf(collectionId))
                    ?.pages.flatMap((page) => page.images.map((image) => image.id)),
        };
    };

    const props = {
        collections: mockCollections,
        smartCollections: [],
        setAllCollections: mockSetAllCollections,
        refreshCollections: mockRefreshCollections,
        setFilters: mockSetFilters,
        activeCollectionId: null,
    };

    beforeEach(async () => {
        vi.clearAllMocks();
        useSettingsStore.setState((state) => ({
            settings: {
                ...state.settings,
                promptMaskingEnabled: true,
                maskedKeywords: [],
            },
        }));
        dispatchedCollections = [...mockCollections];
        dispatchedFilters = createDefaultFilters();
        mockSetAllCollections.mockImplementation((update: React.SetStateAction<Collection[]>) => {
            dispatchedCollections = typeof update === 'function' ? update(dispatchedCollections) : update;
        });
        mockSetFilters.mockImplementation((update: React.SetStateAction<FilterState>) => {
            dispatchedFilters = typeof update === 'function' ? update(dispatchedFilters) : update;
        });
        const collectionRepo = await import('../../services/db/collectionRepo');
        (collectionRepo.upsertCollection as any).mockResolvedValue(undefined);
        (collectionRepo.deleteCollectionFromDb as any).mockResolvedValue(undefined);
        (collectionRepo.addImagesToCollection as any).mockResolvedValue(undefined);
        (collectionRepo.removeImagesFromCollection as any).mockResolvedValue(undefined);
        (collectionRepo.moveImagesBetweenCollections as any).mockResolvedValue(undefined);
        (collectionRepo.setCollectionCustomThumbnail as any).mockResolvedValue(undefined);
        (collectionRepo.resetInvokeCollection as any).mockResolvedValue(undefined);
        mockRefreshCollections.mockResolvedValue(undefined);
        mockRefreshCollectionThumbnails.mockResolvedValue(undefined);
        mockRefreshSmartCounts.mockResolvedValue(undefined);
    });

    describe('createCollection', () => {
        it.each(['all', 'video'] as const)('does not persist dormant image-kind memory when saving %s rules', async (mediaType) => {
            const { upsertCollection } = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() => useCollectionOperations(props));
            const remembered = createDefaultFilters({ mediaType, sourceKind: 'photograph', searchQuery: 'portrait' });
            await act(async () => {
                await result.current.createCollection('Saved scope', remembered);
                await result.current.updateCollectionFilters('col1', remembered);
            });
            expect(upsertCollection).toHaveBeenCalledTimes(2);
            for (const [collection] of vi.mocked(upsertCollection).mock.calls) {
                expect(collection.filters).toMatchObject({ mediaType, sourceKind: 'all', searchQuery: 'portrait' });
            }
            expect(remembered.sourceKind).toBe('photograph');
        });

        it('should perform optimistic update and call service', async () => {
            const { upsertCollection } = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.createCollection('New Folder');
            });

            // Verify optimistic update
            expect(mockSetAllCollections).toHaveBeenCalledWith(expect.any(Function));

            // Get the value passed to setAllCollections
            const updater = mockSetAllCollections.mock.calls[0][0];
            const nextState = updater(mockCollections);
            expect(nextState).toHaveLength(2);
            expect(nextState[1].name).toBe('New Folder');

            expect(upsertCollection).toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('created'), 'success');
        });

        it('should rollback on failure', async () => {
            const { upsertCollection } = await import('../../services/db/collectionRepo');
            (upsertCollection as any).mockRejectedValue(new Error('DB Fail'));

            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.createCollection('Failing Folder');
            });

            // Verify rollback call
            expect(mockSetAllCollections).toHaveBeenCalledTimes(2); // Initial + Rollback
            expect(mockAddToast).toHaveBeenCalledWith(expect.any(String), 'error');
        });

        it('keeps a committed collection when the authoritative refresh fails', async () => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            mockRefreshCollections.mockRejectedValueOnce(new Error('refresh failed'));
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.createCollection('Committed Folder');
            });

            expect(mockSetAllCollections).toHaveBeenCalledOnce();
            expect(mockRefreshCollections).toHaveBeenCalledWith(false, {
                consistency: 'authoritative',
            });
            expect(mockAddToast).toHaveBeenCalledWith('Collection "Committed Folder" created', 'success');
            expect(mockAddToast).toHaveBeenCalledWith('Collection created, but the collection list may need a refresh.', 'warning');
            expect(mockAddToast).not.toHaveBeenCalledWith('Failed to create collection', 'error');
            expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to refresh after creating collection', expect.any(Error));
            errorSpy.mockRestore();
        });
    });

    describe('deleteCollection', () => {
        it('should remove image from state and call DB', async () => {
            const { deleteCollectionFromDb } = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.deleteCollection('col1');
            });

            expect(deleteCollectionFromDb).toHaveBeenCalledWith('col1');
            expect(mockSetAllCollections).toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith('Collection deleted', 'success');
        });

        it('keeps active collection state intact when persisted deletion fails', async () => {
            const { deleteCollectionFromDb } = await import('../../services/db/collectionRepo');
            vi.mocked(deleteCollectionFromDb).mockRejectedValueOnce(new Error('delete failed'));
            const activeProps = { ...props, activeCollectionId: 'col1' };
            const { result } = renderHook(() => useCollectionOperations(activeProps));

            await act(async () => {
                await result.current.deleteCollection('col1');
            });

            expect(mockSetFilters).not.toHaveBeenCalled();
            expect(mockSetAllCollections).not.toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith('Failed to delete collection', 'error');
        });

        it('keeps a committed collection deletion successful when refresh fails', async () => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            mockRefreshCollections.mockRejectedValueOnce(new Error('refresh failed'));
            const { result } = renderHook(() => useCollectionOperations(props));
            let deleted = false;

            await act(async () => {
                deleted = await result.current.deleteCollection('col1');
            });

            expect(deleted).toBe(true);
            expect(mockSetAllCollections).toHaveBeenCalledOnce();
            expect(mockAddToast).toHaveBeenCalledWith('Collection deleted', 'success');
            expect(mockAddToast).toHaveBeenCalledWith('Collection deleted, but the collection list may need a refresh.', 'warning');
            expect(mockAddToast).not.toHaveBeenCalledWith('Failed to delete collection', 'error');
            expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to refresh after deleting collection', expect.any(Error));
            errorSpy.mockRestore();
        });
    });

    describe('resetInvokeCollection', () => {
        it('resets source organization and refreshes collection and image data', async () => {
            const invokeCollection: Collection = {
                id: 'board-1',
                name: 'Local label',
                createdAt: 1,
                imageIds: [],
                source: 'invoke',
                invokeSourceName: 'Upstream label',
                invokeSourcePresent: true,
            };
            const { resetInvokeCollection } = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    collections: [invokeCollection],
                })
            );

            let reset = false;
            await act(async () => {
                reset = await result.current.resetInvokeCollection('board-1');
            });

            expect(reset).toBe(true);
            expect(resetInvokeCollection).toHaveBeenCalledWith('board-1');
            expect(mockRefreshCollections).toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith('InvokeAI collection reset', 'success');
        });
    });

    it('records local rename intent even when the chosen name matches InvokeAI', async () => {
        const { renameCollectionInDb, upsertCollection } = await import('../../services/db/collectionRepo');
        const board: Collection = {
            ...mockCollections[0],
            source: 'invoke',
            invokeSourceName: 'Collection 1',
            invokeNameOverridden: false,
        };
        dispatchedCollections = [board];
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: [board] }));
        await act(async () => result.current.renameCollection('col1', 'Collection 1'));
        expect(renameCollectionInDb).toHaveBeenCalledWith('col1', 'Collection 1');
        expect(upsertCollection).not.toHaveBeenCalled();
        expect(dispatchedCollections[0]).toMatchObject({ name: 'Collection 1', invokeNameOverridden: true });
    });

    it('does not reset an InvokeAI collection whose source is unavailable', async () => {
        const { resetInvokeCollection } = await import('../../services/db/collectionRepo');
        const board: Collection = { ...mockCollections[0], source: 'invoke', invokeSourcePresent: false };
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: [board] }));
        let succeeded = true;
        await act(async () => {
            succeeded = await result.current.resetInvokeCollection('col1');
        });
        expect(succeeded).toBe(false);
        expect(resetInvokeCollection).not.toHaveBeenCalled();
        expect(mockRefreshCollections).not.toHaveBeenCalled();
    });

    describe('collection metadata edits', () => {
        it('sanitizes self-referential smart filters and refreshes smart counts after saving', async () => {
            const { upsertCollection } = await import('../../services/db/collectionRepo');
            const smartCollection: SmartCollection = {
                id: 'smart1',
                name: 'Smart Collection',
                createdAt: 300,
                source: 'ambit',
                count: 1,
                imageIds: [],
                filters: smartFilters,
            };
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    collections: [],
                    smartCollections: [smartCollection],
                })
            );

            await act(async () => {
                await result.current.updateCollectionFilters('smart1', createDefaultFilters({ collectionId: 'smart1' }));
            });

            const saved = vi.mocked(upsertCollection).mock.calls[0][0] as SmartCollection;
            expect(saved.filters?.collectionId).toBeNull();
            expect(mockAddToast).toHaveBeenCalledWith('Filters updated', 'success');
            expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
                collectionIds: ['smart1'],
                includeArchived: true,
                includePromptSearch: true,
            });
        });

        it('rolls back filter, rename, color, archive, and pin edits when persistence fails', async () => {
            const { upsertCollection, renameCollectionInDb } = await import('../../services/db/collectionRepo');
            vi.mocked(renameCollectionInDb).mockRejectedValueOnce(new Error('rename failed'));
            vi.mocked(upsertCollection)
                .mockRejectedValueOnce(new Error('filters failed'))
                .mockRejectedValueOnce(new Error('color failed'))
                .mockRejectedValueOnce(new Error('archive failed'))
                .mockRejectedValueOnce(new Error('pin failed'));
            const activeProps = { ...props, activeCollectionId: 'col1' };
            const { result } = renderHook(() => useCollectionOperations(activeProps));

            await act(async () => {
                await result.current.updateCollectionFilters('col1', undefined);
                await result.current.renameCollection('col1', 'Renamed');
                await result.current.setCollectionColor('col1', '#ff00aa');
                await result.current.toggleArchiveCollection('col1');
                await result.current.togglePinCollection('col1');
            });

            expect(mockSetAllCollections).toHaveBeenCalledTimes(10);
            expect(mockSetFilters).toHaveBeenCalledWith(expect.any(Function));
            expect(mockAddToast).toHaveBeenCalledWith('Failed to update filters', 'error');
            expect(mockAddToast).toHaveBeenCalledWith('Failed to rename collection', 'error');
            expect(mockAddToast).toHaveBeenCalledWith('Failed to update archive status', 'error');
        });

        it('saves rename, color, archive, and pin edits with the expected refresh behavior', async () => {
            const { upsertCollection } = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.renameCollection('col1', 'Renamed');
                await result.current.setCollectionColor('col1', '#123456');
                await result.current.toggleArchiveCollection('col1');
                await result.current.togglePinCollection('col1');
            });

            expect(vi.mocked(upsertCollection).mock.calls.map((call) => call[0])).toEqual([
                expect.objectContaining({ color: '#123456' }),
                expect.objectContaining({ isArchived: true }),
                expect.objectContaining({ isPinned: true }),
            ]);
            expect(mockAddToast).toHaveBeenCalledWith('Collection renamed', 'success');
            expect(mockAddToast).toHaveBeenCalledWith('Collection archived', 'info');
            expect(mockRefreshCollections).toHaveBeenCalledWith(true);
        });
    });

    // #497: the other action succeeded, so a rollback must not take its change off the screen.
    describe('when a write fails after another action changed the same collection', () => {
        const original: Collection = {
            id: 'board',
            name: 'Board',
            createdAt: 100,
            source: 'invoke',
            invokeNameOverridden: false,
            imageIds: ['img1'],
            count: 5,
            color: 'blue',
            isArchived: false,
            isPinned: false,
            filters: smartFilters,
            customThumbnail: 'img1',
            thumbnail: 'old-thumb',
            safeThumbnail: 'old-safe-thumb',
            thumbnailIsSensitive: true,
            thumbnailSourceKind: 'customImage',
        };

        /** Runs each action on the collections then shown. Its write stays pending until landed or failed. */
        const openCollections = async () => {
            const repo = await import('../../services/db/collectionRepo');
            const writes: ReturnType<typeof deferred<void>>[] = [];
            const pendingWrite = () => {
                const write = deferred<void>();
                writes.push(write);
                return write.promise;
            };
            vi.mocked(repo.upsertCollection).mockImplementation(pendingWrite);
            vi.mocked(repo.renameCollectionInDb).mockImplementation(pendingWrite);
            vi.mocked(repo.setCollectionCustomThumbnail).mockImplementation(pendingWrite);
            vi.spyOn(console, 'error').mockImplementation(() => undefined);

            dispatchedCollections = [original];
            const { result, rerender } = renderHook(() => useCollectionOperations({ ...props, collections: dispatchedCollections }));
            const settle = async (finish: () => void) => {
                await act(async () => finish());
                rerender();
            };
            return {
                start: async (action: (ops: Ops) => Promise<unknown>) => {
                    await act(async () => {
                        void action(result.current);
                    });
                    rerender();
                },
                land: (index: number) => settle(() => writes[index].resolve()),
                fail: (index: number) => settle(() => writes[index].reject(new Error('write failed'))),
                refresh: (collections: Collection[]) => {
                    dispatchedCollections = collections;
                    rerender();
                },
            };
        };

        afterEach(async () => {
            const { renameCollectionInDb } = await import('../../services/db/collectionRepo');
            vi.mocked(renameCollectionInDb).mockReset();
            vi.mocked(console.error).mockRestore();
        });

        const pin = (ops: Ops) => ops.togglePinCollection('board');
        const color = (value: string) => (ops: Ops) => ops.setCollectionColor('board', value);

        it.each<[string, (ops: Ops) => Promise<unknown>, (ops: Ops) => Promise<unknown>, Partial<Collection>]>([
            ['updateCollectionFilters', (ops) => ops.updateCollectionFilters('board', undefined), pin, { isPinned: true }],
            ['renameCollection', (ops) => ops.renameCollection('board', 'Renamed'), pin, { isPinned: true }],
            ['setCollectionColor', color('red'), pin, { isPinned: true }],
            ['toggleArchiveCollection', (ops) => ops.toggleArchiveCollection('board'), pin, { isPinned: true }],
            ['togglePinCollection', pin, color('red'), { color: 'red' }],
            ['setCollectionThumbnail', (ops) => ops.setCollectionThumbnail('board', makeImage()), pin, { isPinned: true }],
            ['resetCollectionThumbnail', (ops) => ops.resetCollectionThumbnail('board'), pin, { isPinned: true }],
        ])('%s puts back every field it changed and keeps the other change', async (_name, failing, other, otherChange) => {
            const { start, land, fail } = await openCollections();

            await start(failing);
            expect(dispatchedCollections).not.toEqual([original]);
            await start(other);
            await land(1);
            await fail(0);

            expect(dispatchedCollections).toEqual([{ ...original, ...otherChange }]);
        });

        it('keeps a later change of the same field that landed', async () => {
            const { start, land, fail } = await openCollections();
            await start(color('red'));
            await start(color('green'));
            await land(1);
            await fail(0);
            expect(dispatchedCollections).toEqual([{ ...original, color: 'green' }]);
        });

        it('returns to the value before both when two changes of the same field fail', async () => {
            const { start, fail } = await openCollections();
            await start(color('red'));
            await start(color('green'));
            await fail(0);
            await fail(1);
            expect(dispatchedCollections).toEqual([original]);
        });

        it('treats a thumbnail and its derived fields as one change', async () => {
            const { start, land, fail } = await openCollections();
            await start((ops) => ops.setCollectionThumbnail('board', makeImage()));
            const withNewThumbnail = dispatchedCollections;
            await start((ops) => ops.resetCollectionThumbnail('board'));
            await land(0);
            await fail(1);
            expect(dispatchedCollections).toEqual(withNewThumbnail);
        });

        // A refresh can bring newer values than a write that has ended, so that write must no longer
        // decide what a later rollback shows.
        it.each<[string, (ops: Ops) => Promise<unknown>]>([
            ['updateCollectionFilters', (ops) => ops.updateCollectionFilters('board', undefined)],
            ['renameCollection', (ops) => ops.renameCollection('board', 'Renamed')],
            ['setCollectionColor', color('red')],
            ['toggleArchiveCollection', (ops) => ops.toggleArchiveCollection('board')],
            ['togglePinCollection', pin],
            ['setCollectionThumbnail', (ops) => ops.setCollectionThumbnail('board', makeImage())],
            ['resetCollectionThumbnail', (ops) => ops.resetCollectionThumbnail('board')],
        ])('%s returns to the refreshed value when an earlier write has landed', async (_name, action) => {
            const { start, land, fail, refresh } = await openCollections();
            const refreshed: Collection = {
                ...original,
                name: 'Refreshed',
                color: 'purple',
                filters: createDefaultFilters({ searchQuery: 'landscape' }),
                customThumbnail: 'img3',
                thumbnail: 'refreshed-thumb',
            };
            await start(action);
            await land(0);
            refresh([refreshed]);
            await start(action);
            expect(dispatchedCollections).not.toEqual([refreshed]);
            await fail(1);
            expect(dispatchedCollections).toEqual([refreshed]);
        });

        it.each<[string, (ops: Ops) => Promise<unknown>, Partial<Collection>]>([
            ['rename', (ops) => ops.renameCollection('board', 'Renamed'), { name: 'Renamed', invokeNameOverridden: true }],
            ['filter change', (ops) => ops.updateCollectionFilters('board', undefined), { filters: undefined }],
        ])('keeps a saved %s when only the refresh after it fails', async (_name, action, saved) => {
            mockRefreshCollections.mockRejectedValueOnce(new Error('refresh failed'));
            const { start, land } = await openCollections();
            await start(action);
            await land(0);
            expect(mockRefreshCollections).toHaveBeenCalledOnce();
            expect(dispatchedCollections).toEqual([{ ...original, ...saved }]);
        });
    });

    describe('addImagesToCollection', () => {
        it('persists before reconciling collection state', async () => {
            const { addImagesToCollection: addImgs } = await import('../../services/db/collectionRepo');
            const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
            const { result } = renderHook(() => useCollectionOperations(props));
            let didPersist = false;

            await act(async () => {
                didPersist = await result.current.addImagesToCollection(['img2'], 'col1');
            });

            expect(didPersist).toBe(true);
            expect(mockSetAllCollections).not.toHaveBeenCalled();
            expect(addImgs).toHaveBeenCalledWith('col1', ['img2']);
            expect(mockAddToast).toHaveBeenCalledWith('Added to collection', 'success');
            expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['images'] });
            expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['libraryStats'] });
            invalidateSpy.mockRestore();
        });

        it('refreshes static collection thumbnails after adding images', async () => {
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.addImagesToCollection(['img2'], 'col1');
            });

            expect(mockRefreshCollectionThumbnails).toHaveBeenCalledTimes(1);
            expect(mockRefreshCollectionThumbnails).toHaveBeenCalledWith(true);
            expect(mockRefreshSmartCounts).not.toHaveBeenCalled();
        });

        it('refreshes targeted smart summaries after adding images to a smart collection', async () => {
            const { upsertCollection } = await import('../../services/db/collectionRepo');
            const smartCollection: SmartCollection = {
                id: 'smart1',
                name: 'Smart Collection',
                createdAt: 300,
                source: 'ambit',
                count: 1,
                imageIds: [],
                filters: smartFilters,
            };
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    collections: [],
                    smartCollections: [smartCollection],
                })
            );

            await act(async () => {
                await result.current.addImagesToCollection(['img2'], 'smart1');
            });

            expect(mockRefreshCollectionThumbnails).not.toHaveBeenCalled();
            expect(upsertCollection).not.toHaveBeenCalled();
            expect(mockRefreshSmartCounts).toHaveBeenCalledTimes(1);
            expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
                collectionIds: ['smart1'],
                includeArchived: true,
                includePromptSearch: true,
                markPending: true,
            });
        });
    });

    describe('removeImagesFromCollection', () => {
        it('removes active collection images only after native hybrid persistence succeeds', async () => {
            const { upsertCollection, removeImagesFromCollection } = await import('../../services/db/collectionRepo');
            const smartCollection: SmartCollection = {
                id: 'smart1',
                name: 'Smart Collection',
                createdAt: 300,
                source: 'ambit',
                count: 3,
                imageIds: [],
                filters: smartFilters,
                manualExclusions: ['img0'],
            };
            const pages = openSavedPages('smart1');
            const { result } = renderHookWithWrapper(
                () =>
                    useCollectionOperations({
                        ...props,
                        collections: [],
                        smartCollections: [smartCollection],
                        activeCollectionId: 'smart1',
                    }),
                { wrapper: pages.wrapper }
            );
            let didPersist = false;
            let shownWhileSaving: string[] | undefined;
            vi.mocked(removeImagesFromCollection).mockImplementationOnce(async () => {
                shownWhileSaving = pages.shownIds('smart1');
                return { affectedIds: ['img1'], sourceCollectionId: 'smart1', targetCollectionId: null };
            });

            await act(async () => {
                didPersist = await result.current.removeImagesFromCollection(['img1'], 'smart1');
            });

            expect(didPersist).toBe(true);
            expect(shownWhileSaving).toEqual(['img1', 'img2']);
            expect(pages.shownIds('smart1')).toEqual(['img2']);
            expect(upsertCollection).not.toHaveBeenCalled();
            expect(removeImagesFromCollection).toHaveBeenCalledWith('smart1', ['img1']);
        });

        // The image stays in the library, so only the views of that collection lose it, open or not.
        it.each([null, 'col1', 'col2'])('takes the images out of that collection only, with %s open', async (activeCollectionId) => {
            const pages = openSavedPages('col1', 'col2');
            const { result } = renderHookWithWrapper(() => useCollectionOperations({ ...props, activeCollectionId }), {
                wrapper: pages.wrapper,
            });

            await act(async () => {
                await result.current.removeImagesFromCollection(['img1'], 'col1');
            });

            expect(pages.shownIds('col1')).toEqual(['img2']);
            expect(pages.shownIds('col2')).toEqual(['img1', 'img2']);
            expect(pages.shownIds(null)).toEqual(['img1', 'img2']);
        });

        it('keeps active collection images visible when the DB update fails', async () => {
            const { removeImagesFromCollection } = await import('../../services/db/collectionRepo');
            vi.mocked(removeImagesFromCollection).mockRejectedValueOnce(new Error('remove failed'));
            const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
            const pages = openSavedPages('col1');
            const { result } = renderHookWithWrapper(
                () =>
                    useCollectionOperations({
                        ...props,
                        activeCollectionId: 'col1',
                    }),
                { wrapper: pages.wrapper }
            );
            let didPersist = true;

            await act(async () => {
                didPersist = await result.current.removeImagesFromCollection(['img1'], 'col1');
            });

            expect(didPersist).toBe(false);
            expect(mockSetAllCollections).not.toHaveBeenCalled();
            expect(pages.shownIds('col1')).toEqual(['img1', 'img2']);
            expect(mockAddToast).toHaveBeenCalledWith('Failed to remove from collection', 'error');
            expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['libraryStats'] });
            invalidateSpy.mockRestore();
        });

        it('invalidates image and statistics queries after removing images', async () => {
            const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.removeImagesFromCollection(['img1'], 'col1');
            });

            expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['images'] });
            expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['libraryStats'] });
            invalidateSpy.mockRestore();
        });

        it('reconciles the active viewer immediately after persistence without waiting for refresh', async () => {
            const pendingRefresh = deferred<void>();
            mockRefreshCollections.mockReturnValueOnce(pendingRefresh.promise);
            const onPersisted = vi.fn();
            const pages = openSavedPages('col1');
            const { result } = renderHookWithWrapper(
                () =>
                    useCollectionOperations({
                        ...props,
                        activeCollectionId: 'col1',
                    }),
                { wrapper: pages.wrapper }
            );
            let removal!: Promise<boolean>;
            let settled = false;

            await act(async () => {
                removal = result.current.removeImagesFromCollection(['img1'], 'col1', onPersisted);
                void removal.then(() => {
                    settled = true;
                });
                await Promise.resolve();
                await Promise.resolve();
            });

            expect(onPersisted).toHaveBeenCalledTimes(1);
            expect(pages.shownIds('col1')).toEqual(['img2']);
            expect(settled).toBe(false);

            await act(async () => {
                pendingRefresh.resolve();
                expect(await removal).toBe(true);
            });
        });

        it('refreshes targeted smart summaries after removing images from a smart collection', async () => {
            const smartCollection: SmartCollection = {
                id: 'smart1',
                name: 'Smart Collection',
                createdAt: 300,
                source: 'ambit',
                count: 3,
                imageIds: [],
                filters: smartFilters,
            };
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    collections: [],
                    smartCollections: [smartCollection],
                })
            );

            await act(async () => {
                await result.current.removeImagesFromCollection(['img1'], 'smart1');
            });

            expect(mockRefreshCollectionThumbnails).not.toHaveBeenCalled();
            expect(mockRefreshSmartCounts).toHaveBeenCalledTimes(1);
            expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
                collectionIds: ['smart1'],
                includeArchived: true,
                includePromptSearch: true,
                markPending: true,
            });
        });
    });

    it('serializes same-collection add and remove mutations so a late failure cannot stale-rollback a success', async () => {
        const { addImagesToCollection, removeImagesFromCollection } = await import('../../services/db/collectionRepo');
        const pendingAdd = deferred<Awaited<ReturnType<typeof addImagesToCollection>>>();
        vi.mocked(addImagesToCollection).mockReturnValueOnce(pendingAdd.promise);
        const { result } = renderHook(() => useCollectionOperations(props));
        let addResult: Promise<boolean>;
        let removeResult: Promise<boolean>;

        await act(async () => {
            addResult = result.current.addImagesToCollection(['img2'], 'col1');
            await Promise.resolve();
        });
        await act(async () => {
            removeResult = result.current.removeImagesFromCollection(['img1'], 'col1');
            await Promise.resolve();
        });

        expect(removeImagesFromCollection).not.toHaveBeenCalled();
        expect(dispatchedCollections[0].count).toBe(5);

        await act(async () => {
            pendingAdd.reject(new Error('add failed'));
            expect(await addResult).toBe(false);
            expect(await removeResult).toBe(true);
        });

        expect(removeImagesFromCollection).toHaveBeenCalledWith('col1', ['img1']);
        expect(dispatchedCollections[0].count).toBe(5);
    });

    describe('moveImagesBetweenCollections', () => {
        it('delegates the transfer atomically before query reconciliation', async () => {
            const { moveImagesBetweenCollections } = await import('../../services/db/collectionRepo');
            const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
            const multiProps = {
                ...props,
                collections: [
                    ...mockCollections,
                    { id: 'col2', name: 'Target', createdAt: 200, source: 'ambit' as const, count: 0, imageIds: [] as string[] },
                ],
            };
            const { result } = renderHook(() => useCollectionOperations(multiProps));

            await act(async () => {
                await result.current.moveImagesBetweenCollections(['img1'], 'col1', 'col2');
            });

            expect(moveImagesBetweenCollections).toHaveBeenCalledWith('col1', 'col2', ['img1']);
            expect(mockSetAllCollections).not.toHaveBeenCalled();
            expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['images'] });
            expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['libraryStats'] });
            invalidateSpy.mockRestore();
        });

        it('refreshes static collection thumbnails once when moving between static collections', async () => {
            const multiProps = {
                ...props,
                collections: [
                    ...mockCollections,
                    { id: 'col2', name: 'Target', createdAt: 200, source: 'ambit' as const, count: 0, imageIds: [] as string[] },
                ],
            };
            const { result } = renderHook(() => useCollectionOperations(multiProps));

            await act(async () => {
                await result.current.moveImagesBetweenCollections(['img1'], 'col1', 'col2');
            });

            expect(mockRefreshCollectionThumbnails).toHaveBeenCalledTimes(1);
            expect(mockRefreshCollectionThumbnails).toHaveBeenCalledWith(true);
            expect(mockRefreshSmartCounts).not.toHaveBeenCalled();
        });

        it('refreshes both static and smart summaries when moving between mixed collection types', async () => {
            const smartCollection: SmartCollection = {
                id: 'smart1',
                name: 'Smart Collection',
                createdAt: 300,
                source: 'ambit',
                count: 0,
                imageIds: [],
                filters: smartFilters,
            };
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    smartCollections: [smartCollection],
                })
            );

            await act(async () => {
                await result.current.moveImagesBetweenCollections(['img1'], 'col1', 'smart1');
            });

            expect(mockRefreshCollectionThumbnails).toHaveBeenCalledTimes(1);
            expect(mockRefreshCollectionThumbnails).toHaveBeenCalledWith(true);
            expect(mockRefreshSmartCounts).toHaveBeenCalledTimes(1);
            expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
                collectionIds: ['smart1'],
                includeArchived: true,
                includePromptSearch: true,
                markPending: true,
            });
        });

        it('refreshes both smart summaries in one targeted call when moving between smart collections', async () => {
            const sourceSmart: SmartCollection = {
                id: 'smart-source',
                name: 'Smart Source',
                createdAt: 300,
                source: 'ambit',
                count: 3,
                imageIds: [],
                filters: smartFilters,
            };
            const targetSmart: SmartCollection = {
                id: 'smart-target',
                name: 'Smart Target',
                createdAt: 400,
                source: 'ambit',
                count: 0,
                imageIds: [],
                filters: createDefaultFilters({ dateRange: 'today' }),
            };
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    collections: [],
                    smartCollections: [sourceSmart, targetSmart],
                })
            );

            await act(async () => {
                await result.current.moveImagesBetweenCollections(['img1'], 'smart-source', 'smart-target');
            });

            expect(mockRefreshCollectionThumbnails).not.toHaveBeenCalled();
            expect(mockRefreshSmartCounts).toHaveBeenCalledTimes(1);
            expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
                collectionIds: ['smart-source', 'smart-target'],
                includeArchived: true,
                includePromptSearch: true,
                markPending: true,
            });
        });

        it('keeps hybrid source and active grid intact when atomic move persistence fails', async () => {
            const { moveImagesBetweenCollections } = await import('../../services/db/collectionRepo');
            vi.mocked(moveImagesBetweenCollections).mockRejectedValueOnce(new Error('move failed'));
            const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
            const sourceSmart: SmartCollection = {
                id: 'smart-source',
                name: 'Smart Source',
                createdAt: 300,
                source: 'ambit',
                count: 3,
                imageIds: [],
                filters: smartFilters,
                manualExclusions: [],
            };
            const target = { id: 'col2', name: 'Target', createdAt: 200, source: 'ambit' as const, count: 0, imageIds: [] as string[] };
            const pages = openSavedPages('smart-source');
            const { result } = renderHookWithWrapper(
                () =>
                    useCollectionOperations({
                        ...props,
                        collections: [target],
                        smartCollections: [sourceSmart],
                        activeCollectionId: 'smart-source',
                    }),
                { wrapper: pages.wrapper }
            );

            await act(async () => {
                await result.current.moveImagesBetweenCollections(['img1'], 'smart-source', 'col2');
            });

            expect(pages.shownIds('smart-source')).toEqual(['img1', 'img2']);
            expect(mockSetAllCollections).not.toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith('Failed to move images', 'error');
            expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['libraryStats'] });
            invalidateSpy.mockRestore();
        });
    });

    // The first load of a view goes on when a reload is asked for, and its read can be older than the removal (#730).
    describe('while a view of the collection loads for the first time', () => {
        const target: Collection = { id: 'col2', name: 'Collection 2', createdAt: 200, source: 'ambit', count: 0, imageIds: [] };

        /** Opens a view whose first read ends when the test says so; the later reads no longer hold img1. */
        const openView = (queryClient: QueryClient, collectionId: string | null) => {
            const firstRead = deferred<string[]>();
            const read = vi.fn().mockReturnValueOnce(firstRead.promise).mockResolvedValue(['img2']);
            const shown: (string[] | undefined)[] = [];
            const observer = new QueryObserver<string[]>(queryClient, {
                queryKey: ['images', createDefaultFilters({ collectionId })],
                queryFn: read,
            });
            const close = observer.subscribe(({ data }) => shown.push(data));
            return { read, shown, close, endFirstRead: () => firstRead.resolve(['img1', 'img2']) };
        };

        it.each<[string, (ops: Ops) => Promise<boolean>]>([
            ['removed', (ops) => ops.removeImagesFromCollection(['img1'], 'col1')],
            ['moved to another collection', (ops) => ops.moveImagesBetweenCollections(['img1'], 'col1', 'col2')],
        ])('never shows an image that was %s', async (_name, change) => {
            const queryClient = new QueryClient();
            const view = openView(queryClient, 'col1');
            const { result } = renderHookWithWrapper(
                () => useCollectionOperations({ ...props, collections: [...mockCollections, target] }),
                { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> }
            );

            let changing: Promise<boolean> = Promise.resolve(false);
            await act(async () => {
                changing = change(result.current);
                await new Promise((resolve) => setTimeout(resolve, 20));
                view.endFirstRead();
                await changing;
            });

            await vi.waitFor(() => expect(view.shown.at(-1)).toEqual(['img2']));
            expect(view.shown.flat()).not.toContain('img1');
            expect(view.read).toHaveBeenCalledTimes(2);
            view.close();
        });
    });

    describe('collection thumbnails', () => {
        it('reports missing collections before attempting custom thumbnail changes', async () => {
            const { setCollectionCustomThumbnail } = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.setCollectionThumbnail('missing', makeImage());
                await result.current.resetCollectionThumbnail('missing');
            });

            expect(setCollectionCustomThumbnail).not.toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith('Collection not found', 'error');
            expect(mockAddToast).toHaveBeenCalledTimes(2);
        });

        it('rolls back custom thumbnail updates when persistence fails', async () => {
            const { setCollectionCustomThumbnail } = await import('../../services/db/collectionRepo');
            vi.mocked(setCollectionCustomThumbnail).mockRejectedValueOnce(new Error('thumbnail failed'));
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.setCollectionThumbnail('col1', makeImage());
            });

            expect(mockSetAllCollections).toHaveBeenCalledTimes(2);
            expect(mockAddToast).toHaveBeenCalledWith('Failed to update thumbnail', 'error');
        });

        it('rolls back thumbnail reset when persistence fails', async () => {
            const { setCollectionCustomThumbnail } = await import('../../services/db/collectionRepo');
            vi.mocked(setCollectionCustomThumbnail).mockRejectedValueOnce(new Error('reset failed'));
            const collectionsWithThumbnail = [{ ...mockCollections[0], customThumbnail: 'img2' }];
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    collections: collectionsWithThumbnail,
                })
            );

            await act(async () => {
                await result.current.resetCollectionThumbnail('col1');
            });

            expect(mockSetAllCollections).toHaveBeenCalledTimes(2);
            expect(mockAddToast).toHaveBeenCalledWith('Failed to reset thumbnail', 'error');
        });

        it('sets a custom thumbnail through the narrow thumbnail update path', async () => {
            const { setCollectionCustomThumbnail } = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.setCollectionThumbnail('col1', makeImage());
            });

            const updater = mockSetAllCollections.mock.calls[0][0];
            const nextState = updater(mockCollections);
            expect(nextState[0].customThumbnail).toBe('img2');
            expect(nextState[0].thumbnail).toBe('asset://C:/thumbs/img2.webp');
            expect(nextState[0].safeThumbnail).toBeUndefined();
            expect(nextState[0].thumbnailSourceKind).toBe('customImage');
            expect(setCollectionCustomThumbnail).toHaveBeenCalledWith('col1', 'img2');
            expect(mockRefreshCollections).toHaveBeenCalledWith(true);
            expect(mockAddToast).toHaveBeenCalledWith('Thumbnail updated', 'success');
        });

        it('keeps prompt-matched thumbnails inactive while preserving manual masks', async () => {
            useSettingsStore.setState((state) => ({
                settings: {
                    ...state.settings,
                    promptMaskingEnabled: false,
                    maskedKeywords: ['private'],
                },
            }));
            const { result } = renderHook(() => useCollectionOperations(props));

            await act(async () => {
                await result.current.setCollectionThumbnail(
                    'col1',
                    makeImage({
                        metadata: {
                            ...makeImage().metadata,
                            positivePrompt: 'private portrait',
                        },
                    })
                );
            });
            let updater = mockSetAllCollections.mock.calls[0][0];
            expect(updater(mockCollections)[0].thumbnailIsSensitive).toBe(false);

            vi.clearAllMocks();
            await act(async () => {
                await result.current.setCollectionThumbnail('col1', makeImage({ userMasked: true }));
            });
            updater = mockSetAllCollections.mock.calls[0][0];
            expect(updater(mockCollections)[0].thumbnailIsSensitive).toBe(true);
        });

        it('does not wait for collection refresh before completing thumbnail update', async () => {
            const { result } = renderHook(() => useCollectionOperations(props));
            mockRefreshCollections.mockImplementation(() => new Promise(() => {}));

            await act(async () => {
                await result.current.setCollectionThumbnail('col1', makeImage());
            });

            expect(mockAddToast).toHaveBeenCalledWith('Thumbnail updated', 'success');
            expect(mockRefreshCollections).toHaveBeenCalledWith(true);
        });

        it('resets a custom thumbnail through the narrow thumbnail update path', async () => {
            const { setCollectionCustomThumbnail } = await import('../../services/db/collectionRepo');
            const collectionsWithThumbnail = [{ ...mockCollections[0], customThumbnail: 'img2' }];
            const { result } = renderHook(() =>
                useCollectionOperations({
                    ...props,
                    collections: collectionsWithThumbnail,
                })
            );

            await act(async () => {
                await result.current.resetCollectionThumbnail('col1');
            });

            const updater = mockSetAllCollections.mock.calls[0][0];
            const nextState = updater(collectionsWithThumbnail);
            expect(nextState[0].customThumbnail).toBeUndefined();
            expect(nextState[0].thumbnail).toBeUndefined();
            expect(nextState[0].thumbnailSourceKind).toBe('dynamic');
            expect(setCollectionCustomThumbnail).toHaveBeenCalledWith('col1', null);
            expect(mockRefreshCollections).toHaveBeenCalledWith(true);
            expect(mockAddToast).toHaveBeenCalledWith('Thumbnail reset', 'info');
        });
    });

    it('no-ops every collection mutation when its collection is missing', async () => {
        const { result } = renderHook(() => useCollectionOperations(props));
        let addResult = true;
        let removeResult = true;
        await act(async () => {
            await result.current.updateCollectionFilters('missing', smartFilters);
            await result.current.deleteCollection('missing');
            await result.current.renameCollection('missing', 'Name');
            await result.current.setCollectionColor('missing', 'red');
            await result.current.toggleArchiveCollection('missing');
            await result.current.togglePinCollection('missing');
            addResult = await result.current.addImagesToCollection(['img1'], 'missing');
            removeResult = await result.current.removeImagesFromCollection(['img1'], 'missing');
            await result.current.moveImagesBetweenCollections(['img1'], 'missing', 'col1');
            await result.current.moveImagesBetweenCollections(['img1'], 'col1', 'missing');
        });
        expect(addResult).toBe(false);
        expect(removeResult).toBe(false);
        expect(mockSetAllCollections).not.toHaveBeenCalled();
    });

    it('counts the images that would leave under the current privacy settings', async () => {
        const { countImagesLeavingCollection } = await import('../../services/db/collectionRepo');
        vi.mocked(countImagesLeavingCollection).mockResolvedValue(4);
        const { privacyEnabled, settings } = useSettingsStore.getState();
        const { result } = renderHook(() => useCollectionOperations(props));

        await expect(result.current.countImagesLeaving('col1', smartFilters)).resolves.toBe(4);
        expect(countImagesLeavingCollection).toHaveBeenCalledWith(mockCollections[0], smartFilters, {
            privacyEnabled,
            maskingMode: settings.maskingMode,
        });
        await expect(result.current.countImagesLeaving('missing', undefined)).rejects.toThrow('not found');
    });

    it('sanitizes self-referencing smart filters and converts collections to static', async () => {
        const { upsertCollection } = await import('../../services/db/collectionRepo');
        const { result } = renderHook(() => useCollectionOperations(props));
        await act(async () => result.current.updateCollectionFilters('col1', { ...smartFilters, collectionId: 'col1' }));
        expect(upsertCollection).toHaveBeenCalledWith(
            expect.objectContaining({ filters: expect.objectContaining({ collectionId: null }) })
        );
        expect(mockRefreshSmartCounts).toHaveBeenCalledWith(expect.objectContaining({ collectionIds: ['col1'] }));

        await act(async () => result.current.updateCollectionFilters('col1', undefined));
        expect(mockAddToast).toHaveBeenCalledWith('Collection converted to static', 'success');
    });

    it('keeps unrelated entries during successful and failed scalar updates', async () => {
        const { upsertCollection } = await import('../../services/db/collectionRepo');
        const extra = { id: 'extra', name: 'Extra', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        const multiProps = { ...props, collections: [...mockCollections, extra] };
        dispatchedCollections = [...multiProps.collections];
        const { result } = renderHook(() => useCollectionOperations(multiProps));
        await act(async () => result.current.renameCollection('col1', 'Renamed'));
        await act(async () => result.current.setCollectionColor('col1', undefined));
        await act(async () => result.current.togglePinCollection('col1'));
        vi.mocked(upsertCollection).mockRejectedValueOnce(new Error('archive failed'));
        await act(async () => result.current.toggleArchiveCollection('col1'));
        expect(dispatchedCollections.find((collection) => collection.id === 'extra')).toBeTruthy();
        expect(mockAddToast).toHaveBeenCalledWith('Failed to update archive status', 'error');
    });

    it('unarchives collections and exercises zero-count add, remove, and move calculations', async () => {
        const archived = { ...mockCollections[0], count: 0, isArchived: true };
        const target = { id: 'target', name: 'Target', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: [archived, target] }));
        await act(async () => result.current.toggleArchiveCollection('col1'));
        expect(mockAddToast).toHaveBeenCalledWith('Collection unarchived', 'info');
        await act(async () => result.current.addImagesToCollection(['a'], 'col1'));
        await act(async () => result.current.removeImagesFromCollection(['a', 'b'], 'col1'));
        await act(async () => result.current.moveImagesBetweenCollections(['a'], 'col1', 'target'));
        expect(mockAddToast).toHaveBeenCalledWith('Moved images to Target', 'success');
    });

    it('uses the smart-save alias and supports image URL thumbnail fallback', async () => {
        const { result } = renderHook(() => useCollectionOperations(props));
        await act(async () => result.current.saveSmartCollection('Saved Smart', smartFilters));
        expect(mockAddToast).toHaveBeenCalledWith('Collection "Saved Smart" created', 'success');
        await act(async () => result.current.setCollectionThumbnail('col1', makeImage({ thumbnailUrl: '' })));
        const thumbnailUpdater = mockSetAllCollections.mock.calls.at(-1)?.[0] as (collections: Collection[]) => Collection[];
        expect(thumbnailUpdater(mockCollections)[0].thumbnail).toBe('asset://C:/images/img2.png');
    });

    it('does not optimistically use a posterless video source as a collection thumbnail', async () => {
        const { result } = renderHook(() => useCollectionOperations(props));
        await act(async () =>
            result.current.setCollectionThumbnail(
                'col1',
                makeImage({
                    mediaType: 'video',
                    url: 'asset://C:/videos/clip.mp4',
                    thumbnailUrl: 'asset://C:/videos/clip.mp4',
                    thumbnailSource: undefined,
                })
            )
        );

        const thumbnailUpdater = mockSetAllCollections.mock.calls.at(-1)?.[0] as (collections: Collection[]) => Collection[];
        expect(thumbnailUpdater(mockCollections)[0]).toMatchObject({
            customThumbnail: 'img2',
            thumbnail: undefined,
        });
    });

    it('logs background thumbnail reconciliation and invalidation failures', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries').mockRejectedValue(new Error('invalidate failed'));
        mockRefreshCollections.mockRejectedValue(new Error('refresh failed'));
        const collectionsWithThumbnail = [{ ...mockCollections[0], customThumbnail: 'img2' }];
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: collectionsWithThumbnail }));
        await act(async () => result.current.setCollectionThumbnail('col1', makeImage()));
        await act(async () => Promise.resolve());
        expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to reconcile collection thumbnail state', expect.any(Error));
        expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to invalidate image queries after thumbnail update', expect.any(Error));

        await act(async () => result.current.resetCollectionThumbnail('col1'));
        await act(async () => Promise.resolve());
        expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to reconcile collection thumbnail reset', expect.any(Error));
        expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to invalidate image queries after thumbnail reset', expect.any(Error));
        invalidateSpy.mockRestore();
        errorSpy.mockRestore();
    });

    it('rolls back failed adds while preserving unrelated collections', async () => {
        const { addImagesToCollection } = await import('../../services/db/collectionRepo');
        vi.mocked(addImagesToCollection).mockRejectedValueOnce(new Error('add failed'));
        const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
        const zero = { ...mockCollections[0], count: 0 };
        const extra = { id: 'extra', name: 'Extra', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        dispatchedCollections = [zero, extra];
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: [zero, extra] }));
        let didPersist = true;
        await act(async () => {
            didPersist = await result.current.addImagesToCollection(['img'], 'col1');
        });
        expect(didPersist).toBe(false);
        expect(dispatchedCollections).toEqual([zero, extra]);
        expect(mockAddToast).toHaveBeenCalledWith('Failed to add to collection', 'error');
        expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['libraryStats'] });
        invalidateSpy.mockRestore();
    });

    it('keeps successful membership results when post-write refresh fails', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => useCollectionOperations(props));
        let addResult = false;
        let removeResult = false;

        mockRefreshCollections.mockRejectedValueOnce(new Error('add refresh failed'));
        await act(async () => {
            addResult = await result.current.addImagesToCollection(['img'], 'col1');
        });
        mockRefreshCollections.mockRejectedValueOnce(new Error('remove refresh failed'));
        await act(async () => {
            removeResult = await result.current.removeImagesFromCollection(['img'], 'col1');
        });

        expect(addResult).toBe(true);
        expect(removeResult).toBe(true);
        expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to refresh after adding images', expect.any(Error));
        expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to refresh after removing images', expect.any(Error));
        errorSpy.mockRestore();
    });

    it('keeps a committed collection move successful when refresh fails', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const target = { id: 'target', name: 'Target', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        mockRefreshCollections.mockRejectedValueOnce(new Error('move refresh failed'));
        const pages = openSavedPages('col1', 'target');
        const { result } = renderHookWithWrapper(
            () =>
                useCollectionOperations({
                    ...props,
                    collections: [mockCollections[0], target],
                    activeCollectionId: 'col1',
                }),
            { wrapper: pages.wrapper }
        );
        let moved = false;

        await act(async () => {
            moved = await result.current.moveImagesBetweenCollections(['img1'], 'col1', 'target');
        });

        expect(moved).toBe(true);
        expect(pages.shownIds('col1')).toEqual(['img2']);
        expect(pages.shownIds('target')).toEqual(['img1', 'img2']);
        expect(pages.shownIds(null)).toEqual(['img1', 'img2']);
        expect(mockAddToast).toHaveBeenCalledWith('Moved images to Target', 'success');
        expect(mockAddToast).toHaveBeenCalledWith('Images moved, but collection views may need a refresh.', 'warning');
        expect(mockAddToast).not.toHaveBeenCalledWith('Failed to move images', 'error');
        expect(errorSpy).toHaveBeenCalledWith('[Collections] Failed to refresh after moving images', expect.any(Error));
        errorSpy.mockRestore();
    });

    it('updates non-self filters and rolls them back alongside unrelated collections', async () => {
        const { upsertCollection } = await import('../../services/db/collectionRepo');
        const extra = { id: 'extra', name: 'Extra', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        dispatchedCollections = [...mockCollections, extra];
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: [...mockCollections, extra] }));
        await act(async () => result.current.updateCollectionFilters('col1', { ...smartFilters, collectionId: 'extra' }));
        expect(upsertCollection).toHaveBeenCalledWith(
            expect.objectContaining({ filters: expect.objectContaining({ collectionId: 'extra' }) })
        );

        vi.mocked(upsertCollection).mockRejectedValueOnce(new Error('filters failed'));
        await act(async () => result.current.updateCollectionFilters('col1', smartFilters));
        expect(dispatchedCollections.find((collection) => collection.id === 'extra')).toBeTruthy();
        expect(mockAddToast).toHaveBeenCalledWith('Failed to update filters', 'error');
    });

    it('delegates smart exclusions to the native removal transaction', async () => {
        const smart: SmartCollection = {
            id: 'smart',
            name: 'Smart',
            createdAt: 1,
            source: 'ambit',
            count: 0,
            imageIds: [],
            filters: smartFilters,
        };
        dispatchedCollections = [smart];
        const { result } = renderHook(() =>
            useCollectionOperations({ ...props, collections: [], smartCollections: [smart], activeCollectionId: null })
        );
        await act(async () => result.current.removeImagesFromCollection(['img'], 'smart'));
        const { upsertCollection, removeImagesFromCollection } = await import('../../services/db/collectionRepo');
        expect(removeImagesFromCollection).toHaveBeenCalledWith('smart', ['img']);
        expect(upsertCollection).not.toHaveBeenCalled();
    });

    it('rolls back both ends of a failed move with zero-count fallbacks', async () => {
        const { moveImagesBetweenCollections } = await import('../../services/db/collectionRepo');
        vi.mocked(moveImagesBetweenCollections).mockRejectedValueOnce(new Error('move failed'));
        const source = { ...mockCollections[0], count: 0 };
        const target = { id: 'target', name: 'Target', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        const extra = { id: 'extra', name: 'Extra', createdAt: 3, source: 'ambit' as const, count: 1, imageIds: [] };
        dispatchedCollections = [source, target, extra];
        const { result } = renderHook(() =>
            useCollectionOperations({ ...props, collections: [source, target, extra], activeCollectionId: null })
        );
        await act(async () => result.current.moveImagesBetweenCollections(['img'], 'col1', 'target'));
        expect(dispatchedCollections).toEqual([source, target, extra]);
        expect(mockAddToast).toHaveBeenCalledWith('Failed to move images', 'error');
    });

    it('preserves unrelated collections in thumbnail set and reset updaters', async () => {
        const target = { ...mockCollections[0], customThumbnail: 'old' };
        const extra = { id: 'extra', name: 'Extra', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        dispatchedCollections = [target, extra];
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: [target, extra] }));
        await act(async () => result.current.setCollectionThumbnail('col1', makeImage()));
        expect(dispatchedCollections.find((collection) => collection.id === 'extra')).toBeTruthy();
        await act(async () => result.current.resetCollectionThumbnail('col1'));
        expect(dispatchedCollections.find((collection) => collection.id === 'extra')).toBeTruthy();
    });

    it('preserves unrelated collections across every remaining rollback path', async () => {
        const repo = await import('../../services/db/collectionRepo');
        const target = { ...mockCollections[0], customThumbnail: 'old' };
        const extra = { id: 'extra', name: 'Extra', createdAt: 2, source: 'ambit' as const, count: 0, imageIds: [] };
        const resetState = () => {
            dispatchedCollections = [target, extra];
        };
        const { result } = renderHook(() => useCollectionOperations({ ...props, collections: [target, extra] }));

        resetState();
        vi.mocked(repo.renameCollectionInDb).mockRejectedValueOnce(new Error('rename'));
        await act(async () => result.current.renameCollection('col1', 'Renamed'));
        expect(dispatchedCollections[1]).toBe(extra);

        resetState();
        vi.mocked(repo.upsertCollection).mockRejectedValueOnce(new Error('color'));
        await act(async () => result.current.setCollectionColor('col1', 'red'));
        expect(dispatchedCollections[1]).toBe(extra);

        resetState();
        vi.mocked(repo.upsertCollection).mockRejectedValueOnce(new Error('pin'));
        await act(async () => result.current.togglePinCollection('col1'));
        expect(dispatchedCollections[1]).toBe(extra);

        resetState();
        vi.mocked(repo.removeImagesFromCollection).mockRejectedValueOnce(new Error('remove'));
        await act(async () => result.current.removeImagesFromCollection(['img'], 'col1'));
        expect(dispatchedCollections[1]).toBe(extra);

        resetState();
        vi.mocked(repo.setCollectionCustomThumbnail).mockRejectedValueOnce(new Error('thumbnail'));
        await act(async () => result.current.setCollectionThumbnail('col1', makeImage()));
        expect(dispatchedCollections[1]).toBe(extra);

        resetState();
        vi.mocked(repo.setCollectionCustomThumbnail).mockRejectedValueOnce(new Error('reset'));
        await act(async () => result.current.resetCollectionThumbnail('col1'));
        expect(dispatchedCollections[1]).toBe(extra);
    });

    // #527: during a user owner switch the backend scope already belongs to the target owner, so a
    // collection created or changed now would land in the wrong owner's view.
    describe('while an InvokeAI owner switch is pending', () => {
        beforeEach(startOwnerSwitchForTest);
        afterEach(endOwnerSwitchForTest);

        it.each([
            ['createCollection', (ops: Ops) => ops.createCollection('New Folder')],
            ['saveSmartCollection', (ops: Ops) => ops.saveSmartCollection('Saved', smartFilters)],
            ['renameCollection', (ops: Ops) => ops.renameCollection('col1', 'Renamed')],
            ['setCollectionColor', (ops: Ops) => ops.setCollectionColor('col1', 'red')],
            ['toggleArchiveCollection', (ops: Ops) => ops.toggleArchiveCollection('col1')],
            ['togglePinCollection', (ops: Ops) => ops.togglePinCollection('col1')],
            ['deleteCollection', (ops: Ops) => ops.deleteCollection('col1')],
            ['addImagesToCollection', (ops: Ops) => ops.addImagesToCollection(['img2'], 'col1')],
            ['removeImagesFromCollection', (ops: Ops) => ops.removeImagesFromCollection(['img1'], 'col1')],
            ['setCollectionThumbnail', (ops: Ops) => ops.setCollectionThumbnail('col1', makeImage())],
            ['resetCollectionThumbnail', (ops: Ops) => ops.resetCollectionThumbnail('col1')],
        ])('refuses %s without writing or changing the shown collections', async (_name, run) => {
            const repo = await import('../../services/db/collectionRepo');
            const { result } = renderHook(() => useCollectionOperations(props));
            await act(async () => {
                await run(result.current);
            });
            for (const write of Object.values(repo)) {
                if (vi.isMockFunction(write)) expect(write).not.toHaveBeenCalled();
            }
            expect(mockSetAllCollections).not.toHaveBeenCalled();
            expect(mockAddToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
        });
    });
});
