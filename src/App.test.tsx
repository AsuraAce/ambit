import * as React from 'react';
import { pickLibraryFiles } from './services/assetScope';
import { act, fireEvent, render, screen, waitFor } from './test/testUtils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAppSettings } from './constants/defaultSettings';
import { createDefaultFilters } from './utils/filterState';
import { findLoadedImage, removeLoadedImages, updateLoadedImage } from './utils/loadedImages';
import {
    GeneratorTool,
    type AIImage,
    type AppSettings,
    type Collection,
    type FilterState,
    type LayoutMode,
    type SmartCollection,
    type SortOption,
    type ViewMode,
} from './types';
import type { ApplyInvokeConnectionOptions, InvokeConnectionApplyOutcome, InvokeOwnerScopeState } from './contexts/SyncContext';
import type { InvokeConnectionDraft } from './services/invoke/connectionDraft';
import App from './App';
import { settingsPersistenceCoordinator } from './utils/settingsPersistenceCoordinator';
import { useLibraryStore } from './stores/libraryStore';
import { useInvokeOwnerScopeStore } from './stores/invokeOwnerScopeStore';
import { ActivityDock } from './components/ui/ActivityDock';
import { endOwnerSwitchForTest, startOwnerSwitchForTest } from './test/ownerSwitch';

type AppLayoutProbe = {
    modals: { openModal: (name: 'settings') => void; setInitialSettingsTab: (tab: 'invokeai') => void };
    isInvokeCollectionCatchupPending: boolean;
    forcePrivacyProtectionGate: boolean;
    images: AIImage[];
    workspaceRef: React.RefObject<HTMLElement | null>;
    viewMode: ViewMode;
    changeViewMode: (mode: ViewMode) => void;
    setLayoutMode: (mode: LayoutMode) => void;
    handleLayoutChange: (columns: number, rowHeight: number) => void;
    onOpenImportModal: () => void;
    handleRemoveFromCollection: () => Promise<void>;
    handleOpenCollectionModal: (mode?: 'add' | 'move') => void;
    onSetCollectionMembership: (imageId: string, collectionId: string, shouldBelong: boolean) => Promise<boolean>;
    onEditCollection: (id: string) => void;
    setExportIds: React.Dispatch<React.SetStateAction<Set<string>>>;
    setViewingImageId: React.Dispatch<React.SetStateAction<string | null>>;
    onMaintenanceViewerOpenChange: (isOpen: boolean) => void;
    isViewerShortcutBlocked: boolean;
    setSelectedImageIndex: React.Dispatch<React.SetStateAction<number | null>>;
    handleImageClick: (
        event: React.MouseEvent,
        id: string,
        index: number,
        callback: (index: number) => void,
        revealGranted?: boolean
    ) => void;
    handleRangeSelection: (indexes: number[], isAdditive: boolean) => void;
    searchProps: {
        onFocus: () => void;
        onBlur: () => void;
        submitSearch: (query: string) => void;
        onOpenSearchHelp: () => void;
    };
    scopeName: string;
    scopeTotal: number;
    displayedCount: number;
    loadMoreImages: () => void;
    handlers: {
        setContextMenu: React.Dispatch<React.SetStateAction<unknown>>;
    };
};

type GlobalModalsProbe = {
    filteredImages: AIImage[];
    onExportConfirm: (name: string, folder: string) => void;
    onDeleteCancel: () => void;
    onDeleteCollectionConfirm: () => void;
    onCollectionAction: (ids: string[], targetId: string, mode: 'add' | 'move', sourceId?: string) => Promise<void>;
    collectionActionIds: string[] | null;
    onCloseExport: () => void;
    onSettingsSave: React.Dispatch<React.SetStateAction<AppSettings>>;
    onInvokeSync: () => void | Promise<void>;
    onCheckForUpdates: () => Promise<void>;
    onOpenUpdatePrompt: () => void;
    onNavigateToMaintenance: () => void;
    onOpenSetupGuide: () => void;
    onResetFirstRunOnboarding: () => void;
    commandPaletteProps: {
        onNavigate: (mode: ViewMode) => void;
        onToggleTheme: () => void;
        onOpenSettings: () => void;
        onImport: () => void;
        onCreateCollection: () => void;
        onToggleAI: () => void;
    };
};

type OnboardingProbe = {
    isOpen: boolean;
    mode: 'firstRun' | 'replay';
    onClose?: () => void;
    onComplete: (settings: Partial<Pick<AppSettings, 'enableAI' | 'promptMaskingEnabled'>>) => void | Promise<void>;
    onOpenSettings: (tab: string) => void;
};

type ImportModalProbe = {
    isOpen: boolean;
    onClose: () => void;
    onOpenSettings: (tab: string) => void;
    onImportFiles: () => void;
    onImportVideos: () => void;
};

type ViewerProbe = {
    image: AIImage;
    isMasked: boolean;
    initiallyRevealed: boolean;
    isShortcutBlocked: boolean;
    onClose: () => void;
    onNext: () => void;
    onPrev: () => void;
    onUpdatePrompt: (id: string, prompt: string) => void;
    onUpdateNegativePrompt: (id: string, prompt: string) => void;
    onUpdateModel: (id: string, model: string) => void;
    onUpdateTool: (id: string, tool: AIImage['metadata']['tool']) => void;
    onToggleFavorite: (id: string) => void;
    onTogglePin: (id: string, pinned: boolean) => void;
    onDelete: (id: string) => void;
    onOpenSettings: () => void;
    onUpdateNotes: (id: string, notes: string) => void;
    onSearch: (term: string) => void;
    onRevertMetadata: (id: string) => void;
    onRecoverMetadata: () => void;
    onSetCollectionMembership: (id: string, collectionId: string, shouldBelong: boolean) => Promise<boolean>;
    onOpenReferencedImage: (id: string) => Promise<boolean>;
    onToggleSidebar: () => void;
    canNavigateNext: boolean;
    canNavigatePrevious: boolean;
};

type ContextMenuProbe = {
    onClose: () => void;
    onAddToCollection: () => void;
    onMoveToCollection: () => void;
};

type ShortcutProbe = {
    isViewerOpen: boolean;
    handleBulkDelete: () => void;
    togglePrivacyMode: () => void;
    toggleMasking: () => void;
    toggleFavorite: () => void;
    togglePin: () => void;
    openCollection: () => void;
    openSettings: () => void;
    openImport: () => void;
    closeAllModals: () => void;
    toggleShortcuts: () => void;
    toggleCommandPalette: () => void;
};

const captured = vi.hoisted(() => ({
    appLayout: null as AppLayoutProbe | null,
    globalModals: null as GlobalModalsProbe | null,
    onboarding: null as OnboardingProbe | null,
    importModal: null as ImportModalProbe | null,
    viewer: null as ViewerProbe | null,
    contextMenu: null as ContextMenuProbe | null,
    updateDialog: null as Record<string, unknown> | null,
}));

const mocks = vi.hoisted(() => ({
    renderInvokeSurfaces: false,
    imageViewerFades: false,
    inspectInvokeConnection: vi.fn(),
    applyInvokeConnection: vi.fn(),
    browseGallery: vi.fn(),
    addToast: vi.fn(),
    settings: null as unknown as AppSettings,
    settingsLoaded: true,
    privacyEnabled: false,
    privacyMaskIndexStatus: 'ready' as 'pending' | 'ready' | 'failed',
    geminiApiKey: null as string | null,
    setSettings: vi.fn(),
    rollbackSettings: vi.fn(),
    flushSettings: vi.fn().mockResolvedValue(undefined),
    collectionsLoaded: true,
    collections: [] as Collection[],
    setCollections: vi.fn(),
    refreshCollections: vi.fn().mockResolvedValue(undefined),
    refreshCollectionThumbnails: vi.fn().mockResolvedValue(undefined),
    setOrdinaryCountsReady: vi.fn(),
    images: [] as AIImage[],
    privacyExposureBlocked: false,
    imagesFailed: false,
    filters: null as unknown as FilterState,
    setFilters: vi.fn(),
    setSortOption: vi.fn(),
    clearAllFilters: vi.fn(),
    churnClearAllFiltersIdentity: false,
    setRecentSearches: vi.fn(),
    refreshMetadata: vi.fn(),
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    setLastSelectedId: vi.fn(),
    handleImageClick: vi.fn(),
    handleSelectionToggle: vi.fn(),
    handleRangeSelection: vi.fn(),
    clearSelection: vi.fn(),
    selectionList: [] as AIImage[],
    sortOption: 'date_desc' as SortOption,
    toggleTheme: vi.fn(),
    refreshMaintenanceCounts: vi.fn(),
    toggleAiSearch: vi.fn(),
    submitSearch: vi.fn(),
    aiSearchOptions: null as null | { onOpenSettings: () => void },
    dragDropOptions: null as null | { onDropFiles: (files: File[]) => void },
    fileInputRef: { current: null as HTMLInputElement | null },
    handleImportFiles: vi.fn().mockResolvedValue(undefined),
    handleImportPaths: vi.fn().mockResolvedValue(undefined),
    handleImportFolders: vi.fn().mockResolvedValue(undefined),
    importImages: vi.fn(),
    removeImagesFromCollection: vi.fn(async (_imageIds: string[], _collectionId: string, onPersisted?: () => void) => {
        onPersisted?.();
        return true;
    }),
    moveImagesBetweenCollections: vi.fn().mockResolvedValue(true),
    addImagesToCollection: vi.fn().mockResolvedValue(true),
    deleteCollection: vi.fn().mockResolvedValue(undefined),
    updateCollectionFilters: vi.fn().mockResolvedValue(undefined),
    handleExportConfirm: vi.fn().mockResolvedValue(undefined),
    executeDelete: vi.fn().mockResolvedValue(undefined),
    openMetadataRecovery: vi.fn(),
    executeMetadataRecovery: vi.fn(),
    handlePinImage: vi.fn(),
    handleFavoriteImage: vi.fn(),
    handleDeleteViewerImage: vi.fn(),
    handleTogglePrivacy: vi.fn(),
    handleBulkMask: vi.fn().mockResolvedValue(undefined),
    handleShortcutFavorite: vi.fn(),
    handleShortcutPin: vi.fn(),
    handlers: {
        handleUpdatePrompt: vi.fn(),
        handleUpdateNegativePrompt: vi.fn(),
        handleUpdateModel: vi.fn(),
        handleUpdateTool: vi.fn(),
        handleUpdateNotes: vi.fn(),
        handleRevertMetadata: vi.fn(),
    },
    startInvokeSync: vi.fn(),
    selectInvokeOwnerScope: vi.fn(),
    retryInvokeOwnerScope: vi.fn(),
    invokeOwnerScopeState: { status: 'ready' } as InvokeOwnerScopeState,
    isInvokeSyncActive: false,
    isLiveSyncing: false,
    getImageWithFullMetadata: vi.fn(),
    folderMonitor: vi.fn(),
    shortcuts: vi.fn(),
    thumbnailQueue: vi.fn(),
    metadataRefresh: vi.fn(),
    metadataRefreshPause: vi.fn(),
    updater: {
        update: null as null | { version: string; body?: string; date?: string },
        canCheckForUpdates: true,
        isDialogOpen: false,
        errorMessage: null as string | null,
        status: 'idle',
        checkForUpdates: vi.fn().mockResolvedValue(undefined),
        openUpdateDialog: vi.fn(),
        dismissUpdateDialog: vi.fn(),
        installUpdate: vi.fn(),
    },
    modals: {
        modals: {} as Record<string, boolean>,
        setModals: vi.fn(),
        openModal: vi.fn(),
        closeModal: vi.fn(),
        closeAllModals: vi.fn(),
        isAnyModalOpen: false,
        setInitialSettingsTab: vi.fn(),
        setAddToCollectionMode: vi.fn(),
        setSourceCollectionId: vi.fn(),
        setCollectionToEditId: vi.fn(),
        setCollectionToDelete: vi.fn(),
        setShortcutsModalTab: vi.fn(),
        collectionToDelete: null as string | null,
        collectionToEditId: null as string | null,
        pendingViewerDeleteId: null as string | null,
        addToCollectionMode: 'add' as 'add' | 'move',
        sourceCollectionId: null as string | null,
        slideshowShuffle: false,
        initialSettingsTab: 'general',
        shortcutsModalTab: 'shortcuts',
    },
}));

const image = (id: string): AIImage => ({
    id,
    url: `file:///${id}.png`,
    thumbnailUrl: `file:///${id}-thumb.png`,
    filename: `${id}.png`,
    timestamp: 1,
    width: 512,
    height: 512,
    isFavorite: false,
    metadata: {
        tool: GeneratorTool.UNKNOWN,
        model: 'Model',
        steps: 20,
        cfg: 7,
        sampler: 'Euler',
        positivePrompt: 'sunset, detailed sky',
        negativePrompt: '',
    },
});

const createDeferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

vi.mock('./hooks/useToast', () => ({ useToast: () => ({ addToast: mocks.addToast }) }));
vi.mock('./hooks/useModalManager', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./hooks/useModalManager')>();
    return {
        useModalManager: () => {
            const manager = actual.useModalManager();
            return mocks.renderInvokeSurfaces ? manager : mocks.modals;
        },
    };
});
vi.mock('./hooks/useAppVersion', () => ({ useAppVersion: () => '1.0.0' }));
vi.mock('./services/assetScope', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./services/assetScope')>()),
    pickLibraryFiles: vi.fn(),
}));
vi.mock('./services/db/imageRepo', () => ({
    getImageWithFullMetadata: (id: string) => mocks.getImageWithFullMetadata(id),
}));
vi.mock('./stores/settingsStore', () => {
    const storeState = () => ({
        isLoaded: mocks.settingsLoaded,
        settings: mocks.settings,
        privacyEnabled: mocks.privacyEnabled,
        privacyMaskIndexStatus: mocks.privacyMaskIndexStatus,
        geminiApiKey: mocks.geminiApiKey,
        setSettings: mocks.setSettings,
        rollbackSettings: mocks.rollbackSettings,
        flushSettings: mocks.flushSettings,
    });
    const useSettingsStore = (selector: (state: ReturnType<typeof storeState>) => unknown) =>
        selector({
            isLoaded: mocks.settingsLoaded,
            settings: mocks.settings,
            privacyEnabled: mocks.privacyEnabled,
            privacyMaskIndexStatus: mocks.privacyMaskIndexStatus,
            geminiApiKey: mocks.geminiApiKey,
            setSettings: mocks.setSettings,
            rollbackSettings: mocks.rollbackSettings,
            flushSettings: mocks.flushSettings,
        });
    useSettingsStore.getState = storeState;
    return { useSettingsStore };
});
vi.mock('./stores/collectionStore', () => ({
    useCollectionStore: (
        selector: (state: {
            isLoaded: boolean;
            collections: Collection[];
            setCollections: typeof mocks.setCollections;
            refreshCollections: typeof mocks.refreshCollections;
            refreshCollectionThumbnails: typeof mocks.refreshCollectionThumbnails;
            setOrdinaryCountsReady: typeof mocks.setOrdinaryCountsReady;
        }) => unknown
    ) =>
        selector({
            isLoaded: mocks.collectionsLoaded,
            collections: mocks.collections,
            setCollections: mocks.setCollections,
            refreshCollections: mocks.refreshCollections,
            refreshCollectionThumbnails: mocks.refreshCollectionThumbnails,
            setOrdinaryCountsReady: mocks.setOrdinaryCountsReady,
        }),
}));
vi.mock('./contexts/SearchContext', () => ({
    useSearch: () => ({
        images: mocks.images,
        imagesQueryKey: ['images'],
        filters: mocks.filters,
        setFilters: mocks.setFilters,
        sortOption: mocks.sortOption,
        setSortOption: mocks.setSortOption,
        totalImages: mocks.images.length,
        globalTotal: mocks.images.length + 5,
        isFiltering: false,
        privacyExposureBlocked: mocks.privacyExposureBlocked,
        imagesFailed: mocks.imagesFailed,
        isLibraryReady: !mocks.privacyExposureBlocked,
        clearAllFilters: mocks.churnClearAllFiltersIdentity ? () => mocks.clearAllFilters() : mocks.clearAllFilters,
        recentSearches: ['old'],
        setRecentSearches: mocks.setRecentSearches,
        refreshMetadata: mocks.refreshMetadata,
    }),
}));
vi.mock('./hooks/useAppUpdater', () => ({ useAppUpdater: () => mocks.updater }));
vi.mock('./hooks/useThumbnailQueue', () => ({ useThumbnailQueue: mocks.thumbnailQueue }));
vi.mock('./hooks/useMetadataRefresh', () => ({
    useMetadataRefresh: mocks.metadataRefresh,
    useMetadataRefreshPause: mocks.metadataRefreshPause,
}));
vi.mock('./hooks/useTheme', () => ({ useTheme: () => ({ toggleTheme: mocks.toggleTheme }) }));
vi.mock('./hooks/useSelection', () => ({
    useSelection: (list: AIImage[]) => {
        mocks.selectionList = list;
        return {
            selectedIds: mocks.selectedIds,
            setSelectedIds: mocks.setSelectedIds,
            lastSelectedId: null,
            setLastSelectedId: mocks.setLastSelectedId,
            handleImageClick: mocks.handleImageClick,
            handleSelectionToggle: mocks.handleSelectionToggle,
            handleRangeSelection: mocks.handleRangeSelection,
            clearSelection: mocks.clearSelection,
        };
    },
}));
vi.mock('./contexts/WatcherContext', () => ({ useWatchers: () => ({ refreshMaintenanceCounts: mocks.refreshMaintenanceCounts }) }));
vi.mock('./hooks/useAppHandlers', () => ({ useAppHandlers: () => mocks.handlers }));
vi.mock('./hooks/useAiSearchLogic', () => ({
    useAiSearchLogic: (options: { onOpenSettings: () => void }) => {
        mocks.aiSearchOptions = options;
        return {
            toggleAiSearch: mocks.toggleAiSearch,
            submitSearch: mocks.submitSearch,
            inputRef: { current: null },
            isAiSearchEnabled: true,
            isSearchingAi: false,
        };
    },
}));
vi.mock('./hooks/useFileOperations', () => ({
    useFileOperations: () => ({
        handleImportFiles: mocks.handleImportFiles,
        handleImportPaths: mocks.handleImportPaths,
        handleImportFolders: mocks.handleImportFolders,
        importImages: mocks.importImages,
        fileInputRef: mocks.fileInputRef,
        isRecoveringMetadata: false,
        isExporting: false,
    }),
}));
vi.mock('./hooks/useCollectionOperations', () => ({
    useCollectionOperations: () => ({
        removeImagesFromCollection: mocks.removeImagesFromCollection,
        moveImagesBetweenCollections: mocks.moveImagesBetweenCollections,
        addImagesToCollection: mocks.addImagesToCollection,
        deleteCollection: mocks.deleteCollection,
        updateCollectionFilters: mocks.updateCollectionFilters,
    }),
}));
vi.mock('./hooks/useAppActions', () => ({
    useAppActions: () => ({
        handleExportConfirm: mocks.handleExportConfirm,
        executeDelete: mocks.executeDelete,
        openMetadataRecovery: mocks.openMetadataRecovery,
        executeMetadataRecovery: mocks.executeMetadataRecovery,
        handlePinImage: mocks.handlePinImage,
        handleFavoriteImage: mocks.handleFavoriteImage,
        handleDeleteViewerImage: mocks.handleDeleteViewerImage,
        handleTogglePrivacy: mocks.handleTogglePrivacy,
        handleBulkMask: mocks.handleBulkMask,
        handleShortcutFavorite: mocks.handleShortcutFavorite,
        handleShortcutPin: mocks.handleShortcutPin,
    }),
}));
vi.mock('./hooks/useDragDrop', () => ({
    useDragDrop: (options: { onDropFiles: (files: File[]) => void }) => {
        mocks.dragDropOptions = options;
        return { isDraggingExternal: true };
    },
}));
vi.mock('./contexts/SyncContext', () => ({
    useSync: () => {
        const ownerScopeState = useInvokeOwnerScopeStore((state) => state.ownerScopeState);
        return {
            startInvokeSync: mocks.startInvokeSync,
            isInvokeSyncActive: mocks.isInvokeSyncActive,
            isLiveSyncing: mocks.isLiveSyncing,
            invokeOwnerScopeState: mocks.renderInvokeSurfaces ? ownerScopeState : mocks.invokeOwnerScopeState,
            selectInvokeOwnerScope: mocks.selectInvokeOwnerScope,
            retryInvokeOwnerScope: mocks.retryInvokeOwnerScope,
        };
    },
}));
vi.mock('./contexts/LibraryContext', () => ({
    useLibrary: () => ({
        invokeOwnerScopeState: useInvokeOwnerScopeStore((state) => state.ownerScopeState),
        applyInvokeConnection: mocks.applyInvokeConnection,
        retryInvokeOwnerScope: mocks.retryInvokeOwnerScope,
        startInvokeSync: mocks.startInvokeSync,
        cancelSync: useLibraryStore((state) => state.cancelSync),
        syncState: { status: useLibraryStore((state) => state.syncStatus) },
        isInvokeSyncActive: useLibraryStore((state) => state.syncStatus === 'syncing'),
        isLiveSyncing: false,
    }),
}));
vi.mock('./services/invoke/connection', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./services/invoke/connection')>()),
    inspectInvokeConnection: mocks.inspectInvokeConnection,
}));
vi.mock('./services/db/collectionRepo', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./services/db/collectionRepo')>()),
    getSuppressedInvokeCollections: vi.fn().mockResolvedValue([]),
}));
vi.mock('./hooks/useFolderMonitor', () => ({ useFolderMonitor: mocks.folderMonitor }));
vi.mock('./hooks/useGlobalShortcuts', () => ({ useGlobalShortcuts: mocks.shortcuts }));
vi.mock('./features/viewer/utils/searchHighlights', () => ({ derivePromptHighlightSpec: vi.fn(() => ({ terms: ['sunset'] })) }));

vi.mock('./components/AppLayout', () => ({
    AppLayout: (props: AppLayoutProbe) => {
        captured.appLayout = props;
        return (
            <main ref={props.workspaceRef} tabIndex={-1} data-testid="app-layout">
                {mocks.renderInvokeSurfaces && (
                    <>
                        <button
                            type="button"
                            onClick={() => {
                                props.modals.setInitialSettingsTab('invokeai');
                                props.modals.openModal('settings');
                            }}
                        >
                            Open InvokeAI Settings
                        </button>
                        <button type="button" onClick={mocks.browseGallery}>
                            Browse gallery
                        </button>
                        <ActivityDock />
                    </>
                )}
            </main>
        );
    },
}));
vi.mock('./components/GlobalModals', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./components/GlobalModals')>();
    // Load the real Settings tree before test timers/async assertions begin.
    await import('./features/settings/components/SettingsModal');
    return {
        GlobalModals: (props: React.ComponentProps<typeof actual.GlobalModals>) => {
            captured.globalModals = props as unknown as GlobalModalsProbe;
            return mocks.renderInvokeSurfaces ? <actual.GlobalModals {...props} /> : <div data-testid="global-modals" />;
        },
    };
});
vi.mock('./components/ui/OnboardingWizard', () => ({
    OnboardingWizard: (props: OnboardingProbe) => {
        captured.onboarding = props;
        return <div data-testid="onboarding" />;
    },
}));
vi.mock('./components/ui/ImportModal', () => ({
    ImportModal: (props: ImportModalProbe) => {
        captured.importModal = props;
        return <div data-testid="import-modal" />;
    },
}));
vi.mock('./components/ui/UpdateDialog', () => ({
    UpdateDialog: (props: Record<string, unknown>) => {
        captured.updateDialog = props;
        return <div data-testid="update-dialog" />;
    },
}));
vi.mock('./components/ui/AppContextMenu', () => ({
    AppContextMenu: (props: ContextMenuProbe) => {
        captured.contextMenu = props;
        return <div data-testid="context-menu" />;
    },
}));
vi.mock('./components/ui/TitleBar', () => ({ TitleBar: () => <div data-testid="title-bar" /> }));
vi.mock('./components/ui/DragOverlay', () => ({
    DragOverlay: ({ isVisible }: { isVisible: boolean }) => <div data-visible={isVisible} />,
}));
vi.mock('./features/viewer/components/ImageViewer', async () => {
    const { motion } = await import('framer-motion');
    return {
        ImageViewer: (props: ViewerProbe) => {
            captured.viewer = props;
            if (!mocks.imageViewerFades) return <div data-testid="image-viewer" />;
            return (
                <motion.div
                    data-testid="image-viewer"
                    initial={false}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: { duration: 0.01 } }}
                />
            );
        },
    };
});
vi.mock('./features/viewer/components/VideoViewer', () => ({
    VideoViewer: ({ onClose }: { onClose: () => void }) => <button data-testid="video-viewer" onClick={onClose} />,
}));

const requireProbe = <T,>(value: T | null, name: string): T => {
    if (!value) throw new Error(`${name} was not rendered`);
    return value;
};

describe('App orchestration', () => {
    beforeEach(() => {
        settingsPersistenceCoordinator.reopenAdmission();
        vi.clearAllMocks();
        mocks.renderInvokeSurfaces = false;
        mocks.imageViewerFades = false;
        mocks.applyInvokeConnection.mockReset();
        useInvokeOwnerScopeStore.getState().resetOwnerScopeState();
        useLibraryStore.setState(useLibraryStore.getInitialState(), true);
        captured.appLayout = null;
        captured.globalModals = null;
        captured.onboarding = null;
        captured.importModal = null;
        captured.viewer = null;
        captured.contextMenu = null;
        captured.updateDialog = null;
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            autoCheckForUpdates: true,
            enableAI: false,
            defaultTheaterMode: false,
        });
        mocks.settingsLoaded = true;
        mocks.privacyEnabled = false;
        mocks.privacyMaskIndexStatus = 'ready';
        mocks.geminiApiKey = null;
        mocks.collectionsLoaded = true;
        mocks.collections = [];
        mocks.privacyExposureBlocked = false;
        mocks.imagesFailed = false;
        mocks.images = [image('one'), image('two')];
        mocks.invokeOwnerScopeState = { status: 'ready' };
        mocks.isInvokeSyncActive = false;
        mocks.isLiveSyncing = false;
        useLibraryStore.setState({ isStartupCatchupPending: false });
        mocks.churnClearAllFiltersIdentity = false;
        mocks.filters = createDefaultFilters();
        mocks.sortOption = 'date_desc';
        mocks.selectedIds = new Set();
        mocks.aiSearchOptions = null;
        mocks.dragDropOptions = null;
        mocks.fileInputRef.current = null;
        mocks.updater.update = null;
        mocks.updater.isDialogOpen = false;
        mocks.updater.status = 'idle';
        mocks.updater.errorMessage = null;
        mocks.modals.collectionToDelete = null;
        mocks.modals.collectionToEditId = null;
        mocks.modals.isAnyModalOpen = false;
        mocks.modals.modals = { settings: false, onboarding: false };
        mocks.setSettings.mockImplementation((update: React.SetStateAction<AppSettings>) => {
            mocks.settings = {
                ...mocks.settings,
                ...(typeof update === 'function' ? update(mocks.settings) : update),
            };
        });
        mocks.rollbackSettings.mockImplementation((_permit, update: React.SetStateAction<AppSettings>) => {
            mocks.settings = {
                ...mocks.settings,
                ...(typeof update === 'function' ? update(mocks.settings) : update),
            };
            return mocks.settings;
        });
        mocks.flushSettings.mockResolvedValue(undefined);
        mocks.setRecentSearches.mockImplementation((update: React.SetStateAction<string[]>) => {
            if (typeof update === 'function') update(['old']);
        });
        mocks.removeImagesFromCollection.mockImplementation(
            async (_imageIds: string[], _collectionId: string, onPersisted?: () => void) => {
                onPersisted?.();
                return true;
            }
        );
        mocks.getImageWithFullMetadata.mockResolvedValue(null);
        vi.mocked(pickLibraryFiles).mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
        document.getElementById('static-loading')?.remove();
    });

    describe('InvokeAI Settings, preparation gate, and Activity Dock journey', () => {
        const discovery = {
            schemaMode: 'multi_user' as const,
            dbPath: 'D:/Invoke/databases/invokeai.db',
            imagesRoot: 'D:/Invoke',
            owners: [
                { ownerId: 'owner-a', displayName: 'Alex', imageCount: 2 },
                { ownerId: 'owner-b', displayName: 'Oscar', imageCount: 3 },
            ],
            unassignedImageCount: 0,
        };
        const scope = (ownerId: string) => ({
            mode: 'owner' as const,
            ownerId,
            dbPath: discovery.dbPath,
            imagesRoot: discovery.imagesRoot,
        });
        const prepareJourney = (connected = true) => {
            mocks.renderInvokeSurfaces = true;
            mocks.settings = createDefaultAppSettings({
                hasCompletedOnboarding: true,
                enableAI: false,
                invokeAiPath: connected ? 'D:/Invoke' : undefined,
                invokeOwnerSelection: connected ? { dbPath: discovery.dbPath, mode: 'owner', ownerId: 'owner-a' } : undefined,
            });
            useInvokeOwnerScopeStore
                .getState()
                .setOwnerScopeState(
                    connected ? { status: 'ready', rootPath: 'D:/Invoke', discovery, scope: scope('owner-a') } : { status: 'idle' }
                );
            mocks.inspectInvokeConnection.mockResolvedValue(discovery);
        };
        const showPendingOwner = async (connected = true) => {
            fireEvent.click(screen.getByRole('button', { name: 'Open InvokeAI Settings' }));
            if (!connected) {
                const path = await screen.findByRole('textbox');
                fireEvent.change(path, { target: { value: 'D:/Invoke' } });
                fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
            }
            fireEvent.click(await screen.findByRole('button', { name: /Oscar/ }));
            fireEvent.click(screen.getByRole('button', { name: connected ? 'Switch view' : 'Connect & Import' }));
        };
        const acceptPreparation = (draft: InvokeConnectionDraft, options?: ApplyInvokeConnectionOptions) => {
            options?.onAccepted?.();
            mocks.settings = { ...mocks.settings, ...draft };
            useInvokeOwnerScopeStore.getState().setOwnerScopeState({
                status: 'applying',
                rootPath: 'D:/Invoke',
                discovery,
                scope: scope('owner-b'),
            });
            const cancel = vi.fn(() =>
                useInvokeOwnerScopeStore.getState().setOperation((current) => current && { ...current, phase: 'cancelling' })
            );
            useInvokeOwnerScopeStore.getState().setOperation({
                id: Symbol('owner operation'),
                origin: 'user',
                rootPath: 'D:/Invoke',
                targetLabel: 'Oscar',
                phase: 'preparing',
                viewCommitted: false,
                progress: { current: 1, total: 3, message: 'Updating InvokeAI image details...' },
                cancel,
            });
            return cancel;
        };

        it.each([false, true])(
            'shows accepted preparation immediately without flashing the gallery (existing connection: %s)',
            async (connected) => {
                prepareJourney(connected);
                const pending = createDeferred<InvokeConnectionApplyOutcome>();
                mocks.applyInvokeConnection.mockReturnValue(pending.promise);
                render(<App />);
                await showPendingOwner(connected);
                const [draft, options] = mocks.applyInvokeConnection.mock.calls[0] as [InvokeConnectionDraft, ApplyInvokeConnectionOptions];
                // Acceptance precedes settings persistence. Keep the old configured path until the write settles.
                act(() => {
                    useInvokeOwnerScopeStore.getState().setOwnerScopeState({
                        status: 'applying',
                        rootPath: draft.invokeAiPath,
                        discovery,
                        scope: scope('owner-b'),
                    });
                    useInvokeOwnerScopeStore.getState().setOperation({
                        id: Symbol('accepted preparation'),
                        origin: 'user',
                        rootPath: draft.invokeAiPath,
                        targetLabel: 'Oscar',
                        phase: 'preparing',
                        viewCommitted: false,
                        progress: { current: 0, total: 0 },
                        cancel: vi.fn(),
                    });
                    options.onAccepted?.();
                });
                expect(screen.queryByRole('button', { name: 'Close Settings' })).toBeNull();
                expect(screen.getByRole('heading', { name: 'Preparing view — Oscar' })).toBeTruthy();
                expect(screen.queryByTestId('app-layout')).toBeNull();

                await act(async () => {
                    mocks.settings = { ...mocks.settings, ...draft };
                    useInvokeOwnerScopeStore
                        .getState()
                        .setOwnerScopeState({ status: 'ready', rootPath: draft.invokeAiPath, discovery, scope: scope('owner-b') });
                    useInvokeOwnerScopeStore
                        .getState()
                        .setOperation((current) => current && { ...current, phase: 'completed', viewCommitted: true });
                    pending.resolve({ status: 'completed', viewCommitted: true });
                });
                expect(screen.getByTestId('app-layout')).toBeTruthy();
            }
        );

        it('exposes Cancel on the actual App gate and restores the previous gallery only after preparation cancellation settles', async () => {
            prepareJourney();
            const previousSettings = mocks.settings;
            const pending = createDeferred<InvokeConnectionApplyOutcome>();
            mocks.applyInvokeConnection.mockReturnValue(pending.promise);
            render(<App />);
            await showPendingOwner();
            expect(screen.getByRole('button', { name: 'Close Settings' })).toBeTruthy();
            const [draft, options] = mocks.applyInvokeConnection.mock.calls[0] as [InvokeConnectionDraft, ApplyInvokeConnectionOptions];
            let cancel!: ReturnType<typeof acceptPreparation>;
            act(() => {
                cancel = acceptPreparation(draft, options);
            });
            await waitFor(() => expect(screen.queryByRole('button', { name: 'Close Settings' })).toBeNull());
            await screen.findByRole('heading', { name: 'Preparing view — Oscar' });
            expect(screen.queryByRole('button', { name: 'Close Settings' })).toBeNull();
            expect(screen.queryByTestId('app-layout')).toBeNull();
            fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
            expect(cancel).toHaveBeenCalledTimes(1);
            expect((screen.getByRole('button', { name: 'Cancelling…' }) as HTMLButtonElement).disabled).toBe(true);
            expect(screen.queryByTestId('app-layout')).toBeNull();

            await act(async () => {
                mocks.settings = previousSettings;
                useInvokeOwnerScopeStore
                    .getState()
                    .setOwnerScopeState({ status: 'ready', rootPath: 'D:/Invoke', discovery, scope: scope('owner-a') });
                useInvokeOwnerScopeStore
                    .getState()
                    .setOperation((current) => current && { ...current, phase: 'cancelled', retry: vi.fn() });
                pending.resolve({ status: 'aborted', viewCommitted: false });
            });
            expect(screen.queryByTestId('invoke-owner-scope-gate')).toBeNull();
            expect(screen.getByTestId('app-layout')).toBe(document.activeElement);
            expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
        });

        it('shows a neutral result after first-connection cancellation and keeps the unprepared gallery hidden', async () => {
            prepareJourney(false);
            const pending = createDeferred<InvokeConnectionApplyOutcome>();
            mocks.applyInvokeConnection.mockReturnValue(pending.promise);
            render(<App />);
            await showPendingOwner(false);
            const [draft, options] = mocks.applyInvokeConnection.mock.calls[0] as [InvokeConnectionDraft, ApplyInvokeConnectionOptions];
            act(() => {
                acceptPreparation(draft, options);
            });
            await screen.findByRole('heading', { name: 'Preparing view — Oscar' });
            fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
            expect(screen.queryByTestId('app-layout')).toBeNull();

            const retry = vi.fn();
            await act(async () => {
                useInvokeOwnerScopeStore.getState().setOwnerScopeState({
                    status: 'error',
                    rootPath: 'D:/Invoke',
                    discovery,
                    failure: { kind: 'preparation_cancelled', details: 'Preparation cancelled.' },
                });
                useInvokeOwnerScopeStore.getState().setOperation((current) => current && { ...current, phase: 'cancelled', retry });
                pending.resolve({ status: 'aborted', viewCommitted: false });
            });
            expect(screen.getByRole('heading', { name: 'InvokeAI preparation cancelled' })).toBe(document.activeElement);
            expect(screen.queryByTestId('app-layout')).toBeNull();
            expect(screen.queryByText('InvokeAI library preparation failed')).toBeNull();
            expect(retry).not.toHaveBeenCalled();
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
            expect(retry).toHaveBeenCalledTimes(1);
            fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
            expect(await screen.findByRole('button', { name: 'Close Settings' })).toBeTruthy();
            expect(mocks.applyInvokeConnection).toHaveBeenCalledTimes(1);
        });

        it.each([false, true])(
            'opens the prepared gallery while synchronization is still pending (existing connection: %s)',
            async (connected) => {
                prepareJourney(connected);
                const pending = createDeferred<InvokeConnectionApplyOutcome>();
                mocks.applyInvokeConnection.mockReturnValue(pending.promise);
                render(<App />);
                await showPendingOwner(connected);
                const [draft, options] = mocks.applyInvokeConnection.mock.calls[0] as [InvokeConnectionDraft, ApplyInvokeConnectionOptions];
                let cancel!: ReturnType<typeof acceptPreparation>;
                act(() => {
                    cancel = acceptPreparation(draft, options);
                });
                await screen.findByRole('heading', { name: 'Preparing view — Oscar' });
                act(() => {
                    useInvokeOwnerScopeStore
                        .getState()
                        .setOwnerScopeState({ status: 'ready', rootPath: 'D:/Invoke', discovery, scope: scope('owner-b') });
                    useInvokeOwnerScopeStore.getState().setOperation(
                        (current) =>
                            current && {
                                ...current,
                                phase: 'syncing',
                                viewCommitted: true,
                                progress: { current: 1, total: 3, message: 'Processing images: 1/3' },
                            }
                    );
                });
                expect(screen.queryByTestId('invoke-owner-scope-gate')).toBeNull();
                expect(screen.getByTestId('app-layout')).toBe(document.activeElement);
                expect(screen.getByText('InvokeAI · Oscar')).toBeTruthy();
                const browse = screen.getByRole('button', { name: 'Browse gallery' });
                browse.focus();
                fireEvent.click(browse);
                expect(mocks.browseGallery).toHaveBeenCalledTimes(1);
                act(() =>
                    useInvokeOwnerScopeStore.getState().setOperation(
                        (current) =>
                            current && {
                                ...current,
                                progress: { current: 2, total: 3, message: 'Processing images: 2/3' },
                            }
                    )
                );
                expect(document.activeElement).toBe(browse);
                fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
                expect(cancel).toHaveBeenCalledTimes(1);
                expect(screen.getByTestId('app-layout')).toBeTruthy();
                expect((screen.getByRole('button', { name: 'Cancelling…' }) as HTMLButtonElement).disabled).toBe(true);
                await act(async () => {
                    useInvokeOwnerScopeStore
                        .getState()
                        .setOperation((current) => current && { ...current, phase: 'cancelled', imported: 1, retry: vi.fn() });
                    pending.resolve({ status: 'aborted', viewCommitted: true });
                });
                expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
                expect(screen.getByText('1 added')).toBeTruthy();
                expect(document.activeElement).toBe(browse);
            }
        );

        it('keeps current-owner preparation cancellable inside Settings without focusing the gate behind it', async () => {
            prepareJourney();
            const pending = createDeferred<InvokeConnectionApplyOutcome>();
            mocks.applyInvokeConnection.mockReturnValue(pending.promise);
            render(<App />);
            fireEvent.click(screen.getByRole('button', { name: 'Open InvokeAI Settings' }));
            const sync = await screen.findByRole('button', { name: 'Sync now' });
            sync.focus();
            fireEvent.click(sync);
            expect(mocks.applyInvokeConnection.mock.calls[0]).toHaveLength(1);
            const cancel = vi.fn(() =>
                useInvokeOwnerScopeStore.getState().setOperation((current) => current && { ...current, phase: 'cancelling' })
            );
            act(() => {
                useInvokeOwnerScopeStore
                    .getState()
                    .setOwnerScopeState({ status: 'applying', rootPath: 'D:/Invoke', discovery, scope: scope('owner-a') });
                useInvokeOwnerScopeStore.getState().setOperation({
                    id: Symbol('current owner'),
                    origin: 'user',
                    rootPath: 'D:/Invoke',
                    targetLabel: 'Alex',
                    phase: 'preparing',
                    viewCommitted: false,
                    progress: { current: 1, total: 2 },
                    cancel,
                });
            });
            const heading = await screen.findByRole('heading', { name: 'Preparing view — Alex' });
            expect(document.activeElement).not.toBe(heading);
            expect(screen.getByRole('button', { name: 'Close Settings' })).toBeTruthy();
            fireEvent.click(screen.getByRole('button', { name: 'Cancel sync' }));
            expect(cancel).toHaveBeenCalledTimes(1);
            fireEvent.click(screen.getByRole('button', { name: 'Close Settings' }));
            await waitFor(() => expect(document.activeElement).toBe(heading));
            expect((screen.getByRole('button', { name: 'Cancelling…' }) as HTMLButtonElement).disabled).toBe(true);
            await act(async () => {
                useInvokeOwnerScopeStore
                    .getState()
                    .setOwnerScopeState({ status: 'ready', rootPath: 'D:/Invoke', discovery, scope: scope('owner-a') });
                useInvokeOwnerScopeStore
                    .getState()
                    .setOperation((current) => current && { ...current, phase: 'cancelled', retry: vi.fn() });
                pending.resolve({ status: 'aborted', viewCommitted: false });
            });
            expect(screen.getByTestId('app-layout')).toBe(document.activeElement);
        });

        it('keeps a rejected replacement in Settings for correction', async () => {
            prepareJourney();
            mocks.applyInvokeConnection.mockResolvedValue({
                status: 'source_unavailable',
                message: 'InvokeAI source unavailable.',
                viewCommitted: false,
            });
            render(<App />);
            await showPendingOwner();
            await screen.findByText('InvokeAI source unavailable.');
            expect(screen.getByRole('button', { name: 'Close Settings' })).toBeTruthy();
            expect(screen.queryByTestId('invoke-owner-scope-gate')).toBeNull();
        });
    });

    it('waits for settings and collections before rendering the application shell', () => {
        mocks.settingsLoaded = false;
        const { container } = render(<App />);

        expect(container.textContent).toBe('');
        expect(captured.appLayout).toBeNull();
        expect(mocks.thumbnailQueue).toHaveBeenCalledWith(mocks.addToast, false);
        expect(mocks.metadataRefresh).toHaveBeenCalledWith(false);
        expect(mocks.setOrdinaryCountsReady).toHaveBeenLastCalledWith(false);
    });

    it('wires loaded stores, background hooks, tags, and the static loader lifecycle', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);

        render(<App />);
        expect(requireProbe(captured.appLayout, 'AppLayout').scopeName).toBe('Library');
        expect(requireProbe(captured.appLayout, 'AppLayout').scopeTotal).toBe(7);
        expect(staticLoader.style.opacity).toBe('0');
        expect(mocks.folderMonitor).toHaveBeenCalledWith(
            expect.objectContaining({
                isLoaded: true,
                monitoredFolders: mocks.settings.monitoredFolders,
                addToast: mocks.addToast,
                refreshMetadata: mocks.refreshMetadata,
            })
        );
        expect(mocks.shortcuts).toHaveBeenCalledWith(expect.objectContaining({ viewMode: 'grid' }));

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });
        expect(document.getElementById('static-loading')).toBeNull();
        expect(mocks.setOrdinaryCountsReady).toHaveBeenLastCalledWith(true);
    });

    it('holds collection counts while the owner cache repairs, then reads them', async () => {
        // The count scans would hold pool connections the background repair needs.
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        useLibraryStore.setState({ isOwnerCacheRepairing: true });

        render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });
        expect(document.getElementById('static-loading')).toBeNull();
        expect(mocks.setOrdinaryCountsReady).not.toHaveBeenCalledWith(true);
        // Metadata refresh writes would get the repair's commit refused (#552).
        expect(mocks.metadataRefresh).toHaveBeenLastCalledWith(true);
        expect(mocks.metadataRefreshPause).toHaveBeenLastCalledWith(true);

        await act(async () => {
            useLibraryStore.setState({ isOwnerCacheRepairing: false });
        });
        expect(mocks.setOrdinaryCountsReady).toHaveBeenLastCalledWith(true);
        expect(mocks.metadataRefreshPause).toHaveBeenLastCalledWith(false);
    });

    it('keeps a fatal bootstrap fallback and does not admit background startup work', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        staticLoader.dataset.ambitFatal = 'true';
        document.body.appendChild(staticLoader);
        render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(document.getElementById('static-loading')).toBe(staticLoader);
        expect(staticLoader.dataset.ambitDismissed).toBeUndefined();
        expect(mocks.thumbnailQueue).toHaveBeenLastCalledWith(mocks.addToast, false);
        expect(mocks.metadataRefresh).toHaveBeenLastCalledWith(false);
        expect(mocks.setOrdinaryCountsReady).not.toHaveBeenCalledWith(true);
    });

    it('does not remove a fatal fallback raised during the splash fade', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        render(<App />);
        staticLoader.dataset.ambitFatal = 'true';
        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });
        expect(document.getElementById('static-loading')).toBe(staticLoader);
    });

    it('keeps quick initial InvokeAI admission behind the splash without flashing preparation', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.invokeOwnerScopeState = { status: 'idle' };

        const view = render(<App />);
        expect(staticLoader.style.opacity).toBe('');
        expect(mocks.thumbnailQueue).toHaveBeenLastCalledWith(mocks.addToast, false);
        expect(mocks.metadataRefresh).toHaveBeenLastCalledWith(false);
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(699);
        });
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();

        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        expect(staticLoader.style.opacity).toBe('0');
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });
        expect(document.getElementById('static-loading')).toBeNull();
    });

    it('keeps brief initial privacy preparation behind the splash', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.privacyEnabled = true;
        mocks.privacyMaskIndexStatus = 'pending';
        mocks.privacyExposureBlocked = true;

        const view = render(<App />);
        expect(staticLoader.style.opacity).toBe('');
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(699);
        });
        expect(staticLoader.style.opacity).toBe('');

        mocks.privacyMaskIndexStatus = 'ready';
        mocks.privacyExposureBlocked = false;
        view.rerender(<App />);

        expect(staticLoader.style.opacity).toBe('0');
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);
    });

    it('replaces the splash with sustained privacy preparation and holds it stable', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.privacyEnabled = true;
        mocks.privacyMaskIndexStatus = 'pending';
        mocks.privacyExposureBlocked = true;

        const view = render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });

        expect(document.getElementById('static-loading')).toBeNull();
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(true);

        mocks.privacyMaskIndexStatus = 'ready';
        mocks.privacyExposureBlocked = false;
        view.rerender(<App />);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(499);
        });
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(true);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);
    });

    it('ends sustained startup privacy preparation when the first page fails, and Retry does not bring it back (#491)', async () => {
        // Privacy preparation waits for a safe first page; a failed one would otherwise hold it forever
        // and hide the load error with its Retry. The mask index is ready: only the page is missing.
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.privacyEnabled = true;
        mocks.privacyExposureBlocked = true;

        const view = render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(true);

        // SearchContext still withholds every image and count, and reports the load error.
        mocks.imagesFailed = true;
        view.rerender(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);
        expect(mocks.thumbnailQueue).toHaveBeenLastCalledWith(expect.any(Function), false);

        // While Retry runs, the grid shows its loading state, not the startup gate again.
        mocks.imagesFailed = false;
        view.rerender(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);
    });

    it('dismisses the splash without a privacy gate when the first page fails quickly (#491)', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.privacyEnabled = true;
        mocks.privacyExposureBlocked = true;
        mocks.imagesFailed = true;

        render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });

        expect(staticLoader.style.opacity).toBe('0');
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);
    });

    it('keeps an admitted owner behind the splash until collection counts load', () => {
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.collectionsLoaded = false;
        mocks.settings = createDefaultAppSettings({ invokeAiPath: 'D:/Invoke' });
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        const view = render(<App />);
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
        expect(document.getElementById('static-loading')).not.toBeNull();
        expect(mocks.thumbnailQueue).toHaveBeenLastCalledWith(expect.any(Function), false);
    });

    it('keeps owner admission and a brief privacy handoff behind the startup splash', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.invokeOwnerScopeState = {
            status: 'discovering',
            rootPath: 'D:/Invoke',
            progress: { current: 0, total: 0, message: 'Checking InvokeAI owner information...' },
        };

        const view = render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });
        expect(document.getElementById('static-loading')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();

        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        mocks.privacyEnabled = true;
        mocks.privacyMaskIndexStatus = 'pending';
        mocks.privacyExposureBlocked = true;
        view.rerender(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(699);
        });
        mocks.privacyMaskIndexStatus = 'ready';
        mocks.privacyExposureBlocked = false;
        view.rerender(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
        expect(requireProbe(captured.appLayout, 'AppLayout').forcePrivacyProtectionGate).toBe(false);
    });

    it('keeps sustained initial InvokeAI preparation behind the startup splash', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.invokeOwnerScopeState = {
            status: 'discovering',
            rootPath: 'D:/Invoke',
            progress: { current: 0, total: 0, message: 'Checking InvokeAI owner information...' },
        };

        const view = render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });

        expect(document.getElementById('static-loading')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();

        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        expect(document.getElementById('static-loading')?.style.opacity).toBe('0');
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
    });

    it('keeps initial owner admission behind the splash before showing a trusted offline view', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.invokeOwnerScopeState = {
            status: 'discovering',
            rootPath: 'D:/Invoke',
            progress: { current: 0, total: 0, message: 'Checking InvokeAI owner information...' },
        };

        const view = render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });
        expect(document.getElementById('static-loading')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();

        mocks.invokeOwnerScopeState = {
            status: 'offline_ready',
            rootPath: 'D:/Invoke',
            scope: {
                dbPath: 'D:/Invoke/databases/invokeai.db',
                imagesRoot: 'D:/Invoke',
                mode: 'owner',
                ownerId: 'owner-a',
            },
            error: 'InvokeAI is temporarily unavailable.',
            failure: { kind: 'source_unavailable', details: 'InvokeAI is temporarily unavailable.' },
            isRetrying: false,
        };
        view.rerender(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
        expect(document.getElementById('static-loading')?.style.opacity).toBe('0');
    });

    it('keeps the startup splash visible when the configured InvokeAI root changes during admission', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/InvokeA',
        });
        mocks.invokeOwnerScopeState = { status: 'discovering', rootPath: 'D:/InvokeA' };

        const view = render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(700);
        });
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(document.getElementById('static-loading')).not.toBeNull();

        mocks.settings = { ...mocks.settings, invokeAiPath: 'D:/InvokeB' };
        mocks.invokeOwnerScopeState = { status: 'discovering', rootPath: 'D:/InvokeB' };
        view.rerender(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
        expect(document.getElementById('static-loading')).not.toBeNull();
    });

    it('shows actionable owner states immediately and delays runtime preparation for 400 ms', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.invokeOwnerScopeState = {
            status: 'selection_required',
            rootPath: 'D:/Invoke',
            discovery: {
                schemaMode: 'multi_user',
                dbPath: 'D:/Invoke/databases/invokeai.db',
                imagesRoot: 'D:/Invoke',
                owners: [{ ownerId: 'owner-a', imageCount: 2 }],
                unassignedImageCount: 0,
            },
        };

        const view = render(<App />);
        expect(document.getElementById('static-loading')).toBeNull();
        expect(screen.getByText('Choose which InvokeAI images to show')).toBeTruthy();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();

        mocks.invokeOwnerScopeState = { status: 'applying', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
        expect(view.container.querySelector('[data-owner-scope-transition="retained"]')?.hasAttribute('inert')).toBe(true);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(399);
        });
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
    });

    // A metadata refresh batch written during the switch's cache build gets its commit refused (#552).
    it('pauses metadata refresh while an owner switch applies, with no repair running', async () => {
        vi.useFakeTimers();
        const staticLoader = document.createElement('div');
        staticLoader.id = 'static-loading';
        document.body.appendChild(staticLoader);
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.images = [image('previous-owner-image')];
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        const view = render(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });
        expect(mocks.metadataRefresh).toHaveBeenLastCalledWith(true);
        expect(mocks.metadataRefreshPause).toHaveBeenLastCalledWith(false);

        mocks.invokeOwnerScopeState = {
            status: 'applying',
            rootPath: 'D:/Invoke',
            scope: {
                dbPath: 'D:/Invoke/databases/invokeai.db',
                imagesRoot: 'D:/Invoke',
                mode: 'owner',
                ownerId: 'owner-b',
            },
        };
        view.rerender(<App />);
        expect(useLibraryStore.getState().isOwnerCacheRepairing).toBe(false);
        expect(mocks.metadataRefresh).toHaveBeenLastCalledWith(false);
        expect(mocks.metadataRefreshPause).toHaveBeenLastCalledWith(true);

        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        expect(mocks.metadataRefreshPause).toHaveBeenLastCalledWith(false);
    });

    it('never shows the gate for a switch that completes within the grace period', async () => {
        vi.useFakeTimers();
        const previousImage = image('previous-owner-image');
        const nextImage = image('next-owner-image');
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.images = [previousImage];
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        const view = render(<App />);
        const clearFiltersCallsBeforeSwitch = mocks.clearAllFilters.mock.calls.length;

        mocks.images = [];
        mocks.invokeOwnerScopeState = {
            status: 'applying',
            rootPath: 'D:/Invoke',
            scope: {
                dbPath: 'D:/Invoke/databases/invokeai.db',
                imagesRoot: 'D:/Invoke',
                mode: 'owner',
                ownerId: 'owner-b',
            },
        };
        view.rerender(<App />);

        expect(requireProbe(captured.appLayout, 'AppLayout').images).toEqual([previousImage]);
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-owner-scope-transition="retained"]')?.hasAttribute('inert')).toBe(true);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(399);
        });
        mocks.images = [nextImage];
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        view.rerender(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(requireProbe(captured.appLayout, 'AppLayout').images).toEqual([nextImage]);
        expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCallsBeforeSwitch + 1);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
    });

    // #478: the kept previous view is drawn while selection counts positions in the current list, so a
    // drag or Shift-click range would pick cards other than the ones on screen. Selection by position
    // waits until the kept view goes; the switch clears any selection when it ends.
    it('does not select by position while a kept previous view is drawn', async () => {
        vi.useFakeTimers();
        const previousImage = image('previous-owner-image');
        const nextImage = image('next-owner-image');
        mocks.settings = createDefaultAppSettings({ hasCompletedOnboarding: true, invokeAiPath: 'D:/Invoke' });
        mocks.images = [previousImage];
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        const view = render(<App />);

        mocks.images = [nextImage];
        mocks.invokeOwnerScopeState = {
            status: 'applying',
            rootPath: 'D:/Invoke',
            scope: { dbPath: 'D:/Invoke/databases/invokeai.db', imagesRoot: 'D:/Invoke', mode: 'owner', ownerId: 'owner-b' },
        };
        view.rerender(<App />);
        const retained = requireProbe(captured.appLayout, 'AppLayout');
        expect(retained.images).toEqual([previousImage]);

        const shiftClick = { shiftKey: true, stopPropagation: vi.fn() } as unknown as React.MouseEvent;
        act(() => {
            retained.handleRangeSelection([0], false);
            retained.handleImageClick(shiftClick, previousImage.id, 0, retained.setSelectedImageIndex);
        });
        expect(mocks.handleRangeSelection).not.toHaveBeenCalled();
        expect(mocks.handleImageClick).not.toHaveBeenCalled();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
        });
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        const current = requireProbe(captured.appLayout, 'AppLayout');
        expect(current.images).toEqual([nextImage]);
        act(() => {
            current.handleRangeSelection([0], false);
            current.handleImageClick(shiftClick, nextImage.id, 0, current.setSelectedImageIndex);
        });
        expect(mocks.handleRangeSelection).toHaveBeenCalledWith([0], false);
        expect(mocks.handleImageClick).toHaveBeenCalledTimes(1);
    });

    // #527: a user switch between owners of the admitted root keeps the previous owner browsable.
    describe('user owner switch', () => {
        const ownerScope = (ownerId: string) => ({
            dbPath: 'D:/Invoke/databases/invokeai.db',
            imagesRoot: 'D:/Invoke/outputs/images',
            mode: 'owner' as const,
            ownerId,
        });
        const freyaImage = image('freya-image');
        const oscarImage = image('oscar-image');

        const renderFreya = () => {
            mocks.settings = createDefaultAppSettings({ hasCompletedOnboarding: true, invokeAiPath: 'D:/Invoke' });
            mocks.images = [freyaImage];
            mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke', scope: ownerScope('freya') };
            return render(<App />);
        };

        const startSwitch = (view: ReturnType<typeof render>) => {
            act(() => startOwnerSwitchForTest());
            mocks.images = [];
            mocks.invokeOwnerScopeState = { status: 'applying', rootPath: 'D:/Invoke', scope: ownerScope('oscar') };
            view.rerender(<App />);
        };

        const admitOscar = (view: ReturnType<typeof render>) => {
            mocks.images = [oscarImage];
            mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke', scope: ownerScope('oscar') };
            view.rerender(<App />);
        };

        afterEach(() => endOwnerSwitchForTest());

        it('keeps the previous owner on screen and browsable instead of the gate for the whole preparation', async () => {
            vi.useFakeTimers();
            const view = renderFreya();
            startSwitch(view);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(1000);
            });

            expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
            expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
            expect(view.container.querySelector('[data-owner-scope-transition="retained"]')?.hasAttribute('inert')).toBe(false);
            expect(requireProbe(captured.appLayout, 'AppLayout').images).toEqual([freyaImage]);
        });

        // Q2: the swap never pulls an open image out from under the user; closing the viewer swaps.
        it('holds the previous owner while the viewer is open after admission, and swaps when it closes', async () => {
            const view = renderFreya();
            act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
            await waitFor(() => expect(captured.viewer?.image.id).toBe(freyaImage.id));
            const clearFiltersCalls = mocks.clearAllFilters.mock.calls.length;
            startSwitch(view);
            admitOscar(view);

            expect(captured.viewer?.image.id).toBe(freyaImage.id);
            expect(requireProbe(captured.appLayout, 'AppLayout').images).toEqual([freyaImage]);
            expect(useInvokeOwnerScopeStore.getState().retainedOwnerScope).not.toBeNull();
            expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCalls);

            act(() => requireProbe(captured.viewer, 'ImageViewer').onClose());

            await waitFor(() => expect(useInvokeOwnerScopeStore.getState().retainedOwnerScope).toBeNull());
            expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCalls + 1);
            expect(requireProbe(captured.appLayout, 'AppLayout').images).toEqual([oscarImage]);
        });

        it('swaps on "Switch now" even with the viewer open, and closes the viewer', async () => {
            const view = renderFreya();
            act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
            await waitFor(() => expect(captured.viewer?.image.id).toBe(freyaImage.id));
            startSwitch(view);
            admitOscar(view);
            const retained = useInvokeOwnerScopeStore.getState().retainedOwnerScope;
            if (!retained) throw new Error('expected a retained owner');

            act(() => useInvokeOwnerScopeStore.getState().requestOwnerSwitchSwap(retained.operationId));

            await waitFor(() => expect(useInvokeOwnerScopeStore.getState().retainedOwnerScope).toBeNull());
            expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull();
            expect(requireProbe(captured.appLayout, 'AppLayout').images).toEqual([oscarImage]);
        });

        // A cancelled or failed switch returns to where the user was: viewer, selection and filters stay.
        it('keeps the viewer, selection and filters when the switch returns to the previous owner', async () => {
            const view = renderFreya();
            act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
            await waitFor(() => expect(captured.viewer?.image.id).toBe(freyaImage.id));
            const clearFiltersCalls = mocks.clearAllFilters.mock.calls.length;
            const clearSelectionCalls = mocks.clearSelection.mock.calls.length;
            startSwitch(view);
            const retained = useInvokeOwnerScopeStore.getState().retainedOwnerScope;
            if (!retained) throw new Error('expected a retained owner');

            mocks.images = [freyaImage];
            mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke', scope: ownerScope('freya') };
            view.rerender(<App />);
            act(() => useInvokeOwnerScopeStore.getState().releaseRetainedOwnerScope(retained.operationId));

            expect(captured.viewer?.image.id).toBe(freyaImage.id);
            expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCalls);
            expect(mocks.clearSelection).toHaveBeenCalledTimes(clearSelectionCalls);
        });

        // S2 of the owner smoke: an image tile clicked in the kept gallery opens the viewer on that image while
        // Privacy Mode's mask index is rebuilt for the target owner. ImageViewer's own half is in its tests.
        it('opens an image tile from the kept gallery during the switch, with Privacy Mode on', async () => {
            mocks.privacyEnabled = true;
            const view = renderFreya();
            act(() => startOwnerSwitchForTest());
            // The search store keeps Freya's pages until the swap; only the mask index follows Oscar.
            mocks.privacyMaskIndexStatus = 'pending';
            mocks.invokeOwnerScopeState = { status: 'applying', rootPath: 'D:/Invoke', scope: ownerScope('oscar') };
            view.rerender(<App />);
            mocks.handleImageClick.mockImplementationOnce(
                (_event: React.MouseEvent, _id: string, index: number, callback: (nextIndex: number) => void) => callback(index)
            );

            const layout = requireProbe(captured.appLayout, 'AppLayout');
            expect(layout.images).toEqual([freyaImage]);
            act(() => layout.handleImageClick({} as React.MouseEvent, freyaImage.id, 0, layout.setSelectedImageIndex));

            await waitFor(() => expect(captured.viewer?.image.id).toBe(freyaImage.id));
            expect(view.container.querySelector('[data-testid="image-viewer"]')).not.toBeNull();
        });

        // The full record and references come from owner-scoped views that already follow the target owner.
        it('refuses to open a referenced image during the switch without reading it', async () => {
            const view = renderFreya();
            act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
            await waitFor(() => expect(captured.viewer?.image.id).toBe(freyaImage.id));
            startSwitch(view);

            await act(async () => {
                expect(await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('elsewhere')).toBe(false);
            });

            expect(mocks.getImageWithFullMetadata).not.toHaveBeenCalled();
            expect(mocks.addToast).toHaveBeenCalledWith('Full details return after the switch.', 'info');
            expect(captured.viewer?.image.id).toBe(freyaImage.id);
        });
    });

    it('shows collection catch-up only for startup or foreground InvokeAI board synchronization', () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
            invokeSyncBoards: true,
            syncBoardsToCollections: true,
        });
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        useLibraryStore.setState({ isStartupCatchupPending: true });

        const view = render(<App />);
        expect(requireProbe(captured.appLayout, 'AppLayout').isInvokeCollectionCatchupPending).toBe(true);

        mocks.settings = { ...mocks.settings, invokeSyncBoards: false };
        view.rerender(<App />);
        expect(requireProbe(captured.appLayout, 'AppLayout').isInvokeCollectionCatchupPending).toBe(false);

        mocks.settings = { ...mocks.settings, invokeSyncBoards: true, syncBoardsToCollections: false };
        view.rerender(<App />);
        expect(requireProbe(captured.appLayout, 'AppLayout').isInvokeCollectionCatchupPending).toBe(true);

        mocks.settings = { ...mocks.settings, syncBoardsToCollections: true };
        useLibraryStore.setState({ isStartupCatchupPending: false });
        mocks.isInvokeSyncActive = true;
        mocks.isLiveSyncing = true;
        view.rerender(<App />);
        expect(requireProbe(captured.appLayout, 'AppLayout').isInvokeCollectionCatchupPending).toBe(false);

        mocks.isLiveSyncing = false;
        view.rerender(<App />);
        expect(requireProbe(captured.appLayout, 'AppLayout').isInvokeCollectionCatchupPending).toBe(true);
    });

    it('handles view, layout, search focus, collection, and export commands', async () => {
        vi.useFakeTimers();
        const active: Collection = {
            id: 'collection-a',
            name: 'Collection A',
            imageIds: ['one'],
            count: 1,
            createdAt: 1,
            source: 'ambit',
        };
        const smart: SmartCollection = {
            id: 'smart-a',
            name: 'Smart A',
            imageIds: [],
            count: 2,
            createdAt: 2,
            source: 'ambit',
            filters: createDefaultFilters({ searchQuery: 'portrait' }),
        };
        mocks.collections = [active, smart];
        mocks.filters = createDefaultFilters({ collectionId: 'collection-a' });
        mocks.selectedIds = new Set(['one']);
        mocks.modals.collectionToDelete = 'collection-a';
        render(<App />);
        const layout = requireProbe(captured.appLayout, 'AppLayout');

        const initialClearCount = mocks.clearSelection.mock.calls.length;
        act(() => layout.changeViewMode('grid'));
        expect(mocks.clearSelection).toHaveBeenCalledTimes(initialClearCount);
        act(() => layout.changeViewMode('maintenance'));
        expect(mocks.clearSelection).toHaveBeenCalledTimes(initialClearCount + 1);
        act(() => layout.setLayoutMode('justified'));
        expect(mocks.settings.libraryLayoutMode).toBe('justified');
        act(() => layout.handleLayoutChange(1, 200));
        act(() => layout.handleLayoutChange(4, 240));
        layout.loadMoreImages();
        act(() => layout.searchProps.onFocus());
        act(() => layout.searchProps.onBlur());
        await act(async () => vi.advanceTimersByTimeAsync(200));

        act(() => layout.handleOpenCollectionModal('move'));
        expect(mocks.modals.setAddToCollectionMode).toHaveBeenCalledWith('move');
        act(() => layout.handleOpenCollectionModal('add'));
        expect(mocks.modals.setSourceCollectionId).toHaveBeenCalledWith(null);
        act(() => layout.onEditCollection('collection-a'));
        expect(mocks.modals.setCollectionToEditId).toHaveBeenCalledWith('collection-a');
        await act(async () => layout.handleRemoveFromCollection());
        expect(mocks.removeImagesFromCollection).toHaveBeenCalledWith(['one'], 'collection-a');
        expect(mocks.addToast).not.toHaveBeenCalledWith(expect.stringContaining('images from collection'), 'info');
        await act(async () => {
            expect(await layout.onSetCollectionMembership('one', 'target', true)).toBe(true);
            expect(await layout.onSetCollectionMembership('one', 'target', false)).toBe(true);
        });
        expect(mocks.addImagesToCollection).toHaveBeenCalledWith(['one'], 'target');
        expect(mocks.removeImagesFromCollection).toHaveBeenCalledWith(['one'], 'target');

        act(() => layout.setExportIds(new Set(['one'])));
        requireProbe(captured.globalModals, 'GlobalModals').onExportConfirm('export', 'C:/out');
        expect(mocks.handleExportConfirm).toHaveBeenCalledWith('export', 'C:/out', new Set(['one']));
        requireProbe(captured.globalModals, 'GlobalModals').onDeleteCancel();
        expect(mocks.modals.closeModal).toHaveBeenCalledWith('deleteConfirm');
        requireProbe(captured.globalModals, 'GlobalModals').onDeleteCollectionConfirm();
        expect(mocks.deleteCollection).toHaveBeenCalledWith('collection-a');
        requireProbe(captured.globalModals, 'GlobalModals').onCloseExport();
        act(() => layout.handlers.setContextMenu({ x: 1, y: 2, imageId: 'one' }));
        requireProbe(captured.contextMenu, 'AppContextMenu').onMoveToCollection();
        expect(mocks.modals.setSourceCollectionId).toHaveBeenCalledWith('collection-a');
        requireProbe(captured.contextMenu, 'AppContextMenu').onClose();
    });

    it('keeps the selection when bulk collection removal does not persist', async () => {
        mocks.collections = [
            {
                id: 'collection-a',
                name: 'Collection A',
                imageIds: ['one'],
                count: 1,
                createdAt: 1,
                source: 'ambit',
            },
        ];
        mocks.filters = createDefaultFilters({ collectionId: 'collection-a' });
        mocks.selectedIds = new Set(['one']);
        mocks.removeImagesFromCollection.mockResolvedValueOnce(false);
        render(<App />);
        const clearCount = mocks.clearSelection.mock.calls.length;

        await act(async () => requireProbe(captured.appLayout, 'AppLayout').handleRemoveFromCollection());

        expect(mocks.removeImagesFromCollection).toHaveBeenCalledWith(['one'], 'collection-a');
        expect(mocks.clearSelection).toHaveBeenCalledTimes(clearCount);
        expect(mocks.addToast).not.toHaveBeenCalledWith(expect.stringContaining('from collection'), 'info');
    });

    it.each([
        { action: 'onAddToCollection' as const, selected: [] as string[], clicked: 'two', expected: ['two'] },
        { action: 'onAddToCollection' as const, selected: ['one'], clicked: 'two', expected: ['two'] },
        { action: 'onMoveToCollection' as const, selected: ['one'], clicked: 'two', expected: ['two'] },
        { action: 'onAddToCollection' as const, selected: ['one', 'two'], clicked: 'two', expected: null },
    ])(
        '$action on "$clicked" with $selected selected acts on $expected (null = the selection)',
        ({ action, selected, clicked, expected }) => {
            mocks.filters = createDefaultFilters({ collectionId: 'collection-a' });
            mocks.selectedIds = new Set(selected);
            render(<App />);

            act(() => requireProbe(captured.appLayout, 'AppLayout').handlers.setContextMenu({ x: 1, y: 2, imageId: clicked }));
            act(() => requireProbe(captured.contextMenu, 'AppContextMenu')[action]());

            const isMove = action === 'onMoveToCollection';
            expect(mocks.modals.setAddToCollectionMode).toHaveBeenLastCalledWith(isMove ? 'move' : 'add');
            expect(mocks.modals.setSourceCollectionId).toHaveBeenLastCalledWith(isMove ? 'collection-a' : null);
            expect(mocks.modals.openModal).toHaveBeenCalledWith('addToCollection');
            expect(requireProbe(captured.globalModals, 'GlobalModals').collectionActionIds).toEqual(expected);
        }
    );

    it('acts on the selection again when the dialog is opened from the toolbar after a right-click', () => {
        mocks.selectedIds = new Set(['one']);
        render(<App />);

        act(() => requireProbe(captured.appLayout, 'AppLayout').handlers.setContextMenu({ x: 1, y: 2, imageId: 'two' }));
        act(() => requireProbe(captured.contextMenu, 'AppContextMenu').onAddToCollection());
        act(() => requireProbe(captured.appLayout, 'AppLayout').handleOpenCollectionModal('add'));

        expect(requireProbe(captured.globalModals, 'GlobalModals').collectionActionIds).toBeNull();
    });

    it('closes the collection dialog and deselects only the images that were added', async () => {
        mocks.selectedIds = new Set(['one']);
        render(<App />);
        const clearCount = mocks.clearSelection.mock.calls.length;
        const pick = (ids: string[]) =>
            act(async () => requireProbe(captured.globalModals, 'GlobalModals').onCollectionAction(ids, 'target', 'add'));

        mocks.addImagesToCollection.mockResolvedValueOnce(false);
        await pick(['one']);
        expect(mocks.modals.closeModal).toHaveBeenCalledWith('addToCollection');
        expect(mocks.setSelectedIds).not.toHaveBeenCalled();

        await pick(['one']);
        // 'three' was selected while the add was still running, so it stays selected.
        const updateSelection = mocks.setSelectedIds.mock.lastCall?.[0] as (prev: Set<string>) => Set<string>;
        expect(updateSelection(new Set(['one', 'three']))).toEqual(new Set(['three']));
        const updateLastSelected = mocks.setLastSelectedId.mock.lastCall?.[0] as (prev: string | null) => string | null;
        expect(updateLastSelected('one')).toBeNull();
        expect(updateLastSelected('three')).toBe('three');
        expect(mocks.clearSelection).toHaveBeenCalledTimes(clearCount);
    });

    it('routes committed navbar searches by view and opens syntax help', () => {
        render(<App />);

        let layout = requireProbe(captured.appLayout, 'AppLayout');
        expect(layout.viewMode).toBe('grid');
        act(() => layout.searchProps.submitSearch('grid query'));
        expect(mocks.submitSearch).toHaveBeenLastCalledWith('grid query');
        expect(requireProbe(captured.appLayout, 'AppLayout').viewMode).toBe('grid');

        act(() => requireProbe(captured.appLayout, 'AppLayout').changeViewMode('timeline'));
        layout = requireProbe(captured.appLayout, 'AppLayout');
        act(() => layout.searchProps.submitSearch('timeline query'));
        expect(requireProbe(captured.appLayout, 'AppLayout').viewMode).toBe('timeline');

        act(() => requireProbe(captured.appLayout, 'AppLayout').changeViewMode('dashboard'));
        layout = requireProbe(captured.appLayout, 'AppLayout');
        act(() => layout.searchProps.submitSearch('dashboard query'));
        expect(requireProbe(captured.appLayout, 'AppLayout').viewMode).toBe('grid');

        act(() => requireProbe(captured.appLayout, 'AppLayout').changeViewMode('maintenance'));
        layout = requireProbe(captured.appLayout, 'AppLayout');
        act(() => layout.searchProps.submitSearch('   '));
        expect(requireProbe(captured.appLayout, 'AppLayout').viewMode).toBe('maintenance');
        act(() => requireProbe(captured.appLayout, 'AppLayout').searchProps.submitSearch('maintenance query'));
        expect(requireProbe(captured.appLayout, 'AppLayout').viewMode).toBe('grid');

        act(() => requireProbe(captured.appLayout, 'AppLayout').searchProps.onOpenSearchHelp());
        expect(mocks.modals.setShortcutsModalTab).toHaveBeenCalledWith('search');
        expect(mocks.modals.openModal).toHaveBeenCalledWith('shortcuts');
    });

    it('completes onboarding and handles browser and native import paths', async () => {
        mocks.settings.hasCompletedOnboarding = false;
        render(<App />);
        const onboarding = requireProbe(captured.onboarding, 'OnboardingWizard');
        expect(onboarding.isOpen).toBe(true);
        expect(onboarding.mode).toBe('firstRun');
        await act(async () => onboarding.onComplete({ enableAI: true }));
        expect(mocks.settings.enableAI).toBe(true);
        expect(mocks.settings.hasCompletedOnboarding).toBe(true);
        expect(mocks.settings).toEqual(expect.objectContaining({ enableAI: true, hasCompletedOnboarding: true }));
        expect(mocks.flushSettings).toHaveBeenCalledWith();
        expect(mocks.addToast).toHaveBeenCalledWith('Setup complete!', 'success');
        expect(requireProbe(captured.importModal, 'ImportModal').isOpen).toBe(false);
        expect(document.activeElement).toBe(document.querySelector('[data-testid="app-layout"]'));
        act(() => onboarding.onOpenSettings('privacy'));
        expect(mocks.modals.setInitialSettingsTab).toHaveBeenCalledWith('privacy');

        const input = mocks.fileInputRef.current;
        if (!input) throw new Error('File input was not attached');
        const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => undefined);
        act(() => requireProbe(captured.appLayout, 'AppLayout').onOpenImportModal());
        expect(requireProbe(captured.importModal, 'ImportModal').isOpen).toBe(true);
        act(() => requireProbe(captured.importModal, 'ImportModal').onImportFiles());
        expect(clickSpy).toHaveBeenCalled();
        act(() => requireProbe(captured.importModal, 'ImportModal').onOpenSettings('folders'));
        expect(mocks.modals.setInitialSettingsTab).toHaveBeenCalledWith('folders');
        act(() => requireProbe(captured.importModal, 'ImportModal').onClose());
        expect(requireProbe(captured.importModal, 'ImportModal').isOpen).toBe(false);

        (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
        vi.mocked(pickLibraryFiles).mockResolvedValue(['C:/a.png', 'C:/b.webp']);
        await act(async () => requireProbe(captured.importModal, 'ImportModal').onImportFiles());
        expect(mocks.handleImportPaths).toHaveBeenCalledWith(['C:/a.png', 'C:/b.webp'], undefined, { mediaKind: 'images' });
    });

    it('imports picked videos as videos so the Activity Dock names them', async () => {
        render(<App />);
        vi.mocked(pickLibraryFiles).mockResolvedValue(['C:/clip.mp4']);

        await act(async () => requireProbe(captured.importModal, 'ImportModal').onImportVideos());

        expect(mocks.handleImportPaths).toHaveBeenCalledWith(['C:/clip.mp4'], undefined, { mediaKind: 'videos' });
    });

    it('closes an untouched setup-guide replay without rewriting settings', async () => {
        mocks.modals.modals = { settings: false, onboarding: true };
        render(<App />);

        const onboarding = requireProbe(captured.onboarding, 'OnboardingWizard');
        expect(onboarding.mode).toBe('replay');
        await act(async () => onboarding.onComplete({}));

        expect(mocks.setSettings).not.toHaveBeenCalled();
        expect(mocks.flushSettings).not.toHaveBeenCalled();
        expect(mocks.modals.closeModal).toHaveBeenCalledWith('onboarding');
        expect(mocks.addToast).not.toHaveBeenCalledWith('Setup guide settings updated', 'success');
    });

    it('persists only changed replay controls and preserves masking configuration', async () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            promptMaskingEnabled: true,
            maskedKeywords: ['custom-private'],
            maskingMode: 'hide',
        });
        mocks.modals.modals = { settings: false, onboarding: true };
        render(<App />);

        const onboarding = requireProbe(captured.onboarding, 'OnboardingWizard');
        await act(async () => onboarding.onComplete({ promptMaskingEnabled: false }));

        expect(mocks.settings).toEqual(
            expect.objectContaining({
                hasCompletedOnboarding: true,
                promptMaskingEnabled: false,
                maskedKeywords: ['custom-private'],
                maskingMode: 'hide',
            })
        );
        expect(mocks.flushSettings).toHaveBeenCalledWith();
        expect(mocks.modals.closeModal).toHaveBeenCalledWith('onboarding');
        expect(mocks.addToast).toHaveBeenCalledWith('Setup guide settings updated', 'success');
    });

    it('merges replay changes into the latest settings snapshot', async () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            promptMaskingEnabled: true,
            maskingMode: 'blur',
        });
        mocks.modals.modals = { settings: false, onboarding: true };
        render(<App />);

        mocks.settings = {
            ...mocks.settings,
            maskingMode: 'hide',
            maskedKeywords: ['saved-while-guide-open'],
        };
        await act(async () =>
            requireProbe(captured.onboarding, 'OnboardingWizard').onComplete({
                promptMaskingEnabled: false,
            })
        );

        expect(mocks.settings).toEqual(
            expect.objectContaining({
                promptMaskingEnabled: false,
                maskingMode: 'hide',
                maskedKeywords: ['saved-while-guide-open'],
            })
        );
        expect(mocks.flushSettings).toHaveBeenCalledWith();
    });

    it('routes Help replay atomically and keeps the destructive first-run reset dev-owned', () => {
        render(<App />);
        const globalModals = requireProbe(captured.globalModals, 'GlobalModals');

        act(() => globalModals.onOpenSetupGuide());
        const openReplay = vi.mocked(mocks.modals.setModals).mock.calls.at(-1)?.[0];
        if (typeof openReplay !== 'function') throw new Error('Expected setup-guide modal updater');
        expect(openReplay({ shortcuts: true, onboarding: false })).toEqual({
            shortcuts: false,
            onboarding: true,
        });

        act(() => globalModals.onResetFirstRunOnboarding());
        expect(mocks.settings.hasCompletedOnboarding).toBe(false);
        const resetFirstRun = vi.mocked(mocks.modals.setModals).mock.calls.at(-1)?.[0];
        if (typeof resetFirstRun !== 'function') throw new Error('Expected first-run reset modal updater');
        expect(resetFirstRun({ settings: true, onboarding: true })).toEqual({
            settings: false,
            onboarding: false,
        });
        expect(mocks.addToast).toHaveBeenCalledWith('First-run onboarding reset', 'info');
    });

    it('keeps onboarding open and restores only its fields when the durable flush rejects', async () => {
        const flush = createDeferred<void>();
        const rollbackFlush = createDeferred<void>();
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: false,
            enableAI: false,
            promptMaskingEnabled: true,
            maskedKeywords: ['existing-private'],
            maskingMode: 'hide',
            thumbnailSize: 200,
        });
        let durableSettings = mocks.settings;
        mocks.flushSettings
            .mockImplementationOnce(async (nextSettings: AppSettings) => {
                // Model a repository that wrote its pending/main snapshots before
                // a later backup step rejected the onboarding flush.
                durableSettings = nextSettings;
                await flush.promise;
            })
            .mockImplementationOnce(async (restoredSettings: AppSettings) => {
                durableSettings = restoredSettings;
                await rollbackFlush.promise;
            });
        const view = render(<App />);

        const onboarding = requireProbe(captured.onboarding, 'OnboardingWizard');
        const completion = onboarding.onComplete({
            enableAI: true,
            promptMaskingEnabled: false,
        });
        await waitFor(() => expect(mocks.flushSettings).toHaveBeenCalledOnce());
        let drainSettled = false;
        const drain = settingsPersistenceCoordinator.closeAdmissionAndDrain().finally(() => {
            drainSettled = true;
        });
        void drain.catch(() => undefined);
        mocks.settings = { ...mocks.settings, thumbnailSize: 320 };
        flush.reject(new Error('disk full'));

        await waitFor(() => expect(mocks.flushSettings).toHaveBeenCalledTimes(2));
        expect(drainSettled).toBe(false);
        rollbackFlush.resolve();
        await act(async () => expect(completion).rejects.toThrow('disk full'));
        await expect(drain).rejects.toBeInstanceOf(AggregateError);
        expect(mocks.settings).toEqual(
            expect.objectContaining({
                hasCompletedOnboarding: false,
                enableAI: false,
                promptMaskingEnabled: true,
                maskedKeywords: ['existing-private'],
                maskingMode: 'hide',
                thumbnailSize: 320,
            })
        );
        expect(mocks.flushSettings).toHaveBeenCalledTimes(2);
        expect(mocks.flushSettings).toHaveBeenLastCalledWith(
            expect.objectContaining({
                hasCompletedOnboarding: false,
                enableAI: false,
                promptMaskingEnabled: true,
                maskedKeywords: ['existing-private'],
                maskingMode: 'hide',
                thumbnailSize: 320,
            })
        );
        expect(durableSettings).toEqual(
            expect.objectContaining({
                hasCompletedOnboarding: false,
                promptMaskingEnabled: true,
                maskedKeywords: ['existing-private'],
                thumbnailSize: 320,
            })
        );
        expect(requireProbe(captured.importModal, 'ImportModal').isOpen).toBe(false);
        expect(document.activeElement).not.toBe(view.container.querySelector('[data-testid="app-layout"]'));
        expect(mocks.addToast).not.toHaveBeenCalledWith('Setup complete!', 'success');
        expect(mocks.addToast).toHaveBeenCalledWith('Setup could not be saved. Please try again.', 'error');
    });

    it('routes global modal collection, update, and command-palette actions', async () => {
        const createButton = document.createElement('button');
        createButton.id = 'create-col-btn';
        const createClick = vi.spyOn(createButton, 'click').mockImplementation(() => undefined);
        document.body.appendChild(createButton);
        vi.useFakeTimers();
        render(<App />);
        const global = requireProbe(captured.globalModals, 'GlobalModals');

        await act(async () => global.onCollectionAction(['one'], 'target', 'add'));
        expect(mocks.addImagesToCollection).toHaveBeenCalledWith(['one'], 'target');
        await act(async () => global.onCollectionAction(['two'], 'target', 'move', 'source'));
        expect(mocks.moveImagesBetweenCollections).toHaveBeenCalledWith(['two'], 'source', 'target');
        await global.onCheckForUpdates();
        expect(mocks.updater.checkForUpdates).toHaveBeenCalledWith({ manual: true });
        await act(async () => global.onInvokeSync());
        expect(mocks.startInvokeSync).toHaveBeenCalledWith({ mode: 'manual', afterTimestamp: 0 });
        global.onOpenUpdatePrompt();
        expect(mocks.updater.openUpdateDialog).toHaveBeenCalled();
        global.onNavigateToMaintenance();
        global.commandPaletteProps.onToggleTheme();
        global.commandPaletteProps.onOpenSettings();
        global.commandPaletteProps.onToggleAI();
        global.commandPaletteProps.onImport();
        global.commandPaletteProps.onCreateCollection();
        await act(async () => vi.advanceTimersByTimeAsync(100));

        expect(mocks.toggleTheme).toHaveBeenCalled();
        expect(mocks.toggleAiSearch).toHaveBeenCalled();
        expect(mocks.modals.setInitialSettingsTab).toHaveBeenCalledWith('general');
        expect(createClick).toHaveBeenCalled();
        createButton.remove();
    });

    it('renders updater state and forwards viewer navigation and metadata actions', async () => {
        mocks.updater.update = { version: '2.0.0', body: 'Notes', date: '2026-07-10' };
        mocks.updater.isDialogOpen = true;
        render(<App />);
        await waitFor(() => {
            expect(captured.updateDialog).toEqual(
                expect.objectContaining({
                    isOpen: true,
                    currentVersion: '1.0.0',
                    availableVersion: '2.0.0',
                })
            );
        });

        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        let viewer = requireProbe(captured.viewer, 'ImageViewer');
        act(() => viewer.onNext());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));
        viewer = requireProbe(captured.viewer, 'ImageViewer');
        expect(viewer.isShortcutBlocked).toBe(true);
        expect(requireProbe(captured.appLayout, 'AppLayout').isViewerShortcutBlocked).toBe(true);
        act(() => viewer.onPrev());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        viewer = requireProbe(captured.viewer, 'ImageViewer');

        viewer.onUpdatePrompt('one', 'prompt');
        viewer.onUpdateNegativePrompt('one', 'negative');
        viewer.onUpdateModel('one', 'model');
        viewer.onUpdateTool('one', GeneratorTool.COMFYUI);
        viewer.onUpdateNotes('one', 'notes');
        viewer.onToggleFavorite('one');
        viewer.onTogglePin('one', true);
        viewer.onDelete('one');
        viewer.onRevertMetadata('one');
        viewer.onOpenSettings();
        await act(async () => {
            expect(await viewer.onSetCollectionMembership('one', 'target', true)).toBe(true);
            expect(await viewer.onSetCollectionMembership('one', 'target', false)).toBe(true);
        });
        viewer.onToggleSidebar();
        viewer.onClose();

        expect(mocks.handlers.handleUpdatePrompt).toHaveBeenCalledWith('one', 'prompt');
        expect(mocks.handlers.handleUpdateNegativePrompt).toHaveBeenCalledWith('one', 'negative');
        expect(mocks.handleFavoriteImage).toHaveBeenCalledWith('one', { showToast: false });
        expect(mocks.handlePinImage).toHaveBeenCalledWith('one', true, { showToast: false });
        expect(mocks.handleDeleteViewerImage).toHaveBeenCalledWith('one');
        expect(mocks.addImagesToCollection).toHaveBeenCalledWith(['one'], 'target');
        expect(mocks.removeImagesFromCollection).toHaveBeenCalledWith(['one'], 'target', expect.any(Function));
        expect(mocks.modals.openModal).not.toHaveBeenCalledWith('addToCollection');
        expect(mocks.settings.defaultTheaterMode).toBe(true);
    });

    it('grants one revealed card opening without reusing it for a direct reopen', async () => {
        mocks.privacyEnabled = true;
        mocks.images = [
            { ...image('one'), userMasked: true },
            { ...image('two'), userMasked: true },
        ];
        mocks.handleImageClick.mockImplementationOnce(
            (_event: React.MouseEvent, _id: string, index: number, callback: (nextIndex: number) => void) => callback(index)
        );
        render(<App />);

        const layout = requireProbe(captured.appLayout, 'AppLayout');
        act(() => layout.handleImageClick({} as React.MouseEvent, 'one', 0, layout.setSelectedImageIndex, true));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        expect(requireProbe(captured.viewer, 'ImageViewer')).toMatchObject({
            isMasked: true,
            initiallyRevealed: true,
        });

        act(() => requireProbe(captured.viewer, 'ImageViewer').onNext());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));
        expect(requireProbe(captured.viewer, 'ImageViewer')).toMatchObject({
            isMasked: true,
            initiallyRevealed: false,
        });

        act(() => requireProbe(captured.viewer, 'ImageViewer').onClose());
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.initiallyRevealed).toBe(false));
        expect(requireProbe(captured.viewer, 'ImageViewer').isMasked).toBe(true);
    });

    // #663: the video viewer's code loads on first use, while the image viewer fades out. That load must not cut the
    // fade short, or both viewers stay open for good. This has to be the file's first video: its code loads only once.
    it('closes the viewer after a step from an image to the first video', async () => {
        mocks.imageViewerFades = true;
        mocks.images = [image('one'), { ...image('clip'), mediaType: 'video' } as AIImage];
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await screen.findByTestId('image-viewer');

        act(() => requireProbe(captured.viewer, 'ImageViewer').onNext());
        const video = await screen.findByTestId('video-viewer');
        await waitFor(() => expect(screen.queryByTestId('image-viewer')).toBeNull());

        fireEvent.click(video);
        await waitFor(() => expect(screen.queryByTestId('video-viewer')).toBeNull());
    });

    // #456: a card's position can be counted against a list other than the one the viewer opens
    // on. The image the owner clicked must open, and next/previous must step from it.
    it('opens the clicked image when its grid position points at another image', async () => {
        const passThroughClick = (_event: React.MouseEvent, _id: string, index: number, callback: (nextIndex: number) => void) =>
            callback(index);
        mocks.handleImageClick.mockImplementationOnce(passThroughClick).mockImplementationOnce(passThroughClick);
        // Entering a collection keeps the Library page on screen until the collection's first page
        // loads, so pinned images are not first. The pinned shelf still counts a grid card's position
        // as grid index + pinned count: 'unpinned-a' (grid index 0, one pinned) arrives as 1.
        mocks.filters = createDefaultFilters({ collectionId: 'collection-a' });
        mocks.images = [image('unpinned-a'), { ...image('pinned'), isPinned: true }, image('unpinned-b')];
        const view = render(<App />);

        const layout = requireProbe(captured.appLayout, 'AppLayout');
        act(() => layout.handleImageClick({} as React.MouseEvent, 'unpinned-a', 1, layout.setSelectedImageIndex));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('unpinned-a'));
        act(() => requireProbe(captured.viewer, 'ImageViewer').onNext());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('pinned'));
        act(() => requireProbe(captured.viewer, 'ImageViewer').onClose());

        // A refresh reorders the list after the grid counted the card's position.
        const staleLayout = requireProbe(captured.appLayout, 'AppLayout');
        mocks.images = [image('imported'), image('unpinned-b'), image('unpinned-a')];
        view.rerender(<App />);
        act(() => staleLayout.handleImageClick({} as React.MouseEvent, 'unpinned-b', 2, staleLayout.setSelectedImageIndex));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('unpinned-b'));

        // A refresh while the viewer is open does not move it or its next/previous order.
        mocks.images = [image('unpinned-a'), image('imported'), image('unpinned-b')];
        view.rerender(<App />);
        expect(captured.viewer?.image.id).toBe('unpinned-b');
        act(() => requireProbe(captured.viewer, 'ImageViewer').onNext());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('unpinned-a'));
        act(() => requireProbe(captured.viewer, 'ImageViewer').onPrev());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('unpinned-b'));
    });

    // #461: drag selection counts a grid card as grid index + pinned count and a shelf card by its
    // shelf index, and Shift-click ranges run between two cards. Both only pick the cards the owner
    // marked if selection reads the list in the order they are drawn: pinned shelf, then grid.
    it('gives selection the cards in the order the pinned shelf and grid draw them', () => {
        mocks.filters = createDefaultFilters({ collectionId: 'collection-a' });
        mocks.images = [image('unpinned-a'), { ...image('pinned'), isPinned: true }, image('unpinned-b')];
        const view = render(<App />);
        expect(mocks.selectionList.map((candidate) => candidate.id)).toEqual(['pinned', 'unpinned-a', 'unpinned-b']);
        // The first grid card, dragged with one pinned card in the shelf, arrives as index 1.
        expect(mocks.selectionList[0 + 1].id).toBe('unpinned-a');

        // Without the shelf (the Library, or the pinned-only filter) the grid draws the list as it is.
        mocks.filters = createDefaultFilters();
        view.rerender(<App />);
        expect(mocks.selectionList.map((candidate) => candidate.id)).toEqual(['unpinned-a', 'pinned', 'unpinned-b']);
        mocks.filters = createDefaultFilters({ collectionId: 'collection-a', pinnedOnly: true });
        view.rerender(<App />);
        expect(mocks.selectionList.map((candidate) => candidate.id)).toEqual(['unpinned-a', 'pinned', 'unpinned-b']);
    });

    // #461 review: the timeline draws day groups newest first, pinned images first in each group,
    // then the sort order. Shift-click ranges and drag positions must follow that order too.
    it('gives selection the cards in the order the timeline draws them', () => {
        mocks.filters = createDefaultFilters({ collectionId: 'collection-a' });
        mocks.images = [image('u1'), image('u2'), { ...image('p1'), isPinned: true }];
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').changeViewMode('timeline'));
        // Ctrl-click p1 then Shift-click u1 must not reach u2.
        expect(mocks.selectionList.map((candidate) => candidate.id)).toEqual(['p1', 'u1', 'u2']);

        mocks.filters = createDefaultFilters();
        mocks.sortOption = 'name_asc';
        mocks.images = [image('b'), image('c'), image('a')];
        view.rerender(<App />);
        expect(mocks.selectionList.map((candidate) => candidate.id)).toEqual(['a', 'b', 'c']);
    });

    it('opens a referenced asset outside the current query without changing gallery results', async () => {
        const hiddenAsset = {
            ...image('hidden-control'),
            invokeImageCategory: 'control',
        } satisfies AIImage;
        mocks.getImageWithFullMetadata.mockResolvedValueOnce(hiddenAsset);
        render(<App />);

        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage(hiddenAsset.id)).toBe(true);
        });

        await waitFor(() => expect(captured.viewer?.image.id).toBe(hiddenAsset.id));
        expect(requireProbe(captured.viewer, 'ImageViewer')).toEqual(
            expect.objectContaining({
                canNavigateNext: false,
                canNavigatePrevious: false,
            })
        );
        expect(mocks.images.map((candidate) => candidate.id)).toEqual(['one', 'two']);
        expect(mocks.getImageWithFullMetadata).toHaveBeenCalledWith(hiddenAsset.id);
    });

    it('shows an image change in the open viewer when the gallery does not hold the image', async () => {
        const addNote = (id: string) => act(() => updateLoadedImage(id, (current) => ({ ...current, notes: `Note on ${id}` })));
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        // The gallery moved on to other results; the viewer keeps the list it was opened with.
        mocks.images = [image('two')];
        view.rerender(<App />);
        addNote('one');
        expect(captured.viewer?.image).toMatchObject({ id: 'one', notes: 'Note on one' });
        expect(findLoadedImage('one')?.notes).toBe('Note on one');

        mocks.getImageWithFullMetadata.mockResolvedValueOnce(image('hidden-control'));
        await act(async () => {
            await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('hidden-control');
        });
        addNote('hidden-control');
        expect(captured.viewer?.image).toMatchObject({ id: 'hidden-control', notes: 'Note on hidden-control' });
        expect(findLoadedImage('hidden-control')?.notes).toBe('Note on hidden-control');
    });

    // An edit compares with the copy found here, and puts it back when the save fails. A list row can have an
    // empty prompt, so it must be the full record while the viewer shows that one (#731).
    it('finds the full record of an image opened through a reference before its list rows', async () => {
        const listed = image('one');
        const row = { ...listed, metadata: { ...listed.metadata, positivePrompt: '' } };
        mocks.images = [image('two')];
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));

        // The gallery gets the row while the full record is read, so the viewer's own list holds it too.
        const reading = createDeferred<AIImage>();
        mocks.getImageWithFullMetadata.mockReturnValueOnce(reading.promise);
        let opening: Promise<boolean> = Promise.resolve(false);
        act(() => {
            opening = requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('one');
        });
        mocks.images = [row, image('two')];
        view.rerender(<App />);
        await act(async () => {
            reading.resolve(listed);
            await opening;
        });

        expect(captured.viewer?.image).toBe(listed);
        expect(findLoadedImage('one')).toBe(listed);

        // Privacy preparation closes the viewer; opened from the gallery afterwards, the image shows its row again.
        mocks.privacyExposureBlocked = true;
        view.rerender(<App />);
        expect(findLoadedImage('one')).toBeUndefined();
        mocks.privacyExposureBlocked = false;
        view.rerender(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        expect(captured.viewer?.image).toBe(row);
        expect(findLoadedImage('one')).toBe(row);
    });

    describe('when images leave the library while the viewer is open', () => {
        const openViewer = async (ids: string[], index: number) => {
            mocks.images = ids.map((id) => image(id));
            render(<App />);
            act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(index));
            await waitFor(() => expect(captured.viewer?.image.id).toBe(ids[index]));
        };
        const viewerIsOpen = () => document.querySelector('[data-testid="image-viewer"]') !== null;

        it.each([
            ['the next image when the one on screen goes', 1, ['b'], 'c'],
            ['the previous image when the last one goes', 2, ['c'], 'b'],
            ['the same image when an earlier one goes', 2, ['a'], 'c'],
            ['the next image left when several go', 1, ['a', 'b'], 'c'],
        ])('shows %s', async (_name, index, removed, expected) => {
            await openViewer(['a', 'b', 'c'], index);
            act(() => removeLoadedImages(removed));
            expect(viewerIsOpen()).toBe(true);
            expect(captured.viewer?.image.id).toBe(expected);
        });

        it('closes when no image is left', async () => {
            await openViewer(['a'], 0);
            act(() => removeLoadedImages(['a']));
            expect(viewerIsOpen()).toBe(false);
        });

        it('closes when the image was opened on its own', async () => {
            await openViewer(['a', 'b'], 0);
            mocks.getImageWithFullMetadata.mockResolvedValueOnce(image('hidden-control'));
            await act(async () => {
                await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('hidden-control');
            });
            await waitFor(() => expect(captured.viewer?.image.id).toBe('hidden-control'));
            act(() => removeLoadedImages(['hidden-control']));
            expect(viewerIsOpen()).toBe(false);
        });

        const startOpeningReference = () => {
            const reading = createDeferred<AIImage | null>();
            mocks.getImageWithFullMetadata.mockReturnValueOnce(reading.promise);
            let opening: Promise<boolean> = Promise.resolve(false);
            act(() => {
                opening = requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('hidden-control');
            });
            return { reading, opening };
        };

        it('stays closed when a reference was still loading as the last image went', async () => {
            await openViewer(['a'], 0);
            const { reading, opening } = startOpeningReference();
            act(() => removeLoadedImages(['a']));
            expect(viewerIsOpen()).toBe(false);

            await act(async () => {
                reading.resolve(image('hidden-control'));
                expect(await opening).toBe(false);
            });
            expect(viewerIsOpen()).toBe(false);
        });

        it('still opens a loading reference when the viewer moved on to another image', async () => {
            await openViewer(['a', 'b'], 0);
            const { reading, opening } = startOpeningReference();
            act(() => removeLoadedImages(['a']));
            expect(captured.viewer?.image.id).toBe('b');

            // The user is still in the viewer, so the click on the reference still counts.
            await act(async () => {
                reading.resolve(image('hidden-control'));
                expect(await opening).toBe(true);
            });
            expect(captured.viewer?.image.id).toBe('hidden-control');
        });
    });

    it('retains an inert runtime view during the grace period and cleans it before the gate', async () => {
        const localImage = image('local-image');
        const ownerGalleryImage = {
            ...image('owner-a-gallery'),
            invokeImageName: 'owner-a-gallery.png',
        };
        const referencedAsset = {
            ...image('owner-a-control'),
            invokeImageName: 'owner-a-control.png',
        };
        mocks.images = [localImage, ownerGalleryImage];
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        mocks.churnClearAllFiltersIdentity = true;
        mocks.getImageWithFullMetadata.mockResolvedValueOnce(referencedAsset);
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe(localImage.id));
        await act(async () => {
            await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage(referencedAsset.id);
        });
        await waitFor(() => expect(captured.viewer?.image.id).toBe(referencedAsset.id));

        const clearSelectionCallsBeforeSwitch = mocks.clearSelection.mock.calls.length;
        const clearFiltersCallsBeforeSwitch = mocks.clearAllFilters.mock.calls.length;
        vi.useFakeTimers();
        mocks.invokeOwnerScopeState = { status: 'applying', rootPath: 'D:/Invoke' };
        view.rerender(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="image-viewer"]')).not.toBeNull();
        expect(view.container.querySelector('[data-owner-scope-transition="retained"]')?.hasAttribute('inert')).toBe(true);
        expect(mocks.clearSelection).toHaveBeenCalledTimes(clearSelectionCallsBeforeSwitch);
        expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCallsBeforeSwitch);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(400);
        });
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull();
        expect(mocks.clearSelection).toHaveBeenCalledTimes(clearSelectionCallsBeforeSwitch + 1);
        expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCallsBeforeSwitch + 1);

        view.rerender(<App />);
        expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCallsBeforeSwitch + 1);

        mocks.invokeOwnerScopeState = { status: 'ready', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
        mocks.invokeOwnerScopeState = { status: 'applying', rootPath: 'D:/Invoke' };
        view.rerender(<App />);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(400);
        });
        expect(mocks.clearAllFilters).toHaveBeenCalledTimes(clearFiltersCallsBeforeSwitch + 2);
    });

    it('blocks a configured InvokeAI library before discovery and while discovery belongs to an older root', () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke/databases',
        });
        mocks.invokeOwnerScopeState = { status: 'idle' };
        const view = render(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();

        mocks.invokeOwnerScopeState = {
            status: 'ready',
            rootPath: 'D:/PreviousInvoke',
        };
        view.rerender(<App />);
        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).not.toBeNull();

        mocks.invokeOwnerScopeState = {
            status: 'ready',
            rootPath: 'D:/Invoke',
        };
        view.rerender(<App />);
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
    });

    it('treats a whitespace-only InvokeAI path as unconfigured instead of showing an indefinite gate', () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: '   ',
        });
        mocks.invokeOwnerScopeState = { status: 'idle' };

        const view = render(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
    });

    it.each([true, false])('keeps owner recovery reachable with collections loaded=%s', (collectionsLoaded) => {
        mocks.collectionsLoaded = collectionsLoaded;
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.invokeOwnerScopeState = {
            status: 'selection_required',
            rootPath: 'D:/Invoke',
            discovery: {
                schemaMode: 'multi_user',
                dbPath: 'D:/Invoke/databases/invokeai.db',
                imagesRoot: 'D:/Invoke',
                owners: [{ ownerId: 'owner-a', imageCount: 2 }],
                unassignedImageCount: 0,
            },
        };
        const view = render(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
        expect(screen.getByText('Choose which InvokeAI images to show')).toBeTruthy();

        mocks.invokeOwnerScopeState = {
            status: 'error',
            rootPath: 'D:/Invoke',
            error: 'database locked',
            failure: { kind: 'preparation_failed', details: 'database locked' },
        };
        view.rerender(<App />);
        expect(screen.getByText('InvokeAI library preparation failed')).toBeTruthy();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
    });

    it('shows the authoritative library with a persistent warning for an exact-root offline view', async () => {
        const invokeImage = {
            ...image('invoke-image'),
            invokeImageName: 'invoke-image.png',
            metadata: { ...image('invoke-image').metadata, tool: GeneratorTool.INVOKEAI },
        };
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/Invoke',
        });
        mocks.images = [image('local-image'), invokeImage];
        mocks.invokeOwnerScopeState = {
            status: 'offline_ready',
            rootPath: 'D:/Invoke',
            scope: {
                dbPath: 'D:/Invoke/databases/invokeai.db',
                imagesRoot: 'D:/Invoke',
                mode: 'owner',
                ownerId: 'owner-a',
            },
            failure: { kind: 'source_unavailable', details: 'offline' },
        };
        mocks.retryInvokeOwnerScope.mockResolvedValueOnce(true);
        mocks.startInvokeSync.mockResolvedValue(undefined);
        const view = render(<App />);

        expect(view.container.querySelector('[data-testid="app-layout"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="invoke-owner-offline-banner"]')).not.toBeNull();
        expect(requireProbe(captured.appLayout, 'AppLayout').images.map((candidate) => candidate.id)).toEqual([
            'local-image',
            'invoke-image',
        ]);
        expect(requireProbe(captured.globalModals, 'GlobalModals').filteredImages).toHaveLength(2);

        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(mocks.retryInvokeOwnerScope).toHaveBeenCalledTimes(1));
        expect(mocks.startInvokeSync).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
        expect(mocks.modals.setInitialSettingsTab).toHaveBeenCalledWith('invokeai');
        expect(mocks.modals.openModal).toHaveBeenCalledWith('settings');
    });

    it('does not trust an offline view from a different configured root', () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: 'D:/InvokeNew',
        });
        mocks.invokeOwnerScopeState = {
            status: 'offline_ready',
            rootPath: 'D:/InvokeOld',
            scope: {
                dbPath: 'D:/InvokeOld/databases/invokeai.db',
                imagesRoot: 'D:/InvokeOld',
                mode: 'legacy',
            },
        };

        const view = render(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="invoke-owner-offline-banner"]')).toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
    });

    it('does not treat differently cased POSIX InvokeAI roots as the same installation', () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            invokeAiPath: '/home/alex/Invoke/databases',
        });
        mocks.invokeOwnerScopeState = {
            status: 'ready',
            rootPath: '/home/Alex/Invoke',
        };

        const view = render(<App />);

        expect(view.container.querySelector('[data-testid="invoke-owner-scope-gate"]')).not.toBeNull();
        expect(view.container.querySelector('[data-testid="app-layout"]')).toBeNull();
    });

    it('uses the current gallery for visible reference targets and keeps missing targets disabled', async () => {
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('two')).toBe(true);
        });
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));
        expect(mocks.getImageWithFullMetadata).not.toHaveBeenCalled();

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('missing')).toBe(false);
        });
        expect(captured.viewer?.image.id).toBe('two');
        expect(mocks.addToast).toHaveBeenCalledWith('The referenced image is no longer available in Ambit.', 'error');
    });

    it('moves visible reference navigation onto the current gallery session', async () => {
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        mocks.images = [image('replacement-one'), image('replacement-two')];
        view.rerender(<App />);
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('replacement-two')).toBe(true);
        });
        await waitFor(() => expect(captured.viewer?.image.id).toBe('replacement-two'));

        act(() => requireProbe(captured.viewer, 'ImageViewer').onPrev());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('replacement-one'));
    });

    it('does not open a visible reference target hidden by Privacy Mode', async () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            maskingMode: 'hide',
        });
        mocks.privacyEnabled = true;
        mocks.images = [image('one'), { ...image('two'), userMasked: true }];
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('two')).toBe(false);
        });

        expect(captured.viewer?.image.id).toBe('one');
        expect(mocks.getImageWithFullMetadata).not.toHaveBeenCalled();
        expect(mocks.addToast).toHaveBeenCalledWith('The referenced image is hidden by Privacy Mode.', 'warning');
    });

    it('allows prompt-matched references when prompt masking is disabled', async () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            maskingMode: 'hide',
            promptMaskingEnabled: false,
            maskedKeywords: ['private'],
        });
        mocks.privacyEnabled = true;
        mocks.getImageWithFullMetadata.mockResolvedValueOnce({
            ...image('off-query-reference'),
            metadata: {
                ...image('off-query-reference').metadata,
                positivePrompt: 'private portrait',
            },
        });
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('off-query-reference')).toBe(true);
        });

        await waitFor(() => expect(captured.viewer?.image.id).toBe('off-query-reference'));
        expect(mocks.addToast).not.toHaveBeenCalledWith('The referenced image is hidden by Privacy Mode.', 'warning');
    });

    it('does not reopen the viewer when a reference lookup finishes after close', async () => {
        const deferred = createDeferred<AIImage | null>();
        mocks.getImageWithFullMetadata.mockReturnValueOnce(deferred.promise);
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        let navigation: Promise<boolean> | undefined;
        act(() => {
            navigation = requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('hidden-control');
        });
        act(() => requireProbe(captured.viewer, 'ImageViewer').onClose());
        await waitFor(() => expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull());

        await act(async () => deferred.resolve(image('hidden-control')));
        await expect(navigation).resolves.toBe(false);
        expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull();
    });

    it.each([
        ['shows an error when the reference the user waits for fails to load', false],
        ['shows no error when a reference fails to load after the viewer closed', true],
    ])('%s', async (_name, closesFirst) => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const reading = createDeferred<AIImage | null>();
        mocks.getImageWithFullMetadata.mockReturnValueOnce(reading.promise);
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        let opening: Promise<boolean> = Promise.resolve(true);
        act(() => {
            opening = requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('hidden-control');
        });
        if (closesFirst) act(() => requireProbe(captured.viewer, 'ImageViewer').onClose());

        await act(async () => {
            reading.reject(new Error('read failed'));
            expect(await opening).toBe(false);
        });

        const errorToast = ['Failed to open the referenced image.', 'error'];
        if (closesFirst) expect(mocks.addToast).not.toHaveBeenCalledWith(...errorToast);
        else expect(mocks.addToast).toHaveBeenCalledWith(...errorToast);
        consoleError.mockRestore();
    });

    it('stays closed after privacy preparation when a reference was still loading', async () => {
        const reading = createDeferred<AIImage | null>();
        mocks.getImageWithFullMetadata.mockReturnValueOnce(reading.promise);
        const view = render(<App />);
        const viewerIsOpen = () => view.container.querySelector('[data-testid="image-viewer"]') !== null;
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(viewerIsOpen()).toBe(true));
        let opening: Promise<boolean> = Promise.resolve(true);
        act(() => {
            opening = requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('hidden-control');
        });

        // The read finishes while the preparation still blocks the viewer, so only its end can show the image.
        mocks.privacyExposureBlocked = true;
        view.rerender(<App />);
        await act(async () => {
            reading.resolve(image('hidden-control'));
            expect(await opening).toBe(false);
        });
        mocks.privacyExposureBlocked = false;
        view.rerender(<App />);

        expect(viewerIsOpen()).toBe(false);
    });

    it('does not open a referenced image hidden while its lookup is in flight', async () => {
        mocks.settings = createDefaultAppSettings({
            hasCompletedOnboarding: true,
            maskingMode: 'hide',
        });
        const deferred = createDeferred<AIImage | null>();
        mocks.getImageWithFullMetadata.mockReturnValueOnce(deferred.promise);
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        let navigation: Promise<boolean> | undefined;
        act(() => {
            navigation = requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('private-reference');
        });
        mocks.privacyEnabled = true;
        await act(async () =>
            deferred.resolve({
                ...image('private-reference'),
                userMasked: true,
            })
        );

        await expect(navigation).resolves.toBe(false);
        expect(captured.viewer?.image.id).toBe('one');
        expect(mocks.addToast).toHaveBeenCalledWith('The referenced image is hidden by Privacy Mode.', 'warning');
    });

    it('keeps the open viewer bound to its original result session when search results are replaced', async () => {
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        mocks.images = [image('replacement-one'), image('replacement-two')];
        view.rerender(<App />);

        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        act(() => requireProbe(captured.viewer, 'ImageViewer').onNext());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));

        act(() => requireProbe(captured.viewer, 'ImageViewer').onClose());
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('replacement-one'));
    });

    it('keeps a collection viewer session stable while collection search results are replaced', async () => {
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one', 'two'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(1));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));

        mocks.images = [image('collection-replacement')];
        view.rerender(<App />);

        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));
        act(() => requireProbe(captured.viewer, 'ImageViewer').onPrev());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
    });

    it('blocks mounted viewers while the standalone import modal is open', async () => {
        render(<App />);

        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.isShortcutBlocked).toBe(false));

        act(() => requireProbe(captured.appLayout, 'AppLayout').onOpenImportModal());
        await waitFor(() => {
            expect(requireProbe(captured.importModal, 'ImportModal').isOpen).toBe(true);
            expect(requireProbe(captured.viewer, 'ImageViewer').isShortcutBlocked).toBe(true);
            expect(requireProbe(captured.appLayout, 'AppLayout').isViewerShortcutBlocked).toBe(true);
        });

        act(() => requireProbe(captured.importModal, 'ImportModal').onClose());
        await waitFor(() => expect(requireProbe(captured.viewer, 'ImageViewer').isShortcutBlocked).toBe(false));
    });

    it('closes the viewer after successfully removing its sole image from the active collection', async () => {
        mocks.images = [image('one')];
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setViewingImageId('one'));
        await waitFor(() => expect(view.container.querySelector('[data-testid="image-viewer"]')).not.toBeNull());

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onSetCollectionMembership('one', 'active', false)).toBe(true);
        });

        await waitFor(() => expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull());
        expect(mocks.shortcuts).toHaveBeenLastCalledWith(expect.objectContaining({ isViewerOpen: false }));
    });

    it('moves the viewer to the previous image after removing the last image from the active collection', async () => {
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one', 'two'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(1));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));

        await act(async () => {
            expect(await requireProbe(captured.viewer, 'ImageViewer').onSetCollectionMembership('two', 'active', false)).toBe(true);
        });

        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
    });

    it('keeps an image opened on its own open when it leaves the active collection', async () => {
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one', 'two'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        mocks.getImageWithFullMetadata.mockResolvedValueOnce(image('hidden-control'));
        await act(async () => {
            await requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('hidden-control');
        });

        await act(async () => {
            await requireProbe(captured.viewer, 'ImageViewer').onSetCollectionMembership('hidden-control', 'active', false);
        });

        expect(document.querySelector('[data-testid="image-viewer"]')).not.toBeNull();
        expect(captured.viewer?.image.id).toBe('hidden-control');
    });

    it('shows the current details of a referenced image opened again after it left the active collection', async () => {
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one', 'two'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        mocks.images = [image('two')];
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));

        // The gallery gets the image while its record is read, so the viewer's own list holds it too.
        const reading = createDeferred<AIImage>();
        mocks.getImageWithFullMetadata.mockReturnValueOnce(reading.promise);
        let opening: Promise<boolean> = Promise.resolve(false);
        act(() => {
            opening = requireProbe(captured.viewer, 'ImageViewer').onOpenReferencedImage('one');
        });
        mocks.images = [image('one')];
        view.rerender(<App />);
        await act(async () => {
            reading.resolve({ ...image('one'), notes: 'Old note' });
            await opening;
        });
        expect(captured.viewer?.image.notes).toBe('Old note');

        // It was the only image in the list, so the viewer closes by itself.
        await act(async () => {
            await requireProbe(captured.viewer, 'ImageViewer').onSetCollectionMembership('one', 'active', false);
        });
        expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull();

        mocks.images = [{ ...image('one'), notes: 'New note' }];
        view.rerender(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        expect(captured.viewer?.image.notes).toBe('New note');
    });

    it('does not open the global viewer when Maintenance persists collection membership', async () => {
        mocks.images = [image('one')];
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        const view = render(<App />);

        await act(async () => {
            expect(await requireProbe(captured.appLayout, 'AppLayout').onSetCollectionMembership('one', 'active', false)).toBe(true);
        });

        expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull();
        expect(mocks.removeImagesFromCollection).toHaveBeenCalledWith(['one'], 'active');
    });

    it('keeps deferred active-collection removals on the latest displayed image', async () => {
        const firstRemoval = createDeferred<boolean>();
        const secondRemoval = createDeferred<boolean>();
        const persistenceCallbacks: Array<() => void> = [];
        let rerenderApp: () => void = () => undefined;
        mocks.removeImagesFromCollection
            .mockImplementationOnce((ids, _collectionId, onPersisted?: () => void) => {
                persistenceCallbacks.push(() => {
                    onPersisted?.();
                    mocks.images = mocks.images.filter((candidate) => !ids.includes(candidate.id));
                    rerenderApp();
                });
                return firstRemoval.promise;
            })
            .mockImplementationOnce((ids, _collectionId, onPersisted?: () => void) => {
                persistenceCallbacks.push(() => {
                    onPersisted?.();
                    mocks.images = mocks.images.filter((candidate) => !ids.includes(candidate.id));
                    rerenderApp();
                });
                return secondRemoval.promise;
            });
        mocks.images = [image('one'), image('two'), image('three')];
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one', 'two', 'three'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        const view = render(<App />);
        rerenderApp = () => view.rerender(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        let removeOne!: Promise<boolean>;
        act(() => {
            removeOne = requireProbe(captured.viewer, 'ImageViewer').onSetCollectionMembership('one', 'active', false);
        });
        act(() => requireProbe(captured.viewer, 'ImageViewer').onNext());
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));
        let removeTwo!: Promise<boolean>;
        act(() => {
            removeTwo = requireProbe(captured.viewer, 'ImageViewer').onSetCollectionMembership('two', 'active', false);
        });

        await act(async () => {
            persistenceCallbacks[0]();
            firstRemoval.resolve(true);
            expect(await removeOne).toBe(true);
        });
        await waitFor(() => expect(captured.viewer?.image.id).toBe('two'));

        await act(async () => {
            persistenceCallbacks[1]();
            secondRemoval.resolve(true);
            expect(await removeTwo).toBe(true);
        });
        await waitFor(() => expect(captured.viewer?.image.id).toBe('three'));
    });

    it('does not leave a stale viewer session when a deferred collection removal finishes after close', async () => {
        const removal = createDeferred<boolean>();
        let onPersisted: (() => void) | undefined;
        mocks.removeImagesFromCollection.mockImplementationOnce((_ids, _collectionId, callback?: () => void) => {
            onPersisted = callback;
            return removal.promise;
        });
        mocks.collections = [{ id: 'active', name: 'Active', imageIds: ['one', 'two'], createdAt: 1 }];
        mocks.filters = createDefaultFilters({ collectionId: 'active' });
        const view = render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));

        let removeOne!: Promise<boolean>;
        act(() => {
            removeOne = requireProbe(captured.viewer, 'ImageViewer').onSetCollectionMembership('one', 'active', false);
        });
        act(() => requireProbe(captured.viewer, 'ImageViewer').onClose());
        await waitFor(() => expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull());

        await act(async () => {
            onPersisted?.();
            removal.resolve(true);
            expect(await removeOne).toBe(true);
        });

        mocks.images = [image('replacement-one'), image('replacement-two')];
        view.rerender(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('replacement-one'));
    });

    it('removes viewer and compare/slideshow image exposure when SearchContext fails closed', async () => {
        mocks.selectedIds = new Set(['one', 'two']);
        mocks.modals.modals = { ...mocks.modals.modals, compare: true, slideshow: true };
        const view = render(<App />);

        act(() => requireProbe(captured.appLayout, 'AppLayout').setViewingImageId('one'));
        await waitFor(() => expect(view.container.querySelector('[data-testid="image-viewer"]')).not.toBeNull());

        mocks.images = [];
        mocks.privacyExposureBlocked = true;
        captured.viewer = null;
        view.rerender(<App />);

        await waitFor(() => expect(view.container.querySelector('[data-testid="image-viewer"]')).toBeNull());
        expect(requireProbe(captured.globalModals, 'GlobalModals').filteredImages).toEqual([]);
        expect(captured.viewer).toBeNull();
    });

    it('handles orchestration defaults, picker variants, and viewer boundaries', async () => {
        mocks.settings.libraryLayoutMode = undefined;
        mocks.images = [
            image('one'),
            {
                ...image('two'),
                metadata: { ...image('two').metadata, positivePrompt: 42 as unknown as string },
            },
            {
                ...image('three'),
                metadata: {
                    ...image('three').metadata,
                    positivePrompt: 'a, this prompt token is deliberately much longer than forty characters',
                },
            },
        ];
        render(<App />);
        const layout = requireProbe(captured.appLayout, 'AppLayout');

        // Nothing is selected, so there is nothing the dialog could add.
        act(() => layout.handleOpenCollectionModal());
        expect(mocks.modals.openModal).not.toHaveBeenCalledWith('addToCollection');
        expect(mocks.addToast).toHaveBeenCalledWith('Select images first', 'info');

        act(() => layout.setExportIds(new Set()));
        requireProbe(captured.globalModals, 'GlobalModals').onExportConfirm('all', 'C:/out');
        expect(mocks.handleExportConfirm).toHaveBeenCalledWith('all', 'C:/out', undefined);
        requireProbe(captured.globalModals, 'GlobalModals').onDeleteCollectionConfirm();
        expect(mocks.deleteCollection).not.toHaveBeenCalled();

        act(() => layout.handlers.setContextMenu({ x: 1, y: 2, imageId: 'one' }));
        requireProbe(captured.contextMenu, 'AppContextMenu').onMoveToCollection();
        expect(mocks.modals.setSourceCollectionId).not.toHaveBeenCalledWith(expect.any(String));

        (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
        vi.mocked(pickLibraryFiles).mockResolvedValueOnce(['C:/single.png']);
        await act(async () => requireProbe(captured.importModal, 'ImportModal').onImportFiles());
        expect(mocks.handleImportPaths).toHaveBeenCalledWith(['C:/single.png'], undefined, { mediaKind: 'images' });
        vi.mocked(pickLibraryFiles).mockResolvedValueOnce([]);
        await act(async () => requireProbe(captured.importModal, 'ImportModal').onImportFiles());

        act(() => layout.setSelectedImageIndex(0));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        act(() => requireProbe(captured.viewer, 'ImageViewer').onPrev());
        expect(captured.viewer?.image.id).toBe('one');

        act(() => layout.setSelectedImageIndex(mocks.images.length - 1));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('three'));
        act(() => requireProbe(captured.viewer, 'ImageViewer').onNext());
        expect(captured.viewer?.image.id).toBe('three');
    });

    it('derives fallback collection totals, onboarding visibility, and guarded prompt tags', async () => {
        vi.useFakeTimers();
        mocks.settings.hasCompletedOnboarding = false;
        mocks.collections = [
            {
                id: 'collection-a',
                name: 'Collection A',
                imageIds: ['one', 'two'],
                createdAt: 1,
                source: 'ambit',
            },
        ];
        mocks.filters = createDefaultFilters({ collectionId: 'collection-a' });
        mocks.images = [
            { ...image('one'), metadata: { ...image('one').metadata, positivePrompt: 42 as unknown as string } },
            {
                ...image('two'),
                metadata: {
                    ...image('two').metadata,
                    positivePrompt: 'a, this prompt token is deliberately much longer than forty characters',
                },
            },
        ];

        render(<App />);

        expect(requireProbe(captured.appLayout, 'AppLayout').scopeTotal).toBe(2);
        expect(requireProbe(captured.onboarding, 'OnboardingWizard').isOpen).toBe(true);
        await act(async () => vi.advanceTimersByTimeAsync(1000));
    });

    it('forwards AI, drag-drop, folder-monitor, and shortcut adapters', async () => {
        render(<App />);
        requireProbe(mocks.aiSearchOptions, 'AI search options').onOpenSettings();
        expect(mocks.modals.setInitialSettingsTab).toHaveBeenCalledWith('experiments');

        const dragOptions = requireProbe(mocks.dragDropOptions, 'Drag-drop options');
        const file = new File(['image'], 'drop.png', { type: 'image/png' });
        // Outside the desktop runtime a drop is imported in memory (browser mock mode).
        dragOptions.onDropFiles([file]);
        expect(mocks.handleImportFiles).toHaveBeenCalledWith([file]);

        const monitorOptions = mocks.folderMonitor.mock.calls[0][0] as {
            onScan: (folders: AppSettings['monitoredFolders'], options: { forceRescan: boolean }) => void;
        };
        monitorOptions.onScan(mocks.settings.monitoredFolders, { forceRescan: true });
        expect(mocks.handleImportFolders).toHaveBeenCalledWith(mocks.settings.monitoredFolders, { forceRescan: true });

        const shortcuts = mocks.shortcuts.mock.calls[0][0] as ShortcutProbe;
        shortcuts.handleBulkDelete();
        expect(mocks.modals.openModal).toHaveBeenCalledWith('deleteConfirm');
        mocks.settings.confirmDelete = false;
        shortcuts.handleBulkDelete();
        shortcuts.togglePrivacyMode();
        shortcuts.toggleMasking();
        shortcuts.toggleFavorite();
        shortcuts.togglePin();
        shortcuts.openCollection();
        shortcuts.openSettings();
        act(() => shortcuts.openImport());
        shortcuts.closeAllModals();
        shortcuts.toggleShortcuts();
        shortcuts.toggleCommandPalette();

        expect(mocks.executeDelete).toHaveBeenCalled();
        expect(mocks.handleTogglePrivacy).toHaveBeenCalled();
        expect(mocks.handleBulkMask).toHaveBeenCalled();
        expect(mocks.handleShortcutFavorite).toHaveBeenCalled();
        expect(mocks.handleShortcutPin).toHaveBeenCalled();
        expect(mocks.modals.closeAllModals).toHaveBeenCalled();
        expect(mocks.modals.setShortcutsModalTab).toHaveBeenCalledWith('shortcuts');
        expect(mocks.modals.setInitialSettingsTab).toHaveBeenCalledWith('general');
        expect(mocks.modals.openModal).toHaveBeenCalledWith('settings');
        expect(mocks.modals.openModal).toHaveBeenCalledWith('commandPalette');

        act(() => requireProbe(captured.appLayout, 'AppLayout').onMaintenanceViewerOpenChange(true));
        const updatedShortcuts = mocks.shortcuts.mock.calls.at(-1)?.[0] as ShortcutProbe;
        expect(updatedShortcuts.isViewerOpen).toBe(true);
    });

    it('reports a failed native picker on desktop instead of opening the path-less file input (#493)', async () => {
        (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
        vi.mocked(pickLibraryFiles).mockRejectedValueOnce(new Error('picker unavailable'));
        render(<App />);
        const input = mocks.fileInputRef.current;
        if (!input) throw new Error('File input was not attached');
        const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => undefined);

        await act(async () => requireProbe(captured.importModal, 'ImportModal').onImportFiles());

        expect(mocks.addToast).toHaveBeenCalledWith('Image import failed: Error: picker unavailable', 'error');
        expect(clickSpy).not.toHaveBeenCalled();
    });

    it('derives smart collection scope labels and counts', () => {
        const smart: SmartCollection = {
            id: 'smart-a',
            name: 'Smart A',
            imageIds: [],
            count: 12,
            createdAt: 1,
            source: 'ambit',
            filters: createDefaultFilters({ searchQuery: 'portrait' }),
        };
        mocks.collections = [smart];
        mocks.filters = createDefaultFilters({ collectionId: 'smart-a' });

        render(<App />);

        expect(requireProbe(captured.appLayout, 'AppLayout').scopeName).toBe('Smart A');
        expect(requireProbe(captured.appLayout, 'AppLayout').scopeTotal).toBe(2);
    });

    it('updates searches and delegates viewer recovery launch', async () => {
        render(<App />);
        act(() => requireProbe(captured.appLayout, 'AppLayout').setViewingImageId('one'));
        await waitFor(() => expect(captured.viewer?.image.id).toBe('one'));
        const viewer = requireProbe(captured.viewer, 'ImageViewer');

        viewer.onSearch('new term');
        await waitFor(() => expect(mocks.setFilters).toHaveBeenCalled());
        expect(mocks.setRecentSearches).toHaveBeenCalledWith(expect.any(Function));
        viewer.onRecoverMetadata();
        expect(mocks.openMetadataRecovery).toHaveBeenCalledWith();
    });

    it('imports selected browser files through the hidden input', () => {
        render(<App />);
        const input = mocks.fileInputRef.current;
        if (!input) throw new Error('File input was not attached');
        const files = [new File(['a'], 'a.png', { type: 'image/png' })];
        fireEvent.change(input, { target: { files } });
        expect(mocks.importImages).toHaveBeenCalled();
    });
});
