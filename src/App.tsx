import * as React from 'react';
import { useState, useEffect, useRef, useCallback } from 'react';
import { AnimatePresence } from 'framer-motion';
import { useQueryClient } from '@tanstack/react-query';
import { AppLayout } from './components/AppLayout';
import { GlobalModals } from './components/GlobalModals';
import { AppContextMenu } from './components/ui/AppContextMenu';
import { OnboardingWizard, type OnboardingSettingsUpdate } from './components/ui/OnboardingWizard';
import { ImportModal } from './components/ui/ImportModal';
import { TitleBar } from './components/ui/TitleBar';
import { DragOverlay } from './components/ui/DragOverlay';
import { InvokeOwnerScopeGate } from './components/ui/InvokeOwnerScopeGate';
import { InvokeOwnerScopeOfflineBanner } from './components/ui/InvokeOwnerScopeOfflineBanner';
import { useToast } from './hooks/useToast';
import { useSearch } from './contexts/SearchContext';
import { useSettingsStore } from './stores/settingsStore';
import { useCollectionStore } from './stores/collectionStore';
import { getCollectionCount } from './utils/collectionCount';
import { orderAsDrawn, showsPinnedShelf } from './utils/pinnedShelf';
import { useLibraryStore } from './stores/libraryStore';
import { isOwnerSwitchPending, useInvokeOwnerScopeStore } from './stores/invokeOwnerScopeStore';
import { invokeSyncTrace } from './utils/invokeSyncTrace';
import { useAppHandlers } from './hooks/useAppHandlers';
import { VirtualGridHandle } from './features/library/components/VirtualGrid';
import {
    ViewMode,
    LayoutMode,
    AIImage,
    ContextMenuState,
    Collection,
    SmartCollection,
    isVideoAsset,
    type InvokeOwnerSelection,
} from './types';

// Hooks
import { useSelection } from './hooks/useSelection';
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts';
import { useAiSearchLogic } from './hooks/useAiSearchLogic';
import { useFileOperations } from './hooks/useFileOperations';
import { useCollectionOperations } from './hooks/useCollectionOperations';
import { useTheme } from './hooks/useTheme';
import { useTimeline } from './hooks/useTimeline';
import { useDragDrop } from './hooks/useDragDrop';
import { useDropImport } from './hooks/useDropImport';
import { useFolderMonitor } from './hooks/useFolderMonitor';
import { useModalManager } from './hooks/useModalManager';
import { useAppActions } from './hooks/useAppActions';
import { useAppUpdater } from './hooks/useAppUpdater';
import { useAppVersion } from './hooks/useAppVersion';
import { useThumbnailQueue } from './hooks/useThumbnailQueue';
import { useMetadataRefresh, useMetadataRefreshPause } from './hooks/useMetadataRefresh';
import { useOwnerScopeTransitionPresentation } from './hooks/useOwnerScopeTransitionPresentation';
import { useDelayedBusyPresentation } from './hooks/useDelayedBusyPresentation';
import { useSync } from './contexts/SyncContext';
import { useWatchers } from './contexts/WatcherContext';
import { derivePromptHighlightSpec } from './features/viewer/utils/searchHighlights';
import { settingsPersistenceCoordinator } from './utils/settingsPersistenceCoordinator';
import { pickVideoPaths } from './services/videoService';
import { pickLibraryFiles } from './services/assetScope';
import { getImageWithFullMetadata } from './services/db/imageRepo';
import { INVOKE_REFERENCE_QUERY_KEY } from './services/db/invokeReferenceRepo';
import type { ActiveImageStateAdapter } from './hooks/activeImageState';
import { changeImages, useLoadedImages, type LoadedImageHolder } from './utils/loadedImages';
import { getEffectiveMaskedKeywords, isImageMasked } from './utils/maskingUtils';
import { useLibraryModelOptions } from './features/viewer/hooks/useLibraryModelOptions';
import { startupDiagnostics } from './utils/startupDiagnostics';
import { commands } from './bindings';
import { isTauriRuntime } from './services/runtime';

const LazyImageViewer = React.lazy(() =>
    import('./features/viewer/components/ImageViewer').then((module) => ({ default: module.ImageViewer }))
);
const LazyVideoViewer = React.lazy(() =>
    import('./features/viewer/components/VideoViewer').then((module) => ({ default: module.VideoViewer }))
);
// Each viewer waits for its code in a boundary of its own. Under a shared one, the first video's load hides the image
// viewer that is fading out; its fade then never ends, and AnimatePresence keeps both viewers open (#663).
const ImageViewer: React.FC<React.ComponentProps<typeof LazyImageViewer>> = (props) => (
    <React.Suspense fallback={null}>
        <LazyImageViewer {...props} />
    </React.Suspense>
);
const VideoViewer: React.FC<React.ComponentProps<typeof LazyVideoViewer>> = (props) => (
    <React.Suspense fallback={null}>
        <LazyVideoViewer {...props} />
    </React.Suspense>
);
const UpdateDialog = React.lazy(() => import('./components/ui/UpdateDialog').then((module) => ({ default: module.UpdateDialog })));
const STARTUP_PREPARATION_REVEAL_DELAY_MS = 700;
const STARTUP_PREPARATION_MIN_VISIBLE_MS = 500;
const OWNER_SWITCH_DETAILS_MESSAGE = 'Full details return after the switch.';

interface RetainedLibraryPresentation {
    images: AIImage[];
    totalImages: number | null;
    scopeTotal: number | null;
    scopeName: string;
    availableTags: string[];
    activeCollection: Collection | null;
    activeSmartCollection: SmartCollection | null;
}

const dismissStaticLoader = (immediate = false) => {
    const loader = document.getElementById('static-loading');
    if (!loader || loader.dataset.ambitDismissed === 'true') return;
    if (loader.dataset.ambitFatal === 'true') return;

    loader.dataset.ambitDismissed = 'true';
    startupDiagnostics.mark('splash');
    loader.style.pointerEvents = 'none';

    if (immediate) {
        loader.remove();
        return;
    }

    loader.style.opacity = '0';

    window.setTimeout(() => {
        if (loader.dataset.ambitFatal === 'true') return;
        loader.remove();
    }, 500);
};

const NO_IMAGES: AIImage[] = [];

export default function App() {
    const { addToast } = useToast();
    const queryClient = useQueryClient();
    const modals = useModalManager();
    const appVersion = useAppVersion();
    const modelOptions = useLibraryModelOptions();

    // --- Interaction State ---
    const [viewMode, setViewMode] = useState<ViewMode>('grid');
    const [isFilterPanelOpen, setIsFilterPanelOpen] = useState(true);
    const [selectedImageIndex, setSelectedImageIndexState] = useState<number | null>(null);
    const [viewingImageId, setViewingImageIdState] = useState<string | null>(null);
    const [viewerSessionImages, setViewerSessionImages] = useState<AIImage[] | null>(null);
    const [viewerRevealGrantId, setViewerRevealGrantId] = useState<string | null>(null);
    const [directViewerImage, setDirectViewerImage] = useState<AIImage | null>(null);
    const referenceNavigationRequestRef = useRef(0);
    const [isInitialStartupPresentation, setIsInitialStartupPresentation] = useState(
        () => document.getElementById('static-loading') !== null
    );
    const [isMaintenanceViewerOpen, setIsMaintenanceViewerOpen] = useState(false);
    const [_showSupportPulse, setShowSupportPulse] = useState(true);
    const [isSearchFocused, setIsSearchFocused] = useState(false);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    const [exportIds, setExportIds] = useState<Set<string>>(new Set());
    // The images a right-click opened the collection dialog for; null when it acts on the selection.
    const [collectionActionIds, setCollectionActionIds] = useState<string[] | null>(null);
    const [_gridLayout, setGridLayout] = useState<{ columns: number; rowHeight: number }>({ columns: 1, rowHeight: 200 });

    const [isImportModalOpen, setIsImportModalOpen] = useState(false);
    const [isCompletingOnboarding, setIsCompletingOnboarding] = useState(false);
    const openImportModal = useCallback(() => setIsImportModalOpen(true), []);

    // --- Store Subscriptions ---
    const isSettingsLoaded = useSettingsStore((s) => s.isLoaded);
    const settings = useSettingsStore((s) => s.settings);
    const privacyMaskIndexStatus = useSettingsStore((s) => s.privacyMaskIndexStatus);
    const isStartupCatchupPending = useLibraryStore((s) => s.isStartupCatchupPending);
    const _geminiApiKey = useSettingsStore((s) => s.geminiApiKey);
    const setSettings = useSettingsStore((s) => s.setSettings);
    const flushSettings = useSettingsStore((s) => s.flushSettings);

    const isCollectionsLoaded = useCollectionStore((s) => s.isLoaded);
    const setOrdinaryCountsReady = useCollectionStore((s) => s.setOrdinaryCountsReady);
    const allCollections = useCollectionStore((s) => s.collections);
    const collections = React.useMemo(() => allCollections.filter((c) => !c.filters), [allCollections]);
    const smartCollections = React.useMemo(() => allCollections.filter((c) => !!c.filters) as SmartCollection[], [allCollections]);
    const refreshCollections = useCollectionStore((s) => s.refreshCollections);

    const {
        images,
        setImages,
        imagesQueryKey,
        filters,
        setFilters,
        sortOption,
        setSortOption,
        totalImages,
        globalTotal,
        isFiltering,
        privacyExposureBlocked,
        imagesFailed,
        isLibraryReady,
        toggleFavorite,
        clearAllFilters,
        recentSearches: _recentSearches,
        setRecentSearches,
        refreshMetadata,
        refreshHiddenAvailability,
    } = useSearch();
    const activeCollectionIdRef = useRef(filters.collectionId);
    const imagesRef = useRef(images);
    const selectedImageIndexRef = useRef(selectedImageIndex);
    const viewingImageIdRef = useRef(viewingImageId);
    const viewerSessionImagesRef = useRef(viewerSessionImages);
    activeCollectionIdRef.current = filters.collectionId;
    imagesRef.current = images;
    selectedImageIndexRef.current = selectedImageIndex;
    viewingImageIdRef.current = viewingImageId;
    viewerSessionImagesRef.current = viewerSessionImages;
    const setSelectedImageIndex = useCallback<React.Dispatch<React.SetStateAction<number | null>>>((value) => {
        const nextIndex = typeof value === 'function' ? value(selectedImageIndexRef.current) : value;
        selectedImageIndexRef.current = nextIndex;
        setSelectedImageIndexState(nextIndex);

        if (nextIndex === null) {
            if (viewingImageIdRef.current === null) {
                viewerSessionImagesRef.current = null;
                setViewerSessionImages(null);
            }
            return;
        }

        setViewerSessionImages((current) => {
            if (current) return current;
            const snapshot = imagesRef.current;
            viewerSessionImagesRef.current = snapshot;
            return snapshot;
        });
    }, []);
    const setViewingImageId = useCallback<React.Dispatch<React.SetStateAction<string | null>>>((value) => {
        const nextId = typeof value === 'function' ? value(viewingImageIdRef.current) : value;
        viewingImageIdRef.current = nextId;
        setViewingImageIdState(nextId);

        if (nextId === null) {
            if (selectedImageIndexRef.current === null) {
                viewerSessionImagesRef.current = null;
                setViewerSessionImages(null);
            }
            return;
        }

        setViewerSessionImages((current) => {
            if (current) return current;
            const snapshot = imagesRef.current;
            viewerSessionImagesRef.current = snapshot;
            return snapshot;
        });
    }, []);
    const viewerImageHolder = React.useMemo<LoadedImageHolder>(
        () => ({
            find: (imageId) =>
                viewerSessionImages?.find((image) => image.id === imageId) ??
                (directViewerImage?.id === imageId ? directViewerImage : undefined),
            update: (change) => {
                setViewerSessionImages((previous) => {
                    if (!previous) return previous;
                    const next = changeImages(previous, change);
                    if (next !== previous) viewerSessionImagesRef.current = next;
                    return next;
                });
                setDirectViewerImage((previous) => previous && change(previous));
            },
        }),
        [directViewerImage, viewerSessionImages]
    );
    useLoadedImages('viewer', viewerImageHolder);
    // For the favorite, pin and delete actions, which do not go through updateLoadedImage yet (#711).
    const activeImageState = React.useMemo<ActiveImageStateAdapter>(
        () => ({
            getImage: (imageId) => images.find((image) => image.id === imageId) ?? viewerImageHolder.find(imageId),
            updateImage: (imageId, updater) => {
                const change = (image: AIImage) => (image.id === imageId ? updater(image) : image);
                setImages((previous) => changeImages(previous, change));
                viewerImageHolder.update(change);
            },
            removeImage: (imageId) => {
                setDirectViewerImage((previous) => (previous?.id === imageId ? null : previous));
                if (viewingImageIdRef.current === imageId) {
                    viewingImageIdRef.current = null;
                    selectedImageIndexRef.current = null;
                    setViewingImageId(null);
                    setSelectedImageIndex(null);
                }
            },
        }),
        [images, setImages, viewerImageHolder, setSelectedImageIndex, setViewingImageId]
    );
    // const images = useSearchStore(s => s.images);
    // const setImages = useSearchStore(s => s.setImages);
    // const filters = useSearchStore(s => s.filters);
    // const setFilters = useSearchStore(s => s.setFilters);
    // const sortOption = useSearchStore(s => s.sortOption);
    // const setSortOption = useSearchStore(s => s.setSortOption);
    // const totalImages = useSearchStore(s => s.totalImages);
    // const globalTotal = useSearchStore(s => s.globalTotal);
    // const isFiltering = useSearchStore(s => s.isFiltering);
    // const toggleFavorite = useSearchStore(s => s.toggleFavorite);
    // const clearAllFilters = useSearchStore(s => s.clearAllFilters);
    // const recentSearches = useSearchStore(s => s.recentSearches);
    // const setRecentSearches = useSearchStore(s => s.setRecentSearches);

    const isLoaded = isSettingsLoaded && isCollectionsLoaded;
    const layoutMode = settings.libraryLayoutMode ?? 'masonry';
    const updater = useAppUpdater({
        addToast,
        autoCheckEnabled: settings.autoCheckForUpdates !== false && import.meta.env.VITE_AMBIT_PERF_HARNESS !== '1',
        isSettingsLoaded,
    });

    // --- UI Logic Hooks ---
    const { toggleTheme } = useTheme(settings.theme, setSettings);
    // Shift-click ranges and drag positions count cards as drawn (pinned shelf first; in the timeline,
    // its groups and sort), so selection reads the list in that order, not load order (#461).
    const isTimeline = viewMode === 'timeline';
    const { groups: timelineGroups } = useTimeline(isTimeline ? images : NO_IMAGES, sortOption);
    const showPinnedShelf = showsPinnedShelf(filters, viewMode);
    const imagesAsDrawn = React.useMemo(
        () => (isTimeline ? timelineGroups.flatMap((group) => group.images) : orderAsDrawn(images, showPinnedShelf)),
        [isTimeline, timelineGroups, images, showPinnedShelf]
    );
    const {
        selectedIds,
        setSelectedIds,
        lastSelectedId,
        setLastSelectedId,
        handleImageClick,
        handleSelectionToggle,
        handleRangeSelection,
        clearSelection,
    } = useSelection(imagesAsDrawn);
    const handleViewerImageClick = useCallback(
        (event: React.MouseEvent, id: string, index: number, setViewerIndex: (nextIndex: number) => void, revealGranted = false) => {
            handleImageClick(event, id, index, () => {
                // A card's position can be counted against another list than the one the viewer opens on
                // (a placeholder page under the pinned shelf, a refresh after the grid drew), so the
                // clicked id picks the image (#456).
                const viewerIndex = (viewerSessionImagesRef.current ?? imagesRef.current).findIndex((image) => image.id === id);
                if (viewerIndex === -1) return;
                setViewerRevealGrantId(revealGranted ? id : null);
                setViewerIndex(viewerIndex);
            });
        },
        [handleImageClick]
    );

    const setAllCollections = useCollectionStore((s) => s.setCollections);
    const refreshCollectionThumbnails = useCollectionStore((s) => s.refreshCollectionThumbnails);
    const { refreshMaintenanceCounts } = useWatchers();

    const handlers = useAppHandlers({ setImages, refreshMaintenanceCounts, refreshHiddenAvailability });

    const [availableTags, setAvailableTags] = useState<string[]>([]);
    const { toggleAiSearch, submitSearch, inputRef, isAiSearchEnabled, isSearchingAi } = useAiSearchLogic({
        filters,
        setFilters,
        settings,
        setRecentSearches,
        availableTags: availableTags,
        onOpenSettings: useCallback(() => {
            modals.setInitialSettingsTab('experiments');
            modals.openModal('settings');
        }, [modals]),
    });

    const fileOps = useFileOperations({
        images,
        setImages,
        refreshCollections,
        refreshCollectionThumbnails,
        settings,
    });

    const colOps = useCollectionOperations({
        collections,
        smartCollections,
        setAllCollections,
        refreshCollections,
        setFilters,
        setImages,
        activeCollectionId: filters.collectionId,
    });

    const actions = useAppActions({
        viewingImageId,
        selectedImageIndex,
        setSelectedImageIndex,
        viewerImages: viewerSessionImages ?? images,
        setViewerSessionImages,
        fileOps,
        selectedIds,
        setSelectedIds,
        lastSelectedId,
        imagesQueryKey,
        modalManager: modals,
        activeImageState,
    });

    const { handleDropFiles } = useDropImport({
        importPaths: fileOps.handleImportPaths,
        importFolders: fileOps.handleImportFolders,
        importWebFiles: fileOps.handleImportFiles,
        monitoredFolders: settings.monitoredFolders,
        setSettings,
    });

    const { isDraggingExternal } = useDragDrop({ onDropFiles: handleDropFiles });

    const {
        startInvokeSync,
        isInvokeSyncActive,
        isLiveSyncing,
        invokeOwnerScopeState,
        selectInvokeOwnerScope,
        retryInvokeOwnerScope,
        waitForOwnerCacheRepair,
        repairOwnerCacheAfterImport,
    } = useSync();
    const isInvokeCollectionCatchupPending =
        Boolean(settings.invokeAiPath?.trim()) &&
        settings.invokeSyncBoards !== false &&
        (isStartupCatchupPending || (isInvokeSyncActive && !isLiveSyncing));
    const clearOwnerScopedView = useCallback(() => {
        referenceNavigationRequestRef.current += 1;
        selectedImageIndexRef.current = null;
        viewingImageIdRef.current = null;
        setSelectedImageIndex(null);
        setViewingImageId(null);
        setDirectViewerImage(null);
        setContextMenu(null);
        setExportIds(new Set());
        setAvailableTags([]);
        clearAllFilters();
        clearSelection();
    }, [clearAllFilters, clearSelection, setSelectedImageIndex, setViewingImageId]);
    const retainedOwnerScope = useInvokeOwnerScopeStore((state) => state.retainedOwnerScope);
    const hasExplicitInvokePreparation = useInvokeOwnerScopeStore(
        (state) =>
            state.operation?.origin === 'user' &&
            !state.operation.viewCommitted &&
            ['preparing', 'cancelling', 'settling'].includes(state.operation.phase)
    );
    const {
        isOwnerScopeAdmitted: isInvokeOwnerScopeAdmittedForRoot,
        isOwnerScopeBlocking: isInvokeOwnerScopeBlocking,
        isRuntimeTransition: isRuntimeOwnerScopeTransition,
        isGateVisible: isRuntimeOwnerScopeGateVisible,
        isRetainingPreviousView: isRetainingPreviousRuntimeView,
        isRetainingOwnerSwitchView,
        selectPresentation: selectOwnerScopePresentation,
    } = useOwnerScopeTransitionPresentation<RetainedLibraryPresentation>({
        configuredRoot: settings.invokeAiPath,
        ownerScopeState: invokeOwnerScopeState,
        isInitialStartupPresentation,
        isExplicitPreparation: hasExplicitInvokePreparation && invokeOwnerScopeState.status === 'applying',
        onClearStaleView: clearOwnerScopedView,
        retainedOwnerScope,
        // Q2 of #527: the swap waits while the viewer or any modal (Settings, every confirm dialog) is open.
        canSwapOwnerView: viewingImageId === null && selectedImageIndex === null && !isMaintenanceViewerOpen && !modals.isAnyModalOpen,
    });
    // A kept previous view is drawn while selection counts positions in the current list, so drag and
    // Shift-click ranges wait until it goes; the switch clears any selection when it ends (#478).
    const handleDrawnRangeSelection = useCallback(
        (selectedIndexes: number[], isAdditive: boolean) => {
            if (isRetainingPreviousRuntimeView) return;
            handleRangeSelection(selectedIndexes, isAdditive);
        },
        [handleRangeSelection, isRetainingPreviousRuntimeView]
    );
    const handleDrawnImageClick = useCallback(
        (event: React.MouseEvent, id: string, index: number, setViewerIndex: (nextIndex: number) => void, revealGranted = false) => {
            if (isRetainingPreviousRuntimeView && event.shiftKey) {
                event.stopPropagation();
                return;
            }
            handleViewerImageClick(event, id, index, setViewerIndex, revealGranted);
        },
        [handleViewerImageClick, isRetainingPreviousRuntimeView]
    );
    const isInvokeOwnerScopeOfflineReady = isInvokeOwnerScopeAdmittedForRoot && invokeOwnerScopeState.status === 'offline_ready';
    const isInvokeOwnerScopeBusy =
        isInvokeOwnerScopeBlocking &&
        (invokeOwnerScopeState.status === 'idle' ||
            invokeOwnerScopeState.status === 'discovering' ||
            invokeOwnerScopeState.status === 'applying');
    // A first page that failed under privacy protection ends preparation; its load error shows with no images (#491).
    const isInitialPrivacyProtectionBusy =
        !isInvokeOwnerScopeBlocking && privacyExposureBlocked && !imagesFailed && privacyMaskIndexStatus !== 'failed';
    const isInitialPrivacyPreparationVisible = useDelayedBusyPresentation(
        isLoaded && isInitialStartupPresentation && isInitialPrivacyProtectionBusy,
        {
            revealDelayMs: STARTUP_PREPARATION_REVEAL_DELAY_MS,
            minimumVisibleMs: STARTUP_PREPARATION_MIN_VISIBLE_MS,
            resetKey: `${settings.invokeAiPath?.trim() || 'unconfigured'}:privacy`,
        }
    );
    const shouldForceInitialPrivacyProtection =
        isInitialStartupPresentation && isInitialPrivacyPreparationVisible && !isInvokeOwnerScopeBlocking;
    const shouldRenderInvokeOwnerScopeGate =
        isInvokeOwnerScopeBlocking &&
        (!isInvokeOwnerScopeBusy || !isInitialStartupPresentation) &&
        (!isRuntimeOwnerScopeTransition || isRuntimeOwnerScopeGateVisible);
    // Optional maintenance must never race owner/privacy preparation or its first safe page.
    const backgroundStartupReady =
        isLoaded &&
        isLibraryReady &&
        !isInitialStartupPresentation &&
        !isInvokeOwnerScopeBlocking &&
        !isRuntimeOwnerScopeTransition &&
        !privacyExposureBlocked;
    useThumbnailQueue(addToast, backgroundStartupReady);
    useMetadataRefresh(backgroundStartupReady);
    useEffect(() => {
        if (!backgroundStartupReady) return;
        if (document.getElementById('static-loading')?.dataset.ambitFatal === 'true') return;
        startupDiagnostics.mark('ready');
        if (isTauriRuntime()) {
            void commands.completeStartup().catch(() => {
                console.warn('[Startup] Could not notify automatic backup that startup is ready.');
            });
        }
    }, [backgroundStartupReady]);
    // Collection counts wait for an owner-cache repair: their long scans compete with it for the
    // database pool, and collections show a pending count until then.
    const isOwnerCacheRepairing = useLibraryStore((s) => s.isOwnerCacheRepairing);
    // Owner switches clear backgroundStartupReady; background owner-cache repairs set isOwnerCacheRepairing.
    useMetadataRefreshPause(!backgroundStartupReady || isOwnerCacheRepairing);
    useEffect(() => {
        setOrdinaryCountsReady(
            backgroundStartupReady && !isOwnerCacheRepairing && document.getElementById('static-loading')?.dataset.ambitFatal !== 'true'
        );
        return () => setOrdinaryCountsReady(false);
    }, [backgroundStartupReady, isOwnerCacheRepairing, setOrdinaryCountsReady]);
    const handleInvokeOwnerSelection = useCallback(
        async (selection: InvokeOwnerSelection) => {
            await selectInvokeOwnerScope(selection);
        },
        [selectInvokeOwnerScope]
    );
    const handleInvokeOwnerRetry = useCallback(async () => {
        await retryInvokeOwnerScope();
    }, [retryInvokeOwnerScope]);
    const openInvokeSettings = useCallback(() => {
        modals.setInitialSettingsTab('invokeai');
        modals.openModal('settings');
        // eslint-disable-next-line react-hooks/exhaustive-deps -- lists the two modal actions it calls; the modals object is new every render
    }, [modals.openModal, modals.setInitialSettingsTab]);

    const handleSelectFilesImport = useCallback(async () => {
        const isTauriEnv = typeof window !== 'undefined' && !!(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

        if (isTauriEnv) {
            try {
                const paths = await pickLibraryFiles('Images', ['png', 'jpg', 'jpeg', 'webp']);

                if (paths.length > 0) {
                    await fileOps.handleImportPaths(paths, undefined, { mediaKind: 'images' });
                }
            } catch (error) {
                // The hidden file input gives no paths on desktop, so it is no fallback here (#493).
                addToast(`Image import failed: ${String(error)}`, 'error');
            }
            return;
        }

        fileOps.fileInputRef.current?.click();
    }, [addToast, fileOps]);

    const handleSelectVideosImport = useCallback(async () => {
        try {
            const paths = await pickVideoPaths();
            if (paths.length === 0) return;
            await fileOps.handleImportPaths(paths, undefined, { mediaKind: 'videos' });
        } catch (error) {
            addToast(`Video import failed: ${String(error)}`, 'error');
        }
    }, [addToast, fileOps]);

    useFolderMonitor({
        isLoaded,
        monitoredFolders: settings.monitoredFolders,
        onScan: (folders, options) => fileOps.handleImportFolders(folders, options),
        handleImportPaths: fileOps.handleImportPaths,
        addToast,
        refreshMetadata,
        invokeAiPath: settings.invokeAiPath,
        startInvokeSync,
        waitForOwnerCacheRepair,
        repairOwnerCacheAfterImport,
    });

    // --- Callbacks ---
    const loadMoreImages = React.useCallback(() => {
        // useSearchStore.getState().fetchData(true, [...collections, ...smartCollections]);
        // Logic handled by active query refetch if needed
        // eslint-disable-next-line react-hooks/exhaustive-deps -- kept so consumers get a new callback identity when collections change, as before
    }, [collections, smartCollections]);

    const changeViewMode = useCallback(
        (newMode: ViewMode) => {
            if (newMode === viewMode) return;
            setViewMode(newMode);
            clearSelection();
        },
        [viewMode, clearSelection]
    );

    const setLayoutMode = useCallback(
        (mode: LayoutMode) => {
            setSettings((prev) => ({ ...prev, libraryLayoutMode: mode }));
        },
        [setSettings]
    );

    const handleLayoutChange = useCallback((c: number, h: number) => {
        setGridLayout((prev) => {
            if (prev.columns === c && prev.rowHeight === h) return prev;
            return { columns: c, rowHeight: h };
        });
    }, []);

    // Right-clicking inside the selection acts on all of it; right-clicking any other image acts on that image alone.
    const openCollectionModalFromMenu = useCallback(
        (mode: 'add' | 'move', sourceCollectionId: string | null) => {
            if (!contextMenu) return;
            setCollectionActionIds(selectedIds.has(contextMenu.imageId) ? null : [contextMenu.imageId]);
            modals.setAddToCollectionMode(mode);
            modals.setSourceCollectionId(sourceCollectionId);
            modals.openModal('addToCollection');
        },
        [contextMenu, selectedIds, modals]
    );

    const onAddToCollection = useCallback(() => {
        openCollectionModalFromMenu('add', null);
        setContextMenu(null);
    }, [openCollectionModalFromMenu]);

    const onMoveToCollection = useCallback(() => {
        if (filters.collectionId) openCollectionModalFromMenu('move', filters.collectionId);
        setContextMenu(null);
    }, [filters.collectionId, openCollectionModalFromMenu]);

    const handleRemoveFromCollection = useCallback(async () => {
        if (filters.collectionId && selectedIds.size > 0) {
            const didRemove = await colOps.removeImagesFromCollection(Array.from(selectedIds), filters.collectionId);
            if (!didRemove) return;
            clearSelection();
        }
    }, [filters.collectionId, selectedIds, colOps, clearSelection]);

    const handleOpenCollectionModal = useCallback(
        (mode: 'add' | 'move' = 'add') => {
            if (selectedIds.size === 0) {
                addToast('Select images first', 'info');
                return;
            }
            setCollectionActionIds(null);
            modals.setAddToCollectionMode(mode);
            if (mode === 'add') modals.setSourceCollectionId(null);
            modals.openModal('addToCollection');
        },
        [addToast, modals, selectedIds]
    );

    const handleSetCollectionMembership = useCallback(
        (imageId: string, collectionId: string, shouldBelong: boolean): Promise<boolean> =>
            shouldBelong
                ? colOps.addImagesToCollection([imageId], collectionId)
                : colOps.removeImagesFromCollection([imageId], collectionId),
        [colOps]
    );

    const reconcileGlobalViewerAfterRemoval = useCallback(
        (imageId: string, collectionId: string) => {
            if (activeCollectionIdRef.current !== collectionId) return;

            const selectedIndex = selectedImageIndexRef.current;
            const viewingId = viewingImageIdRef.current;
            if (selectedIndex === null && viewingId === null) return;

            const previousImages = viewerSessionImagesRef.current ?? imagesRef.current;
            const removedIndex = previousImages.findIndex((candidate) => candidate.id === imageId);
            if (removedIndex === -1) return;

            const displayedImageId = viewingId ?? (selectedIndex !== null ? previousImages[selectedIndex]?.id : undefined);
            const nextImages = previousImages.filter((candidate) => candidate.id !== imageId);
            imagesRef.current = nextImages;
            viewerSessionImagesRef.current = nextImages;
            setViewerSessionImages(nextImages);

            if (!displayedImageId) return;

            if (viewingId && viewingId !== imageId) return;

            const nextIndex =
                displayedImageId === imageId
                    ? nextImages.length === 0
                        ? null
                        : Math.min(removedIndex, nextImages.length - 1)
                    : nextImages.findIndex((candidate) => candidate.id === displayedImageId);
            if (nextIndex === -1) return;

            selectedImageIndexRef.current = nextIndex;
            viewingImageIdRef.current = null;
            setSelectedImageIndex(nextIndex);
            setViewingImageId(null);
        },
        [setSelectedImageIndex, setViewingImageId]
    );

    const handleSetViewerCollectionMembership = useCallback(
        (imageId: string, collectionId: string, shouldBelong: boolean): Promise<boolean> =>
            shouldBelong
                ? colOps.addImagesToCollection([imageId], collectionId)
                : colOps.removeImagesFromCollection([imageId], collectionId, () =>
                      reconcileGlobalViewerAfterRemoval(imageId, collectionId)
                  ),
        [colOps, reconcileGlobalViewerAfterRemoval]
    );
    const handleViewerSearch = useCallback(
        (term: string) => {
            void import('./utils/filterUtils').then(({ parseAndApplyFilter }) => {
                parseAndApplyFilter(term, setFilters);
            });
            setRecentSearches((prev) => [term, ...prev.filter((search) => search !== term)].slice(0, 8));
        },
        [setFilters, setRecentSearches]
    );
    const submitNavbarSearch = useCallback(
        (query: string) => {
            if (!query.trim()) {
                void submitSearch(query);
                return;
            }

            void submitSearch(query);
            if (viewMode === 'dashboard' || viewMode === 'maintenance') {
                changeViewMode('grid');
            }
        },
        [changeViewMode, submitSearch, viewMode]
    );

    const openSearchHelp = useCallback(() => {
        modals.setShortcutsModalTab('search');
        modals.openModal('shortcuts');
    }, [modals]);

    // --- Derived Memos ---
    const searchProps = React.useMemo(
        () => ({
            isAiSearchEnabled,
            isSearchingAi,
            inputRef,
            toggleAiSearch,
            submitSearch: submitNavbarSearch,
            isFocused: isSearchFocused,
            onFocus: () => setIsSearchFocused(true),
            onBlur: () => setIsSearchFocused(false),
            onOpenSearchHelp: openSearchHelp,
        }),
        [isAiSearchEnabled, isSearchingAi, inputRef, isSearchFocused, openSearchHelp, submitNavbarSearch, toggleAiSearch]
    );

    const activeCollection = filters.collectionId ? (collections.find((c) => c.id === filters.collectionId) ?? null) : null;
    const activeSmartCollection =
        !activeCollection && filters.collectionId ? (smartCollections.find((c) => c.id === filters.collectionId) ?? null) : null;
    const scopeName = activeCollection ? activeCollection.name : activeSmartCollection ? activeSmartCollection.name : 'Library';
    const activeCollectionCount = activeCollection ? getCollectionCount(activeCollection) : undefined;
    // A count still loading reads as null ("—"); the matching count never raises a total above itself.
    const scopeBaseTotal = activeCollection ? activeCollectionCount : activeSmartCollection ? totalImages : globalTotal;
    const scopeTotal = scopeBaseTotal === undefined || scopeBaseTotal === null ? null : Math.max(scopeBaseTotal, totalImages ?? 0);
    const currentLibraryPresentation: RetainedLibraryPresentation = {
        images,
        totalImages,
        scopeTotal,
        scopeName,
        availableTags,
        activeCollection,
        activeSmartCollection,
    };
    const libraryPresentation = selectOwnerScopePresentation(currentLibraryPresentation);

    const viewerImages = viewerSessionImages ?? libraryPresentation.images;
    const sessionViewerImage = viewingImageId
        ? directViewerImage?.id === viewingImageId
            ? directViewerImage
            : (viewerImages.find((image) => image.id === viewingImageId) ??
              libraryPresentation.images.find((image) => image.id === viewingImageId))
        : selectedImageIndex !== null
          ? viewerImages[selectedImageIndex]
          : null;
    const displayedViewerImage =
        sessionViewerImage && !privacyExposureBlocked && (!isInvokeOwnerScopeBlocking || isRetainingPreviousRuntimeView)
            ? directViewerImage?.id === sessionViewerImage.id
                ? directViewerImage
                : (libraryPresentation.images.find((image) => image.id === sessionViewerImage.id) ?? sessionViewerImage)
            : null;
    const handleOpenReferencedImage = useCallback(
        async (imageId: string): Promise<boolean> => {
            const requestId = referenceNavigationRequestRef.current + 1;
            referenceNavigationRequestRef.current = requestId;
            const isCurrentlyPrivacyHidden = (image: AIImage): boolean => {
                const currentPrivacyState = useSettingsStore.getState();
                return (
                    currentPrivacyState.privacyEnabled &&
                    currentPrivacyState.settings.maskingMode === 'hide' &&
                    isImageMasked(image, true, getEffectiveMaskedKeywords(currentPrivacyState.settings))
                );
            };
            const visibleIndex = images.findIndex((image) => image.id === imageId);
            if (visibleIndex !== -1) {
                if (isCurrentlyPrivacyHidden(images[visibleIndex])) {
                    addToast('The referenced image is hidden by Privacy Mode.', 'warning');
                    return false;
                }
                setDirectViewerImage(null);
                setViewingImageId(null);
                setSelectedImageIndex(visibleIndex);
                viewerSessionImagesRef.current = images;
                setViewerSessionImages(images);
                return true;
            }

            // During an owner switch the scoped views already belong to the target owner (#527).
            if (useInvokeOwnerScopeStore.getState().retainedOwnerScope) {
                addToast(OWNER_SWITCH_DETAILS_MESSAGE, 'info');
                return false;
            }
            try {
                const image = await getImageWithFullMetadata(imageId);
                if (referenceNavigationRequestRef.current !== requestId) return false;
                if (!image) {
                    addToast('The referenced image is no longer available in Ambit.', 'error');
                    await queryClient.invalidateQueries({ queryKey: INVOKE_REFERENCE_QUERY_KEY });
                    return false;
                }
                if (isCurrentlyPrivacyHidden(image)) {
                    addToast('The referenced image is hidden by Privacy Mode.', 'warning');
                    return false;
                }

                setDirectViewerImage(image);
                setSelectedImageIndex(null);
                setViewingImageId(image.id);
                return true;
            } catch (error) {
                console.error('[Viewer] Failed to open referenced image', error);
                addToast('Failed to open the referenced image.', 'error');
                await queryClient.invalidateQueries({ queryKey: INVOKE_REFERENCE_QUERY_KEY });
                return false;
            }
        },
        [addToast, images, queryClient, setSelectedImageIndex, setViewingImageId]
    );
    const searchHighlights = React.useMemo(() => derivePromptHighlightSpec(filters.searchQuery), [filters.searchQuery]);

    // --- Effects ---
    useEffect(() => {
        if (!privacyExposureBlocked) return;
        setViewerRevealGrantId(null);
        setSelectedImageIndex(null);
        setViewingImageId(null);
    }, [privacyExposureBlocked, setSelectedImageIndex, setViewingImageId]);

    useEffect(() => {
        if (isInvokeOwnerScopeBlocking) {
            setAvailableTags([]);
            return;
        }
        const timer = setTimeout(() => {
            const tags = new Set<string>();
            images.slice(0, 500).forEach((img) => {
                if (typeof img.metadata.positivePrompt === 'string') {
                    img.metadata.positivePrompt.split(',').forEach((t) => {
                        const clean = t.trim().toLowerCase();
                        if (clean.length > 2 && clean.length < 40) tags.add(clean);
                    });
                }
            });
            setAvailableTags(Array.from(tags).sort());
        }, 1000);
        return () => clearTimeout(timer);
    }, [images, isInvokeOwnerScopeBlocking]);

    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const workspaceRef = useRef<HTMLElement>(null);
    const gridRef = useRef<VirtualGridHandle>(null);
    const invokeOperationId = useInvokeOwnerScopeStore((state) => state.operation?.id);
    // While an owner switch is pending the viewer offers no edits: they would land in the target owner's scope.
    const isViewerReadOnly = useInvokeOwnerScopeStore(isOwnerSwitchPending);
    const invokeViewCommitted = useInvokeOwnerScopeStore((state) => state.operation?.viewCommitted);
    const focusedInvokeOperationRef = useRef<symbol | undefined>(undefined);
    const pendingInvokeFocusRef = useRef(false);

    useEffect(() => {
        if (!invokeSyncTrace.enabled) return;
        const frame = window.requestAnimationFrame(() =>
            invokeSyncTrace.presentationCommitted(
                invokeOperationId,
                privacyExposureBlocked,
                isLoaded && isLibraryReady && !isInvokeOwnerScopeBlocking && !privacyExposureBlocked && !modals.isAnyModalOpen
            )
        );
        return () => window.cancelAnimationFrame(frame);
    }, [invokeOperationId, privacyExposureBlocked, isLoaded, isLibraryReady, isInvokeOwnerScopeBlocking, modals.isAnyModalOpen]);

    useEffect(() => {
        if (shouldRenderInvokeOwnerScopeGate) pendingInvokeFocusRef.current = true;
        if (
            !invokeOperationId ||
            focusedInvokeOperationRef.current === invokeOperationId ||
            isInvokeOwnerScopeBlocking ||
            modals.isAnyModalOpen ||
            !isLoaded ||
            privacyExposureBlocked ||
            (!invokeViewCommitted && !pendingInvokeFocusRef.current)
        )
            return;
        if (workspaceRef.current) {
            workspaceRef.current.focus({ preventScroll: true });
            focusedInvokeOperationRef.current = invokeOperationId;
            pendingInvokeFocusRef.current = false;
        }
    }, [
        invokeOperationId,
        invokeViewCommitted,
        isInvokeOwnerScopeBlocking,
        shouldRenderInvokeOwnerScopeGate,
        modals.isAnyModalOpen,
        isLoaded,
        privacyExposureBlocked,
    ]);

    useEffect(() => {
        const timer = setTimeout(() => setShowSupportPulse(false), 5000);
        return () => clearTimeout(timer);
    }, []);

    useEffect(() => {
        clearSelection();
    }, [filters.collectionId, clearSelection]);

    const isOnboardingReplay = modals.modals.onboarding;
    const shouldRenderOnboarding = !settings.hasCompletedOnboarding || isOnboardingReplay || isCompletingOnboarding;
    const isViewerShortcutBlocked =
        modals.isAnyModalOpen ||
        isImportModalOpen ||
        Boolean(updater.update && updater.isDialogOpen) ||
        !settings.hasCompletedOnboarding ||
        isCompletingOnboarding;

    // --- Global Shortcuts Hook ---
    useGlobalShortcuts({
        viewMode,
        disabled: isRetainingPreviousRuntimeView,
        selectedIds,
        filteredImages: images,
        lastSelectedId,
        isViewerOpen: viewingImageId !== null || selectedImageIndex !== null || isMaintenanceViewerOpen,
        gridRef,
        searchInputRef: inputRef,
        setSelectedImageIndex: (index) => {
            setViewerRevealGrantId(null);
            setSelectedImageIndex(index);
        },
        setSelectedIds,
        setLastSelectedId,
        clearSelection,
        handleBulkDelete: () => {
            if (settings.confirmDelete) {
                modals.openModal('deleteConfirm');
                return;
            }
            actions.executeDelete().catch((error) => console.error('[Delete] Shortcut delete failed', error));
        },
        togglePrivacyMode: actions.handleTogglePrivacy,
        toggleMasking: () => {
            actions.handleBulkMask().catch((error) => console.error('[Mask] Shortcut mask toggle failed', error));
        },
        toggleFavorite: actions.handleShortcutFavorite,
        togglePin: actions.handleShortcutPin,
        openCollection: () => handleOpenCollectionModal('add'),
        openSettings: () => {
            modals.setInitialSettingsTab('general');
            modals.openModal('settings');
        },
        openImport: openImportModal,
        isModalOpen: modals.isAnyModalOpen,
        closeAllModals: modals.closeAllModals,
        toggleShortcuts: () => {
            modals.setShortcutsModalTab('shortcuts');
            modals.openModal('shortcuts');
        },
        toggleCommandPalette: () => modals.openModal('commandPalette'),
    });

    const handleOnboardingComplete = (onboardingSettings: OnboardingSettingsUpdate) =>
        settingsPersistenceCoordinator.run(async (permit) => {
            const currentSettings = useSettingsStore.getState().settings;
            const changedSettings: OnboardingSettingsUpdate = {};
            if (typeof onboardingSettings.enableAI === 'boolean' && onboardingSettings.enableAI !== currentSettings.enableAI) {
                changedSettings.enableAI = onboardingSettings.enableAI;
            }
            if (
                typeof onboardingSettings.promptMaskingEnabled === 'boolean' &&
                onboardingSettings.promptMaskingEnabled !== currentSettings.promptMaskingEnabled
            ) {
                changedSettings.promptMaskingEnabled = onboardingSettings.promptMaskingEnabled;
            }

            const completesFirstRun = !isOnboardingReplay && !currentSettings.hasCompletedOnboarding;
            if (Object.keys(changedSettings).length === 0 && !completesFirstRun) {
                modals.closeModal('onboarding');
                return;
            }

            const previousOnboardingSettings = {
                enableAI: currentSettings.enableAI,
                promptMaskingEnabled: currentSettings.promptMaskingEnabled,
                hasCompletedOnboarding: currentSettings.hasCompletedOnboarding,
            };
            const nextSettings = {
                ...currentSettings,
                ...changedSettings,
                ...(completesFirstRun ? { hasCompletedOnboarding: true } : {}),
            };
            setIsCompletingOnboarding(true);
            setSettings(nextSettings);

            try {
                await flushSettings();
                setIsCompletingOnboarding(false);
                if (isOnboardingReplay) {
                    modals.closeModal('onboarding');
                    addToast('Setup guide settings updated', 'success');
                } else {
                    workspaceRef.current?.focus();
                    addToast('Setup complete!', 'success');
                }
            } catch (error) {
                const restoredSettings = useSettingsStore.getState().rollbackSettings(permit, (current) => ({
                    ...current,
                    enableAI:
                        changedSettings.enableAI !== undefined && current.enableAI === nextSettings.enableAI
                            ? previousOnboardingSettings.enableAI
                            : current.enableAI,
                    promptMaskingEnabled:
                        changedSettings.promptMaskingEnabled !== undefined &&
                        current.promptMaskingEnabled === nextSettings.promptMaskingEnabled
                            ? previousOnboardingSettings.promptMaskingEnabled
                            : current.promptMaskingEnabled,
                    hasCompletedOnboarding:
                        completesFirstRun && current.hasCompletedOnboarding === nextSettings.hasCompletedOnboarding
                            ? previousOnboardingSettings.hasCompletedOnboarding
                            : current.hasCompletedOnboarding,
                }));
                if (restoredSettings) {
                    try {
                        await flushSettings(restoredSettings);
                    } catch (rollbackError) {
                        console.error('[Onboarding] Failed to persist settings rollback:', rollbackError);
                    }
                }
                setIsCompletingOnboarding(false);
                addToast('Setup could not be saved. Please try again.', 'error');
                throw error;
            }
        });

    const handleOpenSetupGuide = () => {
        modals.setModals((previous) => ({
            ...previous,
            shortcuts: false,
            onboarding: true,
        }));
    };

    const handleResetFirstRunOnboarding = () => {
        setSettings((previous) => ({ ...previous, hasCompletedOnboarding: false }));
        modals.setModals((previous) => ({
            ...previous,
            settings: false,
            onboarding: false,
        }));
        addToast('First-run onboarding reset', 'info');
    };

    // Saved-owner verification remains behind the neutral startup splash. Only
    // an actionable owner state, explicit runtime switch, or sustained privacy
    // preparation replaces it.
    useEffect(() => {
        if (!isSettingsLoaded || !isInitialStartupPresentation) return;
        if (!isCollectionsLoaded && !shouldRenderInvokeOwnerScopeGate) return;
        if (document.getElementById('static-loading')?.dataset.ambitFatal === 'true') return;
        if (isInvokeOwnerScopeBusy) return;
        if (isInitialPrivacyProtectionBusy && !isInitialPrivacyPreparationVisible) return;

        const replacesSplash =
            isInitialPrivacyPreparationVisible ||
            isInvokeOwnerScopeBlocking ||
            (privacyExposureBlocked && privacyMaskIndexStatus === 'failed');
        dismissStaticLoader(replacesSplash);

        if (!isInvokeOwnerScopeBusy && !isInitialPrivacyProtectionBusy && !isInitialPrivacyPreparationVisible) {
            setIsInitialStartupPresentation(false);
        }
    }, [
        isInitialPrivacyPreparationVisible,
        isInitialPrivacyProtectionBusy,
        isInitialStartupPresentation,
        isInvokeOwnerScopeBusy,
        isInvokeOwnerScopeBlocking,
        isLoaded,
        isSettingsLoaded,
        isCollectionsLoaded,
        shouldRenderInvokeOwnerScopeGate,
        privacyExposureBlocked,
        privacyMaskIndexStatus,
    ]);

    if (!isLoaded && !(isSettingsLoaded && shouldRenderInvokeOwnerScopeGate)) return null;

    return (
        <div
            className="h-screen bg-gray-50 dark:bg-zinc-950 text-gray-900 dark:text-white flex flex-col overflow-hidden font-sans selection:bg-sage-500/30"
            aria-busy={isRuntimeOwnerScopeTransition || undefined}
            data-owner-scope-transition={isRuntimeOwnerScopeTransition ? 'retained' : undefined}
            inert={isRetainingPreviousRuntimeView && !isRetainingOwnerSwitchView ? true : undefined}
        >
            <TitleBar />

            {isInvokeOwnerScopeOfflineReady && (
                <InvokeOwnerScopeOfflineBanner
                    isRetrying={invokeOwnerScopeState.isRetrying}
                    onRetry={handleInvokeOwnerRetry}
                    onOpenSettings={openInvokeSettings}
                />
            )}

            {shouldRenderInvokeOwnerScopeGate ? (
                <InvokeOwnerScopeGate
                    state={invokeOwnerScopeState}
                    onSelect={handleInvokeOwnerSelection}
                    onRetry={handleInvokeOwnerRetry}
                    onOpenSettings={openInvokeSettings}
                    autoFocus={!modals.isAnyModalOpen}
                />
            ) : !isInvokeOwnerScopeBlocking || isRetainingPreviousRuntimeView ? (
                <div className="flex min-h-0 flex-1">
                    <AppLayout
                        isInvokeCollectionCatchupPending={isInvokeCollectionCatchupPending}
                        forcePrivacyProtectionGate={shouldForceInitialPrivacyProtection}
                        filters={filters}
                        setFilters={setFilters}
                        isFilterPanelOpen={isFilterPanelOpen}
                        setIsFilterPanelOpen={setIsFilterPanelOpen}
                        colOps={colOps}
                        setExportIds={setExportIds}
                        modals={modals}
                        addToast={addToast}
                        viewMode={viewMode}
                        changeViewMode={changeViewMode}
                        searchProps={searchProps}
                        layoutMode={layoutMode}
                        setLayoutMode={setLayoutMode}
                        sortOption={sortOption}
                        setSortOption={setSortOption}
                        displayedCount={libraryPresentation.totalImages}
                        scopeTotal={libraryPresentation.scopeTotal}
                        scopeName={libraryPresentation.scopeName}
                        isFiltering={isFiltering}
                        fileOps={fileOps}
                        onOpenImportModal={openImportModal}
                        clearAllFilters={clearAllFilters}
                        workspaceRef={workspaceRef}
                        scrollContainerRef={scrollContainerRef}
                        images={libraryPresentation.images}
                        modelOptions={modelOptions}
                        handlers={{ ...handlers, setImages, setContextMenu }}
                        setViewingImageId={setViewingImageId}
                        onMaintenanceViewerOpenChange={setIsMaintenanceViewerOpen}
                        onOpenReferencedImage={handleOpenReferencedImage}
                        onViewerSearch={handleViewerSearch}
                        isViewerShortcutBlocked={isViewerShortcutBlocked}
                        isViewerOpen={displayedViewerImage !== null}
                        onSetImageKind={(id, sourceKindOverride) => actions.handleSetImageSourceKind([id], sourceKindOverride)}

                        toggleFavorite={toggleFavorite}
                        actions={actions}
                        availableTags={libraryPresentation.availableTags}
                        selectedIds={selectedIds}
                        handleImageClick={handleDrawnImageClick}
                        setSelectedImageIndex={setSelectedImageIndex}
                        handleSelectionToggle={handleSelectionToggle}
                        activeCollection={libraryPresentation.activeCollection}
                        activeSmartCollection={libraryPresentation.activeSmartCollection}
                        handleRangeSelection={handleDrawnRangeSelection}
                        clearSelection={clearSelection}
                        gridRef={gridRef}
                        loadMoreImages={loadMoreImages}
                        handleLayoutChange={handleLayoutChange}
                        isSearchFocused={isSearchFocused}
                        setIsSearchFocused={setIsSearchFocused}
                        lastSelectedId={lastSelectedId}
                        handleRemoveFromCollection={handleRemoveFromCollection}
                        handleOpenCollectionModal={handleOpenCollectionModal}
                        onSetCollectionMembership={handleSetCollectionMembership}
                        onEditCollection={(id) => {
                            modals.setCollectionToEditId(id);
                            modals.openModal('collectionEditor');
                        }}
                    />
                </div>
            ) : null}

            {/* Overlays & Portals */}
            {shouldRenderOnboarding ? (
                <OnboardingWizard
                    isOpen={!modals.modals.settings}
                    mode={isOnboardingReplay ? 'replay' : 'firstRun'}
                    onClose={isOnboardingReplay ? () => modals.closeModal('onboarding') : undefined}
                    onComplete={handleOnboardingComplete}
                    onOpenSettings={(tab) => {
                        modals.setInitialSettingsTab(tab);
                        modals.openModal('settings');
                    }}
                />
            ) : null}
            <ImportModal
                isOpen={isImportModalOpen}
                onClose={() => setIsImportModalOpen(false)}
                onOpenSettings={(tab) => {
                    modals.setInitialSettingsTab(tab);
                    modals.openModal('settings');
                }}
                onImportFiles={() => {
                    void handleSelectFilesImport();
                }}
                onImportVideos={() => {
                    void handleSelectVideosImport();
                }}
            />
            <input
                type="file"
                ref={fileOps.fileInputRef}
                className="hidden"
                multiple
                accept="image/png,image/jpeg,image/webp"
                onChange={fileOps.importImages}
            />
            <DragOverlay isVisible={isDraggingExternal} />

            <GlobalModals
                modals={modals.modals}
                setModals={modals.setModals}
                selectedIds={selectedIds}
                filteredImages={libraryPresentation.images}
                canCheckForUpdates={updater.canCheckForUpdates}
                onSettingsSave={setSettings}
                onExportConfirm={(name, folder) => {
                    actions
                        .handleExportConfirm(name, folder, exportIds.size > 0 ? exportIds : undefined)
                        .catch((error) => console.error('[Export] Export failed', error));
                    setExportIds(new Set());
                }}
                onDeleteConfirm={actions.executeDelete}
                onDeleteCollectionConfirm={async () => {
                    if (!modals.collectionToDelete) return;
                    const deleted = await colOps.deleteCollection(modals.collectionToDelete);
                    if (deleted) {
                        modals.closeModal('deleteCollection');
                        modals.setCollectionToDelete(null);
                    }
                }}
                onRecoverMetadata={actions.executeMetadataRecovery}
                onCollectionAction={async (ids, targetId, mode, sourceId) => {
                    modals.closeModal('addToCollection');
                    const succeeded =
                        mode === 'move' && sourceId
                            ? await colOps.moveImagesBetweenCollections(ids, sourceId, targetId)
                            : await colOps.addImagesToCollection(ids, targetId);
                    if (!succeeded) return;
                    // The gallery stays usable during the write, so deselect only what was added or moved.
                    const handledIds = new Set(ids);
                    setSelectedIds((prev) => new Set([...prev].filter((id) => !handledIds.has(id))));
                    setLastSelectedId((prev) => (prev && handledIds.has(prev) ? null : prev));
                }}
                collectionActionIds={collectionActionIds}
                onCloseExport={() => setExportIds(new Set())}
                exportIds={exportIds}
                pendingViewerDeleteId={modals.pendingViewerDeleteId}
                collectionToDeleteId={modals.collectionToDelete}
                addToCollectionMode={modals.addToCollectionMode}
                sourceCollectionId={modals.sourceCollectionId}
                isRecoveringMetadata={fileOps.isRecoveringMetadata}
                isExporting={fileOps.isExporting}
                slideshowShuffle={modals.slideshowShuffle}
                initialSettingsTab={modals.initialSettingsTab}
                shortcutsModalTab={modals.shortcutsModalTab}
                onOpenSetupGuide={handleOpenSetupGuide}
                onResetFirstRunOnboarding={handleResetFirstRunOnboarding}
                commandPaletteProps={{
                    onNavigate: changeViewMode,
                    onToggleTheme: toggleTheme,
                    onOpenSettings: () => {
                        modals.setInitialSettingsTab('general');
                        modals.openModal('settings');
                    },
                    onImport: openImportModal,
                    onCreateCollection: () => {
                        setIsFilterPanelOpen(true);
                        setTimeout(() => document.getElementById('create-col-btn')?.click(), 100);
                    },
                    onToggleAI: toggleAiSearch,
                    settings: settings,
                }}
                collections={collections}
                smartCollections={smartCollections}
                toggleFavorite={toggleFavorite}
                togglePin={actions.handlePinImage}
                settings={settings}
                filters={filters}
                collectionToEditId={modals.collectionToEditId}
                onSaveCollectionFilters={colOps.updateCollectionFilters}
                onUpdateCollectionScope={colOps.updateCollectionScope}
                onResetInvokeCollection={colOps.resetInvokeCollection}
                onScanFolder={fileOps.handleImportFolders}
                onInvokeSync={async () => {
                    await startInvokeSync({ mode: 'manual', afterTimestamp: 0 });
                }}
                hasPendingUpdate={Boolean(updater.update)}
                pendingUpdateVersion={updater.update?.version ?? null}
                updateErrorMessage={updater.errorMessage}
                updateStatus={updater.status}
                onCheckForUpdates={async () => {
                    await updater.checkForUpdates({ manual: true });
                }}
                onOpenUpdatePrompt={updater.openUpdateDialog}
                onNavigateToMaintenance={() => changeViewMode('maintenance')}
            />

            {updater.update && (
                <React.Suspense fallback={null}>
                    <UpdateDialog
                        isOpen={updater.isDialogOpen}
                        currentVersion={appVersion}
                        availableVersion={updater.update.version}
                        notes={updater.update.body}
                        publishedAt={updater.update.date}
                        status={updater.status}
                        errorMessage={updater.errorMessage}
                        onClose={updater.dismissUpdateDialog}
                        onInstall={updater.installUpdate}
                    />
                </React.Suspense>
            )}

            <AnimatePresence>
                {displayedViewerImage && isVideoAsset(displayedViewerImage) ? (
                    <VideoViewer
                        key="video-viewer"
                        video={displayedViewerImage}
                        isMasked={isImageMasked(
                            displayedViewerImage,
                            useSettingsStore.getState().privacyEnabled,
                            getEffectiveMaskedKeywords(settings)
                        )}
                        initiallyRevealed={viewerRevealGrantId === displayedViewerImage.id}
                        onClose={() => {
                            referenceNavigationRequestRef.current += 1;
                            setViewerRevealGrantId(null);
                            setSelectedImageIndex(null);
                            setViewingImageId(null);
                            setDirectViewerImage(null);
                        }}
                        onNext={() => {
                            if (selectedImageIndex !== null && selectedImageIndex < viewerImages.length - 1) {
                                setViewerRevealGrantId(null);
                                setSelectedImageIndex(selectedImageIndex + 1);
                            }
                        }}
                        onPrev={() => {
                            if (selectedImageIndex !== null && selectedImageIndex > 0) {
                                setViewerRevealGrantId(null);
                                setSelectedImageIndex(selectedImageIndex - 1);
                            }
                        }}
                        onToggleFavorite={isViewerReadOnly ? undefined : (id) => actions.handleFavoriteImage(id, { showToast: false })}
                        onTogglePin={
                            isViewerReadOnly ? undefined : (id, pinned) => actions.handlePinImage(id, pinned, { showToast: false })
                        }
                        onDelete={isViewerReadOnly ? undefined : (id) => actions.handleDeleteViewerImage(id)}
                        onUpdateNotes={isViewerReadOnly ? undefined : (id, notes) => handlers.handleUpdateNotes(id, notes)}
                        onUpdatePrompt={isViewerReadOnly ? undefined : (id, prompt) => handlers.handleUpdatePrompt(id, prompt)}
                        onUpdateNegativePrompt={
                            isViewerReadOnly ? undefined : (id, prompt) => handlers.handleUpdateNegativePrompt(id, prompt)
                        }
                        onUpdateModel={isViewerReadOnly ? undefined : (id, model) => handlers.handleUpdateModel(id, model)}
                        onUpdateTool={isViewerReadOnly ? undefined : (id, tool) => handlers.handleUpdateTool(id, tool)}
                        onUpdateGenerationMode={
                            isViewerReadOnly ? undefined : (id, mode) => handlers.handleUpdateVideoGenerationMode(id, mode)
                        }
                        onRevertMetadata={isViewerReadOnly ? undefined : (id) => handlers.handleRevertMetadata(id)}
                        onSearch={handleViewerSearch}
                        onSetCollectionMembership={isViewerReadOnly ? undefined : handleSetViewerCollectionMembership}
                        modelOptions={modelOptions}
                        isShortcutBlocked={isViewerShortcutBlocked}
                        canNavigatePrevious={selectedImageIndex !== null && selectedImageIndex > 0}
                        canNavigateNext={selectedImageIndex !== null && selectedImageIndex < viewerImages.length - 1}
                    />
                ) : displayedViewerImage ? (
                    <ImageViewer
                        key="image-viewer"
                        image={displayedViewerImage}
                        isOpen={true}
                        isMasked={isImageMasked(
                            displayedViewerImage,
                            useSettingsStore.getState().privacyEnabled,
                            getEffectiveMaskedKeywords(settings)
                        )}
                        initiallyRevealed={viewerRevealGrantId === displayedViewerImage.id}
                        isShortcutBlocked={isViewerShortcutBlocked}
                        onClose={() => {
                            referenceNavigationRequestRef.current += 1;
                            setViewerRevealGrantId(null);
                            setSelectedImageIndex(null);
                            setViewingImageId(null);
                            setDirectViewerImage(null);
                        }}
                        onNext={() => {
                            if (selectedImageIndex !== null && selectedImageIndex < viewerImages.length - 1) {
                                setViewerRevealGrantId(null);
                                setSelectedImageIndex(selectedImageIndex + 1);
                            }
                        }}
                        onPrev={() => {
                            if (selectedImageIndex !== null && selectedImageIndex > 0) {
                                setViewerRevealGrantId(null);
                                setSelectedImageIndex(selectedImageIndex - 1);
                            }
                        }}
                        canNavigateNext={selectedImageIndex !== null && selectedImageIndex < viewerImages.length - 1}
                        canNavigatePrevious={selectedImageIndex !== null && selectedImageIndex > 0}
                        onUpdatePrompt={isViewerReadOnly ? undefined : (id, prompt) => handlers.handleUpdatePrompt(id, prompt)}
                        onUpdateNegativePrompt={isViewerReadOnly ? undefined : (id, neg) => handlers.handleUpdateNegativePrompt(id, neg)}
                        onUpdateModel={isViewerReadOnly ? undefined : (id, model) => handlers.handleUpdateModel(id, model)}
                        onUpdateTool={isViewerReadOnly ? undefined : (id, tool) => handlers.handleUpdateTool(id, tool)}
                        onSetImageKind={
                            isViewerReadOnly
                                ? undefined
                                : (id, sourceKindOverride) => actions.handleSetImageSourceKind([id], sourceKindOverride)
                        }
                        onToggleFavorite={isViewerReadOnly ? undefined : (id) => actions.handleFavoriteImage(id, { showToast: false })}
                        onTogglePin={isViewerReadOnly ? undefined : (id, p) => actions.handlePinImage(id, p, { showToast: false })}
                        onDelete={isViewerReadOnly ? undefined : (id) => actions.handleDeleteViewerImage(id)}
                        onOpenSettings={() => {
                            modals.setInitialSettingsTab('intelligence');
                            modals.openModal('settings');
                        }}
                        onUpdateNotes={isViewerReadOnly ? undefined : (id, n) => handlers.handleUpdateNotes(id, n)}
                        onSearch={handleViewerSearch}
                        onRevertMetadata={isViewerReadOnly ? undefined : (id) => handlers.handleRevertMetadata(id)}
                        onRecoverMetadata={isViewerReadOnly ? undefined : () => actions.openMetadataRecovery()}
                        onSetCollectionMembership={isViewerReadOnly ? undefined : handleSetViewerCollectionMembership}
                        availableTags={libraryPresentation.availableTags}
                        modelOptions={modelOptions}
                        isSidebarOpen={!settings.defaultTheaterMode}
                        onToggleSidebar={() => setSettings((p) => ({ ...p, defaultTheaterMode: !p.defaultTheaterMode }))}
                        searchHighlights={searchHighlights}
                        onOpenReferencedImage={handleOpenReferencedImage}
                    />
                ) : null}
            </AnimatePresence>

            <AppContextMenu
                contextMenu={contextMenu}
                onClose={() => setContextMenu(null)}
                images={libraryPresentation.images}
                actions={actions}
                fileOps={fileOps}
                colOps={colOps}
                onAddToCollection={onAddToCollection}
                onMoveToCollection={onMoveToCollection}
                onSetIntermediate={handlers.handleSetIntermediate}
                filters={filters}
            />
        </div>
    );
}
