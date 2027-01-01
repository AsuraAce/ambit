import * as React from 'react';
import { act, fireEvent, render, screen } from '../../../test/testUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppHeader } from '../AppHeader';
import { createInitialLiveWatchSessionState, useLibraryStore } from '../../../stores/libraryStore';
import { ToastContext } from '../../../contexts/ToastContext';

const mocks = vi.hoisted(() => ({
    browserMode: false,
    setSettings: vi.fn(),
    searchBarProps: null as Record<string, unknown> | null,
}));

vi.mock('../../../hooks/useLibraryContext', () => ({
    useLibraryContext: () => ({
        settings: { thumbnailSize: 200 },
        setSettings: mocks.setSettings,
        recentSearches: [],
        setRecentSearches: vi.fn(),
    }),
}));

vi.mock('../../../features/filters/components/SearchBar', () => ({
    SearchBar: (props: Record<string, unknown>) => {
        mocks.searchBarProps = props;
        return <div data-testid="search-bar" data-submit-navigates-to-grid={String(props.submitNavigatesToGrid)} />;
    },
}));

vi.mock('../../../features/library/components/ViewControls', () => ({
    SortOptionList: ({ onSelect }: { onSelect: (option: 'date_desc') => void }) => (
        <button onClick={() => onSelect('date_desc')}>Newest</button>
    ),
    ViewControls: ({
        setThumbnailSize,
        setLayoutMode,
        setSortOption,
        onSlideshow,
        showLayoutSwitcher,
        showSlideshowButton,
        showSortButton,
        isCountUnavailable,
    }: {
        setThumbnailSize: (size: number) => void;
        setLayoutMode: (mode: 'masonry') => void;
        setSortOption: (option: 'date_desc') => void;
        onSlideshow: () => void;
        showLayoutSwitcher: boolean;
        showSlideshowButton: boolean;
        showSortButton?: boolean;
        isCountUnavailable?: boolean;
    }) => (
        <div
            data-testid="view-controls"
            data-layout={String(showLayoutSwitcher)}
            data-slideshow={String(showSlideshowButton)}
            data-sort-visible={String(showSortButton)}
            data-count-unavailable={String(isCountUnavailable)}
        >
            <button onClick={() => setThumbnailSize(320)}>Resize Thumbnails</button>
            <button onClick={() => setLayoutMode('masonry')}>Set Layout</button>
            <button onClick={() => setSortOption('date_desc')}>Set Sort</button>
            {showSlideshowButton && <button onClick={onSlideshow}>Start Slideshow</button>}
        </div>
    ),
}));

vi.mock('../../../features/filters/components/ActiveFilters', () => ({
    ActiveFilters: () => <div data-testid="active-filters" />,
}));

vi.mock('../../../services/runtime', () => ({
    isBrowserMockMode: () => mocks.browserMode,
}));

const resetLibraryStore = () => {
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useLibraryStore.setState({
        liveWatchSession: createInitialLiveWatchSessionState(),
        syncStatus: 'idle',
        syncProgress: { current: 0, total: 0, message: '' },
        isImporting: false,
        importProgress: null,
        isResolvingModels: false,
        modelResolutionProgress: null,
        isScanningDiscovery: false,
        discoveryScanProgress: null,
        isBackgroundHealingActive: false,
        backgroundHealingProgress: null,
    });
};

const defaultProps = {
    viewMode: 'grid' as const,
    filters: {
        searchQuery: '',
        models: [],
        tools: [],
        loras: [],
        embeddings: [],
        hypernetworks: [],
        samplers: [],
        generationTypes: [],
        controlNets: [],
        ipAdapters: [],
        dateRange: 'all' as const,
        favoritesOnly: false,
        collectionId: null,
        showIntermediates: false,
        showGrids: false,
    },
    setFilters: vi.fn(),
    searchProps: {
        isAiSearchEnabled: false,
        isSearchingAi: false,
        inputRef: { current: null },
        toggleAiSearch: vi.fn(),
        submitSearch: vi.fn(),
        isFocused: false,
        onFocus: vi.fn(),
        onBlur: vi.fn(),
        onOpenSearchHelp: vi.fn(),
    },
    layoutMode: 'masonry' as const,
    setLayoutMode: vi.fn(),
    sortOption: 'date_desc' as const,
    setSortOption: vi.fn(),
    displayedCount: 10,
    totalCount: 10,
    scopeName: 'Library',
    onImport: vi.fn(),
    onSlideshow: vi.fn(),
    clearAllFilters: vi.fn(),
    isFiltering: false,
    onSearchDraftPendingChange: vi.fn(),
};

describe('AppHeader', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.browserMode = false;
        mocks.searchBarProps = null;
        resetLibraryStore();
    });

    it('tells the count that none is coming, so it does not read as counting (#487)', () => {
        render(<AppHeader {...defaultProps} isCountUnavailable />);
        expect(screen.getByTestId('view-controls').getAttribute('data-count-unavailable')).toBe('true');
    });

    it('uses calm Live Watch enabled styling without constant header activity', () => {
        useLibraryStore.getState().setIsLiveWatching(true);

        const { container } = render(<AppHeader {...defaultProps} />);
        const liveWatchButton = screen.getByRole('button', { name: 'Disable Live Watch' });
        const importButton = screen.getByRole('button', { name: 'Import Images' });

        expect(liveWatchButton.className).toContain('bg-sage-500/10');
        expect(liveWatchButton.className).toContain('text-sage-600');
        expect(liveWatchButton.className).not.toContain('signal');
        expect(liveWatchButton.className).not.toContain('violet');
        expect(liveWatchButton.className).not.toContain('amethyst');
        expect(liveWatchButton.className).not.toContain('bg-red-500');
        expect(liveWatchButton.className).not.toContain('animate-pulse');
        expect(importButton.className).not.toContain('bg-sage-500/20');
        expect(screen.queryByTestId('app-header-progress-rail')).toBeNull();
        expect(container.querySelector('.bg-violet-500')).toBeNull();
    });

    it('keeps Live Watch work out of the header progress rail while adding only a calm button ring', () => {
        useLibraryStore.getState().setIsLiveWatching(true);
        useLibraryStore.getState().startLiveWatchSession('invoke', {
            phase: 'syncing',
            message: 'Syncing completed InvokeAI images...',
            progress: { current: 0, total: 0, message: undefined },
        });

        const { container } = render(<AppHeader {...defaultProps} />);
        const importButton = screen.getByRole('button', { name: 'Import Images' });
        const liveWatchButton = screen.getByRole('button', { name: 'Disable Live Watch' });

        expect(screen.queryByTestId('app-header-progress-rail')).toBeNull();
        expect(container.querySelector('.bg-violet-500')).toBeNull();
        expect(liveWatchButton.className).toContain('ring-sage-500/20');
        expect(liveWatchButton.className).not.toContain('animate-pulse');
        expect(liveWatchButton.className).not.toContain('signal');
        expect(liveWatchButton.className).not.toContain('violet');
        expect(liveWatchButton.className).not.toContain('amethyst');
        expect(liveWatchButton.className).not.toContain('bg-red-500');
        expect(importButton.className).not.toContain('bg-sage-500/20');
        expect(importButton.className).toContain('bg-gray-100');
    });

    it('also keeps Live Watch importing work out of the header progress rail', () => {
        useLibraryStore.getState().setIsLiveWatching(true);
        useLibraryStore.getState().startLiveWatchSession('generic', {
            phase: 'importing',
            message: 'Importing new images...',
            progress: { current: 1, total: 3, message: undefined },
        });

        render(<AppHeader {...defaultProps} />);
        const importButton = screen.getByRole('button', { name: 'Import Images' });
        const liveWatchButton = screen.getByRole('button', { name: 'Disable Live Watch' });

        expect(screen.queryByTestId('app-header-progress-rail')).toBeNull();
        expect(liveWatchButton.className).toContain('ring-sage-500/20');
        expect(liveWatchButton.className).not.toContain('signal');
        expect(importButton.className).not.toContain('bg-sage-500/20');
    });

    it('keeps manual sync on the existing non-live-watch styling', () => {
        useLibraryStore.setState({
            syncStatus: 'syncing',
            syncProgress: { current: 1, total: 2, message: 'Syncing...' },
        });

        const { container } = render(<AppHeader {...defaultProps} />);
        const importButton = screen.getByRole('button', { name: 'Import Images' });

        expect(screen.getByTestId('app-header-progress-rail')).toBeTruthy();
        expect(container.querySelector('.bg-sage-500')).toBeTruthy();
        expect(importButton.className).toContain('bg-sage-500/20');
    });

    it('keeps import and discovery scans on the header progress rail', () => {
        useLibraryStore.setState({
            isImporting: true,
            importProgress: { current: 1, total: 4, message: 'Importing...' },
        });

        const { rerender } = render(<AppHeader {...defaultProps} />);

        expect(screen.getByTestId('app-header-progress-rail')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Import Images' }).className).toContain('bg-sage-500/20');

        useLibraryStore.setState({
            isImporting: false,
            importProgress: null,
            isScanningDiscovery: true,
            discoveryScanProgress: { current: 0, total: 0, message: 'Scanning resources...', mode: 'indeterminate' },
        });
        rerender(<AppHeader {...defaultProps} />);

        expect(screen.getByTestId('app-header-progress-rail')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Import Images' }).className).toContain('bg-sage-500/20');
    });

    it('opens the import flow from the header import button', () => {
        const onImport = vi.fn();

        render(<AppHeader {...defaultProps} onImport={onImport} />);
        fireEvent.click(screen.getByRole('button', { name: 'Import Images' }));

        expect(onImport).toHaveBeenCalledTimes(1);
    });

    it('places the persistent library scope dropdown immediately after search', () => {
        const setFilters = vi.fn();
        render(
            <AppHeader
                {...defaultProps}
                setFilters={setFilters}
                displayedCount={618}
                scopeCounts={{
                    media: { all: 618, image: 618, video: 0 },
                    imageKinds: { all: 618, generated: 0, photograph: 3, other: 615 },
                }}
            />
        );

        const searchBar = screen.getByTestId('search-bar');
        const scope = screen.getByTestId('library-scope');
        expect(searchBar.parentElement?.nextElementSibling).toBe(scope);

        fireEvent.click(screen.getByRole('button', { name: 'Library scope: All Media, 618. Change library scope' }));
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Photos, 3' }));

        const update = setFilters.mock.calls[0][0] as (
            previous: typeof defaultProps.filters
        ) => typeof defaultProps.filters & { sourceKind: 'photograph' };
        expect(update(defaultProps.filters)).toMatchObject({ mediaType: 'image', sourceKind: 'photograph' });
    });

    it.each(['All Media, 6', 'Videos, 2'])('switches Photos through %s to all images without a hidden subtype', async (mediaOption) => {
        const HeaderWithFilters = () => {
            const [filters, setFilters] = React.useState<React.ComponentProps<typeof AppHeader>['filters']>({
                ...defaultProps.filters,
                mediaType: 'all',
                sourceKind: 'all',
            });
            return (
                <AppHeader
                    {...defaultProps}
                    filters={filters}
                    setFilters={setFilters}
                    scopeCounts={{
                        media: { all: 6, image: 4, video: 2 },
                        imageKinds: { all: 4, generated: 1, photograph: 3, other: 0 },
                    }}
                />
            );
        };
        render(<HeaderWithFilters />);
        await screen.findByTestId('search-bar');

        fireEvent.click(screen.getByRole('button', { name: /Library scope: All Media/ }));
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Photos, 3' }));
        fireEvent.click(screen.getByRole('button', { name: /Library scope: Photos, 3/ }));
        expect(screen.getByRole('menuitemradio', { name: 'Photos, 3' }).getAttribute('aria-checked')).toBe('true');

        fireEvent.click(screen.getByRole('menuitemradio', { name: mediaOption }));
        fireEvent.click(screen.getByRole('button', { name: /Library scope:/ }));
        expect(screen.getByRole('menuitemradio', { name: mediaOption }).getAttribute('aria-checked')).toBe('true');
        expect(screen.getByRole('menuitemradio', { name: 'Photos, 3' }).getAttribute('aria-checked')).toBe('false');

        fireEvent.click(screen.getByRole('menuitemradio', { name: 'All Images, 4' }));
        fireEvent.click(screen.getByRole('button', { name: /Library scope: All Images, 4/ }));
        expect(screen.getAllByRole('menuitemradio', { checked: true })).toEqual([
            screen.getByRole('menuitemradio', { name: 'All Images, 4' }),
        ]);
        expect(screen.getByRole('menuitemradio', { name: 'Photos, 3' }).getAttribute('aria-checked')).toBe('false');

        fireEvent.click(screen.getByRole('menuitemradio', { name: mediaOption }));
        fireEvent.click(screen.getByRole('button', { name: /Library scope:/ }));
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Photos, 3' }));
        expect(screen.getByRole('button', { name: /Library scope: Photos, 3/ })).toBeTruthy();
    });

    it('keeps a four-pixel boundary between AI search and the import controls', () => {
        render(<AppHeader {...defaultProps} />);

        const importGroup = screen.getByRole('button', { name: 'Import Images' }).parentElement;
        expect(importGroup?.className).toContain('ml-1');
        expect(importGroup?.className).toContain('gap-1');
    });

    it('uses the header workspace width to move actions and then sort into overflow', () => {
        let resizeCallback: ResizeObserverCallback | undefined;
        class TestResizeObserver {
            constructor(callback: ResizeObserverCallback) {
                resizeCallback = callback;
            }
            observe = vi.fn();
            disconnect = vi.fn();
            unobserve = vi.fn();
        }
        vi.stubGlobal('ResizeObserver', TestResizeObserver);

        render(<AppHeader {...defaultProps} />);
        act(() => resizeCallback?.([{ contentRect: { width: 650 } } as ResizeObserverEntry], {} as ResizeObserver));

        expect(screen.getByRole('button', { name: 'Library actions; Live Watch off' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Import Images' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Start Slideshow' })).toBeNull();
        expect(screen.getByTestId('view-controls').getAttribute('data-sort-visible')).toBe('false');

        fireEvent.click(screen.getByRole('button', { name: 'Library actions; Live Watch off' }));
        expect(screen.getByText('Live Watch off')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Import Images' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Newest' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Start Slideshow' }));
        expect(defaultProps.onSlideshow).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('button', { name: 'Import Images' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Library actions; Live Watch off' }));
        fireEvent.keyDown(screen.getByRole('button', { name: 'Newest' }), { key: 'Escape' });
        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Library actions; Live Watch off' }));
        vi.unstubAllGlobals();
    });

    it('toggles Live Watch and forwards view-control commands', () => {
        const setLayoutMode = vi.fn();
        const setSortOption = vi.fn();
        const onSlideshow = vi.fn();
        render(<AppHeader {...defaultProps} setLayoutMode={setLayoutMode} setSortOption={setSortOption} onSlideshow={onSlideshow} />);

        fireEvent.click(screen.getByRole('button', { name: 'Enable Live Watch' }));
        expect(useLibraryStore.getState().isLiveWatching).toBe(true);
        fireEvent.click(screen.getByText('Resize Thumbnails'));
        const updateSettings = mocks.setSettings.mock.calls[0][0] as (settings: { thumbnailSize: number }) => { thumbnailSize: number };
        expect(updateSettings({ thumbnailSize: 200 })).toEqual({ thumbnailSize: 320 });
        fireEvent.click(screen.getByText('Set Layout'));
        fireEvent.click(screen.getByText('Set Sort'));
        fireEvent.click(screen.getByText('Start Slideshow'));
        expect(setLayoutMode).toHaveBeenCalledWith('masonry');
        expect(setSortOption).toHaveBeenCalledWith('date_desc');
        expect(onSlideshow).toHaveBeenCalledTimes(1);
    });

    // #527: during a user owner switch only what would query the target owner pauses; layout, thumbnail size
    // and slideshow only present the loaded pages, so they stay usable.
    it('pauses search, scope, filters, Import and Live Watch while browse-only, but not the view controls', () => {
        render(<AppHeader {...defaultProps} browseOnly />);
        const isInert = (element: Element) => element.closest('[inert]') !== null;

        expect(isInert(screen.getByTestId('search-bar'))).toBe(true);
        expect(isInert(screen.getByTestId('active-filters'))).toBe(true);
        expect(isInert(screen.getByRole('button', { name: 'Import Images' }))).toBe(true);
        expect(isInert(screen.getByRole('button', { name: 'Enable Live Watch' }))).toBe(true);
        expect(isInert(screen.getByTestId('view-controls'))).toBe(false);
        expect(isInert(screen.getByText('Set Layout'))).toBe(false);
    });

    it('pauses nothing outside a switch', () => {
        const { container } = render(<AppHeader {...defaultProps} />);
        expect(container.querySelector('[inert]')).toBeNull();
    });

    it('blocks Live Watch in browser mode and shows the mock-mode indicator', () => {
        mocks.browserMode = true;
        const addToast = vi.fn();
        render(
            <ToastContext.Provider value={{ addToast, removeToast: vi.fn() }}>
                <AppHeader {...defaultProps} />
            </ToastContext.Provider>
        );

        expect(screen.getByText('Browser Mock')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Enable Live Watch' }));

        expect(addToast).toHaveBeenCalledWith('Unavailable in browser mock mode.', 'info');
        expect(useLibraryStore.getState().isLiveWatching).toBe(false);
    });

    it('falls back to console messaging in browser mode without a toast provider', () => {
        mocks.browserMode = true;
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        render(<AppHeader {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: 'Enable Live Watch' }));

        expect(info).toHaveBeenCalledWith('Unavailable in browser mock mode.');
        info.mockRestore();
    });

    it('shows model resolution and background healing progress with the correct priority and color', () => {
        useLibraryStore.setState({
            isResolvingModels: true,
            modelResolutionProgress: { current: 1, total: 2, message: 'Resolving...' },
        });
        const { container, rerender } = render(<AppHeader {...defaultProps} />);
        expect(container.querySelector('.bg-sage-500')).toBeTruthy();

        useLibraryStore.setState({
            isResolvingModels: false,
            modelResolutionProgress: null,
            isBackgroundHealingActive: true,
            backgroundHealingProgress: { current: 0, total: 0, message: 'Healing...' },
        });
        rerender(<AppHeader {...defaultProps} />);

        expect(container.querySelector('.bg-harbor-500')).toBeTruthy();
        expect(screen.getByTestId('app-header-progress-rail').firstElementChild?.getAttribute('style')).toContain('width: 100%');
    });

    it('hides grid-only controls outside grid and timeline views', () => {
        const { rerender } = render(<AppHeader {...defaultProps} viewMode="timeline" />);
        expect(screen.getByTestId('view-controls').getAttribute('data-layout')).toBe('false');
        expect(screen.getByTestId('view-controls').getAttribute('data-slideshow')).toBe('true');

        rerender(<AppHeader {...defaultProps} viewMode="dashboard" />);
        expect(screen.getByTestId('view-controls').getAttribute('data-slideshow')).toBe('false');
    });

    it('marks dashboard and maintenance searches as Grid-bound submissions', () => {
        const { rerender } = render(<AppHeader {...defaultProps} viewMode="grid" />);
        expect(screen.getByTestId('search-bar').getAttribute('data-submit-navigates-to-grid')).toBe('false');

        rerender(<AppHeader {...defaultProps} viewMode="timeline" />);
        expect(screen.getByTestId('search-bar').getAttribute('data-submit-navigates-to-grid')).toBe('false');

        rerender(<AppHeader {...defaultProps} viewMode="dashboard" />);
        expect(screen.getByTestId('search-bar').getAttribute('data-submit-navigates-to-grid')).toBe('true');

        rerender(<AppHeader {...defaultProps} viewMode="maintenance" />);
        expect(screen.getByTestId('search-bar').getAttribute('data-submit-navigates-to-grid')).toBe('true');
    });

    it('forwards draft-pending changes from the search bar', () => {
        const onSearchDraftPendingChange = vi.fn();
        render(<AppHeader {...defaultProps} onSearchDraftPendingChange={onSearchDraftPendingChange} />);

        const onDraftPendingChange = mocks.searchBarProps?.onDraftPendingChange as ((isPending: boolean) => void) | undefined;
        expect(onDraftPendingChange).toBeTypeOf('function');
        onDraftPendingChange?.(true);

        expect(onSearchDraftPendingChange).toHaveBeenCalledWith(true);
    });
});
