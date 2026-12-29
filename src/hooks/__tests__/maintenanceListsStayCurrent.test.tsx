import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppHandlers } from '../useAppHandlers';
import { useMaintenanceData, type MaintenanceTab } from '../useMaintenanceData';
import { useMaintenanceOps } from '../useMaintenanceOps';
import { DEFAULT_APP_SETTINGS } from '../../constants/defaultSettings';
import { useLibraryStore } from '../../stores/libraryStore';

// The real actions and the real lists over a small library, because the bug was between the two: each list
// loads on its own, so a change made in one tab must reach the lists that were already loaded.
const library = vi.hoisted(() => ({
    missing: [] as string[],
    removed: [] as string[],
    untagged: [] as string[],
    intermediate: [] as string[],
    /** Holds the next write back until the test lets it go on. */
    writeGate: null as Promise<void> | null,
    failWrites: false,
}));

const lifecycleResult = (ids: string[]) => ({
    affectedIds: ids,
    notFoundIds: [],
    membershipWarningIds: [],
    touchedResources: { checkpoints: [], loras: [], embeddings: [], hypernetworks: [], tools: [] },
});

type ListName = 'missing' | 'removed' | 'untagged' | 'intermediate';
const move = async (ids: string[], from: ListName, to: ListName) => {
    await library.writeGate;
    if (library.failWrites || ids.includes('locked')) throw new Error('database is locked');
    library[from] = library[from].filter((id) => !ids.includes(id));
    library[to] = [...library[to], ...ids];
};

vi.mock('../../services/db/imageRepo', () => ({
    removeImagesFromLibrary: async (ids: string[]) => {
        await move(ids, 'missing', 'removed');
        return lifecycleResult(ids);
    },
    restoreRemovedImages: async (ids: string[]) => {
        await move(ids, 'removed', 'missing');
        return lifecycleResult(ids);
    },
    // The images have no prompt, so one that is no longer an intermediate belongs in Untagged.
    toggleImageIntermediate: (id: string, isIntermediate: boolean) =>
        isIntermediate ? move([id], 'untagged', 'intermediate') : move([id], 'intermediate', 'untagged'),
    refreshFacetCacheForResourcesStrict: vi.fn().mockResolvedValue(0),
    rebuildFacetCache: vi.fn().mockResolvedValue(0),
    rebuildFacetCacheIncremental: vi.fn().mockResolvedValue(0),
}));

vi.mock('../../services/db/exactDuplicateRepo', () => ({
    resolveExactDuplicateGroups: async ([{ removeIds }]: { removeIds: string[] }[]) => {
        await move(removeIds, 'missing', 'removed');
        return { removedIds: removeIds, keepers: [] };
    },
}));

vi.mock('../../services/db/maintenanceRepo', () => ({
    getMissingImages: async () => library.missing.map((id) => ({ id })),
    getDeletedImages: async () => library.removed.map((id) => ({ id })),
    getUntaggedImages: async () => library.untagged.map((id) => ({ id })),
}));

vi.mock('../../services/db/invokeReferenceRepo', () => ({
    invalidateInvokeReferenceQueries: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../useToast', () => ({ useToast: () => ({ addToast: vi.fn() }) }));

vi.mock('../useLibraryContext', () => ({
    useLibraryContext: () => ({ activeSqlWhere: '', activeSqlParams: [] }),
}));

vi.mock('../../stores/collectionStore', () => ({
    useCollectionStore: (selector: (state: object) => unknown) =>
        selector({ refreshCollections: vi.fn().mockResolvedValue(undefined), refreshSmartCounts: vi.fn() }),
}));

const openMaintenance = async (firstTab: MaintenanceTab) => {
    const client = new QueryClient();
    const view = renderHook(
        ({ tab }) => ({
            lists: useMaintenanceData(tab, 'global'),
            actions: useAppHandlers({
                refreshMaintenanceCounts: vi.fn().mockResolvedValue(undefined),
                refreshHiddenAvailability: vi.fn().mockResolvedValue(undefined),
            }),
            ops: useMaintenanceOps({ refreshCollections: vi.fn().mockResolvedValue(undefined), settings: DEFAULT_APP_SETTINGS }),
        }),
        {
            initialProps: { tab: firstTab },
            wrapper: ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
        }
    );
    await act(async () => {});
    return {
        openTab: (tab: MaintenanceTab) => act(async () => view.rerender({ tab })),
        actions: () => view.result.current.actions,
        ops: () => view.result.current.ops,
        /** Untagged loads only when the user starts its scan. */
        scanUntagged: () => act(() => view.result.current.lists.refreshData('untagged')),
        shownUntagged: () => view.result.current.lists.localUntaggedImages.map((image) => image.id),
        shownRemoved: () => view.result.current.lists.localDeletedImages.map((image) => image.id),
        shownMissing: () => view.result.current.lists.localMissingImages.map((image) => image.id),
    };
};

describe('Maintenance lists after an action in another tab', () => {
    beforeEach(() => {
        library.missing = ['a', 'b'];
        library.removed = [];
        library.untagged = [];
        library.intermediate = [];
        library.writeGate = null;
        library.failWrites = false;
        useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    });

    type Maintenance = Awaited<ReturnType<typeof openMaintenance>>;
    it.each<[string, (maintenance: Maintenance) => Promise<unknown>]>([
        ['an image is removed', (m) => m.actions().handleRemoveFromLibrary(['a'])],
        ['an image is removed from the main viewer', (m) => m.ops().deleteImages(['a'])],
        ['a duplicate is resolved', (m) => m.actions().handleResolveDuplicate([{ keepId: 'b', removeIds: ['a'] }])],
    ])('shows it in Removed, although Removed was opened before, when %s', async (_case, remove) => {
        const maintenance = await openMaintenance('trash');
        expect(maintenance.shownRemoved()).toEqual([]);
        await maintenance.openTab('missing');

        await act(async () => void (await remove(maintenance)));
        await maintenance.openTab('trash');

        // The question before a removal promises that the image can be restored from here.
        expect(maintenance.shownRemoved()).toEqual(['a']);
    });

    it('shows a restored image in Missing again, although Missing was opened before', async () => {
        library.missing = ['b'];
        library.removed = ['a'];
        const maintenance = await openMaintenance('missing');
        await maintenance.openTab('trash');

        await act(() => maintenance.actions().handleRestoreImages(['a']));
        await maintenance.openTab('missing');

        expect(maintenance.shownMissing()).toEqual(['b', 'a']);
    });

    it('shows a removal that ends after the user already went to Removed', async () => {
        const maintenance = await openMaintenance('trash');
        await maintenance.openTab('missing');
        let finishWrite!: () => void;
        library.writeGate = new Promise((resolve) => (finishWrite = resolve));
        let removal!: Promise<void>;
        await act(async () => {
            removal = maintenance.actions().handleRemoveFromLibrary(['a']);
        });
        await maintenance.openTab('trash');
        expect(maintenance.shownRemoved()).toEqual([]);

        await act(async () => {
            finishWrite();
            await removal;
        });

        expect(maintenance.shownRemoved()).toEqual(['a']);
    });

    it.each([
        ['every image', ['a']],
        ['the images that were saved before one failed', ['a', 'locked']],
    ])('shows %s from Move to Gallery in Untagged, although it was scanned before', async (_case, ids) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        library.intermediate = ['a', 'locked'];
        const maintenance = await openMaintenance('untagged');
        await maintenance.scanUntagged();
        expect(maintenance.shownUntagged()).toEqual([]);
        await maintenance.openTab('intermediates');

        await act(async () => void (await maintenance.actions().handleSetIntermediate(ids, false)));
        await maintenance.openTab('untagged');

        expect(maintenance.shownUntagged()).toEqual(['a']);
    });

    it('does not report a change when nothing was saved', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        library.removed = ['c'];
        library.intermediate = ['d'];
        library.failWrites = true;
        const maintenance = await openMaintenance('missing');
        const before = useLibraryStore.getState().libraryContentVersion;

        await act(async () => {
            await expect(maintenance.actions().handleRemoveFromLibrary(['a'])).rejects.toThrow();
            await expect(maintenance.actions().handleRestoreImages(['c'])).rejects.toThrow();
            await expect(maintenance.actions().handleResolveDuplicate([{ keepId: 'b', removeIds: ['a'] }])).rejects.toThrow();
            expect(await maintenance.ops().deleteImages(['a'])).toBe(false);
            expect(await maintenance.actions().handleSetIntermediate(['d'], false)).toBe(false);
        });

        expect(useLibraryStore.getState().libraryContentVersion).toBe(before);
    });
});
