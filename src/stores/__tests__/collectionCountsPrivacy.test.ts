import { act, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCollectionStore } from '../collectionStore';
import { useSettingsStore } from '../settingsStore';
import type { Collection } from '../../types';
import { createDefaultFilters } from '../../utils/filterState';

const repo = vi.hoisted(() => ({
    getAllCollectionsWithStats: vi.fn(),
    getOrdinaryCollectionCounts: vi.fn(),
    getSmartCollectionSummaries: vi.fn(),
    cacheSmartCollectionCount: vi.fn(),
    getCollectionThumbnailSummaries: vi.fn(),
}));

vi.mock('../libraryStore', () => ({ useLibraryStore: { getState: () => ({ isImporting: false }) } }));
vi.mock('../../services/db/collectionRepo', () => ({
    ...repo,
    ensureCollectionSchema: vi.fn().mockResolvedValue(undefined),
    migrateLegacyCollections: vi.fn(),
    getScopedCollectionRows: vi.fn().mockResolvedValue([]),
    getCollectionImageIdsStrict: vi.fn(),
    deleteCollectionFromDb: vi.fn(),
}));
vi.mock('../../services/repository', () => ({
    appRepository: { load: vi.fn().mockResolvedValue({}), save: vi.fn(), update: vi.fn() },
}));

const HIDE = { privacyEnabled: true, maskingMode: 'hide' } as const;
const BLUR = { privacyEnabled: true, maskingMode: 'blur' } as const;

const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((yes) => {
        resolve = yes;
    });
    return { promise, resolve };
};

const smart = (count?: number): Collection => ({
    id: 'smart',
    name: 'Smart',
    createdAt: 1,
    updatedAt: 1,
    source: 'ambit',
    imageIds: [],
    count,
    filters: createDefaultFilters({ dateRange: 'week' }),
});
const ordinary = (count?: number): Collection => ({
    id: 'ordinary',
    name: 'Ordinary',
    createdAt: 1,
    source: 'ambit',
    imageIds: [],
    count,
    countState: count === undefined ? 'pending' : 'ready',
});

// The owner changes privacy in loaded settings.
const setPrivacy = (privacy: { privacyEnabled: boolean; maskingMode: 'blur' | 'hide' }) =>
    act(() => {
        useSettingsStore.setState((state) => ({
            isLoaded: true,
            privacyEnabled: privacy.privacyEnabled,
            settings: { ...state.settings, maskingMode: privacy.maskingMode },
        }));
    });

/**
 * Issue #573: in privacy hide mode the sidebar and the active collection's total must never show a count that
 * includes privacy-hidden images. The smart count cache holds the unfiltered count, so hide mode neither reads it
 * nor writes to it.
 */
describe('collection counts follow the privacy scope', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setPrivacy(BLUR);
        useCollectionStore.setState(useCollectionStore.getInitialState(), true);
        repo.getAllCollectionsWithStats.mockResolvedValue([]);
        repo.getOrdinaryCollectionCounts.mockResolvedValue(new Map());
        repo.getSmartCollectionSummaries.mockResolvedValue({ smart: { count: 3, thumbnailSourceKind: 'dynamic' } });
        repo.cacheSmartCollectionCount.mockResolvedValue(undefined);
        repo.getCollectionThumbnailSummaries.mockResolvedValue({});
    });

    it('counts smart collections with the hide-mode predicate and never caches that count', async () => {
        setPrivacy(HIDE);
        useCollectionStore.setState({ collections: [smart()], isLoaded: true });

        await useCollectionStore.getState().refreshSmartCounts();

        expect(repo.getSmartCollectionSummaries).toHaveBeenCalledWith(
            [expect.objectContaining({ id: 'smart' })],
            expect.objectContaining({ privacy: HIDE })
        );
        expect(useCollectionStore.getState().collections[0].count).toBe(3);
        expect(repo.cacheSmartCollectionCount).not.toHaveBeenCalled();
    });

    it('still caches the unfiltered smart count in blur mode', async () => {
        useCollectionStore.setState({ collections: [smart()], isLoaded: true });

        await useCollectionStore.getState().refreshSmartCounts();

        expect(repo.getSmartCollectionSummaries).toHaveBeenCalledWith(
            [expect.objectContaining({ id: 'smart' })],
            expect.objectContaining({ privacy: BLUR })
        );
        expect(repo.cacheSmartCollectionCount).toHaveBeenCalledWith('smart', 3, 1);
    });

    it('reads collection rows and ordinary counts under the current privacy scope', async () => {
        setPrivacy(HIDE);
        useCollectionStore.setState({ hasOpenedGallery: true, ordinaryCountsReady: true });
        repo.getAllCollectionsWithStats.mockImplementation(async (options: { readCounts?: () => Promise<unknown> }) => {
            await options.readCounts?.();
            return [];
        });

        await useCollectionStore.getState().refreshCollections(false, { scheduleSmartRefresh: false });

        expect(repo.getAllCollectionsWithStats).toHaveBeenCalledWith(expect.objectContaining({ privacy: HIDE }));
        expect(repo.getOrdinaryCollectionCounts).toHaveBeenCalledWith(HIDE);
    });

    it('drops every count on screen the moment hide mode turns on, then reads them again under hide mode', async () => {
        useCollectionStore.setState({ collections: [smart(5), ordinary(16)], isLoaded: true });

        setPrivacy(HIDE);

        // No frame may show the counts read under blur mode.
        const [smartRow, ordinaryRow] = useCollectionStore.getState().collections;
        expect(smartRow.count).toBeUndefined();
        expect(ordinaryRow).toMatchObject({ count: undefined, countState: 'pending' });
        await waitFor(() => expect(repo.getAllCollectionsWithStats).toHaveBeenCalledWith(expect.objectContaining({ privacy: HIDE })));
    });

    it('drops counts when privacy turns on while the mode is already hide', async () => {
        setPrivacy({ privacyEnabled: false, maskingMode: 'hide' });
        useCollectionStore.setState({ collections: [smart(5), ordinary(16)], isLoaded: true });

        setPrivacy(HIDE);

        expect(useCollectionStore.getState().collections.map((row) => row.count)).toEqual([undefined, undefined]);
    });

    it('does not publish a smart count read under blur mode once hide mode has turned on', async () => {
        const blurRead = deferred<Record<string, { count: number; thumbnailSourceKind: 'dynamic' }>>();
        repo.getSmartCollectionSummaries.mockReturnValueOnce(blurRead.promise);
        repo.getAllCollectionsWithStats.mockResolvedValue([smart()]);
        useCollectionStore.setState({ collections: [smart()], isLoaded: true });

        const running = useCollectionStore.getState().refreshSmartCounts();
        await waitFor(() => expect(repo.getSmartCollectionSummaries).toHaveBeenCalledTimes(1));
        setPrivacy(HIDE);
        blurRead.resolve({ smart: { count: 5, thumbnailSourceKind: 'dynamic' } });
        await running;

        expect(useCollectionStore.getState().collections[0].count).toBeUndefined();
    });

    it('drops hide-mode counts and stops a running smart read when the privacy mask changes', async () => {
        setPrivacy(HIDE);
        const oldMaskRead = deferred<Record<string, { count: number; thumbnailSourceKind: 'dynamic' }>>();
        repo.getSmartCollectionSummaries.mockReturnValueOnce(oldMaskRead.promise);
        useCollectionStore.setState({ collections: [smart(3), ordinary(2)], isLoaded: true });

        const running = useCollectionStore.getState().refreshSmartCounts({ collectionIds: ['smart'] });
        await waitFor(() => expect(repo.getSmartCollectionSummaries).toHaveBeenCalledTimes(1));
        // A masked keyword was added: images counted a moment ago may now be hidden.
        useCollectionStore.getState().invalidatePrivacyScopedCounts();
        expect(useCollectionStore.getState().collections.map((row) => row.count)).toEqual([undefined, undefined]);
        oldMaskRead.resolve({ smart: { count: 3, thumbnailSourceKind: 'dynamic' } });
        await running;

        expect(useCollectionStore.getState().collections[0].count).toBeUndefined();
    });

    it('keeps blur-mode counts when the privacy mask changes, since blur counts every image', () => {
        useCollectionStore.setState({ collections: [smart(5), ordinary(16)], isLoaded: true });

        useCollectionStore.getState().invalidatePrivacyScopedCounts();

        expect(useCollectionStore.getState().collections.map((row) => row.count)).toEqual([5, 16]);
    });
});
