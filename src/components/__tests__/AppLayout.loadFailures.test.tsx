import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIImage, AppSettings } from '../../types';
import { SearchProvider, useSearch } from '../../contexts/SearchContext';
import { useSearchStore } from '../../stores/searchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useInvokeOwnerScopeStore } from '../../stores/invokeOwnerScopeStore';
import { endOwnerSwitchForTest, startOwnerSwitchForTest } from '../../test/ownerSwitch';
import { createDefaultFilters } from '../../utils/filterState';
import { removeImagesFromQueryCaches, updateImagesQueryCaches } from '../../utils/imageQueryCache';
import { AppLayout } from '../AppLayout';

// The real search context, images query, grid and timeline over a made-up database read.
const mocks = vi.hoisted(() => ({
    searchImages: vi.fn(),
    countImages: vi.fn(),
    settings: { current: {} as unknown },
    collections: { current: {} as unknown },
    header: { current: {} as Record<string, unknown> },
}));

vi.mock('../../services/runtime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../services/runtime')>()),
    isBrowserMockMode: () => false,
}));
vi.mock('../../services/db/searchRepo', () => ({
    searchImages: mocks.searchImages,
    countImages: mocks.countImages,
    countGlobalImages: vi.fn().mockResolvedValue(5000),
}));
vi.mock('../../services/db/imageRepo', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../services/db/imageRepo')>()),
    checkHiddenContentAvailability: vi.fn().mockResolvedValue({ hasIntermediates: false, hasGrids: false, hasInvokeImageAssets: false }),
}));
vi.mock('../../services/repository', () => ({
    appRepository: { load: vi.fn().mockResolvedValue({ recentSearches: [] }), update: vi.fn().mockResolvedValue({}) },
}));
vi.mock('../../contexts/SettingsContext', () => ({ useSettings: () => mocks.settings.current }));
vi.mock('../../contexts/CollectionContext', () => ({ useCollections: () => mocks.collections.current }));
vi.mock('../../hooks/useLibraryStatsQuery', () => ({ useLibraryStatsQuery: () => ({ data: undefined }) }));
vi.mock('../../hooks/useLibraryScopeAvailability', () => ({ useLibraryScopeAvailability: () => ({ data: undefined }) }));
vi.mock('../../hooks/useLibraryScopeCounts', () => ({ useLibraryScopeCounts: () => ({ data: undefined }) }));
vi.mock('../../hooks/useProgressListeners', () => ({ useProgressListeners: () => undefined }));
vi.mock('../../features/collections/components/AppSidebar', () => ({ AppSidebar: () => null }));
vi.mock('../../features/filters/components/FilterPanel', () => ({ FilterPanel: () => null }));
vi.mock('../../features/library/components/SelectionBar', () => ({ SelectionBar: () => null }));
vi.mock('../../features/library/components/PinnedShelf', () => ({ PinnedShelf: () => null }));
vi.mock('../ui/ActivityDock', () => ({ ActivityDock: () => null }));
vi.mock('../ui/AppHeader', () => ({
    AppHeader: (props: Record<string, unknown>) => {
        mocks.header.current = props;
        return null;
    },
}));
vi.mock('../../features/library/components/GridItem', () => ({
    GridItem: ({ image }: { image: AIImage }) => <div data-testid="card">{image.id}</div>,
}));
vi.mock('../../features/library/components/ImageCard', () => ({
    ImageCard: ({ image }: { image: AIImage }) => <div data-testid="card">{image.id}</div>,
}));

const PAGE_SIZE = 1000;
const REFRESH_FAILED = 'This view could not refresh and may be out of date.';
const SEARCH_FAILED = 'Images could not load. The images shown are from before your last change.';
const MORE_FAILED = 'More images could not load.';

const settings = {
    maskingMode: 'blur',
    maskedKeywords: [],
    promptMaskingEnabled: false,
    thumbnailSize: 200,
    libraryShowGrids: false,
    libraryShowIntermediates: false,
    libraryShowInvokeImageAssets: false,
    librarySourceKind: 'all',
    libraryMediaType: 'all',
} as unknown as AppSettings;

const image = (id: string): AIImage =>
    ({ id, filename: `${id}.png`, timestamp: 1, width: 100, height: 100, isFavorite: false, isPinned: false, metadata: {} }) as AIImage;
const page = (prefix: string, length: number) => Array.from({ length }, (_, index) => image(`${prefix}${index}`));

/** Database reads that end when the test says so, in the order they were started. */
const holdReads = () => {
    const reads: { resolve: (images: AIImage[]) => void; reject: (error: Error) => void }[] = [];
    mocks.searchImages.mockImplementation(() => new Promise<AIImage[]>((resolve, reject) => reads.push({ resolve, reject })));
    const started = (count: number) => waitFor(() => expect(reads).toHaveLength(count));
    return {
        reads,
        started,
        end: async (index: number, images: AIImage[]) => {
            await waitFor(() => expect(reads.length).toBeGreaterThan(index));
            await act(async () => reads[index].resolve(images));
        },
        fail: async (index: number) => {
            await waitFor(() => expect(reads.length).toBeGreaterThan(index));
            await act(async () => reads[index].reject(new Error('database is locked')));
        },
    };
};

let search: ReturnType<typeof useSearch>;
const clearSelection = vi.fn();
const noop = () => undefined;

const Gallery = ({ viewMode }: { viewMode: 'grid' | 'timeline' | 'maintenance' }) => {
    search = useSearch();
    const scrollContainerRef = React.useRef<HTMLDivElement>(null);
    const props = {
        filters: search.filters,
        setFilters: search.setFilters,
        colOps: {},
        modals: {},
        viewMode,
        searchProps: { inputRef: { current: null } },
        layoutMode: 'grid',
        sortOption: search.sortOption,
        displayedCount: search.totalImages,
        scopeTotal: search.globalTotal,
        scopeName: 'Library',
        fileOps: {},
        workspaceRef: { current: null },
        scrollContainerRef,
        handlers: {},
        actions: {},
        availableTags: [],
        selectedIds: new Set<string>(),
        gridRef: { current: null },
        handleLayoutChange: noop,
        clearSelection,
        lastSelectedId: null,
    } as unknown as React.ComponentProps<typeof AppLayout>;
    return <AppLayout {...props} />;
};

describe('loading errors beside images already shown (#487)', () => {
    let queryClient: QueryClient;

    beforeEach(() => {
        clearSelection.mockClear();
        mocks.searchImages.mockReset();
        mocks.countImages.mockReset().mockResolvedValue(5000);
        mocks.settings.current = { settings, setSettings: noop, privacyEnabled: false, isLoaded: true };
        mocks.collections.current = {
            collections: [{ id: 'holiday', name: 'Holiday' }],
            smartCollections: [],
            refreshCollections: vi.fn().mockResolvedValue(undefined),
            isLoaded: true,
        };
        useSettingsStore.setState({ settings, privacyEnabled: false, privacyMaskIndexStatus: 'ready' });
        useInvokeOwnerScopeStore.getState().resetOwnerScopeState();
        useSearchStore.setState({ images: [], filters: createDefaultFilters(), sortOption: 'date_desc' });
        queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
        vi.spyOn(console, 'log').mockImplementation(noop);
        vi.spyOn(console, 'error').mockImplementation(noop);
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(private readonly callback: ResizeObserverCallback) {}
                observe(target: Element) {
                    this.callback([{ target, contentRect: { width: 1000 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
                }
                disconnect() {}
                unobserve() {}
            }
        );
    });

    afterEach(() => {
        cleanup();
        queryClient.clear();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    const openGallery = (viewMode: 'grid' | 'timeline' = 'grid') => {
        const tree = (mode: 'grid' | 'timeline' | 'maintenance') => (
            <QueryClientProvider client={queryClient}>
                <SearchProvider>
                    <Gallery viewMode={mode} />
                </SearchProvider>
            </QueryClientProvider>
        );
        const view = render(tree(viewMode));
        return { setViewMode: (mode: 'grid' | 'timeline' | 'maintenance') => view.rerender(tree(mode)) };
    };
    const openWithImages = async (length: number, viewMode?: 'grid' | 'timeline') => {
        const reads = holdReads();
        const view = openGallery(viewMode);
        await reads.end(0, page('first', length));
        await waitFor(() => expect(screen.queryAllByTestId('card').length).toBeGreaterThan(0));
        return { ...reads, ...view };
    };
    const refresh = () => act(async () => void queryClient.invalidateQueries({ queryKey: ['images'] }));
    const searchFor = (searchQuery: string) => act(async () => search.setFilters((previous) => ({ ...previous, searchQuery })));
    const messageOf = (text: string) => screen.findByText(text);
    const settle = (ms = 0) => act(() => new Promise<void>((resolve) => void setTimeout(resolve, ms)));
    const retry = () => screen.getByRole('button', { name: 'Retry' });
    const scrollAll = () =>
        document.querySelectorAll('.custom-scrollbar').forEach((container) => {
            fireEvent.scroll(container);
        });

    describe.each(['grid', 'timeline'] as const)('%s', (viewMode) => {
        it('says at the end of the images that loading more failed; only Retry loads again', async () => {
            const reads = await openWithImages(PAGE_SIZE, viewMode);
            // The second page loads by itself in the background.
            await reads.fail(1);

            const message = await messageOf(MORE_FAILED);
            // At the end of the images, inside what scrolls with them.
            expect(message.closest('.custom-scrollbar')).not.toBeNull();
            const lastCard = screen.getAllByTestId('card').at(-1)!;
            expect(lastCard.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(search.images).toHaveLength(PAGE_SIZE);

            // Scrolling, and the background load (every 500 ms on main), leave the failed load alone.
            await settle(250);
            scrollAll();
            await settle(600);
            scrollAll();
            await settle();
            expect(reads.reads).toHaveLength(2);

            fireEvent.click(retry());
            const working = await screen.findByRole('button', { name: 'Retrying…' });
            fireEvent.click(working);
            await settle();
            expect(reads.reads).toHaveLength(3);
            expect(screen.getByText(MORE_FAILED)).toBeTruthy();

            await reads.end(2, page('second', 10));
            await waitFor(() => expect(screen.queryByText(MORE_FAILED)).toBeNull());
            expect(search.images).toHaveLength(PAGE_SIZE + 10);
        });

        it('says above the images that a refresh of the same view failed, until Retry works', async () => {
            const reads = await openWithImages(3, viewMode);
            await refresh();
            await reads.fail(1);

            const message = await messageOf(REFRESH_FAILED);
            expect(message.closest('.custom-scrollbar')).toBeNull();
            expect(search.images).toHaveLength(3);

            fireEvent.click(retry());
            fireEvent.click(await screen.findByRole('button', { name: 'Retrying…' }));
            await reads.started(3);
            expect(screen.getByText(REFRESH_FAILED)).toBe(message);
            await reads.fail(2);

            // The same element with the same text through a second failure: nothing stacks, flashes or is read out again.
            await waitFor(() => expect(retry()).toBeTruthy());
            expect(screen.getAllByText(REFRESH_FAILED)).toEqual([message]);

            fireEvent.click(retry());
            await reads.end(3, page('new', 4));
            await waitFor(() => expect(screen.queryByText(REFRESH_FAILED)).toBeNull());
            expect(search.images).toHaveLength(4);
        });

        it('says that the images are from before the change when a new search fails, until Retry works', async () => {
            const reads = await openWithImages(3, viewMode);
            mocks.countImages.mockResolvedValue(1);
            await searchFor('castle');
            await reads.fail(1);

            const message = await messageOf(SEARCH_FAILED);
            // Select all takes `images`, so it must be what is on screen.
            expect(search.images.map(({ id }) => id)).toEqual(['first0', 'first1', 'first2']);
            // The new search's count would describe images that are not on screen.
            expect(mocks.header.current).toMatchObject({ displayedCount: null, isCountUnavailable: true });

            fireEvent.click(retry());
            await reads.started(3);
            await screen.findByRole('button', { name: 'Retrying…' });
            expect(screen.getByText(SEARCH_FAILED)).toBe(message);
            expect(screen.getAllByTestId('card')).toHaveLength(3);

            await reads.end(2, page('castle', 1));
            await waitFor(() => expect(screen.queryByText(SEARCH_FAILED)).toBeNull());
            expect(search.images.map(({ id }) => id)).toEqual(['castle0']);
            await waitFor(() => expect(mocks.header.current.displayedCount).toBe(1));
        });
    });

    it('draws only the images near the window while an error shows', async () => {
        const reads = await openWithImages(PAGE_SIZE);
        await reads.fail(1);
        await messageOf(MORE_FAILED);
        await refresh();
        await reads.fail(2);
        await messageOf(REFRESH_FAILED);

        expect(search.images).toHaveLength(PAGE_SIZE);
        expect(screen.getAllByTestId('card').length).toBeLessThan(100);
        // Both loads failed, each says so in its own place.
        expect(screen.getByText(MORE_FAILED)).toBeTruthy();

        // A refresh that works answers both, and scrolling loads more again.
        fireEvent.click(within(screen.getByText(REFRESH_FAILED).parentElement!).getByRole('button'));
        await reads.end(3, page('first', PAGE_SIZE));
        await waitFor(() => expect(screen.queryByText(REFRESH_FAILED)).toBeNull());
        expect(screen.queryByText(MORE_FAILED)).toBeNull();
        await settle(250);
        scrollAll();
        await reads.started(5);
    });

    // Favorites, pins, edits, removals and new thumbnails change the loaded pages in the cache. That clears the
    // query's own error, but nothing was loaded.
    describe('a change to the loaded images after a failure', () => {
        const setFavorite = (isFavorite: boolean) =>
            act(async () =>
                updateImagesQueryCaches(queryClient, (current) => (current.id === 'first0' ? { ...current, isFavorite } : current))
            );
        const remove = (ids: string[]) => act(async () => removeImagesFromQueryCaches(queryClient, ids));
        const failMore = async () => {
            const reads = await openWithImages(PAGE_SIZE);
            await reads.fail(1);
            await messageOf(MORE_FAILED);
            return reads;
        };
        const expectNoLoad = async (reads: Awaited<ReturnType<typeof failMore>>, count: number) => {
            await settle(250);
            scrollAll();
            await settle(600);
            expect(reads.reads).toHaveLength(count);
        };

        it('keeps the line and loads no more images until Retry, also when the change is rolled back', async () => {
            const reads = await failMore();
            await setFavorite(true);
            await waitFor(() => expect(search.images[0].isFavorite).toBe(true));
            await setFavorite(false);
            await waitFor(() => expect(search.images[0].isFavorite).toBe(false));

            await expectNoLoad(reads, 2);
            expect(screen.getByText(MORE_FAILED)).toBeTruthy();

            fireEvent.click(retry());
            await reads.end(2, page('second', 10));
            await waitFor(() => expect(screen.queryByText(MORE_FAILED)).toBeNull());
        });

        it('keeps the bar, so an outdated view does not look current', async () => {
            const reads = await openWithImages(3);
            await refresh();
            await reads.fail(1);
            await messageOf(REFRESH_FAILED);

            await setFavorite(true);
            await waitFor(() => expect(search.images[0].isFavorite).toBe(true));
            await settle();
            expect(screen.getByText(REFRESH_FAILED)).toBeTruthy();

            // A change during a retry that is then cancelled is no load either.
            fireEvent.click(retry());
            await reads.started(3);
            await setFavorite(false);
            await act(() => queryClient.cancelQueries({ queryKey: ['images'] }));
            await settle();
            expect(screen.getByText(REFRESH_FAILED)).toBeTruthy();

            fireEvent.click(retry());
            await reads.end(3, page('new', 4));
            await waitFor(() => expect(screen.queryByText(REFRESH_FAILED)).toBeNull());
        });

        it('keeps the message when images are removed, with Retry in reach when none are left', async () => {
            const reads = await failMore();
            await remove(['first0']);
            await waitFor(() => expect(search.images).toHaveLength(PAGE_SIZE - 1));
            await expectNoLoad(reads, 2);
            expect(screen.getByText(MORE_FAILED)).toBeTruthy();

            // The library holds more images than were loaded, so an empty list here is not an empty result.
            await remove(search.images.map(({ id }) => id));
            await waitFor(() => expect(search.images).toHaveLength(0));
            expect(screen.getByText(MORE_FAILED)).toBeTruthy();
            expect(screen.queryByRole('heading', { name: 'No Matches Found' })).toBeNull();

            fireEvent.click(retry());
            await reads.end(2, page('second', 10));
            await waitFor(() => expect(search.images).toHaveLength(10));
            expect(screen.queryByText(MORE_FAILED)).toBeNull();
        });
    });

    it('lets the running retry of the app finish before it reports an error', async () => {
        queryClient.setDefaultOptions({ queries: { retry: 1, retryDelay: 1 } });
        const reads = await openWithImages(3);
        await refresh();
        await reads.fail(1);
        await reads.started(3);
        expect(screen.queryByText(REFRESH_FAILED)).toBeNull();
        await reads.fail(2);
        expect(await messageOf(REFRESH_FAILED)).toBeTruthy();
    });

    it('keeps the message while a later search loads, and drops it when that search works', async () => {
        const reads = await openWithImages(3);
        await searchFor('castle');
        await reads.fail(1);
        const message = await messageOf(SEARCH_FAILED);

        await searchFor('castles');
        await reads.started(3);
        await settle();
        // The images on screen are still from before the change.
        expect(screen.getByText(SEARCH_FAILED)).toBe(message);
        await reads.end(2, page('castles', 2));
        await waitFor(() => expect(screen.queryByText(SEARCH_FAILED)).toBeNull());
    });

    it('drops the message when the change is undone', async () => {
        const reads = await openWithImages(3);
        await searchFor('castle');
        await reads.fail(1);
        await messageOf(SEARCH_FAILED);

        await searchFor('');
        await waitFor(() => expect(screen.queryByText(SEARCH_FAILED)).toBeNull());
        expect(reads.reads).toHaveLength(2);
    });

    it('shows nothing for a load left for a newer search or another view', async () => {
        const reads = await openWithImages(3);
        await searchFor('castle');
        await reads.started(2);
        await searchFor('castles');
        await reads.fail(1);
        await reads.end(2, page('castles', 2));
        await settle();

        await refresh();
        await reads.started(4);
        await act(async () => search.setFilters((previous) => ({ ...previous, searchQuery: '', collectionId: 'holiday' })));
        await reads.fail(3);
        await reads.end(4, page('holiday', 2));
        await waitFor(() => expect(search.images.map(({ id }) => id)).toEqual(['holiday0', 'holiday1']));

        expect(screen.queryByText(/could not/)).toBeNull();
    });

    it('shows nothing for a load cancelled by an owner switch, or during the switch', async () => {
        const reads = await openWithImages(3);
        await refresh();
        await reads.started(2);
        await act(() => queryClient.cancelQueries({ queryKey: ['images'] }));
        await reads.fail(1);
        await settle();
        expect(screen.queryByText(/could not/)).toBeNull();

        await refresh();
        await reads.fail(2);
        await messageOf(REFRESH_FAILED);
        // Loading waits for the switch, so Retry could not work.
        act(() => startOwnerSwitchForTest());
        expect(screen.queryByText(REFRESH_FAILED)).toBeNull();
        act(() => endOwnerSwitchForTest());
    });

    it('leaves the error of another view behind when a collection opens', async () => {
        const reads = await openWithImages(3);
        await refresh();
        await reads.fail(1);
        await messageOf(REFRESH_FAILED);

        await act(async () => search.setFilters((previous) => ({ ...previous, collectionId: 'holiday' })));
        expect(screen.queryByText(REFRESH_FAILED)).toBeNull();
        await reads.fail(2);
        // Nothing of this view is on screen, so the error takes the whole grid area (#483).
        expect(await screen.findByRole('heading', { name: 'Images could not load' })).toBeTruthy();
        expect(screen.queryByText(SEARCH_FAILED)).toBeNull();
    });

    it('keeps the selection when Retry is pressed in the timeline', async () => {
        const reads = await openWithImages(PAGE_SIZE, 'timeline');
        await reads.fail(1);
        await messageOf(MORE_FAILED);

        fireEvent.mouseDown(retry());
        fireEvent.mouseUp(window);
        expect(clearSelection).not.toHaveBeenCalled();
    });
});
