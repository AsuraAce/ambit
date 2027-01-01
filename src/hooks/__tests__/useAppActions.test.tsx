import type React from 'react';
import { renderHook as renderPlainHook } from '@testing-library/react';
import { renderHook, act, waitFor } from '../../test/testUtils';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useAppActions } from '../useAppActions';
import { useModalManager } from '../useModalManager';
import type { ImagesQueryKey } from '../useImagesQuery';
import type { AIImage, SourceKind } from '../../types';
import { countPendingImageFieldWritesForTests } from '../../utils/imageFieldWrites';
import { galleryImageHolder, registerLoadedImages, type LoadedImageHolder } from '../../utils/loadedImages';
import { endOwnerSwitchForTest, OWNER_SWITCH_TOAST, startOwnerSwitchForTest } from '../../test/ownerSwitch';

type MockImage = Pick<AIImage, 'id' | 'filename' | 'timestamp'> &
    Partial<AIImage> & {
        detectedSourceKind?: SourceKind;
        sourceKind?: SourceKind;
        sourceKindOverride?: SourceKind;
    };

const mockAddToast = vi.fn();
vi.mock('../useToast', () => ({
    useToast: () => ({
        addToast: mockAddToast,
    }),
}));

const mockSetImages = vi.fn();
const mockToggleImageFavorite = vi.fn();
const mockToggleImagePin = vi.fn();
const mockSetImageMasks = vi.fn();
const mockGetImagesByIds = vi.fn();
// Each call returns a new value, so writes that share one deadline are easy to tell apart.
let mockDeadlineCount = 0;
const mockFlagWriteDeadline = vi.fn(() => (mockDeadlineCount += 1));
const mockFlagDeadlines: Array<number | undefined> = [];
const mockSetImageSourceKind = vi.fn();
const mockRebuildThumbnailFacetCache = vi.fn();
const mockBackfillParameterColumns = vi.fn();
const mockIncrementFacetCacheVersion = vi.fn();
const mockRefreshCollections = vi.fn();
const mockRefreshSmartCounts = vi.fn();
const mockSetPrivacyEnabled = vi.fn();
// The list the store holds right now: setImages writes it, getState reads it, a test may replace it.
let mockLiveImages: MockImage[] | undefined;
let mockStoreImages: MockImage[] = [
    {
        id: '1',
        isFavorite: false,
        isPinned: false,
        filename: '1.png',
        timestamp: 100,
        detectedSourceKind: 'generated',
        sourceKind: 'generated',
        sourceKindOverride: undefined,
        captureWallTimeMs: undefined,
        displayTimestamp: 100,
    },
    {
        id: '2',
        isFavorite: true,
        isPinned: true,
        filename: '2.png',
        timestamp: 200,
        detectedSourceKind: 'generated',
        sourceKind: 'generated',
        sourceKindOverride: undefined,
        captureWallTimeMs: undefined,
        displayTimestamp: 200,
    },
];
let mockStoreFilters = { collectionId: 'col1' as string | null };
let mockSettings = { confirmDelete: true, enableAI: false, maskingMode: 'blur' };
let mockPrivacyEnabled = false;
let mockGeminiApiKey: string | null = null;

vi.mock('../../services/db/imageRepo', () => ({
    flagWriteDeadline: () => mockFlagWriteDeadline(),
    toggleImageFavorite: (id: string, isFavorite: boolean, deadline?: number) => {
        mockFlagDeadlines.push(deadline);
        return mockToggleImageFavorite(id, isFavorite);
    },
    toggleImagePin: (id: string, isPinned: boolean, deadline?: number) => {
        mockFlagDeadlines.push(deadline);
        return mockToggleImagePin(id, isPinned);
    },
    setImageMasks: (updates: unknown) => mockSetImageMasks(updates),
    getImagesByIds: (ids: string[], options?: unknown) => mockGetImagesByIds(ids, options),
    setImageSourceKind: (ids: string[], value: string | null) => mockSetImageSourceKind(ids, value),
    rebuildThumbnailFacetCache: () => mockRebuildThumbnailFacetCache(),
    markAsDeleted: vi.fn(),
    deleteImage: vi.fn(),
}));

vi.mock('../../services/db/maintenanceRepo', () => ({
    backfillParameterColumns: () => mockBackfillParameterColumns(),
}));

vi.mock('../../stores/searchStore', () => ({
    useSearchStore: Object.assign(
        (selector: any) =>
            selector({
                images: mockStoreImages,
                setImages: mockSetImages,
                filters: mockStoreFilters,
            }),
        { getState: () => ({ images: mockLiveImages ?? mockStoreImages }) }
    ),
}));

vi.mock('../../stores/settingsStore', () => {
    const useSettingsStore = (selector: (state: unknown) => unknown) =>
        selector({
            settings: mockSettings,
            privacyEnabled: mockPrivacyEnabled,
            setPrivacyEnabled: mockSetPrivacyEnabled,
        });
    useSettingsStore.getState = () => ({ settings: mockSettings, geminiApiKey: mockGeminiApiKey });
    return { useSettingsStore };
});

vi.mock('../../stores/libraryStore', () => ({
    useLibraryStore: {
        getState: () => ({ incrementFacetCacheVersion: mockIncrementFacetCacheVersion }),
    },
}));

vi.mock('../../stores/collectionStore', () => ({
    useCollectionStore: (selector: any) =>
        selector({
            refreshCollections: mockRefreshCollections,
            refreshSmartCounts: mockRefreshSmartCounts,
        }),
}));

/** What the gallery shows now. */
const onScreen = () => mockLiveImages ?? mockStoreImages;
const shownIds = () => onScreen().map((image) => image.id);

let closers: Array<() => void> = [];
const openView = (view: Parameters<typeof registerLoadedImages>[0], holder: LoadedImageHolder) => {
    closers.push(registerLoadedImages(view, holder));
};
/** The gallery as App registers it; `client` holds the pages the list is refilled from. */
const openGallery = (client: QueryClient) =>
    openView(
        'gallery',
        galleryImageHolder(client, () => onScreen() as AIImage[], mockSetImages)
    );
/** An image the viewer opened without the gallery holding it; returns what the viewer shows now. */
const openDirectly = (id: string) => {
    let shown = { id, isFavorite: false, isPinned: false, filename: `${id}.png`, timestamp: 300 } as unknown as AIImage;
    openView('viewer', {
        find: (wanted) => (wanted === shown.id ? shown : undefined),
        update: (change) => {
            shown = change(shown);
        },
        remove: vi.fn(),
    });
    return () => shown;
};

describe('useAppActions', () => {
    const mockSetSelectedIds = vi.fn();
    const mockFileOps = {
        deleteImages: vi.fn(),
        exportImages: vi.fn(),
    };
    const mockModalManager = {
        openModal: vi.fn(),
        closeModal: vi.fn(),
        pendingViewerDeleteId: null,
        setPendingViewerDeleteId: vi.fn(),
    };
    const mockImagesQueryKey = ['images', { collectionId: 'col1' }, 'date_desc', false, 'none', [], null] as unknown as ImagesQueryKey;

    const props = {
        viewingImageId: null,
        selectedImageIndex: null,
        get viewerImages() {
            return mockStoreImages as unknown as AIImage[];
        },
        fileOps: mockFileOps,
        selectedIds: new Set(['1']),
        setSelectedIds: mockSetSelectedIds,
        lastSelectedId: '1',
        imagesQueryKey: mockImagesQueryKey,
        modalManager: mockModalManager,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockLiveImages = undefined;
        mockSetImages.mockImplementation((next: MockImage[] | ((current: MockImage[]) => MockImage[])) => {
            const current = mockLiveImages ?? mockStoreImages;
            mockLiveImages = typeof next === 'function' ? next(current) : next;
        });
        mockFlagDeadlines.length = 0;
        mockStoreImages = [
            {
                id: '1',
                isFavorite: false,
                isPinned: false,
                filename: '1.png',
                timestamp: 100,
                detectedSourceKind: 'generated',
                sourceKind: 'generated',
                sourceKindOverride: undefined,
                captureWallTimeMs: undefined,
                displayTimestamp: 100,
            },
            {
                id: '2',
                isFavorite: true,
                isPinned: true,
                filename: '2.png',
                timestamp: 200,
                detectedSourceKind: 'generated',
                sourceKind: 'generated',
                sourceKindOverride: undefined,
                captureWallTimeMs: undefined,
                displayTimestamp: 200,
            },
        ];
        mockStoreFilters = { collectionId: 'col1' };
        mockSettings = { confirmDelete: true, enableAI: false, maskingMode: 'blur' };
        mockPrivacyEnabled = false;
        mockGeminiApiKey = null;
        mockToggleImageFavorite.mockResolvedValue(undefined);
        mockToggleImagePin.mockResolvedValue(undefined);
        mockSetImageMasks.mockResolvedValue(undefined);
        mockGetImagesByIds.mockImplementation(async (ids: string[]) => mockStoreImages.filter((image) => ids.includes(image.id)));
        mockSetImageSourceKind.mockResolvedValue(1);
        mockRebuildThumbnailFacetCache.mockResolvedValue(undefined);
        mockBackfillParameterColumns.mockResolvedValue(0);
        mockRefreshCollections.mockResolvedValue(undefined);
        mockFileOps.deleteImages.mockResolvedValue(true);
        openGallery(new QueryClient());
    });

    afterEach(() => {
        closers.forEach((close) => close());
        closers = [];
    });

    it('should open delete confirmation modal if settings.confirmDelete is true', () => {
        const { result } = renderHook(() => useAppActions(props));

        act(() => {
            result.current.handleDeleteViewerImage('1');
        });

        expect(mockModalManager.setPendingViewerDeleteId).toHaveBeenCalledWith('1');
        expect(mockModalManager.openModal).toHaveBeenCalledWith('deleteConfirm');
    });

    it('should bind the requested delete target before opening confirmation', () => {
        const { result } = renderHook(() => useAppActions(props));

        act(() => {
            result.current.requestDeleteForId('2');
        });

        expect(mockModalManager.setPendingViewerDeleteId).toHaveBeenCalledWith('2');
        expect(mockModalManager.openModal).toHaveBeenCalledWith('deleteConfirm');
    });

    it('should execute delete and clear selection', async () => {
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            await result.current.executeDelete();
        });

        expect(mockFileOps.deleteImages).toHaveBeenCalledWith(['1']);
        expect(mockSetSelectedIds).toHaveBeenCalledWith(new Set());
        expect(mockModalManager.closeModal).toHaveBeenCalledWith('deleteConfirm');
    });

    it('should ignore accidental confirm click arguments when deleting multiple selected images', async () => {
        const multiSelectProps = {
            ...props,
            selectedIds: new Set(['1', '2']),
        };
        const fakeClickEvent = { type: 'click', currentTarget: {} };
        const { result } = renderHook(() => useAppActions(multiSelectProps));

        await act(async () => {
            await (result.current.executeDelete as unknown as (event: unknown) => Promise<void>)(fakeClickEvent);
        });

        expect(mockFileOps.deleteImages).toHaveBeenCalledWith(['1', '2']);
        expect(mockFileOps.deleteImages).not.toHaveBeenCalledWith(fakeClickEvent);
        expect(mockSetSelectedIds).toHaveBeenCalledWith(new Set());
    });

    it('should handle bulk favorite', async () => {
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            result.current.handleBulkFavorite();
        });

        expect(onScreen().map((image) => image.isFavorite)).toEqual([true, true]);
        expect(mockRefreshCollections).toHaveBeenCalledWith(true);
        expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
            collectionIds: ['col1'],
            includeArchived: true,
            includePromptSearch: true,
            markPending: true,
        });
        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('Favorited'), 'success');
    });

    it('should toggle a viewer favorite without a success toast', () => {
        const { result } = renderHook(() => useAppActions(props));

        act(() => {
            result.current.handleFavoriteImage('1');
        });

        expect(mockToggleImageFavorite).toHaveBeenCalledWith('1', true);
        expect(onScreen().map((image) => image.isFavorite)).toEqual([true, true]);
        expect(mockAddToast).not.toHaveBeenCalled();
    });

    it('should toggle a viewer unfavorite without a success toast', () => {
        const { result } = renderHook(() => useAppActions(props));

        act(() => {
            result.current.handleFavoriteImage('2');
        });

        expect(mockToggleImageFavorite).toHaveBeenCalledWith('2', false);
        expect(onScreen().map((image) => image.isFavorite)).toEqual([false, false]);
        expect(mockAddToast).not.toHaveBeenCalled();
    });

    it('should handle bulk pin and refresh thumbnails', async () => {
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            await result.current.handleBulkPin();
        });

        expect(onScreen().map((image) => image.isPinned)).toEqual([true, true]);
        expect(shownIds()).toEqual(['2', '1']);
        expect(mockRefreshCollections).toHaveBeenCalledWith(true);
        expect(mockRefreshSmartCounts).toHaveBeenCalledWith({
            collectionIds: ['col1'],
            includeArchived: true,
            includePromptSearch: true,
            markPending: true,
        });
        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('Pinned'), 'info');
    });

    // Each flag write retries while the library is busy (#457). Run in parallel, a large selection
    // would hold every pooled connection and stall gallery reads, so bulk writes go one at a time.
    it.each([
        ['handleBulkPin', () => mockToggleImagePin],
        ['handleBulkFavorite', () => mockToggleImageFavorite],
    ] as const)('%s writes one image at a time', async (handler, getWrite) => {
        const write = getWrite();
        let inFlight = 0;
        let maxInFlight = 0;
        write.mockImplementation(async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight -= 1;
        });
        const { result } = renderHook(() => useAppActions({ ...props, selectedIds: new Set(['1', '2']) }));

        await act(async () => {
            result.current[handler]();
            await vi.waitFor(() => expect(mockRefreshCollections).toHaveBeenCalledWith(true));
        });

        expect(write).toHaveBeenCalledTimes(2);
        expect(maxInFlight).toBe(1);
        // One retry window from the click for the whole selection, not a fresh 15 s per image.
        expect(mockFlagWriteDeadline).toHaveBeenCalledOnce();
        expect(mockFlagDeadlines).toEqual([mockDeadlineCount, mockDeadlineCount]);
        write.mockReset();
    });

    // When a bulk write fails partway, the images before it are already changed in the database:
    // they keep the change on screen, only the rest roll back, and the gallery and collection
    // counts reload from the database (#492).
    it.each([
        ['handleBulkPin', 'isPinned', () => mockToggleImagePin, 'Failed to update pinned images'],
        ['handleBulkFavorite', 'isFavorite', () => mockToggleImageFavorite, 'Failed to update favorite state'],
    ] as const)('%s stops at the first failure, rolls back only the rest and resyncs', async (handler, field, getWrite, errorToast) => {
        mockStoreImages = mockStoreImages.map((image) => ({ ...image, isFavorite: false, isPinned: false }));
        const write = getWrite();
        write.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('database is locked'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => ({
            actions: useAppActions({ ...props, selectedIds: new Set(['1', '2', '3']) }),
            queryClient: useQueryClient(),
        }));
        const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

        act(() => result.current.actions[handler]());
        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(errorToast, 'error'));

        expect(write.mock.calls.map(([id]) => id)).toEqual(['1', '2']);
        expect(onScreen().find((image) => image.id === '1')?.[field]).toBe(true);
        expect(onScreen().find((image) => image.id === '2')?.[field]).toBe(false);
        expect(countPendingImageFieldWritesForTests()).toBe(0);
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] });
        expect(mockRefreshCollections).toHaveBeenCalledWith(true);
        errorSpy.mockRestore();
    });

    it('does not reload the gallery when a bulk write fails before any image changed', async () => {
        mockToggleImagePin.mockRejectedValueOnce(new Error('database is locked'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => ({
            actions: useAppActions({ ...props, selectedIds: new Set(['1', '2']) }),
            queryClient: useQueryClient(),
        }));
        const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

        act(() => result.current.actions.handleBulkPin());
        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned images', 'error'));

        expect(mockToggleImagePin).toHaveBeenCalledOnce();
        expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ['images'] });
        expect(mockRefreshCollections).not.toHaveBeenCalled();
        errorSpy.mockRestore();
    });

    it('should keep single-image pin feedback outside the viewer path', async () => {
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            result.current.handlePinImage('1', true);
        });

        expect(shownIds()).toEqual(['2', '1']);
        expect(mockAddToast).toHaveBeenCalledWith('Pinned to top', 'info');
    });

    it('resets the materialized image kind when Automatic restores detection', async () => {
        mockStoreImages = [
            {
                ...mockStoreImages[0],
                detectedSourceKind: 'photograph',
                sourceKindOverride: 'other',
                sourceKind: 'other',
                captureWallTimeMs: 456_789,
                displayTimestamp: 100,
            },
        ];
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            await result.current.handleSetImageSourceKind(['1'], null);
        });

        expect(mockSetImageSourceKind).toHaveBeenCalledWith(['1'], null);
        expect(onScreen()[0]).toMatchObject({
            detectedSourceKind: 'photograph',
            sourceKindOverride: undefined,
            sourceKind: 'photograph',
            displayTimestamp: 456_789,
        });
    });

    it('should preserve current order for single-image pins outside collections', async () => {
        mockStoreFilters = { collectionId: null };
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            result.current.handlePinImage('1', true);
        });

        expect(onScreen().map((image) => image.isPinned)).toEqual([true, true]);
        expect(shownIds()).toEqual(['1', '2']);
    });

    it('should restore the previous order when pin persistence fails', async () => {
        mockToggleImagePin.mockRejectedValueOnce(new Error('pin failed'));
        const { result } = renderHook(() => useAppActions(props));

        act(() => result.current.handlePinImage('1', true));

        expect(shownIds()).toEqual(['2', '1']);
        await waitFor(() => {
            expect(onScreen()).toEqual(mockStoreImages);
            expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned state', 'error');
        });
    });

    it('reloads the gallery after a pin rollback once the list has moved on, so the pin is sorted again', async () => {
        // Pin 1, then another page loads before the write fails: the rollback can only revert 1 in
        // place, so its sorted position has to come from the database.
        let failPin: (error: Error) => void = () => undefined;
        mockToggleImagePin.mockReturnValueOnce(new Promise((_, reject) => (failPin = reject)));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => ({ actions: useAppActions(props), queryClient: useQueryClient() }));
        const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

        act(() => result.current.actions.handlePinImage('1', true));
        mockLiveImages = [...(mockLiveImages ?? []), { id: '3', isFavorite: false, isPinned: false, filename: '3.png', timestamp: 50 }];
        await act(async () => failPin(new Error('database is locked')));

        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned state', 'error'));
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] });
        errorSpy.mockRestore();
    });

    it('leaves a newly opened view untouched when a favorite write from the previous view fails (#484)', async () => {
        // The rollback may revert only what the write changed, never restore the old view's list.
        let failFavorite: (error: Error) => void = () => undefined;
        mockToggleImageFavorite.mockReturnValueOnce(new Promise((_, reject) => (failFavorite = reject)));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => useAppActions(props));

        act(() => result.current.handleBulkFavorite());
        const otherView = [{ id: 'other', isFavorite: false, isPinned: false, filename: 'other.png', timestamp: 1 }];
        mockLiveImages = otherView;
        await act(async () => failFavorite(new Error('database is locked')));

        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update favorite state', 'error'));
        expect(mockLiveImages).toBe(otherView);
        errorSpy.mockRestore();
    });

    it('should toggle a viewer pin without a success toast', async () => {
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            result.current.handlePinImage('1', true, { showToast: false });
        });

        expect(mockSetImages).toHaveBeenCalled();
        expect(mockAddToast).not.toHaveBeenCalled();
    });

    it('applies favorite and pin actions to a directly opened asset outside the gallery', async () => {
        const directImage = openDirectly('hidden-control');
        const { result } = renderHook(() => useAppActions(props));

        act(() => result.current.handleFavoriteImage('hidden-control'));
        await act(async () => result.current.handlePinImage('hidden-control', true, { showToast: false }));

        expect(directImage()).toEqual(expect.objectContaining({ isFavorite: true, isPinned: true }));
        expect(mockToggleImageFavorite).toHaveBeenCalledWith('hidden-control', true);
        expect(mockToggleImagePin).toHaveBeenCalledWith('hidden-control', true);
        expect(onScreen()).toBe(mockStoreImages);
    });

    it('invalidates image queries after a direct pin so cached collections can restore pinned-first order', async () => {
        openDirectly('hidden-control');
        const { result } = renderHook(() => ({ actions: useAppActions(props), queryClient: useQueryClient() }));
        const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

        act(() => result.current.actions.handlePinImage('hidden-control', true, { showToast: false }));

        await waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] }));
    });

    it('rolls back failed direct-asset flags without replacing the gallery', async () => {
        const directImage = openDirectly('hidden-control');
        mockToggleImageFavorite.mockRejectedValueOnce(new Error('favorite failed'));
        mockToggleImagePin.mockRejectedValueOnce(new Error('pin failed'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => useAppActions(props));

        act(() => result.current.handleFavoriteImage('hidden-control'));
        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update favorite state', 'error'));
        await act(async () => result.current.handlePinImage('hidden-control', true, { showToast: false }));
        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned state', 'error'));

        expect(directImage()).toEqual(expect.objectContaining({ isFavorite: false, isPinned: false }));
        expect(onScreen()).toBe(mockStoreImages);
        errorSpy.mockRestore();
    });

    it('shows single-image unpin feedback', async () => {
        const { result } = renderHook(() => useAppActions(props));
        await act(async () => result.current.handlePinImage('2', false));
        expect(mockAddToast).toHaveBeenCalledWith('Unpinned', 'info');
    });

    it('should show the bulk pin toast without waiting for collection refresh', async () => {
        mockRefreshCollections.mockImplementation(() => new Promise(() => {}));
        const { result } = renderHook(() => useAppActions(props));

        await act(async () => {
            await result.current.handleBulkPin();
        });

        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('Pinned'), 'info');
        expect(mockRefreshCollections).toHaveBeenCalledWith(true);
    });

    it('should toggle privacy mode and show toast', () => {
        const { result } = renderHook(() => useAppActions(props));

        act(() => {
            result.current.handleTogglePrivacy();
        });

        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('Privacy Mode'), 'info');
    });

    // The viewer moves on by itself when an image leaves the open views; App.test.tsx covers that.
    it('deletes one image immediately when confirmation is disabled and keeps the selection', async () => {
        mockSettings = { ...mockSettings, confirmDelete: false };
        mockFileOps.deleteImages.mockResolvedValueOnce(true);
        const { result } = renderHook(() => useAppActions({ ...props, selectedImageIndex: 1 }));
        await act(async () => {
            result.current.requestDeleteForId('2');
            await Promise.resolve();
        });
        expect(mockFileOps.deleteImages).toHaveBeenCalledWith(['2']);
        expect(mockModalManager.openModal).not.toHaveBeenCalled();
        expect(mockSetSelectedIds).not.toHaveBeenCalled();
    });

    it('executes a pending viewer delete and keeps the selection', async () => {
        mockFileOps.deleteImages.mockResolvedValueOnce(true);
        const pendingProps = {
            ...props,
            modalManager: { ...mockModalManager, pendingViewerDeleteId: '2' },
        };
        const { result } = renderHook(() => useAppActions(pendingProps));
        await act(async () => result.current.executeDelete());
        expect(mockFileOps.deleteImages).toHaveBeenCalledWith(['2']);
        expect(mockSetSelectedIds).not.toHaveBeenCalled();
        expect(mockModalManager.closeModal).toHaveBeenCalledWith('deleteConfirm');
        expect(mockModalManager.setPendingViewerDeleteId).toHaveBeenCalledWith(null);
    });

    describe('removing a selection after a viewer removal that did not happen (#722)', () => {
        const renderWithModals = () =>
            renderHook(() => {
                const modals = useModalManager();
                const actions = useAppActions({ ...props, selectedIds: new Set(['1', '3']), modalManager: modals });
                return { modals, actions };
            });

        it.each([
            ['Cancel', (modals: ReturnType<typeof useModalManager>) => modals.closeModal('deleteConfirm')],
            ['closing every modal', (modals: ReturnType<typeof useModalManager>) => modals.closeAllModals()],
        ])('removes the selection after %s', async (_name, close) => {
            const { result } = renderWithModals();
            act(() => result.current.actions.requestDeleteForId('2'));
            expect(result.current.modals.pendingViewerDeleteId).toBe('2');
            act(() => close(result.current.modals));

            act(() => result.current.modals.openModal('deleteConfirm'));
            await act(async () => result.current.actions.executeDelete());

            expect(mockFileOps.deleteImages).toHaveBeenCalledExactlyOnceWith(['1', '3']);
        });

        it('removes the selection after an unconfirmed viewer removal failed', async () => {
            mockSettings = { ...mockSettings, confirmDelete: false };
            mockFileOps.deleteImages.mockResolvedValueOnce(false);
            const { result } = renderWithModals();
            await act(async () => result.current.actions.requestDeleteForId('2'));

            await act(async () => result.current.actions.executeDelete());

            expect(mockFileOps.deleteImages).toHaveBeenLastCalledWith(['1', '3']);
        });
    });

    it('exports selected or explicit ids and clears only implicit selection', async () => {
        mockFileOps.exportImages.mockImplementation(async (_name, _ids, _folder, onComplete) => onComplete?.());
        const { result } = renderHook(() => useAppActions(props));
        await act(async () => result.current.handleExportConfirm('selected.zip', 'C:/out'));
        expect(mockFileOps.exportImages).toHaveBeenCalledWith('selected.zip', props.selectedIds, 'C:/out', expect.any(Function));
        expect(mockSetSelectedIds).toHaveBeenCalledWith(new Set());
        expect(mockModalManager.closeModal).toHaveBeenCalledWith('export');

        mockSetSelectedIds.mockClear();
        const explicit = new Set(['2']);
        await act(async () => result.current.handleExportConfirm('one.zip', 'C:/out', explicit));
        expect(mockSetSelectedIds).not.toHaveBeenCalled();
    });

    it('passes video selections to the shared ZIP exporter', async () => {
        mockStoreImages = [{ id: 'video', mediaType: 'video', filename: 'clip.mp4', timestamp: 100 }];
        const videoProps = { ...props, selectedIds: new Set(['video']) };
        const { result } = renderHook(() => useAppActions(videoProps));

        await act(async () => result.current.handleExportConfirm('videos.zip', 'C:/out'));

        expect(mockFileOps.exportImages).toHaveBeenCalledWith('videos.zip', videoProps.selectedIds, 'C:/out', expect.any(Function));
    });

    it('bulk-unfavorites selected favorites and rolls back favorite failures', async () => {
        const allFavoriteProps = { ...props, selectedIds: new Set(['2']) };
        const first = renderHook(() => useAppActions(allFavoriteProps));
        act(() => first.result.current.handleBulkFavorite());
        expect(mockToggleImageFavorite).toHaveBeenCalledWith('2', false);
        expect(mockAddToast).toHaveBeenCalledWith('Unfavorited 1 item', 'success');
        first.unmount();
        mockLiveImages = undefined;

        mockToggleImageFavorite.mockRejectedValueOnce(new Error('favorite failed'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const second = renderHook(() => useAppActions(props));
        act(() => second.result.current.handleFavoriteImage('1'));
        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update favorite state', 'error'));
        expect(onScreen()).toEqual(mockStoreImages);
        errorSpy.mockRestore();
    });

    it('ignores missing favorites and supports explicit like and unlike feedback', () => {
        const { result } = renderHook(() => useAppActions(props));
        act(() => result.current.handleFavoriteImage('missing', { showToast: true }));
        expect(mockToggleImageFavorite).not.toHaveBeenCalled();
        act(() => result.current.handleFavoriteImage('1', { showToast: true }));
        expect(mockAddToast).toHaveBeenCalledWith('Liked', 'success');
        act(() => result.current.handleFavoriteImage('2', { showToast: true }));
        expect(mockAddToast).toHaveBeenCalledWith('Unliked', 'info');
    });

    it('bulk-unpins selected pinned images and rolls back bulk pin failures', async () => {
        const selectedPinned = { ...props, selectedIds: new Set(['2']) };
        const first = renderHook(() => useAppActions(selectedPinned));
        act(() => first.result.current.handleBulkPin());
        expect(mockToggleImagePin).toHaveBeenCalledWith('2', false);
        expect(mockAddToast).toHaveBeenCalledWith('Unpinned 1 item', 'info');
        first.unmount();

        mockToggleImagePin.mockRejectedValueOnce(new Error('bulk pin failed'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const second = renderHook(() => useAppActions(props));
        act(() => second.result.current.handleBulkPin());
        await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned images', 'error'));
        errorSpy.mockRestore();
    });

    describe('pin order in a collection', () => {
        const picture = (id: string, timestamp: number, isPinned = false): MockImage => ({
            id,
            filename: id,
            timestamp,
            isPinned,
            isFavorite: false,
        });
        const sortedByName = { ...props, imagesQueryKey: ['images', { collectionId: 'col1' }, 'name_asc'] as unknown as ImagesQueryKey };

        // The database keeps the chosen sort inside the pinned and the unpinned group, so a pin may
        // move only its own image (#728).
        it('keeps a collection sorted by name when an image is pinned and unpinned', async () => {
            mockStoreImages = [picture('a', 10), picture('b', 40), picture('c', 20), picture('d', 30)];
            const { result } = renderHook(() => useAppActions(sortedByName));

            await act(async () => result.current.handlePinImage('c', true));
            expect(shownIds()).toEqual(['c', 'a', 'b', 'd']);

            await act(async () => result.current.handlePinImage('c', false));
            expect(shownIds()).toEqual(['a', 'b', 'c', 'd']);
        });

        it('keeps a collection sorted by name when a selection is pinned', async () => {
            mockStoreImages = [picture('b', 40, true), picture('a', 10), picture('c', 20), picture('d', 30)];
            const { result } = renderHook(() => useAppActions({ ...sortedByName, selectedIds: new Set(['d', 'a']) }));

            await act(async () => result.current.handleBulkPin());

            expect(shownIds()).toEqual(['a', 'b', 'd', 'c']);
        });

        // A visible cell keeps the handler of the render that made it while more images load (#720).
        it('moves a pinned image to the top when the handler is older than the loaded list', async () => {
            mockStoreImages = [picture('new', 30), picture('old', 20)];
            const { result } = renderHook(() => useAppActions(props));
            mockLiveImages = [...mockStoreImages, picture('older', 10)];

            await act(async () => result.current.handlePinImage('old', true));

            expect(shownIds()).toEqual(['old', 'new', 'older']);
        });
    });

    // A selection survives a search or filter change, so selected images can be missing from the results (#719).
    describe('with selected images outside the current results', () => {
        const outside = { ...mockStoreImages[0], id: 'outside', filename: 'outside.png' } as unknown as AIImage;
        const earlierSearchKey = ['images', { collectionId: 'col1', searchQuery: 'before' }, 'date_desc'];
        const flags = [
            ['handleBulkFavorite', 'isFavorite', () => mockToggleImageFavorite, 'Failed to update favorite state'],
            ['handleBulkPin', 'isPinned', () => mockToggleImagePin, 'Failed to update pinned images'],
        ] as const;
        const renderWithSelection = (...selected: string[]) => {
            const client = new QueryClient();
            client.setQueryData(earlierSearchKey, { pages: [{ images: [outside] }], pageParams: [undefined] });
            openGallery(client);
            const { result } = renderHook(() => useAppActions({ ...props, selectedIds: new Set(selected) }));
            const cached = () => client.getQueryData<{ pages: { images: AIImage[] }[] }>(earlierSearchKey)?.pages[0].images[0];
            return { result, cached };
        };
        const inDatabase = (ids: string[]) => [...mockStoreImages, outside].filter((image) => ids.includes(image.id));
        beforeEach(() => {
            mockGetImagesByIds.mockImplementation(async (ids: string[]) => inDatabase(ids));
        });

        it.each(flags)('%s sets the flag when no selected image has it', async (handler, field, getWrite) => {
            const { result, cached } = renderWithSelection('outside');

            await act(async () => result.current[handler]());

            expect(getWrite()).toHaveBeenCalledExactlyOnceWith('outside', true);
            expect(cached()?.[field]).toBe(true);
        });

        it.each(flags)('%s sets the flag when only the image outside the results lacks it', async (handler, _field, getWrite) => {
            const { result } = renderWithSelection('2', 'outside');

            await act(async () => result.current[handler]());

            expect(getWrite().mock.calls).toEqual([
                ['2', true],
                ['outside', true],
            ]);
        });

        it.each(flags)('%s puts the old value back when the write fails', async (handler, field, getWrite, errorToast) => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            getWrite().mockRejectedValueOnce(new Error('database is locked'));
            const { result, cached } = renderWithSelection('outside');

            await act(async () => result.current[handler]());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(errorToast, 'error'));

            expect(cached()).toEqual({ ...outside, [field]: false });
            errorSpy.mockRestore();
        });

        it.each(flags)('%s changes nothing when the images cannot be read', async (handler, _field, getWrite, errorToast) => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            mockGetImagesByIds.mockRejectedValue(new Error('database is locked'));
            const { result, cached } = renderWithSelection('outside');

            await act(async () => result.current[handler]());

            expect(getWrite()).not.toHaveBeenCalled();
            expect(cached()).toBe(outside);
            expect(mockAddToast).toHaveBeenCalledExactlyOnceWith(errorToast, 'error');
            errorSpy.mockRestore();
        });

        // The pinned images may belong at the top of the open collection, which cannot show them by itself.
        it('reloads the gallery after pinning images it does not hold', async () => {
            const { result } = renderHook(() => ({
                actions: useAppActions({ ...props, selectedIds: new Set(['1', 'outside']) }),
                queryClient: useQueryClient(),
            }));
            const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

            await act(async () => result.current.actions.handleBulkPin());

            expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] });
        });

        // A reload while the write waits can have put the pin first, so taking back the flag is not enough.
        it('reloads the gallery when pinning images it does not hold fails', async () => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            mockToggleImagePin.mockRejectedValueOnce(new Error('database is locked'));
            const { result } = renderHook(() => ({
                actions: useAppActions({ ...props, selectedIds: new Set(['1', 'outside']) }),
                queryClient: useQueryClient(),
            }));
            const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

            await act(async () => result.current.actions.handleBulkPin());

            expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned images', 'error');
            expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] });
            errorSpy.mockRestore();
        });

        it('reads the selection without the large metadata', async () => {
            const { result } = renderWithSelection('outside');
            await act(async () => result.current.handleBulkFavorite());
            expect(mockGetImagesByIds).toHaveBeenCalledExactlyOnceWith(['outside'], { light: true });
        });

        // Masking hides private images, so a skipped image must never be reported as masked (#735).
        describe('toggling the mask', () => {
            it('masks the images outside the results too and counts them', async () => {
                const { result, cached } = renderWithSelection('1', 'outside');

                await act(async () => result.current.handleBulkMask());

                expect(mockSetImageMasks).toHaveBeenCalledExactlyOnceWith([
                    { id: '1', userMasked: true },
                    { id: 'outside', userMasked: true },
                ]);
                expect(cached()?.userMasked).toBe(true);
                expect(mockAddToast).toHaveBeenCalledExactlyOnceWith('2 items Mask Toggled', 'info');
            });

            it('toggles each image by the mask the database has for it', async () => {
                mockGetImagesByIds.mockImplementation(async (ids: string[]) =>
                    inDatabase(ids).map((image) => (image.id === 'outside' ? { ...image, userMasked: true } : image))
                );
                const { result } = renderWithSelection('1', 'outside');

                await act(async () => result.current.handleBulkMask());

                expect(mockSetImageMasks).toHaveBeenCalledExactlyOnceWith([
                    { id: '1', userMasked: true },
                    { id: 'outside', userMasked: false },
                ]);
            });

            it('counts only the images that are still in the library', async () => {
                const { result } = renderWithSelection('1', 'outside', 'gone');

                await act(async () => result.current.handleBulkMask());

                expect(mockSetImageMasks).toHaveBeenCalledExactlyOnceWith([
                    { id: '1', userMasked: true },
                    { id: 'outside', userMasked: true },
                ]);
                expect(mockAddToast).toHaveBeenCalledExactlyOnceWith('2 items Mask Toggled', 'info');
            });

            it('changes nothing and reports it when the images cannot be read', async () => {
                const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
                mockGetImagesByIds.mockRejectedValue(new Error('database is locked'));
                const { result, cached } = renderWithSelection('1', 'outside');

                await act(async () => result.current.handleBulkMask());

                expect(mockSetImageMasks).not.toHaveBeenCalled();
                expect(onScreen()).toEqual(mockStoreImages);
                expect(cached()).toBe(outside);
                expect(mockAddToast).toHaveBeenCalledExactlyOnceWith('Failed to update content mask', 'error');
                errorSpy.mockRestore();
            });

            it('puts the old mask back when the write fails', async () => {
                const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
                mockSetImageMasks.mockRejectedValueOnce(new Error('database is locked'));
                const { result, cached } = renderWithSelection('1', 'outside');

                await act(async () => result.current.handleBulkMask());

                expect(mockSetImageMasks).toHaveBeenCalledExactlyOnceWith([
                    { id: '1', userMasked: true },
                    { id: 'outside', userMasked: true },
                ]);
                expect(onScreen()).toEqual(mockStoreImages);
                expect(cached()?.userMasked).toBeUndefined();
                expect(mockAddToast).toHaveBeenCalledExactlyOnceWith('Failed to update content mask', 'error');
                errorSpy.mockRestore();
            });
        });

        describe('while the selection is being read', () => {
            let finishRead: () => void;
            beforeEach(() => {
                // The rows as the database has them when the read starts.
                mockGetImagesByIds.mockImplementation((ids: string[]) => {
                    const rows = inDatabase(ids);
                    return new Promise((resolve) => (finishRead = () => resolve(rows)));
                });
            });

            it.each(flags)('%s still changes the images that leave the results', async (handler, _field, getWrite) => {
                const { result } = renderWithSelection('1', 'outside');

                act(() => result.current[handler]());
                mockLiveImages = [];
                await act(async () => finishRead());

                expect(getWrite().mock.calls).toEqual([
                    ['1', true],
                    ['outside', true],
                ]);
            });

            it('takes a favorite changed meanwhile into account', async () => {
                mockGetImagesByIds.mockImplementation((ids: string[]) => {
                    const rows = inDatabase(ids).map((image) => (image.id === 'outside' ? { ...image, isFavorite: true } : image));
                    return new Promise((resolve) => (finishRead = () => resolve(rows)));
                });
                const { result } = renderWithSelection('1', 'outside');

                act(() => result.current.handleBulkFavorite());
                await act(async () => result.current.handleFavoriteImage('1'));
                mockToggleImageFavorite.mockClear();
                await act(async () => finishRead());

                // Every selected image is a favorite by now, so the action removes them all.
                expect(mockToggleImageFavorite.mock.calls).toEqual([
                    ['1', false],
                    ['outside', false],
                ]);
            });

            it('reloads the gallery instead of ordering a view opened meanwhile', async () => {
                mockStoreFilters = { collectionId: null };
                const { result } = renderHook(() => ({
                    actions: useAppActions({ ...props, selectedIds: new Set(['outside']) }),
                    queryClient: useQueryClient(),
                }));
                const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

                act(() => result.current.actions.handleBulkPin());
                mockLiveImages = [mockStoreImages[0], outside];
                await act(async () => finishRead());

                expect(mockToggleImagePin).toHaveBeenCalledExactlyOnceWith('outside', true);
                expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] });
            });

            it.each(flags)('%s changes nothing once an owner switch started', async (handler, _field, getWrite) => {
                const { result, cached } = renderWithSelection('outside');

                act(() => result.current[handler]());
                act(startOwnerSwitchForTest);
                await act(async () => finishRead());
                act(endOwnerSwitchForTest);

                expect(getWrite()).not.toHaveBeenCalled();
                expect(cached()).toBe(outside);
                expect(mockAddToast).toHaveBeenCalledExactlyOnceWith(OWNER_SWITCH_TOAST, 'info');
            });

            it('masks nothing once an owner switch started', async () => {
                const { result, cached } = renderWithSelection('outside');

                let toggle: Promise<void> | undefined;
                act(() => {
                    toggle = result.current.handleBulkMask();
                });
                act(startOwnerSwitchForTest);
                await act(async () => {
                    finishRead();
                    await toggle;
                });
                act(endOwnerSwitchForTest);

                expect(mockSetImageMasks).not.toHaveBeenCalled();
                expect(cached()).toBe(outside);
                expect(mockAddToast).toHaveBeenCalledExactlyOnceWith(OWNER_SWITCH_TOAST, 'info');
            });

            // Masking was the last action, so the slower toggle must not show the picture again.
            it.each([
                ['a loaded image', '1', 'outside'],
                ['an image outside the results', 'outside', '1'],
            ])('keeps a mask set on %s after the toggle began', async (_name, masked, other) => {
                const { result } = renderWithSelection('1', 'outside');

                let toggle: Promise<void> | undefined;
                act(() => {
                    toggle = result.current.handleBulkMask();
                });
                await act(async () => result.current.handleBulkMask(masked, true));
                mockSetImageMasks.mockClear();
                mockAddToast.mockClear();
                await act(async () => {
                    finishRead();
                    await toggle;
                });

                expect(mockSetImageMasks).toHaveBeenCalledExactlyOnceWith([{ id: other, userMasked: true }]);
                expect(mockAddToast).toHaveBeenCalledExactlyOnceWith('1 item Mask Toggled', 'info');
            });

            it('writes nothing when every image got a mask after the toggle began', async () => {
                const { result } = renderWithSelection('1', 'outside');

                let toggle: Promise<void> | undefined;
                act(() => {
                    toggle = result.current.handleBulkMask();
                });
                await act(async () => result.current.handleBulkMask(undefined, true));
                mockSetImageMasks.mockClear();
                mockAddToast.mockClear();
                await act(async () => {
                    finishRead();
                    await toggle;
                });

                expect(mockSetImageMasks).not.toHaveBeenCalled();
                expect(mockAddToast).not.toHaveBeenCalled();
            });
        });

        // No view holds the image, so the toggle can learn the new mask only from the database.
        it.each([
            ['saved', true, false],
            ['not saved', false, true],
        ])('toggles from the mask in the database when an earlier mask is %s late', async (_name, saved, toggled) => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            let stored: boolean | undefined;
            let finishWrite = () => {};
            mockSetImageMasks.mockImplementationOnce(
                () =>
                    new Promise<void>((resolve, reject) => {
                        finishWrite = () => {
                            if (!saved) return reject(new Error('database is locked'));
                            stored = true;
                            resolve();
                        };
                    })
            );
            mockGetImagesByIds.mockImplementation(async (ids: string[]) =>
                inDatabase(ids).map((image) => ({ ...image, userMasked: stored }))
            );
            const { result } = renderWithSelection('outside');

            let mask: Promise<void> | undefined;
            let toggle: Promise<void> | undefined;
            await act(async () => {
                mask = result.current.handleBulkMask(undefined, true);
                toggle = result.current.handleBulkMask();
            });
            await act(async () => {
                finishWrite();
                await Promise.all([mask, toggle]);
            });

            expect(mockSetImageMasks).toHaveBeenCalledTimes(2);
            expect(mockSetImageMasks).toHaveBeenLastCalledWith([{ id: 'outside', userMasked: toggled }]);
            errorSpy.mockRestore();
        });

        describe('while masks are being saved', () => {
            let stored: boolean | null;
            let finishWrites: Array<() => void>;
            const finishAllWrites = async () => {
                while (finishWrites.length > 0) await act(async () => finishWrites.shift()?.());
            };
            beforeEach(() => {
                stored = null;
                finishWrites = [];
                mockSetImageMasks.mockImplementation(
                    ([{ userMasked }]: { userMasked: boolean | null }[]) =>
                        new Promise<void>((resolve) =>
                            finishWrites.push(() => {
                                stored = userMasked;
                                resolve();
                            })
                        )
                );
                mockGetImagesByIds.mockImplementation(async (ids: string[]) =>
                    inDatabase(ids).map((image) => ({ ...image, userMasked: stored ?? undefined }))
                );
            });

            // The second toggle must start from the fixed mask, not from what the first toggle was saving.
            it.each([
                ['masks after an unmask', false, true],
                ['unmasks after a mask', true, false],
            ])('a second toggle %s that followed the first toggle', async (_name, fixed, expected) => {
                stored = fixed;
                const { result } = renderWithSelection('outside');

                await act(async () => void result.current.handleBulkMask());
                await act(async () => void result.current.handleBulkMask(undefined, fixed));
                await act(async () => void result.current.handleBulkMask());
                await finishAllWrites();

                expect(mockSetImageMasks.mock.calls).toEqual(
                    [!fixed, fixed, expected].map((userMasked) => [[{ id: 'outside', userMasked }]])
                );
                expect(stored).toBe(expected);
            });

            it('toggles nothing when an owner switch starts while it waits', async () => {
                const { result } = renderWithSelection('outside');

                await act(async () => void result.current.handleBulkMask(undefined, true));
                await act(async () => void result.current.handleBulkMask());
                act(startOwnerSwitchForTest);
                await finishAllWrites();
                act(endOwnerSwitchForTest);

                expect(mockSetImageMasks).toHaveBeenCalledExactlyOnceWith([{ id: 'outside', userMasked: true }]);
                expect(mockAddToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
                expect(mockAddToast).not.toHaveBeenCalledWith('1 item Mask Toggled', 'info');
            });

            it.each(flags)('%s does not wait for them', async (handler, _field, getWrite) => {
                const { result } = renderWithSelection('outside');

                await act(async () => void result.current.handleBulkMask(undefined, true));
                await act(async () => result.current[handler]());

                expect(getWrite()).toHaveBeenCalledExactlyOnceWith('outside', true);
                await finishAllWrites();
            });
        });
    });

    it('masks explicit, selected, and last-selected targets with every override mode', async () => {
        const { result } = renderHook(() => useAppActions(props));
        await act(async () => result.current.handleBulkMask('1', true));
        expect(onScreen().map((image) => image.userMasked)).toEqual([true, undefined]);
        expect(mockSetImageMasks).toHaveBeenLastCalledWith([{ id: '1', userMasked: true }]);
        expect(mockAddToast).toHaveBeenCalledWith('1 item Manually Masked', 'info');

        await act(async () => result.current.handleBulkMask('1', false));
        expect(mockAddToast).toHaveBeenCalledWith('1 item Unmasked', 'info');
        await act(async () => result.current.handleBulkMask('1', null));
        expect(onScreen().map((image) => image.userMasked)).toEqual([undefined, undefined]);
        expect(mockSetImageMasks).toHaveBeenLastCalledWith([{ id: '1', userMasked: null }]);
        expect(mockAddToast).toHaveBeenCalledWith('1 item Reset to Auto Mask', 'info');

        await act(async () => result.current.handleBulkMask());
        expect(onScreen().map((image) => image.userMasked)).toEqual([true, undefined]);
        expect(mockSetImageMasks).toHaveBeenLastCalledWith([{ id: '1', userMasked: true }]);
        expect(mockAddToast).toHaveBeenCalledWith('1 item Mask Toggled', 'info');
        expect(mockRebuildThumbnailFacetCache).toHaveBeenCalled();
        expect(mockIncrementFacetCacheVersion).toHaveBeenCalled();
        expect(mockRefreshCollections).toHaveBeenCalledWith(true);
    });

    it('uses the last selection for masking and no-ops without targets', async () => {
        const last = renderHook(() => useAppActions({ ...props, selectedIds: new Set(), lastSelectedId: '2' }));
        await act(async () => last.result.current.handleBulkMask());
        expect(mockSetImageMasks).toHaveBeenLastCalledWith([{ id: '2', userMasked: true }]);
        last.unmount();

        mockSetImageMasks.mockClear();
        const none = renderHook(() => useAppActions({ ...props, selectedIds: new Set(), lastSelectedId: null }));
        await act(async () => none.result.current.handleBulkMask());
        expect(mockSetImageMasks).not.toHaveBeenCalled();
    });

    // Opening an image in the viewer sets lastSelectedId, and it stays set after a search. Without a
    // selection, the mask key must not show a masked image that the user neither selected nor sees.
    it('leaves the last opened image alone when no open view holds it', async () => {
        mockGetImagesByIds.mockResolvedValue([{ ...mockStoreImages[0], id: 'outside', userMasked: true }]);
        const { result } = renderHook(() => useAppActions({ ...props, selectedIds: new Set(), lastSelectedId: 'outside' }));

        await act(async () => result.current.handleBulkMask());

        expect(mockSetImageMasks).not.toHaveBeenCalled();
        expect(mockAddToast).not.toHaveBeenCalled();
    });

    it('reports an error when a toggled mask target is no longer in the library', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => useAppActions(props));
        await act(async () => result.current.handleBulkMask('missing'));
        expect(mockSetImageMasks).not.toHaveBeenCalled();
        expect(mockAddToast).toHaveBeenCalledExactlyOnceWith('Failed to update content mask', 'error');
        errorSpy.mockRestore();
    });

    it('invalidates hidden privacy queries and pluralizes bulk mask feedback', async () => {
        mockPrivacyEnabled = true;
        mockSettings = { ...mockSettings, maskingMode: 'hide' };
        const multi = renderHook(() => useAppActions({ ...props, selectedIds: new Set(['1', '2']) }));
        await act(async () => multi.result.current.handleBulkMask(undefined, true));
        expect(mockAddToast).toHaveBeenCalledWith('2 items Manually Masked', 'info');
    });

    // A bulk force-mask of 12–36 images ran one write per image, all at once. Most failed with
    // "database is locked", nothing said so, and in hide mode the images stayed on screen blurred
    // until a later reload showed them unmasked (#463).
    it('writes a bulk mask as one call for the whole selection', async () => {
        mockPrivacyEnabled = true;
        mockSettings = { ...mockSettings, maskingMode: 'hide' };
        const { result } = renderHook(() => ({
            actions: useAppActions({ ...props, selectedIds: new Set(['1', '2']) }),
            queryClient: useQueryClient(),
        }));
        const invalidateQueries = vi.spyOn(result.current.queryClient, 'invalidateQueries');

        await act(async () => result.current.actions.handleBulkMask(undefined, true));

        expect(mockSetImageMasks).toHaveBeenCalledOnce();
        expect(mockSetImageMasks).toHaveBeenCalledWith([
            { id: '1', userMasked: true },
            { id: '2', userMasked: true },
        ]);
        // Hide mode removes masked images by reloading the gallery.
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] });
        expect(mockAddToast).toHaveBeenCalledWith('2 items Manually Masked', 'info');
    });

    it('rolls back a failed bulk mask on screen and reports it', async () => {
        mockSetImageMasks.mockRejectedValue(new Error('database is locked'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { result } = renderHook(() => useAppActions({ ...props, selectedIds: new Set(['1', '2']) }));
        const queryClient = new QueryClient();
        openGallery(queryClient);
        queryClient.setQueryData(mockImagesQueryKey, { pages: [{ images: mockStoreImages }], pageParams: [0] });
        const cachedMasks = () =>
            queryClient
                .getQueryData<{ pages: { images: AIImage[] }[] }>(mockImagesQueryKey)
                ?.pages[0].images.map((image) => image.userMasked);

        await act(async () => {
            await result.current.handleBulkMask(undefined, true).catch(() => undefined);
        });

        expect(mockAddToast).toHaveBeenCalledWith('Failed to update content mask', 'error');
        expect(mockAddToast).not.toHaveBeenCalledWith('2 items Manually Masked', 'info');
        expect(onScreen()).toEqual(mockStoreImages);
        expect(cachedMasks()).toEqual([undefined, undefined]);
        errorSpy.mockRestore();
    });

    it('disables privacy mode when already enabled', () => {
        mockPrivacyEnabled = true;
        const { result } = renderHook(() => useAppActions(props));
        act(() => result.current.handleTogglePrivacy());
        expect(mockSetPrivacyEnabled).toHaveBeenCalledWith(false);
        expect(mockAddToast).toHaveBeenCalledWith('Privacy Mode Disabled (Hidden/Blurred items revealed)', 'info');
    });

    it('routes recovery launch to settings when AI configuration is missing', () => {
        const setInitialSettingsTab = vi.fn();
        const recoveryProps = { ...props, modalManager: { ...mockModalManager, setInitialSettingsTab } };
        const { result } = renderHook(() => useAppActions(recoveryProps));
        act(() => result.current.openMetadataRecovery('1'));
        expect(setInitialSettingsTab).toHaveBeenCalledWith('intelligence');
        expect(mockModalManager.openModal).toHaveBeenCalledWith('settings');
        expect(mockModalManager.openModal).not.toHaveBeenCalledWith('recovery');
    });

    it('routes recovery launch to settings without an initial-tab callback', () => {
        const { result } = renderHook(() => useAppActions(props));
        act(() => result.current.openMetadataRecovery('1'));
        expect(mockModalManager.openModal).toHaveBeenCalledWith('settings');
    });

    it('recovers the current Gallery viewer image before index or selection targets', async () => {
        mockSettings = { ...mockSettings, enableAI: true };
        mockGeminiApiKey = 'key';
        const recoveredImage = mockStoreImages[0] as AIImage;
        const recoverMetadata = vi.fn().mockResolvedValue(recoveredImage);
        const { result } = renderHook(() =>
            useAppActions({
                ...props,
                viewingImageId: '1',
                selectedImageIndex: 1,
                selectedIds: new Set(['2']),
                fileOps: { ...mockFileOps, recoverMetadata },
            })
        );

        act(() => result.current.openMetadataRecovery());
        await act(async () => result.current.executeMetadataRecovery('midjourney'));

        expect(mockModalManager.openModal).toHaveBeenCalledWith('recovery');
        expect(recoverMetadata).toHaveBeenCalledWith('1', 'midjourney');
        expect(mockModalManager.closeModal).toHaveBeenCalledWith('recovery');
    });

    it('resolves indexed Gallery recovery from the frozen viewer session', async () => {
        mockSettings = { ...mockSettings, enableAI: true };
        mockGeminiApiKey = 'key';
        const frozenViewerImages = [mockStoreImages[1], mockStoreImages[0]] as AIImage[];
        const recoverMetadata = vi.fn().mockResolvedValue(frozenViewerImages[0]);
        const { result } = renderHook(() =>
            useAppActions({
                ...props,
                selectedImageIndex: 0,
                viewerImages: frozenViewerImages,
                selectedIds: new Set(['1']),
                fileOps: { ...mockFileOps, recoverMetadata },
            })
        );

        act(() => result.current.openMetadataRecovery());
        await act(async () => result.current.executeMetadataRecovery('generic'));

        expect(recoverMetadata).toHaveBeenCalledWith('2', 'generic');
    });

    it('reports unavailable recovery and recovers targets by index then selection', async () => {
        mockSettings = { ...mockSettings, enableAI: true };
        mockGeminiApiKey = 'key';
        const unavailable = renderHook(() => useAppActions(props));
        act(() => unavailable.result.current.openMetadataRecovery('1'));
        await act(async () => unavailable.result.current.executeMetadataRecovery('sdxl'));
        expect(mockAddToast).toHaveBeenCalledWith('Prompt Recovery is unavailable in this runtime.', 'error');
        unavailable.unmount();

        const recoverMetadata = vi.fn().mockResolvedValue(true);
        const byIndex = renderHook(() =>
            useAppActions({
                ...props,
                selectedImageIndex: 1,
                selectedIds: new Set(),
                fileOps: { ...mockFileOps, recoverMetadata },
            })
        );
        act(() => byIndex.result.current.openMetadataRecovery());
        await act(async () => byIndex.result.current.executeMetadataRecovery('generic'));
        expect(recoverMetadata).toHaveBeenCalledWith('2', 'generic');
        expect(mockModalManager.closeModal).toHaveBeenCalledWith('recovery');
        byIndex.unmount();

        const bySelection = renderHook(() =>
            useAppActions({
                ...props,
                selectedIds: new Set(['1']),
                fileOps: { ...mockFileOps, recoverMetadata },
            })
        );
        act(() => bySelection.result.current.openMetadataRecovery());
        await act(async () => bySelection.result.current.executeMetadataRecovery('sdxl'));
        expect(recoverMetadata).toHaveBeenCalledWith('1', 'sdxl');
    });

    it('recovers an explicit Maintenance target', async () => {
        mockSettings = { ...mockSettings, enableAI: true };
        mockGeminiApiKey = 'key';
        const recoverMetadata = vi.fn().mockResolvedValue(true);
        const { result } = renderHook(() =>
            useAppActions({
                ...props,
                viewingImageId: 'gallery-image',
                fileOps: { ...mockFileOps, recoverMetadata },
            })
        );

        act(() => result.current.openMetadataRecovery('maintenance-image'));
        await act(async () => result.current.executeMetadataRecovery('generic'));

        expect(mockModalManager.openModal).toHaveBeenCalledWith('recovery');
        expect(recoverMetadata).toHaveBeenCalledWith('maintenance-image', 'generic');
        expect(mockModalManager.closeModal).toHaveBeenCalledWith('recovery');
    });

    it('keeps recovery retryable when the operation fails', async () => {
        mockSettings = { ...mockSettings, enableAI: true };
        mockGeminiApiKey = 'key';
        const recoverMetadata = vi.fn().mockResolvedValue(false);
        const { result } = renderHook(() =>
            useAppActions({
                ...props,
                fileOps: { ...mockFileOps, recoverMetadata },
            })
        );

        act(() => result.current.openMetadataRecovery('maintenance-image'));
        await act(async () => result.current.executeMetadataRecovery('generic'));

        expect(mockModalManager.closeModal).not.toHaveBeenCalledWith('recovery');
    });

    it('reports recovery launch without a target', () => {
        const { result } = renderHook(() => useAppActions({ ...props, selectedIds: new Set(), lastSelectedId: null }));
        act(() => result.current.openMetadataRecovery());
        expect(mockAddToast).toHaveBeenCalledWith('Select an image before starting Prompt Recovery.', 'error');
        expect(mockModalManager.openModal).not.toHaveBeenCalledWith('recovery');
    });

    it('routes favorite and pin shortcuts between viewer and bulk actions', async () => {
        const viewer = renderHook(() => useAppActions({ ...props, selectedImageIndex: 0 }));
        act(() => viewer.result.current.handleShortcutFavorite());
        await act(async () => viewer.result.current.handleShortcutPin());
        expect(mockToggleImageFavorite).toHaveBeenCalledWith('1', true);
        expect(mockToggleImagePin).toHaveBeenCalledWith('1', true);
        viewer.unmount();
        mockLiveImages = undefined;

        mockToggleImageFavorite.mockClear();
        const bulk = renderHook(() => useAppActions(props));
        act(() => bulk.result.current.handleShortcutFavorite());
        await act(async () => bulk.result.current.handleShortcutPin());
        expect(mockToggleImageFavorite).toHaveBeenCalledWith('1', true);
        expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('Pinned'), 'info');
    });

    it('reports backfill updates and no-op completions', async () => {
        mockBackfillParameterColumns.mockResolvedValueOnce(3).mockResolvedValueOnce(0);
        const { result } = renderHook(() => useAppActions(props));
        await act(async () => result.current.runBackfill());
        expect(mockAddToast).toHaveBeenCalledWith('Backfill complete: 3 images updated', 'success');
        await act(async () => result.current.runBackfill());
        expect(mockAddToast).toHaveBeenCalledWith('Backfill complete: No images needed updating', 'success');
    });

    // A failed write may revert only the field it changed: a change another action made meanwhile is
    // in the database, so the gallery and the caches must keep showing it (#492).
    describe('field-scoped rollback (#492)', () => {
        type CachedImages = { pages: { images: AIImage[] }[] };

        const pendingWrite = () => {
            let fail: (error: Error) => void = () => undefined;
            const promise = new Promise<void>((_, reject) => (fail = reject));
            return { promise, fail: () => fail(new Error('database is locked')) };
        };

        // A client of our own: the shared test wrapper builds a new one on every render.
        const renderWithCache = (overrides: { selectedIds?: Set<string> } = {}) => {
            const queryClient = new QueryClient();
            openGallery(queryClient);
            queryClient.setQueryData(mockImagesQueryKey, { pages: [{ images: mockStoreImages }], pageParams: [0] });
            const view = renderPlainHook(() => useAppActions({ ...props, ...overrides }), {
                wrapper: ({ children }: { children: React.ReactNode }) => (
                    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
                ),
            });
            // The mocked store does not re-render on setImages as Zustand does: publish the live
            // list and render again, so the next action starts from what is on screen.
            const publish = () => {
                mockStoreImages = mockLiveImages ?? mockStoreImages;
                view.rerender();
            };
            const live = (id: string) => (mockLiveImages ?? mockStoreImages).find((image) => image.id === id);
            const cached = (id: string) =>
                queryClient.getQueryData<CachedImages>(mockImagesQueryKey)?.pages[0].images.find((image) => image.id === id);
            return { result: view.result, publish, live, cached, queryClient };
        };

        beforeEach(() => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
        });

        // The gallery is refilled from the cached pages, so a pin sorted only in the list would jump back.
        it('sorts a pin in the cached pages too, and puts the order back when it fails', async () => {
            const pin = pendingWrite();
            mockToggleImagePin.mockReturnValueOnce(pin.promise);
            const { result, queryClient } = renderWithCache();
            const cachedIds = () =>
                queryClient.getQueryData<CachedImages>(mockImagesQueryKey)?.pages.flatMap((page) => page.images.map((image) => image.id));

            act(() => result.current.handlePinImage('1', true, { showToast: false }));
            expect(cachedIds()).toEqual(['2', '1']);
            await act(async () => pin.fail());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned state', 'error'));
            expect(cachedIds()).toEqual(['1', '2']);
        });

        // Another saved view may not have loaded the image yet, and its next page asks only for unpinned ones (#737).
        it('marks the other views that depend on pins as outdated once the pin is saved', async () => {
            let endPin!: () => void;
            mockToggleImagePin.mockReturnValueOnce(new Promise<void>((resolve) => (endPin = resolve)));
            const { result, queryClient } = renderWithCache();
            const otherCollection = ['images', { collectionId: 'col2' }, 'date_desc'];
            const otherSort = ['images', { collectionId: 'col1' }, 'name_asc'];
            const pinnedOnly = ['images', { collectionId: null, pinnedOnly: true }, 'date_desc'];
            const library = ['images', { collectionId: null, pinnedOnly: false }, 'date_desc'];
            const outdated = (key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated;
            [otherCollection, otherSort, pinnedOnly, library].forEach((key) =>
                queryClient.setQueryData(key, { pages: [{ images: [] }], pageParams: [undefined] })
            );

            act(() => result.current.handlePinImage('1', true, { showToast: false }));
            expect([otherCollection, otherSort, pinnedOnly].map(outdated)).toEqual([false, false, false]);
            await act(async () => endPin());

            await waitFor(() => expect([otherCollection, otherSort, pinnedOnly].map(outdated)).toEqual([true, true, true]));
            // The open view already shows the pin at its place, and the Library's order does not depend on pins.
            expect([mockImagesQueryKey, library].map(outdated)).toEqual([false, false]);
        });

        // A first load can have read its page before the pin was saved. `useImagesQuery` reloads a view that is
        // marked during its first load (#739).
        describe('when a view loads for the first time while a pin is saved', () => {
            const startFirstLoad = (queryClient: QueryClient, queryKey: readonly unknown[]) => {
                let end!: (data: CachedImages) => void;
                const queryFn = () => new Promise<CachedImages>((resolve) => (end = resolve));
                const loading = queryClient.fetchQuery({ queryKey, queryFn });
                return {
                    end: () => act(async () => (end({ pages: [{ images: [] }] }), void (await loading))),
                    isOutdated: () => queryClient.getQueryState(queryKey)?.isInvalidated,
                };
            };

            it('marks another collection as outdated', async () => {
                const { result, queryClient } = renderWithCache();
                const load = startFirstLoad(queryClient, ['images', { collectionId: 'col2' }, 'date_desc']);

                await act(async () => result.current.handlePinImage('1', true, { showToast: false }));

                await waitFor(() => expect(load.isOutdated()).toBe(true));
            });

            // After a sort change the previous list stays on screen until the new one is loaded.
            it('marks the open view as outdated when the pin was set on the previous sort', async () => {
                const { result, queryClient } = renderWithCache();
                queryClient.removeQueries({ queryKey: mockImagesQueryKey });
                const load = startFirstLoad(queryClient, mockImagesQueryKey);

                await act(async () => result.current.handlePinImage('1', true, { showToast: false }));

                await waitFor(() => expect(load.isOutdated()).toBe(true));
            });

            it('marks the open view as outdated when its load ends before the pin is saved', async () => {
                let endPin!: () => void;
                mockToggleImagePin.mockReturnValueOnce(new Promise<void>((resolve) => (endPin = resolve)));
                const { result, queryClient } = renderWithCache();
                queryClient.removeQueries({ queryKey: mockImagesQueryKey });
                const load = startFirstLoad(queryClient, mockImagesQueryKey);

                act(() => result.current.handlePinImage('1', true, { showToast: false }));
                await load.end();
                expect(load.isOutdated()).toBe(false);
                await act(async () => endPin());

                await waitFor(() => expect(load.isOutdated()).toBe(true));
            });

            it('marks a collection as outdated when only part of a selection could be pinned', async () => {
                const { result, queryClient } = renderWithCache({ selectedIds: new Set(['1', '2']) });
                const load = startFirstLoad(queryClient, ['images', { collectionId: 'col2' }, 'date_desc']);
                mockToggleImagePin.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('database is locked'));

                await act(async () => result.current.handleBulkPin());

                await waitFor(() => expect(load.isOutdated()).toBe(true));
            });
        });

        it('keeps a pin that landed while a favorite write was pending when the favorite fails', async () => {
            const favorite = pendingWrite();
            mockToggleImageFavorite.mockReturnValueOnce(favorite.promise);
            const { result, publish, live, cached } = renderWithCache();

            act(() => result.current.handleFavoriteImage('1'));
            publish();
            await act(async () => result.current.handlePinImage('1', true, { showToast: false }));
            await waitFor(() => expect(mockRefreshCollections).toHaveBeenCalled());
            publish();
            await act(async () => favorite.fail());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update favorite state', 'error'));

            expect(live('1')).toEqual(expect.objectContaining({ isFavorite: false, isPinned: true }));
            expect(cached('1')).toEqual(expect.objectContaining({ isFavorite: false, isPinned: true }));
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });

        it('keeps a favorite that landed while a pin write was pending when the pin fails', async () => {
            const pin = pendingWrite();
            mockToggleImagePin.mockReturnValueOnce(pin.promise);
            const { result, publish, live, cached } = renderWithCache();

            act(() => result.current.handlePinImage('1', true, { showToast: false }));
            publish();
            await act(async () => result.current.handleFavoriteImage('1'));
            await waitFor(() => expect(mockRefreshCollections).toHaveBeenCalled());
            publish();
            await act(async () => pin.fail());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned state', 'error'));

            expect(live('1')).toEqual(expect.objectContaining({ isFavorite: true, isPinned: false }));
            expect(cached('1')).toEqual(expect.objectContaining({ isFavorite: true, isPinned: false }));
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });

        it('keeps a pin on a directly opened asset when its earlier favorite write fails', async () => {
            const directImage = openDirectly('direct');
            const favorite = pendingWrite();
            mockToggleImageFavorite.mockReturnValueOnce(favorite.promise);
            const { result } = renderWithCache();

            act(() => result.current.handleFavoriteImage('direct'));
            await act(async () => result.current.handlePinImage('direct', true, { showToast: false }));
            await waitFor(() => expect(mockRefreshCollections).toHaveBeenCalled());
            await act(async () => favorite.fail());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update favorite state', 'error'));

            expect(directImage()).toEqual(expect.objectContaining({ isFavorite: false, isPinned: true }));
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });

        it('keeps a favorite that landed while a mask write was pending when the mask fails', async () => {
            const mask = pendingWrite();
            mockSetImageMasks.mockReturnValueOnce(mask.promise);
            const { result, publish, live, cached } = renderWithCache();

            let maskWrite: Promise<void> = Promise.resolve();
            act(() => {
                maskWrite = result.current.handleBulkMask('1', true);
            });
            publish();
            await act(async () => result.current.handleFavoriteImage('1'));
            await waitFor(() => expect(mockRefreshCollections).toHaveBeenCalled());
            publish();
            await act(async () => {
                mask.fail();
                await maskWrite;
            });

            expect(mockAddToast).toHaveBeenCalledWith('Failed to update content mask', 'error');
            expect(live('1')?.isFavorite).toBe(true);
            expect(live('1')?.userMasked).toBeUndefined();
            expect(cached('1')?.isFavorite).toBe(true);
            expect(cached('1')?.userMasked).toBeUndefined();
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });

        // Two writes to the same field: the screen must end on what the database holds once both settle.
        it('keeps a later favorite that landed when an earlier favorite of the same image fails', async () => {
            const first = pendingWrite();
            mockToggleImageFavorite.mockReturnValueOnce(first.promise);
            const { result, publish, live, cached } = renderWithCache();

            act(() => result.current.handleFavoriteImage('1')); // favorite: pending
            publish();
            await act(async () => result.current.handleFavoriteImage('1')); // unfavorite: lands
            publish();
            await act(async () => result.current.handleFavoriteImage('1')); // favorite again: lands
            await waitFor(() => expect(mockRefreshCollections).toHaveBeenCalledTimes(2));
            publish();
            await act(async () => first.fail());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update favorite state', 'error'));

            expect(live('1')?.isFavorite).toBe(true);
            expect(cached('1')?.isFavorite).toBe(true);
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });

        it('shows the original favorite state when a favorite and the unfavorite after it both fail', async () => {
            const favorite = pendingWrite();
            const unfavorite = pendingWrite();
            mockToggleImageFavorite.mockReturnValueOnce(favorite.promise).mockReturnValueOnce(unfavorite.promise);
            const { result, publish, live, cached } = renderWithCache();

            act(() => result.current.handleFavoriteImage('1'));
            publish();
            act(() => result.current.handleFavoriteImage('1'));
            publish();
            await act(async () => favorite.fail());
            publish();
            await act(async () => unfavorite.fail());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledTimes(2));

            expect(live('1')?.isFavorite).toBe(false);
            expect(cached('1')?.isFavorite).toBe(false);
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });

        // Bulk-pin 1 and 2, unpin 1 while the bulk write is pending, then the bulk write fails at 1.
        // Only 2 reverts, so the snapshot order from before the bulk pin no longer fits even though
        // the list kept its order: the list must stay as it is and reload to sort the pins again.
        it('reloads instead of restoring the snapshot order when a pin rollback reverts only some images', async () => {
            mockStoreImages = mockStoreImages.map((image) => ({ ...image, isPinned: false }));
            const bulk = pendingWrite();
            mockToggleImagePin.mockReturnValueOnce(bulk.promise);
            const { result, publish, live, queryClient } = renderWithCache({ selectedIds: new Set(['1', '2']) });

            act(() => result.current.handleBulkPin());
            publish();
            const optimisticOrder = (mockLiveImages ?? []).map((image) => image.id);
            await act(async () => result.current.handlePinImage('1', false, { showToast: false }));
            await waitFor(() => expect(mockRefreshCollections).toHaveBeenCalled());
            publish();
            expect((mockLiveImages ?? []).map((image) => image.id)).toEqual(optimisticOrder);
            const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
            await act(async () => bulk.fail());
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith('Failed to update pinned images', 'error'));

            expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['images'] });
            expect((mockLiveImages ?? []).map((image) => image.id)).toEqual(optimisticOrder);
            expect(optimisticOrder).not.toEqual(['1', '2']);
            expect(live('1')?.isPinned).toBe(false);
            expect(live('2')?.isPinned).toBe(false);
            expect(countPendingImageFieldWritesForTests()).toBe(0);
        });
    });

    // Each open view shows its own copy of an image, so a change that misses one looks as if it failed (#711).
    describe('in every open view', () => {
        type Actions = ReturnType<typeof useAppActions>;
        const saved = {
            ...mockStoreImages[0],
            detectedSourceKind: 'photograph',
            sourceKind: 'photograph',
            captureWallTimeMs: 456_789,
            displayTimestamp: 456_789,
        } as unknown as AIImage;
        let shown: Map<string, AIImage>;

        // Another field differs per view: a change must never copy one view's image over another's.
        const viewsWith = (galleryHasImage: boolean) =>
            galleryHasImage ? (['maintenance', 'gallery', 'viewer'] as const) : (['maintenance', 'viewer'] as const);
        const asShown = (galleryHasImage: boolean) => viewsWith(galleryHasImage).map((view) => ({ ...saved, groupId: view }));
        const openViews = (galleryHasImage: boolean) => {
            shown = new Map(asShown(galleryHasImage).map((image) => [image.groupId, image]));
            mockStoreImages = galleryHasImage ? [shown.get('gallery') as MockImage] : [];
            viewsWith(galleryHasImage).forEach((view) =>
                openView(view, {
                    find: (id) => (id === saved.id ? shown.get(view) : undefined),
                    update: (change) => shown.set(view, change(shown.get(view) as AIImage)),
                    remove: vi.fn(),
                })
            );
        };

        const changes: [string, (actions: Actions) => unknown, () => ReturnType<typeof vi.fn>, Partial<AIImage>][] = [
            ['favorite', (a) => a.handleFavoriteImage('1'), () => mockToggleImageFavorite, { isFavorite: true }],
            ['pin', (a) => a.handlePinImage('1', true), () => mockToggleImagePin, { isPinned: true }],
            ['mask', (a) => a.handleBulkMask('1', true), () => mockSetImageMasks, { userMasked: true }],
            [
                'image kind',
                (a) => a.handleSetImageSourceKind(['1'], 'other').catch(() => undefined),
                () => mockSetImageSourceKind,
                { sourceKind: 'other', sourceKindOverride: 'other', displayTimestamp: 100 },
            ],
        ];
        const selectionChanges: typeof changes = [
            ['bulk favorite', (a) => a.handleBulkFavorite(), () => mockToggleImageFavorite, { isFavorite: true }],
            ['bulk pin', (a) => a.handleBulkPin(), () => mockToggleImagePin, { isPinned: true }],
        ];
        const cases = [
            ...[...changes, ...selectionChanges].map(([name, ...rest]) => [`${name} (in the gallery)`, true, ...rest] as const),
            // Maintenance lists images the gallery has not loaded.
            ...changes.map(([name, ...rest]) => [`${name} (not in the gallery)`, false, ...rest] as const),
        ];

        it.each(cases)('shows a saved %s change', async (_name, galleryHasImage, change, getWrite, expected) => {
            openViews(galleryHasImage);
            const { result } = renderHook(() => useAppActions(props));
            await act(async () => {
                await change(result.current);
            });
            expect(getWrite()).toHaveBeenCalledOnce();
            for (const view of viewsWith(galleryHasImage)) expect(shown.get(view)).toMatchObject({ ...expected, groupId: view });
        });

        // A sync reloads the gallery but not the Maintenance lists, which then hold older flags.
        it('takes the favorite to toggle from the gallery, not from an older Maintenance copy', async () => {
            openViews(true);
            const synced = { ...(shown.get('gallery') as AIImage), isFavorite: true };
            shown.set('gallery', synced);
            mockStoreImages = [synced as MockImage];
            const { result } = renderHook(() => useAppActions(props));
            await act(async () => result.current.handleFavoriteImage('1'));
            expect(mockToggleImageFavorite).toHaveBeenCalledWith('1', false);
        });

        it.each(cases)('takes back a %s change that was not saved', async (_name, galleryHasImage, change, getWrite) => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            getWrite().mockRejectedValueOnce(new Error('database is locked'));
            openViews(galleryHasImage);
            const { result } = renderHook(() => useAppActions(props));
            await act(async () => {
                await change(result.current);
            });
            await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(expect.stringContaining('ailed'), 'error'));
            expect([...shown.values()]).toEqual(asShown(galleryHasImage));
            errorSpy.mockRestore();
        });
    });

    // #527: during a user owner switch the backend scope already belongs to the target owner. A write now
    // would land in the wrong owner's view, and an optimistic update would show a change that never happens.
    describe('while an InvokeAI owner switch is pending', () => {
        beforeEach(startOwnerSwitchForTest);
        afterEach(endOwnerSwitchForTest);

        type Actions = ReturnType<typeof useAppActions>;
        it.each([
            ['handleBulkFavorite', (a: Actions) => a.handleBulkFavorite()],
            ['handleFavoriteImage', (a: Actions) => a.handleFavoriteImage('1')],
            ['handleBulkPin', (a: Actions) => a.handleBulkPin()],
            ['handlePinImage', (a: Actions) => a.handlePinImage('1', true)],
            ['handleBulkMask', (a: Actions) => a.handleBulkMask('1', true)],
            ['handleSetImageSourceKind', (a: Actions) => a.handleSetImageSourceKind(['1'], 'photograph')],
            ['executeDelete', (a: Actions) => a.executeDelete()],
            ['requestDeleteForId', (a: Actions) => a.requestDeleteForId('1')],
            ['handleExportConfirm', (a: Actions) => a.handleExportConfirm('out.zip', 'D:/Exports')],
            ['openMetadataRecovery', (a: Actions) => a.openMetadataRecovery('1')],
            ['runBackfill', (a: Actions) => a.runBackfill()],
        ])('%s refuses with a notice and changes nothing', async (_name, run) => {
            const { result } = renderHook(() => useAppActions(props));

            await act(async () => {
                await run(result.current);
            });

            expect(mockAddToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
            expect(mockSetImages).not.toHaveBeenCalled();
            expect(mockToggleImageFavorite).not.toHaveBeenCalled();
            expect(mockToggleImagePin).not.toHaveBeenCalled();
            expect(mockSetImageMasks).not.toHaveBeenCalled();
            expect(mockSetImageSourceKind).not.toHaveBeenCalled();
            expect(mockFileOps.deleteImages).not.toHaveBeenCalled();
            expect(mockFileOps.exportImages).not.toHaveBeenCalled();
            expect(mockModalManager.openModal).not.toHaveBeenCalled();
            expect(mockBackfillParameterColumns).not.toHaveBeenCalled();
        });
    });
});
