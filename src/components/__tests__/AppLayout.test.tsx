import { act, fireEvent, render, screen, within } from '../../test/testUtils';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { AppLayout } from '../AppLayout';
import { useLibraryStore } from '../../stores/libraryStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { AIImage } from '../../types';
import { endOwnerSwitchForTest, startOwnerSwitchForTest } from '../../test/ownerSwitch';

const searchState = vi.hoisted(() => ({
    value: {
        images: [{ id: '1', filename: 'test.png', timestamp: 123 }] as unknown as AIImage[],
        totalImages: 1,
        globalTotal: 1,
        imageCountsFailed: false,
        isFiltering: false,
        clearAllFilters: vi.fn(),
        hasMoreImages: true,
        isLoadingMore: false,
        loadMoreImages: vi.fn(),
    },
}));
const capturedProps = vi.hoisted(() => ({
    sidebar: null as Record<string, unknown> | null,
    header: null as Record<string, unknown> | null,
    selectionBar: null as Record<string, unknown> | null,
    filterPanel: null as Record<string, unknown> | null,
    maintenance: null as Record<string, unknown> | null,
    pinnedShelf: null as Record<string, unknown> | null,
    timeline: null as Record<string, unknown> | null,
    virtualGrid: null as Record<string, unknown> | null,
    gridItem: null as Record<string, unknown> | null,
}));

// Mock child components to verify layout structure
vi.mock('../../features/collections/components/AppSidebar', () => ({
    AppSidebar: (props: Record<string, unknown>) => {
        capturedProps.sidebar = props;
        return <div data-testid="app-sidebar" />;
    },
}));
vi.mock('../ui/AppHeader', () => ({
    AppHeader: (props: Record<string, unknown>) => {
        capturedProps.header = props;
        return (
            <div data-testid="app-header">
                <button
                    data-testid="search-draft-pending"
                    onClick={() => (props.onSearchDraftPendingChange as (isPending: boolean) => void)(true)}
                >
                    Start Search Draft
                </button>
            </div>
        );
    },
}));
vi.mock('../../features/library/components/SelectionBar', () => ({
    SelectionBar: (props: Record<string, unknown>) => {
        capturedProps.selectionBar = props;
        return <div data-testid="selection-bar" />;
    },
}));
vi.mock('../../features/filters/components/FilterPanel', () => ({
    FilterPanel: (props: Record<string, unknown>) => {
        capturedProps.filterPanel = props;
        return <div data-testid="filter-panel" />;
    },
}));
vi.mock('../ui/Charts', () => ({
    StatsDashboard: ({ onFilter }: { onFilter: (type: string, value: string) => void }) => (
        <div>
            <button data-testid="stats-dashboard" onClick={() => onFilter('model', 'Flux')}>
                dashboard
            </button>
            <button data-testid="stats-dashboard-other" onClick={() => onFilter('tool', 'Invoke')}>
                other
            </button>
        </div>
    ),
}));
vi.mock('../../features/maintenance/components/MaintenanceView', () => ({
    MaintenanceView: (props: Record<string, unknown>) => {
        capturedProps.maintenance = props;
        return <div data-testid="maintenance-view" />;
    },
}));
vi.mock('../../features/library/components/GridSkeleton', () => ({
    GridSkeleton: () => <div data-testid="grid-skeleton" />,
}));
vi.mock('../../features/library/components/PinnedShelf', () => ({
    PinnedShelf: (props: Record<string, unknown>) => {
        capturedProps.pinnedShelf = props;
        return <div data-testid="pinned-shelf" />;
    },
}));
vi.mock('../../features/library/components/TimelineView', () => ({
    TimelineView: (props: { hasMoreImages?: boolean; isLoadingMore?: boolean; onLoadMore?: () => void }) => (
        (capturedProps.timeline = props as unknown as Record<string, unknown>),
        (
            <div
                data-testid="timeline-view"
                data-has-more-images={String(props.hasMoreImages)}
                data-is-loading-more={String(props.isLoadingMore)}
                data-has-load-more={String(typeof props.onLoadMore === 'function')}
            />
        )
    ),
}));
vi.mock('../../features/library/components/VirtualGrid', () => ({
    VirtualGrid: (props: {
        transitionKey?: string;
        suspendResizeLayout?: boolean;
        items?: Array<{ id: string }>;
        renderItem?: (item: { id: string }, style: React.CSSProperties, index: number) => React.ReactNode;
    }) => {
        capturedProps.virtualGrid = props as unknown as Record<string, unknown>;
        return (
            <>
                {props.items?.[0] && props.renderItem?.(props.items[0], { width: 10 }, 0)}
                <div
                    data-testid="virtual-grid"
                    data-transition-key={props.transitionKey ?? ''}
                    data-suspend-resize-layout={String(Boolean(props.suspendResizeLayout))}
                />
            </>
        );
    },
}));
vi.mock('../../features/library/components/GridItem', () => ({
    GridItem: (props: Record<string, unknown>) => {
        capturedProps.gridItem = props;
        return <div data-testid="grid-item" />;
    },
}));
vi.mock('../ui/ErrorBoundary', () => ({
    ErrorBoundary: ({ children }: any) => <div data-testid="error-boundary">{children}</div>,
}));
vi.mock('../../contexts/SearchContext', () => ({
    useSearch: () => searchState.value,
}));

describe('AppLayout', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        useSettingsStore.setState({
            settings: {
                ...useSettingsStore.getState().settings,
                promptMaskingEnabled: true,
                maskedKeywords: [],
            },
            privacyEnabled: true,
            privacyMaskIndexStatus: 'ready',
            privacyMaskIndexError: null,
        });
        useLibraryStore.setState({
            isImporting: false,
            importProgress: null,
            importAbortController: null,
            importRunId: null,
            importRunOwner: null,
            isActivityDockDismissed: false,
            isActivityDockMinimized: false,
        });
        Object.keys(capturedProps).forEach((key) => {
            capturedProps[key as keyof typeof capturedProps] = null;
        });
        searchState.value = {
            images: [{ id: '1', filename: 'test.png', timestamp: 123 }] as unknown as AIImage[],
            totalImages: 1,
            globalTotal: 1,
            imageCountsFailed: false,
            isFiltering: false,
            clearAllFilters: vi.fn(),
            hasMoreImages: true,
            isLoadingMore: false,
            loadMoreImages: vi.fn(),
        };
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    const defaultProps: any = {
        collections: [],
        smartCollections: [],
        filters: {} as any,
        setFilters: vi.fn(),
        isFilterPanelOpen: false,
        setIsFilterPanelOpen: vi.fn(),
        onRefreshCollections: vi.fn(),
        colOps: {} as any,
        setExportIds: vi.fn(),
        modals: {} as any,
        addToast: vi.fn(),
        viewMode: 'grid',
        changeViewMode: vi.fn(),
        searchProps: { inputRef: { current: null } } as any,
        layoutMode: 'masonry',
        setLayoutMode: vi.fn(),
        sortOption: 'date-desc',
        setSortOption: vi.fn(),
        displayedCount: 0,
        scopeTotal: 0,
        scopeName: 'All Photos',
        isFiltering: false,
        fileOps: {} as any,
        onOpenImportModal: vi.fn(),
        clearAllFilters: vi.fn(),
        workspaceRef: { current: null },
        scrollContainerRef: { current: null },
        images: [],
        handlers: {} as any,
        setViewingImageId: vi.fn(),
        onMaintenanceViewerOpenChange: vi.fn(),
        onOpenReferencedImage: vi.fn().mockResolvedValue(true),
        isViewerShortcutBlocked: false,
        settings: {} as any,
        privacyEnabled: false,
        toggleFavorite: vi.fn(),
        actions: {} as any,
        availableTags: [],
        selectedIds: new Set(),
        handleImageClick: vi.fn(),
        setSelectedImageIndex: vi.fn(),
        handleSelectionToggle: vi.fn(),
        activeCollection: null,
        activeSmartCollection: null,
        handleRangeSelection: vi.fn(),
        clearSelection: vi.fn(),
        gridRef: { current: null },
        loadMoreImages: vi.fn(),
        handleLayoutChange: vi.fn(),
        isSearchFocused: false,
        setIsSearchFocused: vi.fn(),
        lastSelectedId: null,
        handleRemoveFromCollection: vi.fn(),
        handleOpenCollectionModal: vi.fn(),
        onSetCollectionMembership: vi.fn().mockResolvedValue(true),
    };

    it('renders the main structures: Sidebar, Header, Content Area', () => {
        render(<AppLayout {...defaultProps} />);

        expect(screen.getByTestId('app-sidebar')).toBeTruthy();
        expect(screen.getByTestId('app-header')).toBeTruthy();
        expect(screen.getByTestId('error-boundary')).toBeTruthy();
    });
    // #527: the header itself decides what pauses during a switch; view controls stay usable (no inert wrapper).
    it('passes browse-only to the header during an owner switch instead of making the whole header inert', () => {
        startOwnerSwitchForTest();
        try {
            render(<AppLayout {...defaultProps} />);
            expect(capturedProps.header?.browseOnly).toBe(true);
            expect(screen.getByTestId('app-header').closest('[inert]')).toBeNull();
        } finally {
            endOwnerSwitchForTest();
        }
    });

    it('suppresses the native focus outline on the programmatically focused workspace', () => {
        render(<AppLayout {...defaultProps} />);

        const workspace = screen.getByRole('main', { name: 'Library workspace' });
        expect(workspace.getAttribute('tabindex')).toBe('-1');
        expect(workspace.className.split(/\s+/)).toContain('outline-none');
    });

    it('uses the authoritative scoped count supplied by App', () => {
        searchState.value.totalImages = 265804;

        render(<AppLayout {...defaultProps} displayedCount={823} scopeTotal={823} />);

        expect(capturedProps.header).toEqual(
            expect.objectContaining({
                displayedCount: 823,
                totalCount: 823,
            })
        );
    });

    it('unmounts library surfaces while privacy protection is stale', () => {
        useSettingsStore.setState({ privacyMaskIndexStatus: 'failed' });

        const view = render(<AppLayout {...defaultProps} viewMode="grid" />);

        expect(screen.getByTestId('privacy-protection-gate')).toBeTruthy();
        expect(screen.queryByTestId('virtual-grid')).toBeNull();
        expect(screen.queryByTestId('selection-bar')).toBeNull();

        view.rerender(<AppLayout {...defaultProps} viewMode="maintenance" />);
        expect(screen.queryByTestId('maintenance-view')).toBeNull();
    });

    it('holds the privacy gate while initial preparation finishes presenting', () => {
        const view = render(<AppLayout {...defaultProps} viewMode="grid" forcePrivacyProtectionGate />);

        expect(screen.getByTestId('privacy-protection-gate')).toBeTruthy();
        expect(screen.queryByTestId('virtual-grid')).toBeNull();

        view.rerender(<AppLayout {...defaultProps} viewMode="grid" forcePrivacyProtectionGate={false} />);
        expect(screen.queryByTestId('privacy-protection-gate')).toBeNull();
        expect(screen.getByTestId('virtual-grid')).toBeTruthy();
    });

    it('renders VirtualGrid when viewMode is grid', () => {
        render(<AppLayout {...defaultProps} viewMode="grid" images={[{ id: '1' } as any]} />);
        expect(screen.getByTestId('virtual-grid')).toBeTruthy();
    });

    it('passes an empty effective keyword list to gallery items while retaining saved keywords', () => {
        useSettingsStore.setState((state) => ({
            settings: {
                ...state.settings,
                promptMaskingEnabled: false,
                maskedKeywords: ['retained'],
            },
        }));

        render(<AppLayout {...defaultProps} viewMode="grid" images={[{ id: '1' } as any]} />);

        expect(capturedProps.gridItem?.maskedKeywords).toEqual([]);
        expect(useSettingsStore.getState().settings.maskedKeywords).toEqual(['retained']);
    });

    it('passes a gallery transition key to VirtualGrid', () => {
        const thumbnailSize = useSettingsStore.getState().settings.thumbnailSize;

        render(
            <AppLayout
                {...defaultProps}
                viewMode="grid"
                layoutMode="justified"
                sortOption="name_asc"
                filters={{
                    collectionId: 'collection-1',
                    favoritesOnly: true,
                    pinnedOnly: false,
                    showGrids: true,
                    showIntermediates: false,
                }}
            />
        );

        expect(screen.getByTestId('virtual-grid').getAttribute('data-transition-key')).toBe(
            `justified|${thumbnailSize}|name_asc|collection-1|all-media|favorites|unpinned-scope|show-grids|hide-intermediates|hide-invoke-assets`
        );
    });

    it('does not suspend VirtualGrid resize layout on initial render', () => {
        const closed = render(<AppLayout {...defaultProps} isFilterPanelOpen={false} />);

        expect(screen.getByTestId('virtual-grid').getAttribute('data-suspend-resize-layout')).toBe('false');

        closed.unmount();

        render(<AppLayout {...defaultProps} isFilterPanelOpen />);

        expect(screen.getByTestId('virtual-grid').getAttribute('data-suspend-resize-layout')).toBe('false');
    });

    it('suspends VirtualGrid resize layout while the filter panel is transitioning', () => {
        vi.useFakeTimers();

        const { rerender } = render(<AppLayout {...defaultProps} isFilterPanelOpen={false} />);

        expect(screen.getByTestId('virtual-grid').getAttribute('data-suspend-resize-layout')).toBe('false');

        rerender(<AppLayout {...defaultProps} isFilterPanelOpen />);

        expect(screen.getByTestId('virtual-grid').getAttribute('data-suspend-resize-layout')).toBe('true');

        act(() => {
            vi.advanceTimersByTime(539);
        });

        expect(screen.getByTestId('virtual-grid').getAttribute('data-suspend-resize-layout')).toBe('true');

        act(() => {
            vi.advanceTimersByTime(1);
        });

        expect(screen.getByTestId('virtual-grid').getAttribute('data-suspend-resize-layout')).toBe('false');
    });

    it('renders TimelineView when viewMode is timeline', () => {
        render(<AppLayout {...defaultProps} viewMode="timeline" images={[{ id: '1' } as any]} />);
        expect(screen.getByTestId('timeline-view')).toBeTruthy();
    });

    it('passes pagination state to TimelineView', () => {
        render(<AppLayout {...defaultProps} viewMode="timeline" />);

        const timeline = screen.getByTestId('timeline-view');
        expect(timeline.getAttribute('data-has-more-images')).toBe('true');
        expect(timeline.getAttribute('data-is-loading-more')).toBe('false');
        expect(timeline.getAttribute('data-has-load-more')).toBe('true');
    });

    it('renders MaintenanceView when viewMode is maintenance', async () => {
        render(<AppLayout {...defaultProps} viewMode="maintenance" isViewerShortcutBlocked={true} />);
        expect(await screen.findByTestId('maintenance-view')).toBeTruthy();
        expect(capturedProps.maintenance?.onViewerOpenChange).toBe(defaultProps.onMaintenanceViewerOpenChange);
        expect(capturedProps.maintenance?.onOpenReferencedImage).toBe(defaultProps.onOpenReferencedImage);
        expect(capturedProps.maintenance?.isShortcutBlocked).toBe(true);
    });

    it('forwards collection persistence to MaintenanceView', async () => {
        const onSetCollectionMembership = vi.fn().mockResolvedValue(true);
        render(<AppLayout {...defaultProps} viewMode="maintenance" onSetCollectionMembership={onSetCollectionMembership} />);
        expect(await screen.findByTestId('maintenance-view')).toBeTruthy();
        expect(capturedProps.maintenance?.onSetCollectionMembership).toBe(onSetCollectionMembership);
    });

    it('filters by a dashboard model and returns to the grid', async () => {
        const setFilters = vi.fn();
        const changeViewMode = vi.fn();
        render(<AppLayout {...defaultProps} viewMode="dashboard" setFilters={setFilters} changeViewMode={changeViewMode} />);

        fireEvent.click(await screen.findByTestId('stats-dashboard'));

        const updater = setFilters.mock.calls[0][0] as (filters: { models: string[] }) => { models: string[] };
        expect(updater({ models: [] }).models).toEqual(['Flux']);
        expect(updater({ models: ['Flux'] }).models).toEqual(['Flux']);
        fireEvent.click(screen.getByTestId('stats-dashboard-other'));
        expect(changeViewMode).toHaveBeenCalledWith('grid');
    });

    it('preserves existing results while a filtered query refreshes', () => {
        searchState.value.isFiltering = true;
        render(<AppLayout {...defaultProps} />);
        expect(screen.getByTestId('virtual-grid')).toBeTruthy();
        expect(screen.queryByTestId('grid-skeleton')).toBeNull();
    });

    it('preserves interactive collection results while a collection search refreshes', () => {
        searchState.value.isFiltering = true;
        render(
            <AppLayout
                {...defaultProps}
                filters={{ collectionId: 'collection-a' }}
                activeCollection={{ id: 'collection-a', name: 'Collection A', imageIds: ['1'], createdAt: 1 }}
                scopeName="Collection A"
            />
        );

        expect(screen.getByTestId('virtual-grid')).toBeTruthy();
        expect(screen.queryByTestId('grid-skeleton')).toBeNull();
        expect(capturedProps.header?.isFiltering).toBe(true);
        expect(capturedProps.header?.scopeName).toBe('Collection A');
    });

    it('renders a neutral skeleton when a filtered query has no previous results', () => {
        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 4;
        searchState.value.isFiltering = true;
        render(<AppLayout {...defaultProps} />);
        expect(screen.getByTestId('grid-skeleton')).toBeTruthy();
        expect(screen.queryByText('No Matches Found')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Import Images' })).toBeNull();
    });

    it('uses the neutral skeleton for an empty pending collection search', () => {
        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 4;
        searchState.value.isFiltering = true;
        render(
            <AppLayout
                {...defaultProps}
                filters={{ collectionId: 'collection-a' }}
                activeCollection={{ id: 'collection-a', name: 'Collection A', imageIds: [], createdAt: 1 }}
                scopeName="Collection A"
            />
        );

        expect(screen.getByTestId('grid-skeleton')).toBeTruthy();
        expect(screen.queryByText('No Matches Found')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Import Images' })).toBeNull();
    });

    it('opens another collection or the Library at the top, but keeps scroll for a change inside one view (#479)', () => {
        // Otherwise a new view opens part-way down, at the old offset clamped to the skeleton's height.
        const scrollContainerRef = { current: null as HTMLDivElement | null };
        const renderView = (filters: object, sortOption = 'date-desc') => (
            <AppLayout {...defaultProps} scrollContainerRef={scrollContainerRef} filters={filters} sortOption={sortOption} />
        );
        const { rerender } = render(renderView({ collectionId: null }));
        const scrollContainer = scrollContainerRef.current as HTMLDivElement;

        scrollContainer.scrollTop = 400;
        rerender(renderView({ collectionId: null, searchQuery: 'beach' }, 'name_asc'));
        expect(scrollContainer.scrollTop).toBe(400);

        rerender(renderView({ collectionId: 'collection-a' }));
        expect(scrollContainer.scrollTop).toBe(0);

        scrollContainer.scrollTop = 250;
        rerender(renderView({ collectionId: 'collection-b' }));
        expect(scrollContainer.scrollTop).toBe(0);

        scrollContainer.scrollTop = 250;
        rerender(renderView({}));
        expect(scrollContainer.scrollTop).toBe(0);
    });

    it('shows loading instead of a false empty state while a valid search draft is pending', () => {
        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 4;
        render(<AppLayout {...defaultProps} />);
        expect(screen.getByText('No Matches Found')).toBeTruthy();

        fireEvent.click(screen.getByTestId('search-draft-pending'));

        expect(screen.getByTestId('grid-skeleton')).toBeTruthy();
        expect(screen.queryByText('No Matches Found')).toBeNull();
        expect(capturedProps.header?.isFiltering).toBe(true);
    });

    it('preserves existing results while a valid search draft is pending', () => {
        render(<AppLayout {...defaultProps} />);
        expect(screen.getByTestId('virtual-grid')).toBeTruthy();

        fireEvent.click(screen.getByTestId('search-draft-pending'));

        expect(screen.getByTestId('virtual-grid')).toBeTruthy();
        expect(screen.queryByTestId('grid-skeleton')).toBeNull();
        expect(capturedProps.header?.isFiltering).toBe(true);
    });

    it.each([
        ['an empty library count', 0],
        ['a library with images', 4],
        ['an unknown library count', null],
    ])('shows a load error with Retry, never import or no matches, when the first page fails (%s) (#483)', async (_case, globalTotal) => {
        // A failed read says nothing about the library: offering to import into it, or saying nothing
        // matches, would tell the user something false.
        const retryImages = vi.fn();
        Object.assign(searchState.value, { images: [], totalImages: null, globalTotal, imagesFailed: true, retryImages });
        render(<AppLayout {...defaultProps} />);

        expect(screen.getByRole('alert').textContent).toContain('Images could not load');
        expect(screen.queryByRole('button', { name: 'Import Images' })).toBeNull();
        expect(screen.queryByText('No Matches Found')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(retryImages).toHaveBeenCalledOnce();
    });

    it('shows the load error, not the privacy gate or skeleton, when a privacy scope first page fails (#491)', () => {
        // SearchContext's state for that case: the mask index is ready, everything stays withheld, and the
        // failure is reported. The grid must get no images and the user must get Retry.
        Object.assign(searchState.value, {
            images: [],
            totalImages: null,
            globalTotal: null,
            isFiltering: false,
            privacyExposureBlocked: true,
            imagesFailed: true,
            retryImages: vi.fn(),
        });
        render(<AppLayout {...defaultProps} viewMode="grid" />);

        expect(screen.getByRole('alert').textContent).toContain('Images could not load');
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
        expect(screen.queryByTestId('privacy-protection-gate')).toBeNull();
        expect(screen.queryByTestId('grid-skeleton')).toBeNull();
        expect(screen.queryByTestId('virtual-grid')).toBeNull();
    });

    it('opens import from an empty library', async () => {
        const onOpenImportModal = vi.fn();
        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 0;
        render(<AppLayout {...defaultProps} onOpenImportModal={onOpenImportModal} />);

        fireEvent.click(await screen.findByRole('button', { name: 'Import Images' }));
        expect(onOpenImportModal).toHaveBeenCalled();
    });

    it('shows active first-import progress instead of offering another import', async () => {
        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 0;
        useLibraryStore.setState({
            isImporting: true,
            importProgress: { current: 2, total: 10, message: 'Importing images from folder...' },
        });

        render(<AppLayout {...defaultProps} />);

        expect(await screen.findByRole('heading', { name: 'Building your library…' })).toBeTruthy();
        const gridArea = within(screen.getByTestId('error-boundary'));
        expect(gridArea.getByRole('status').textContent).toContain('Importing images from folder...');
        expect(screen.queryByRole('button', { name: 'Import Images' })).toBeNull();
    });

    // S8 of #527: the workspace's backdrop blur makes it a stacking context and the containing block of fixed
    // children, so a dock inside it sits under every viewer whatever its z-index. jsdom computes no stacking,
    // so this pins where the dock renders; the browser check is in the #529 description.
    it('renders the activity dock outside the workspace and any blurred, filtered or transformed ancestor', () => {
        useLibraryStore.setState({ isImporting: true, importProgress: { current: 2, total: 10, message: 'Importing' } });
        render(<AppLayout {...defaultProps} isViewerOpen={false} />);

        const dock = screen.getByTestId('activity-dock');
        expect(dock.closest('main')).toBeNull();
        // A direct child of body has no ancestor that could trap its z-index.
        expect(dock.parentElement).toBe(document.body);
    });

    it('falls back to first-import guidance and restores the empty CTA when importing ends', async () => {
        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 0;
        useLibraryStore.setState({ isImporting: true, importProgress: null });

        render(<AppLayout {...defaultProps} />);

        const gridArea = within(screen.getByTestId('error-boundary'));
        expect((await gridArea.findByRole('status')).textContent).toContain('Your first images will appear here as they are imported.');
        act(() => useLibraryStore.setState({ isImporting: false }));
        expect(await screen.findByRole('button', { name: 'Import Images' })).toBeTruthy();
    });

    it('keeps populated and filtered-empty library states authoritative during imports', () => {
        useLibraryStore.setState({ isImporting: true });
        const view = render(<AppLayout {...defaultProps} />);

        expect(screen.getByTestId('virtual-grid')).toBeTruthy();
        expect(screen.queryByRole('heading', { name: 'Building your library…' })).toBeNull();

        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 4;
        view.rerender(<AppLayout {...defaultProps} />);

        expect(screen.getByRole('heading', { name: 'No Matches Found' })).toBeTruthy();
        expect(screen.queryByRole('heading', { name: 'Building your library…' })).toBeNull();
    });

    it('shows neither the empty library nor no matches before the library total arrives', () => {
        // The first page can arrive before its counts; an empty page alone cannot tell the two apart.
        searchState.value.images = [];
        (searchState.value as { totalImages: number | null; globalTotal: number | null }).totalImages = null;
        (searchState.value as { totalImages: number | null; globalTotal: number | null }).globalTotal = null;
        render(<AppLayout {...defaultProps} />);

        expect(screen.queryByRole('heading', { name: 'No Matches Found' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Import Images' })).toBeNull();
    });

    it('shows no matches for an empty page when its counts could not be read', () => {
        // A failed count read must not leave the gallery blank; it stays unknown in the header only.
        searchState.value.images = [];
        (searchState.value as { totalImages: number | null; globalTotal: number | null }).totalImages = null;
        (searchState.value as { totalImages: number | null; globalTotal: number | null }).globalTotal = null;
        searchState.value.imageCountsFailed = true;
        render(<AppLayout {...defaultProps} />);

        expect(screen.getByRole('heading', { name: 'No Matches Found' })).toBeTruthy();
    });

    it('clears filters from the no-matches state', () => {
        const clearAllFilters = vi.fn();
        searchState.value.images = [];
        searchState.value.totalImages = 0;
        searchState.value.globalTotal = 4;
        searchState.value.clearAllFilters = clearAllFilters;
        render(<AppLayout {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
        expect(clearAllFilters).toHaveBeenCalled();
    });

    it('keeps standard search results unobscured while focused', () => {
        const { container } = render(
            <AppLayout {...defaultProps} isSearchFocused searchProps={{ ...defaultProps.searchProps, isAiSearchEnabled: false }} />
        );

        expect(container.querySelector('.absolute.inset-0.z-40.bg-black\\/60')).toBeNull();
        expect(screen.getByTestId('virtual-grid')).toBeTruthy();
    });

    it('dims the workspace for focused AI search and dismisses the overlay', () => {
        const setIsSearchFocused = vi.fn();
        const blur = vi.fn();
        const { container } = render(
            <AppLayout
                {...defaultProps}
                isSearchFocused
                setIsSearchFocused={setIsSearchFocused}
                searchProps={{
                    ...defaultProps.searchProps,
                    inputRef: { current: { blur } },
                    isAiSearchEnabled: true,
                }}
            />
        );

        const overlay = container.querySelector('.absolute.inset-0.z-40.bg-black\\/60');
        expect(overlay).toBeTruthy();
        fireEvent.click(overlay as Element);
        expect(blur).toHaveBeenCalledOnce();
        expect(setIsSearchFocused).toHaveBeenCalledWith(false);
    });

    it('orchestrates sidebar, header, and filter-panel commands', async () => {
        const setFilters = vi.fn();
        const modals = {
            setInitialSettingsTab: vi.fn(),
            openModal: vi.fn(),
            setShortcutsModalTab: vi.fn(),
            setSlideshowShuffle: vi.fn(),
            isPinnedShelfCollapsed: false,
            setIsPinnedShelfCollapsed: vi.fn(),
        };
        const colOps = {
            createCollection: vi.fn(),
            saveSmartCollection: vi.fn(),
            deleteSmartCollection: vi.fn(),
            addImagesToCollection: vi.fn().mockResolvedValue(undefined),
            renameCollection: vi.fn(),
            deleteCollection: vi.fn(),
            toggleArchiveCollection: vi.fn(),
            togglePinCollection: vi.fn(),
            setCollectionColor: vi.fn(),
            resetCollectionThumbnail: vi.fn(),
            updateCollectionFilters: vi.fn(),
        };
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        render(<AppLayout {...defaultProps} setFilters={setFilters} modals={modals} colOps={colOps} />);

        const sidebar = capturedProps.sidebar as {
            onOpenSettings: () => void;
            onOpenShortcuts: () => void;
            onOpenDonation: () => void;
        };
        sidebar.onOpenSettings();
        sidebar.onOpenShortcuts();
        sidebar.onOpenDonation();
        expect(modals.setInitialSettingsTab).toHaveBeenCalledWith('general');
        expect(modals.setShortcutsModalTab).toHaveBeenCalledWith('shortcuts');
        expect(modals.openModal).toHaveBeenCalledWith('donation');

        const header = capturedProps.header as { onSlideshow: () => void };
        header.onSlideshow();
        expect(modals.setSlideshowShuffle).toHaveBeenCalledWith(false);
        expect(modals.openModal).toHaveBeenCalledWith('slideshow');

        const panel = capturedProps.filterPanel as {
            onDropOnCollection: (id: string, data: string) => Promise<void>;
            onPlayCollection: (id: string) => void;
            onExportCollection: (id: string) => void;
            onOpenResourceFolders: () => void;
        };
        await act(() => panel.onDropOnCollection('collection-1', '["a","b"]'));
        await act(() => panel.onDropOnCollection('collection-1', '{"id":"not-an-array"}'));
        await act(() => panel.onDropOnCollection('collection-1', 'not-json'));
        expect(colOps.addImagesToCollection).toHaveBeenCalledWith(['a', 'b'], 'collection-1');
        expect(errorSpy).toHaveBeenCalled();

        panel.onPlayCollection('collection-2');
        panel.onExportCollection('collection-3');
        panel.onOpenResourceFolders();
        const playUpdater = setFilters.mock.calls[0][0] as (value: Record<string, unknown>) => Record<string, unknown>;
        const exportUpdater = setFilters.mock.calls[1][0] as (value: Record<string, unknown>) => Record<string, unknown>;
        expect(playUpdater({ keep: true })).toEqual({ keep: true, collectionId: 'collection-2' });
        expect(exportUpdater({ keep: true })).toEqual({ keep: true, collectionId: 'collection-3' });
        expect(modals.setInitialSettingsTab).toHaveBeenCalledWith('folders');
        errorSpy.mockRestore();
    });

    it('wires pinned shelf and grid item interactions with global indices', () => {
        const pinned = { id: 'pinned', filename: 'p.png', timestamp: 1, width: 0, height: 0, isPinned: true } as AIImage;
        const regular = { id: 'regular', filename: 'r.png', timestamp: 2, width: 0, height: 0, isPinned: false } as AIImage;
        searchState.value.images = [pinned, regular];
        const handleImageClick = vi.fn();
        const handleRangeSelection = vi.fn();
        const handlePinImage = vi.fn();
        const setContextMenu = vi.fn();
        const setIsPinnedShelfCollapsed = vi.fn();
        render(
            <AppLayout
                {...defaultProps}
                filters={{ collectionId: 'collection-1', pinnedOnly: false }}
                handleImageClick={handleImageClick}
                handleRangeSelection={handleRangeSelection}
                actions={{ handlePinImage }}
                handlers={{ setContextMenu }}
                modals={{ isPinnedShelfCollapsed: false, setIsPinnedShelfCollapsed }}
            />
        );

        expect(screen.getByTestId('pinned-shelf')).toBeTruthy();
        expect(screen.getByTestId('grid-item')).toBeTruthy();
        const grid = capturedProps.virtualGrid as {
            getItemRatio: (image: AIImage) => number;
            onRangeSelection: (indices: number[], additive: boolean) => void;
        };
        expect(grid.getItemRatio(regular)).toBe(1);
        grid.onRangeSelection([0, 2], true);
        expect(handleRangeSelection).toHaveBeenCalledWith([1, 3], true);

        const item = capturedProps.gridItem as {
            index: number;
            onClick: (event: React.MouseEvent, id: string, index: number, revealGranted?: boolean) => void;
            onToggleFavorite: (event: React.MouseEvent, id: string) => void;
            onTogglePin: (event: React.MouseEvent, id: string) => void;
            onContextMenu: (event: { clientX: number; clientY: number }, id: string) => void;
        };
        expect(item.index).toBe(1);
        item.onClick({} as React.MouseEvent, 'regular', 1, true);
        item.onToggleFavorite({} as React.MouseEvent, 'regular');
        item.onTogglePin({} as React.MouseEvent, 'regular');
        item.onTogglePin({} as React.MouseEvent, 'missing');
        item.onContextMenu({ clientX: 7, clientY: 9 }, 'regular');
        expect(handleImageClick).toHaveBeenCalledWith(expect.anything(), 'regular', 1, defaultProps.setSelectedImageIndex, true);
        expect(defaultProps.toggleFavorite).toHaveBeenCalledWith('regular');
        expect(handlePinImage).toHaveBeenCalledWith('regular', true);
        expect(setContextMenu).toHaveBeenCalledWith({ x: 7, y: 9, imageId: 'regular' });

        const shelf = capturedProps.pinnedShelf as {
            onToggleCollapse: () => void;
            onTogglePin: (event: React.MouseEvent, id: string) => void;
        };
        shelf.onToggleCollapse();
        const collapseUpdater = setIsPinnedShelfCollapsed.mock.calls[0][0] as (value: boolean) => boolean;
        expect(collapseUpdater(false)).toBe(true);
        shelf.onTogglePin({} as React.MouseEvent, 'pinned');
        shelf.onTogglePin({} as React.MouseEvent, 'missing');
        expect(handlePinImage).toHaveBeenCalledWith('pinned', false);
    });

    it('clears support and filter-transition timers at the right lifecycle points', () => {
        vi.useFakeTimers();
        const { rerender, unmount } = render(<AppLayout {...defaultProps} isFilterPanelOpen={false} />);

        act(() => vi.advanceTimersByTime(30000));
        expect((capturedProps.sidebar as { showSupportPulse: boolean }).showSupportPulse).toBe(false);

        rerender(<AppLayout {...defaultProps} isFilterPanelOpen />);
        rerender(<AppLayout {...defaultProps} isFilterPanelOpen={false} />);
        expect(screen.getByTestId('virtual-grid').getAttribute('data-suspend-resize-layout')).toBe('true');
        unmount();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('routes maintenance actions and explicit recovery targets', async () => {
        const setViewingImageId = vi.fn();
        const handleUpdateNotes = vi.fn();
        const openMetadataRecovery = vi.fn();
        render(
            <AppLayout
                {...defaultProps}
                viewMode="maintenance"
                setViewingImageId={setViewingImageId}
                handlers={{ handleUpdateNotes }}
                actions={{ openMetadataRecovery }}
            />
        );
        await screen.findByTestId('maintenance-view');
        const maintenance = capturedProps.maintenance as {
            onViewImage: (id: string) => void;
            onUpdateNotes: (id: string, notes: string) => void;
            onRecoverMetadata: (id: string) => void;
            onToggleFavorite: (id: string) => void;
        };
        maintenance.onViewImage('image-1');
        maintenance.onUpdateNotes('image-1', 'note');
        maintenance.onRecoverMetadata('image-1');
        maintenance.onToggleFavorite('image-1');
        expect(setViewingImageId).toHaveBeenCalledWith('image-1');
        expect(handleUpdateNotes).toHaveBeenCalledWith('image-1', 'note');
        expect(openMetadataRecovery).toHaveBeenCalledWith('image-1');
        // The gallery's own favorite action ignores an image only Maintenance holds (#711).
        expect(defaultProps.toggleFavorite).toHaveBeenCalledWith('image-1');
    });

    it('wires timeline and pinned-shelf image interactions', () => {
        const pinned = { id: 'pinned', filename: 'p.png', timestamp: 1, isPinned: true } as AIImage;
        const regular = { id: 'regular', filename: 'r.png', timestamp: 2, isPinned: false } as AIImage;
        searchState.value.images = [pinned, regular];
        const handleImageClick = vi.fn();
        const handlePinImage = vi.fn();
        const setContextMenu = vi.fn();
        const gridView = render(
            <AppLayout
                {...defaultProps}
                filters={{ collectionId: 'collection-1', pinnedOnly: false }}
                handleImageClick={handleImageClick}
                actions={{ handlePinImage }}
                handlers={{ setContextMenu }}
                modals={{ isPinnedShelfCollapsed: false, setIsPinnedShelfCollapsed: vi.fn() }}
            />
        );
        const shelf = capturedProps.pinnedShelf as {
            onImageClick: (event: React.MouseEvent, id: string, index: number) => void;
            onToggleFavorite: (event: React.MouseEvent, id: string) => void;
            onContextMenu: (event: { clientX: number; clientY: number }, id: string) => void;
        };
        shelf.onImageClick({} as React.MouseEvent, 'pinned', 0);
        shelf.onToggleFavorite({} as React.MouseEvent, 'pinned');
        shelf.onContextMenu({ clientX: 2, clientY: 3 }, 'pinned');
        expect(handleImageClick).toHaveBeenCalled();
        expect(defaultProps.toggleFavorite).toHaveBeenCalledWith('pinned');
        expect(setContextMenu).toHaveBeenCalledWith({ x: 2, y: 3, imageId: 'pinned' });
        gridView.unmount();

        render(
            <AppLayout
                {...defaultProps}
                viewMode="timeline"
                handleImageClick={handleImageClick}
                actions={{ handlePinImage }}
                handlers={{ setContextMenu }}
            />
        );
        const timeline = capturedProps.timeline as {
            onImageClick: (event: React.MouseEvent, id: string, index: number) => void;
            onToggleFavorite: (event: React.MouseEvent, id: string) => void;
            onTogglePin: (event: React.MouseEvent, id: string) => void;
            onContextMenu: (event: { clientX: number; clientY: number }, id: string) => void;
        };
        timeline.onImageClick({} as React.MouseEvent, 'regular', 1);
        timeline.onToggleFavorite({} as React.MouseEvent, 'regular');
        timeline.onTogglePin({} as React.MouseEvent, 'regular');
        timeline.onTogglePin({} as React.MouseEvent, 'missing');
        timeline.onContextMenu({ clientX: 4, clientY: 5 }, 'regular');
        expect(handlePinImage).toHaveBeenCalledWith('regular', true);
        expect(setContextMenu).toHaveBeenCalledWith({ x: 4, y: 5, imageId: 'regular' });
    });

    it('routes selection-bar commands according to confirmation settings', () => {
        const openModal = vi.fn();
        const executeDelete = vi.fn();
        const handleOpenCollectionModal = vi.fn();
        const modals = { openModal };
        const actions = {
            executeDelete,
            handleBulkFavorite: vi.fn(),
            handleBulkPin: vi.fn(),
            handleBulkMask: vi.fn(),
        };
        render(<AppLayout {...defaultProps} modals={modals} actions={actions} handleOpenCollectionModal={handleOpenCollectionModal} />);
        const selection = capturedProps.selectionBar as {
            onDelete: () => void;
            onExport: () => void;
            onAddToCollection: () => void;
            onCompare: () => void;
        };
        selection.onDelete();
        selection.onExport();
        selection.onAddToCollection();
        selection.onCompare();
        expect(openModal).toHaveBeenCalledWith('deleteConfirm');
        expect(openModal).toHaveBeenCalledWith('export');
        expect(openModal).toHaveBeenCalledWith('compare');
        expect(handleOpenCollectionModal).toHaveBeenCalledWith('add');
        expect(executeDelete).not.toHaveBeenCalled();
    });

    it('covers fallback layout keys, smart thumbnails, loading, and immediate deletion', () => {
        const originalStore = useSettingsStore.getState();
        useSettingsStore.setState({
            settings: { ...originalStore.settings, thumbnailSize: undefined as unknown as number, confirmDelete: false },
        });
        searchState.value.images = [
            {
                id: 'smart-image',
                filename: 'smart.png',
                timestamp: 1,
                isPinned: false,
            } as AIImage,
        ];
        searchState.value.isLoadingMore = true;
        const executeDelete = vi.fn();
        render(
            <AppLayout
                {...defaultProps}
                filters={{ collectionId: 'collection-1', pinnedOnly: true, showIntermediates: true }}
                activeCollection={null}
                activeSmartCollection={{ id: 'smart-1', thumbnail: 'smart-image' }}
                actions={{ executeDelete }}
            />
        );

        expect(screen.getByTestId('virtual-grid').getAttribute('data-transition-key')).toContain('default-size');
        expect(screen.getByTestId('virtual-grid').getAttribute('data-transition-key')).toContain('pinned-only');
        expect(screen.getByTestId('virtual-grid').getAttribute('data-transition-key')).toContain('show-intermediates');
        expect(document.querySelector('.animate-spin')).toBeTruthy();
        const item = capturedProps.gridItem as { isThumbnail: boolean };
        expect(item.isThumbnail).toBe(true);
        const selection = capturedProps.selectionBar as { onDelete: () => void };
        selection.onDelete();
        expect(executeDelete).toHaveBeenCalled();
        useSettingsStore.setState({ settings: originalStore.settings });
    });
});
