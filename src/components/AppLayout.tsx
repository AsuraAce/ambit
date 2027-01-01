import * as React from 'react';
import { AppSidebar } from '../features/collections/components/AppSidebar';
import { AppHeader } from './ui/AppHeader';
import { SelectionBar } from '../features/library/components/SelectionBar';
import { FilterPanel } from '../features/filters/components/FilterPanel';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { GridSkeleton } from '../features/library/components/GridSkeleton';
import { PinnedShelf } from '../features/library/components/PinnedShelf';
import { TimelineView } from '../features/library/components/TimelineView';
import { VirtualGrid, type VirtualGridHandle } from '../features/library/components/VirtualGrid';
import { GridItem } from '../features/library/components/GridItem';
import { ActivityDock } from './ui/ActivityDock';
import {
    AIImage,
    Collection,
    ContextMenuState,
    FilterState,
    LayoutMode,
    SmartCollection,
    SortOption,
    ToastMessage,
    ViewMode,
    type SourceKind,
} from '../types';
import { Search } from 'lucide-react';
import { useSearch } from '../contexts/SearchContext';
import { useSettingsStore } from '../stores/settingsStore';
import { useCollectionStore } from '../stores/collectionStore';
import { useLibraryStore } from '../stores/libraryStore';
import { useProgressListeners } from '../hooks/useProgressListeners';
import { setupGlobalLogging } from '../utils/logger';
import { isCollectionThumbnailImage } from '../utils/thumbnailUtils';
import { showsPinnedShelf } from '../utils/pinnedShelf';
import type { useAppActions } from '../hooks/useAppActions';
import type { useAppHandlers } from '../hooks/useAppHandlers';
import type { useCollectionOperations } from '../hooks/useCollectionOperations';
import type { useFileOperations } from '../hooks/useFileOperations';
import type { useModalManager } from '../hooks/useModalManager';
import { PrivacyProtectionGate } from './ui/PrivacyProtectionGate';
import { getEffectiveMaskedKeywords } from '../utils/maskingUtils';
import LibraryLoadError from '../features/library/components/LibraryLoadError';
import { LibraryLoadNotice } from '../features/library/components/LibraryLoadNotice';
import { isOwnerSwitchPending, useInvokeOwnerScopeStore } from '../stores/invokeOwnerScopeStore';
import { OwnerSwitchPill } from './ui/OwnerSwitchPill';

setupGlobalLogging();

const StatsDashboard = React.lazy(() => import('./ui/Charts').then((module) => ({ default: module.StatsDashboard })));
const MaintenanceView = React.lazy(() =>
    import('../features/maintenance/components/MaintenanceView').then((module) => ({ default: module.MaintenanceView }))
);
const LibraryEmptyState = React.lazy(() => import('../features/library/components/LibraryEmptyState'));
const FILTER_PANEL_LAYOUT_TRANSITION_MS = 540;
const STALE_IMAGES_MESSAGES = {
    refresh: 'This view could not refresh and may be out of date.',
    search: 'Images could not load. The images shown are from before your last change.',
};

const ViewLoadingFallback = () => (
    <div className="h-full w-full flex items-center justify-center">
        <div className="h-8 w-8 rounded-full border-2 border-sage-500/20 border-t-sage-500 animate-spin" />
    </div>
);

const LibraryEmptyStateContainer = ({ onImport }: { onImport: () => void }) => {
    // Isolate progress subscriptions so populated virtual grids do not rerender for
    // every import update while keeping the store in the existing startup chunk.
    const isImporting = useLibraryStore((state) => state.isImporting);
    const importMessage = useLibraryStore((state) => state.importProgress?.message);

    return (
        <React.Suspense fallback={<ViewLoadingFallback />}>
            <LibraryEmptyState isImporting={isImporting} importMessage={importMessage} onImport={onImport} />
        </React.Suspense>
    );
};

interface GridLayoutPosition {
    x: number;
    y: number;
    width: number;
    height: number;
}

type AddToast = (message: string, type?: ToastMessage['type']) => void;
type AppHandlers = ReturnType<typeof useAppHandlers> & {
    setContextMenu: React.Dispatch<React.SetStateAction<ContextMenuState | null>>;
};

interface AppLayoutProps {
    // Sidebar Props
    isInvokeCollectionCatchupPending?: boolean;
    forcePrivacyProtectionGate?: boolean;
    filters: FilterState;
    setFilters: React.Dispatch<React.SetStateAction<FilterState>>;
    isFilterPanelOpen: boolean;
    setIsFilterPanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
    colOps: ReturnType<typeof useCollectionOperations>;
    setExportIds: React.Dispatch<React.SetStateAction<Set<string>>>;
    modals: ReturnType<typeof useModalManager>;
    addToast: AddToast;

    // Header & Main View Props
    viewMode: ViewMode;
    changeViewMode: (mode: ViewMode) => void;
    searchProps: React.ComponentProps<typeof AppHeader>['searchProps'];
    layoutMode: LayoutMode;
    setLayoutMode: (mode: LayoutMode) => void;
    sortOption: SortOption;
    setSortOption: (opt: SortOption) => void;
    displayedCount: number | null;
    scopeTotal: number | null;
    scopeName: string;
    isFiltering: boolean;
    fileOps: ReturnType<typeof useFileOperations>;
    onOpenImportModal: () => void;
    clearAllFilters: () => void;
    workspaceRef: React.RefObject<HTMLElement | null>;

    // Grid/View Props
    // Grid/View Props
    scrollContainerRef: React.RefObject<HTMLDivElement | null>;
    images: AIImage[];
    modelOptions?: readonly string[];
    handlers: AppHandlers;
    setViewingImageId: (id: string | null) => void;
    onMaintenanceViewerOpenChange: (isOpen: boolean) => void;
    onOpenReferencedImage: (imageId: string) => Promise<boolean>;
    onViewerSearch: (term: string) => void;
    isViewerShortcutBlocked: boolean;
    /** An image or video viewer covers the app; an owner switch keeps its dock entry above it. */
    isViewerOpen: boolean;
    onSetImageKind: (id: string, sourceKindOverride: SourceKind | null) => Promise<void>;
    toggleFavorite: (id: string) => void | Promise<void>;
    actions: ReturnType<typeof useAppActions>;
    availableTags: string[];
    selectedIds: Set<string>;
    handleImageClick: (e: React.MouseEvent, id: string, index: number, callback: (index: number) => void, revealGranted?: boolean) => void;
    setSelectedImageIndex: (index: number | null) => void;
    handleSelectionToggle: (e: React.MouseEvent | undefined, id: string) => void;
    activeCollection: Collection | null | undefined;
    activeSmartCollection: SmartCollection | null | undefined;
    handleRangeSelection: (indices: number[], isAdditive: boolean) => void;
    clearSelection: () => void;
    gridRef: React.RefObject<VirtualGridHandle | null>;
    loadMoreImages: () => void | Promise<void>;
    handleLayoutChange: (c: number, h: number) => void;
    isSearchFocused: boolean;
    setIsSearchFocused: (f: boolean) => void;
    lastSelectedId: string | null;
    handleRemoveFromCollection: () => void;

    handleOpenCollectionModal: (mode: 'add' | 'move') => void;
    onSetCollectionMembership: (imageId: string, collectionId: string, shouldBelong: boolean) => Promise<boolean>;
    onEditCollection: (colId: string) => void;
}

/** Browse only during a user owner switch (#527): what would read the target owner's library waits. */
const OwnerSwitchPausedNote: React.FC<{ detail: string }> = ({ detail }) => (
    <div role="status" className="w-full py-8 text-center text-xs text-gray-500 dark:text-zinc-400">
        <p className="font-semibold text-gray-700 dark:text-zinc-200">Paused while switching</p>
        <p className="mt-1">{detail}</p>
    </div>
);

export const AppLayout: React.FC<AppLayoutProps> = ({
    isInvokeCollectionCatchupPending = false,
    forcePrivacyProtectionGate = false,
    filters,
    setFilters,
    isFilterPanelOpen,
    setIsFilterPanelOpen,
    colOps,
    setExportIds: _setExportIds,
    modals,
    addToast: _addToast,
    viewMode,
    changeViewMode,
    searchProps,
    layoutMode,
    setLayoutMode,
    sortOption,
    setSortOption,
    displayedCount,
    scopeTotal,
    scopeName,
    fileOps,
    onOpenImportModal,
    workspaceRef,
    scrollContainerRef,
    handlers,
    setViewingImageId,
    onMaintenanceViewerOpenChange,
    onOpenReferencedImage,
    onViewerSearch,
    isViewerShortcutBlocked,
    isViewerOpen,
    onSetImageKind,
    modelOptions = [],
    toggleFavorite,
    actions,
    availableTags,
    selectedIds,
    handleImageClick,
    setSelectedImageIndex,
    handleSelectionToggle,
    activeCollection,
    activeSmartCollection,
    handleRangeSelection,
    clearSelection,
    gridRef,
    handleLayoutChange,
    isSearchFocused,
    setIsSearchFocused,
    lastSelectedId,

    handleRemoveFromCollection,
    handleOpenCollectionModal,
    onSetCollectionMembership,
    onEditCollection,
}) => {
    // Hooks
    useProgressListeners();

    // Stores
    const settings = useSettingsStore((s) => s.settings);
    const privacyEnabled = useSettingsStore((s) => s.privacyEnabled);
    const privacyMaskIndexStatus = useSettingsStore((s) => s.privacyMaskIndexStatus);
    // Every selection action changes the library, so the bar waits while an owner switch is pending.
    const ownerSwitchPending = useInvokeOwnerScopeStore(isOwnerSwitchPending);
    const { privacyExposureBlocked: retainedViewPrivacyBlocked } = useSearch();
    // The mask index is rebuilt for the target owner during a switch; the kept view follows its own rule (#527).
    const privacyExposureBlocked =
        forcePrivacyProtectionGate ||
        (ownerSwitchPending ? retainedViewPrivacyBlocked : privacyEnabled && privacyMaskIndexStatus !== 'ready');
    const effectiveMaskedKeywords = getEffectiveMaskedKeywords(settings);

    const _allCollections = useCollectionStore((s) => s.collections);

    // Local State
    const [showSupportPulse, setShowSupportPulse] = React.useState(true);
    const [isFilterPanelLayoutTransitioning, setIsFilterPanelLayoutTransitioning] = React.useState(false);
    const [isSearchDraftPending, setIsSearchDraftPending] = React.useState(false);
    const previousFilterPanelOpenRef = React.useRef(isFilterPanelOpen);
    const filterPanelTransitionTimerRef = React.useRef<number | null>(null);

    React.useEffect(() => {
        const timer = setTimeout(() => {
            setShowSupportPulse(false);
        }, 30000);
        return () => clearTimeout(timer);
    }, []);

    React.useEffect(() => {
        const filterPanelChanged = previousFilterPanelOpenRef.current !== isFilterPanelOpen;
        previousFilterPanelOpenRef.current = isFilterPanelOpen;

        if (!filterPanelChanged) {
            return;
        }

        setIsFilterPanelLayoutTransitioning(true);
        filterPanelTransitionTimerRef.current = window.setTimeout(() => {
            filterPanelTransitionTimerRef.current = null;
            setIsFilterPanelLayoutTransitioning(false);
        }, FILTER_PANEL_LAYOUT_TRANSITION_MS);

        return () => {
            if (filterPanelTransitionTimerRef.current !== null) {
                window.clearTimeout(filterPanelTransitionTimerRef.current);
                filterPanelTransitionTimerRef.current = null;
            }
        };
    }, [isFilterPanelOpen]);

    // Derived
    // Store Access
    const {
        images,
        globalTotal,
        imageCountsFailed,
        imagesFailed,
        retryImages,
        staleImagesReason,
        loadMoreFailed,
        retryLoadMore,
        isFetchingImages,
        sourceKindCounts,
        scopeCounts,
        scopeAvailability,
        scopeResultCount,
        scopeCountsLoading,
        scopeCountsError,
        retryScopeCounts,
        isFiltering,
        clearAllFilters,
        hasMoreImages,
        loadMoreImages,
        isLoadingMore,
    } = useSearch();
    const isSearchPending = isFiltering || isSearchDraftPending;
    const shouldShowSearchSkeleton = isSearchPending && images.length === 0;
    const showsGallery = (viewMode === 'grid' || viewMode === 'timeline') && !privacyExposureBlocked;
    const loadMoreNotice = (
        <LibraryLoadNotice
            placement="end"
            message={loadMoreFailed ? 'More images could not load.' : null}
            isRetrying={isFetchingImages}
            onRetry={retryLoadMore}
        />
    );
    // const images = useSearchStore(s => s.images); // Images available in context
    // const totalImages = useSearchStore(s => s.totalImages);
    // const isFiltering = useSearchStore(s => s.isFiltering);
    // const clearAllFilters = useSearchStore(s => s.clearAllFilters);
    // const fetchData = useSearchStore(s => s.fetchData);

    // Expose actions for debugging/maintenance
    React.useEffect(() => {
        // @ts-expect-error -- window.app is a debug global not in the Window type
        if (!window.app) window.app = {};
        (window as unknown as { app: { actions?: unknown } }).app.actions = actions;
    }, [actions]);

    // Derived loadMore
    // const loadMoreImages = React.useCallback(() => {
    //    fetchData(true, [...collections, ...smartCollections]);
    // }, [collections, smartCollections, fetchData]);

    // --- Performance Logic (Moved from JSX to resolve Rules of Hooks violation) ---
    // Selection reads the images in this shelf-then-grid order (App, orderAsDrawn), so shelf and grid positions index it (#461).
    const showPinnedInShelf = showsPinnedShelf(filters, viewMode);

    const pinnedImages = React.useMemo(() => (showPinnedInShelf ? images.filter((i) => i.isPinned) : []), [showPinnedInShelf, images]);
    const gridItems = React.useMemo(() => (showPinnedInShelf ? images.filter((i) => !i.isPinned) : images), [showPinnedInShelf, images]);
    const pinnedCount = pinnedImages.length;
    const activeThumbnailCollection = activeCollection || activeSmartCollection;
    const isActiveThumbnail = React.useCallback(
        (img: AIImage) => isCollectionThumbnailImage(img, activeThumbnailCollection),
        [activeThumbnailCollection]
    );

    const galleryTransitionKey = React.useMemo(
        () =>
            [
                layoutMode,
                settings.thumbnailSize ?? 'default-size',
                sortOption,
                filters.collectionId ?? 'library',
                filters.mediaType ?? 'all-media',
                filters.favoritesOnly ? 'favorites' : 'all-images',
                filters.pinnedOnly ? 'pinned-only' : 'unpinned-scope',
                filters.showGrids ? 'show-grids' : 'hide-grids',
                filters.showIntermediates ? 'show-intermediates' : 'hide-intermediates',
                filters.showInvokeImageAssets ? 'show-invoke-assets' : 'hide-invoke-assets',
            ].join('|'),
        [
            layoutMode,
            settings.thumbnailSize,
            sortOption,
            filters.collectionId,
            filters.mediaType,
            filters.favoritesOnly,
            filters.pinnedOnly,
            filters.showGrids,
            filters.showIntermediates,
            filters.showInvokeImageAssets,
        ]
    );

    // A newly opened collection, smart collection or Library starts at the top. Without this the
    // browser keeps the previous view's offset, clamped to the skeleton's height (#479). Search,
    // filter and sort changes inside one view keep their scroll position.
    const openedCollectionId = filters.collectionId ?? null;
    const previousOpenedCollectionIdRef = React.useRef(openedCollectionId);
    React.useLayoutEffect(() => {
        if (previousOpenedCollectionIdRef.current === openedCollectionId) return;
        previousOpenedCollectionIdRef.current = openedCollectionId;
        if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
    }, [openedCollectionId, scrollContainerRef]);

    const renderGridItem = React.useCallback(
        (img: AIImage, style: React.CSSProperties, index: number, layout?: GridLayoutPosition) => (
            <GridItem
                key={img.id}
                image={img}
                style={style}
                layoutPos={layout}
                index={index + pinnedCount}
                isSelected={selectedIds.has(img.id)}
                selectedIds={selectedIds}
                maskedKeywords={effectiveMaskedKeywords}
                onClick={(e, id, idx, revealGranted) => handleImageClick(e, id, idx, setSelectedImageIndex, revealGranted)}
                onToggleSelection={handleSelectionToggle}
                onToggleFavorite={(e, id) => toggleFavorite(id)}
                onTogglePin={(e, id) => {
                    const imgFound = images.find((i) => i.id === id);
                    if (imgFound) actions.handlePinImage(id, !imgFound.isPinned);
                }}
                onContextMenu={(e, id) => handlers.setContextMenu({ x: e.clientX, y: e.clientY, imageId: id })}
                isThumbnail={isActiveThumbnail(img)}
            />
        ),
        [
            pinnedCount,
            selectedIds,
            effectiveMaskedKeywords,
            handlers,
            handleImageClick,
            setSelectedImageIndex,
            handleSelectionToggle,
            toggleFavorite,
            images,
            actions,
            isActiveThumbnail,
        ]
    );

    return (
        <div className="flex flex-1 overflow-hidden p-3 gap-3">
            <AppSidebar
                viewMode={viewMode}
                setViewMode={changeViewMode}
                filters={filters}
                setFilters={setFilters}
                isFilterPanelOpen={isFilterPanelOpen}
                setIsFilterPanelOpen={setIsFilterPanelOpen}
                onOpenSettings={() => {
                    modals.setInitialSettingsTab('general');
                    modals.openModal('settings');
                }}
                onOpenShortcuts={() => {
                    modals.setShortcutsModalTab('shortcuts');
                    modals.openModal('shortcuts');
                }}
                onOpenDonation={() => modals.openModal('donation')}
                showSupportPulse={showSupportPulse}
            />

            <FilterPanel
                isInvokeCollectionCatchupPending={isInvokeCollectionCatchupPending}
                filters={filters}
                setFilters={setFilters}
                filteredImages={images}
                onCreateCollection={colOps.createCollection}
                onSaveSmartCollection={colOps.saveSmartCollection}
                onDeleteSmartCollection={colOps.deleteSmartCollection}
                onDropOnCollection={async (colId, data) => {
                    try {
                        const ids = JSON.parse(data) as unknown;
                        if (Array.isArray(ids)) {
                            await colOps.addImagesToCollection(ids as string[], colId);
                        }
                    } catch (e) {
                        console.error('Drop failed', e);
                    }
                }}
                onRenameCollection={colOps.renameCollection}
                onDeleteCollection={(id) => {
                    modals.setCollectionToDelete(id);
                    modals.openModal('deleteCollection');
                }}
                onToggleArchiveCollection={colOps.toggleArchiveCollection}
                onTogglePinCollection={colOps.togglePinCollection}
                onSetCollectionColor={colOps.setCollectionColor}
                onPlayCollection={(id) => {
                    setFilters((f) => ({ ...f, collectionId: id }));
                    modals.setSlideshowShuffle(false);
                    modals.openModal('slideshow');
                }}
                onExportCollection={(id) => {
                    setFilters((f) => ({ ...f, collectionId: id }));
                    modals.openModal('export');
                }}
                onResetCollectionThumbnail={colOps.resetCollectionThumbnail}
                onEditCollection={onEditCollection}
                onUpdateCollectionFilters={colOps.updateCollectionFilters}
                onOpenResourceFolders={() => {
                    modals.setInitialSettingsTab('folders');
                    modals.openModal('settings');
                }}
                isVisible={isFilterPanelOpen}
            />

            <main
                ref={workspaceRef}
                tabIndex={-1}
                aria-label="Library workspace"
                className="flex-1 flex flex-col min-w-0 bg-white dark:bg-zinc-900/95 backdrop-blur-xl rounded-2xl shadow-2xl shadow-black/20 border border-zinc-200 dark:border-white/10 overflow-hidden relative outline-none"
            >
                <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(circle_at_50%_0%,rgba(139,174,124,0.08),transparent_70%)] dark:bg-[radial-gradient(circle_at_50%_0%,rgba(139,174,124,0.15),transparent_60%)] z-10" />

                {isSearchFocused && searchProps.isAiSearchEnabled && (
                    <div
                        className="absolute inset-0 z-40 bg-black/60 backdrop-blur-sm animate-in fade-in duration-300"
                        onClick={() => {
                            searchProps.inputRef.current?.blur();
                            setIsSearchFocused(false);
                        }}
                    />
                )}

                {/* Browse only during a user owner switch (#527): the header pauses what would query the target owner. */}
                <AppHeader
                    viewMode={viewMode}
                    filters={filters}
                    setFilters={setFilters}
                    searchProps={searchProps}
                    layoutMode={layoutMode}
                    setLayoutMode={setLayoutMode}
                    sortOption={sortOption}
                    setSortOption={setSortOption}
                    displayedCount={displayedCount}
                    isCountUnavailable={staleImagesReason === 'search' || imageCountsFailed}
                    totalCount={scopeTotal}
                    scopeName={scopeName}
                    sourceKindCounts={sourceKindCounts ?? { all: 0, generated: 0, photograph: 0, other: 0 }}
                    scopeCounts={scopeCounts}
                    scopeAvailability={scopeAvailability}
                    scopeResultCount={scopeResultCount}
                    scopeCountsLoading={scopeCountsLoading}
                    scopeCountsError={scopeCountsError}
                    retryScopeCounts={retryScopeCounts}
                    isFiltering={isSearchPending}
                    onSearchDraftPendingChange={setIsSearchDraftPending}
                    onImport={onOpenImportModal}
                    onSlideshow={() => {
                        modals.setSlideshowShuffle(false);
                        modals.openModal('slideshow');
                    }}
                    clearAllFilters={clearAllFilters}
                    browseOnly={ownerSwitchPending}
                />

                {/* Outside the scroll container, so the grid keeps its scroll position and measurements. */}
                <LibraryLoadNotice
                    placement="above"
                    message={showsGallery && staleImagesReason ? STALE_IMAGES_MESSAGES[staleImagesReason] : null}
                    isRetrying={isFetchingImages && !isLoadingMore}
                    onRetry={retryImages}
                />

                <div className="flex-1 flex overflow-hidden min-h-0 relative">
                    <OwnerSwitchPill />
                    <div
                        ref={scrollContainerRef}
                        className={`flex-1 ${viewMode === 'grid' ? 'overflow-y-scroll overflow-x-hidden custom-scrollbar' : 'overflow-hidden'}`}
                    >
                        {privacyExposureBlocked ? (
                            <PrivacyProtectionGate
                                onOpenSettings={() => {
                                    modals.setInitialSettingsTab('privacy');
                                    modals.openModal('settings');
                                }}
                            />
                        ) : (
                            <ErrorBoundary>
                                {ownerSwitchPending && (viewMode === 'dashboard' || viewMode === 'maintenance') ? (
                                    <OwnerSwitchPausedNote detail="This view returns after the switch." />
                                ) : viewMode === 'dashboard' ? (
                                    <React.Suspense fallback={<ViewLoadingFallback />}>
                                        <StatsDashboard
                                            images={images}
                                            onFilter={(t, v) => {
                                                if (t === 'model') {
                                                    setFilters((p) => ({
                                                        ...p,
                                                        models: p.models.includes(v) ? p.models : [...p.models, v],
                                                    }));
                                                }
                                                changeViewMode('grid');
                                            }}
                                        />
                                    </React.Suspense>
                                ) : viewMode === 'maintenance' ? (
                                    <React.Suspense fallback={<ViewLoadingFallback />}>
                                        <MaintenanceView
                                            images={images}
                                            onResolveDuplicate={handlers.handleResolveDuplicate}
                                            onRestoreImages={handlers.handleRestoreImages}
                                            onSetIntermediate={handlers.handleSetIntermediate}
                                            onRemoveFromLibrary={handlers.handleRemoveFromLibrary}
                                            onDeleteFile={handlers.handleDeleteFile}
                                            onEmptyTrash={handlers.handleEmptyTrash}
                                            onViewImage={(id) => setViewingImageId(id)}
                                            onRegenerateThumbnails={fileOps.regenerateThumbnails}
                                            maskedKeywords={effectiveMaskedKeywords}
                                            onUpdatePrompt={handlers.handleUpdatePrompt}
                                            onUpdateNegativePrompt={handlers.handleUpdateNegativePrompt}
                                            onUpdateModel={handlers.handleUpdateModel}
                                            onUpdateTool={handlers.handleUpdateTool}
                                            onUpdateGenerationMode={(id, mode) => handlers.handleUpdateVideoGenerationMode(id, mode)}
                                            onSetImageKind={onSetImageKind}
                                            onUpdateNotes={(id, n) => {
                                                void handlers.handleUpdateNotes(id, n); /* rolls back and toasts on failure */
                                            }}
                                            onRevertMetadata={handlers.handleRevertMetadata}
                                            onSearch={(term) => {
                                                onViewerSearch(term);
                                                changeViewMode('grid');
                                            }}
                                            onOpenSettings={() => {
                                                modals.setInitialSettingsTab('intelligence');
                                                modals.openModal('settings');
                                            }}
                                            onRecoverMetadata={(targetId) => {
                                                actions.openMetadataRecovery(targetId);
                                            }}
                                            onToggleFavorite={(id) => toggleFavorite(id)}
                                            onTogglePin={actions.handlePinImage}
                                            onSetCollectionMembership={onSetCollectionMembership}
                                            availableTags={availableTags}
                                            onViewerOpenChange={onMaintenanceViewerOpenChange}
                                            onOpenReferencedImage={onOpenReferencedImage}
                                            isShortcutBlocked={isViewerShortcutBlocked}
                                            modelOptions={modelOptions}
                                        />
                                    </React.Suspense>
                                ) : images.length > 0 || isSearchPending ? (
                                    <>
                                        {shouldShowSearchSkeleton ? (
                                            <GridSkeleton layout={layoutMode} />
                                        ) : viewMode === 'timeline' ? (
                                            <TimelineView
                                                images={images}
                                                selectedIds={selectedIds}
                                                thumbnailSize={settings.thumbnailSize}
                                                sortOption={sortOption}
                                                maskedKeywords={effectiveMaskedKeywords}
                                                onImageClick={(e, id, index, revealGranted) =>
                                                    handleImageClick(e, id, index, setSelectedImageIndex, revealGranted)
                                                }
                                                onSelectionToggle={handleSelectionToggle}
                                                onToggleFavorite={(e, id) => {
                                                    void Promise.resolve(toggleFavorite(id)).catch((error) =>
                                                        console.error('[Favorite] Toggle failed', error)
                                                    );
                                                }}
                                                onTogglePin={(e, id) => {
                                                    const img = images.find((i) => i.id === id);
                                                    if (img) actions.handlePinImage(id, !img.isPinned);
                                                }}
                                                onContextMenu={(e, id) =>
                                                    handlers.setContextMenu({ x: e.clientX, y: e.clientY, imageId: id })
                                                }
                                                onRangeSelection={handleRangeSelection}
                                                onBackgroundClick={clearSelection}
                                                hasMoreImages={hasMoreImages}
                                                isLoadingMore={isLoadingMore && !loadMoreFailed}
                                                onLoadMore={loadMoreImages}
                                                endNotice={loadMoreNotice}
                                            />
                                        ) : (
                                            <>
                                                {showPinnedInShelf && (
                                                    <PinnedShelf
                                                        images={pinnedImages}
                                                        isCollapsed={modals.isPinnedShelfCollapsed}
                                                        onToggleCollapse={() => modals.setIsPinnedShelfCollapsed((p: boolean) => !p)}
                                                        selectedIds={selectedIds}
                                                        maskedKeywords={effectiveMaskedKeywords}
                                                        onImageClick={(e, id, index, revealGranted) =>
                                                            handleImageClick(e, id, index, setSelectedImageIndex, revealGranted)
                                                        }
                                                        onToggleSelection={handleSelectionToggle}
                                                        onToggleFavorite={(e, id) => toggleFavorite(id)}
                                                        onTogglePin={(e, id) => {
                                                            const img = images.find((i) => i.id === id);
                                                            if (img) actions.handlePinImage(id, !img.isPinned);
                                                        }}
                                                        onContextMenu={(e, id) =>
                                                            handlers.setContextMenu({ x: e.clientX, y: e.clientY, imageId: id })
                                                        }
                                                        thumbnailSize={settings.thumbnailSize}
                                                        isActiveThumbnail={isActiveThumbnail}
                                                        onRangeSelection={handleRangeSelection}
                                                        onBackgroundClick={clearSelection}
                                                    />
                                                )}
                                                <VirtualGrid<AIImage>
                                                    ref={gridRef}
                                                    items={gridItems}
                                                    layout={layoutMode}
                                                    minItemWidth={settings.thumbnailSize}
                                                    gap={16}
                                                    padding={24}
                                                    scrollContainerRef={scrollContainerRef}
                                                    onEndReached={loadMoreImages}
                                                    getItemRatio={(img) => {
                                                        const w = img.width || 1;
                                                        const h = img.height || 1;
                                                        return w / h;
                                                    }}
                                                    onLayoutChange={handleLayoutChange}
                                                    onRangeSelection={(indices, isAdditive) => {
                                                        const globalIndices = indices.map((idx) => idx + pinnedCount);
                                                        handleRangeSelection(globalIndices, isAdditive);
                                                    }}
                                                    onBackgroundClick={clearSelection}
                                                    renderItem={renderGridItem}
                                                    transitionKey={galleryTransitionKey}
                                                    suspendResizeLayout={isFilterPanelLayoutTransitioning}
                                                />
                                                {loadMoreNotice}
                                                {isLoadingMore && !loadMoreFailed && (
                                                    <div className="w-full py-8 flex justify-center items-center">
                                                        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-sage-500"></div>
                                                    </div>
                                                )}
                                                {ownerSwitchPending && images.length < (displayedCount ?? 0) && (
                                                    <OwnerSwitchPausedNote detail="More images load after the switch." />
                                                )}
                                            </>
                                        )}
                                    </>
                                ) : imagesFailed ? (
                                    <LibraryLoadError onRetry={retryImages} />
                                ) : loadMoreFailed ? (
                                    // Every loaded image was removed, and the next ones did not load: the view is not empty.
                                    loadMoreNotice
                                ) : globalTotal === 0 ? (
                                    <LibraryEmptyStateContainer onImport={onOpenImportModal} />
                                ) : globalTotal === null && !imageCountsFailed ? null : ( // Until the library total arrives, an empty page cannot tell an empty library from no matches; if it cannot be read, no matches is the useful answer.
                                    <div className="h-full flex flex-col items-center justify-center text-gray-500 p-8 text-center max-w-md mx-auto">
                                        <div className="p-6 bg-zinc-100 dark:bg-white/5 rounded-full mb-6 border border-zinc-200 dark:border-white/5 opacity-50">
                                            <Search className="w-12 h-12 text-zinc-400 dark:text-zinc-500" />
                                        </div>
                                        <h3 className="text-2xl font-bold mb-3 text-gray-800 dark:text-gray-100">No Matches Found</h3>
                                        <p className="text-gray-500 dark:text-gray-400 mb-8 leading-relaxed">
                                            We couldn't find any images matching your current filters. Try adjusting your search or clearing
                                            filters.
                                        </p>
                                        <button
                                            onClick={clearAllFilters}
                                            className="px-8 py-3.5 bg-zinc-800 dark:bg-white/10 hover:bg-zinc-700 dark:hover:bg-white/20 text-white rounded-2xl font-bold transition-all hover:scale-105 active:scale-95 flex items-center gap-2"
                                        >
                                            Clear filters
                                        </button>
                                    </div>
                                )}
                            </ErrorBoundary>
                        )}
                    </div>
                </div>

                {!privacyExposureBlocked && !ownerSwitchPending && (
                    <SelectionBar
                        selectedIds={selectedIds}
                        filteredImages={images}
                        lastSelectedId={lastSelectedId}
                        isExporting={fileOps.isExporting}
                        confirmDelete={settings.confirmDelete}
                        maskedKeywords={effectiveMaskedKeywords}
                        onClearSelection={clearSelection}
                        onDelete={settings.confirmDelete ? () => modals.openModal('deleteConfirm') : actions.executeDelete}
                        onExport={() => modals.openModal('export')}

                        onAddToCollection={() => handleOpenCollectionModal('add')}
                        onToggleFavorite={actions.handleBulkFavorite}
                        onTogglePin={actions.handleBulkPin}
                        onToggleMask={actions.handleBulkMask}
                        onSetImageKind={(sourceKindOverride) =>
                            actions.handleSetImageSourceKind(Array.from(selectedIds), sourceKindOverride)
                        }
                        onCompare={() => modals.openModal('compare')}
                        activeCollectionId={filters.collectionId}
                        onRemoveFromCollection={handleRemoveFromCollection}
                    />
                )}

                <ActivityDock isViewerOpen={isViewerOpen} />
            </main>
        </div>
    );
};
