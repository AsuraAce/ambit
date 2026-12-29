import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '../../../test/testUtils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MaintenanceTab } from '../../../hooks/useMaintenanceData';
import { useLibraryStore } from '../../../stores/libraryStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { type AIImage, type VideoAsset, GeneratorTool } from '../../../types';
import type { DeleteRemovedImagesResult } from '../../../bindings';
import { findLoadedImage, removeLoadedImages, updateLoadedImage } from '../../../utils/loadedImages';
import { MaintenanceView } from './MaintenanceView';
import { endOwnerSwitchForTest, OWNER_SWITCH_TOAST, startOwnerSwitchForTest } from '../../../test/ownerSwitch';

const maintenanceDataMock = vi.hoisted(() => ({
    isLoading: false,
    initializedTabs: new Set<string>(['missing']),
    localDeletedImages: [] as AIImage[],
    localUntaggedImages: [] as AIImage[],
    localUnoptimizedImages: [] as AIImage[],
    localDuplicateCandidates: [] as AIImage[],
    localMissingImages: [] as AIImage[],
    localIntermediateImages: [] as AIImage[],
    unoptimizedTotalCount: 0,
    hasActiveLoadError: false,
    hasLoadedActiveTab: true,
    /** Gets whether the view holds back reloads, at each render. */
    recordPaused: vi.fn(),
    refreshData: vi.fn().mockResolvedValue(undefined),
    retryActiveTab: vi.fn().mockResolvedValue(undefined),
    setLocalDeletedImages: vi.fn(),
    setLocalUntaggedImages: vi.fn(),
    setLocalUnoptimizedImages: vi.fn(),
    setLocalMissingImages: vi.fn(),
    setLocalDuplicateCandidates: vi.fn(),
    setLocalIntermediateImages: vi.fn(),
}));

const imageRepoMock = vi.hoisted(() => ({
    getImagesByIds: vi.fn().mockResolvedValue([]),
    getRemovedImagesByIds: vi.fn().mockResolvedValue([]),
}));

const thumbnailServiceMock = vi.hoisted(() => ({
    regenerateAllUnoptimized: vi.fn().mockResolvedValue(0),
}));

const thumbnailConsumerRefreshMock = vi.hoisted(() => ({
    refreshThumbnailConsumers: vi.fn().mockResolvedValue(undefined),
}));

const toastMock = vi.hoisted(() => ({
    addToast: vi.fn(),
}));

const libraryContextMock = vi.hoisted(() => ({
    activeSqlWhere: 'WHERE model_name = ?',
    activeSqlParams: ['model-a'] as unknown[],
}));

const createImage = (overrides: Partial<AIImage> = {}): AIImage => ({
    id: 'image-1',
    url: 'file:///image-1.png',
    thumbnailUrl: 'file:///thumb-1.png',
    filename: 'image-1.png',
    timestamp: 1,
    width: 512,
    height: 512,
    isFavorite: false,
    metadata: {
        tool: GeneratorTool.UNKNOWN,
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

const createVideo = (overrides: Partial<VideoAsset> = {}): VideoAsset => ({
    ...createImage(),
    id: 'video-1',
    url: 'file:///video-1.webm',
    thumbnailUrl: 'file:///video-thumb-1.webp',
    filename: 'video-1.webm',
    mediaType: 'video',
    durationMs: 1_000,
    videoCodec: 'vp9',
    audioPresent: false,
    rotationDegrees: 0,
    probeStatus: 'ready',
    playbackStatus: 'playable',
    ...overrides,
});

vi.mock('../../../hooks/useMaintenanceData', () => ({
    useMaintenanceData: (_tab: string, _scope: string, isReloadPaused: boolean) => ({
        ...(maintenanceDataMock.recordPaused(isReloadPaused) as object | undefined),
        isLoading: maintenanceDataMock.isLoading,
        initializedTabs: maintenanceDataMock.initializedTabs,
        localDeletedImages: maintenanceDataMock.localDeletedImages,
        localUntaggedImages: maintenanceDataMock.localUntaggedImages,
        localUnoptimizedImages: maintenanceDataMock.localUnoptimizedImages,
        localDuplicateCandidates: maintenanceDataMock.localDuplicateCandidates,
        localMissingImages: maintenanceDataMock.localMissingImages,
        localIntermediateImages: maintenanceDataMock.localIntermediateImages,
        unoptimizedTotalCount: maintenanceDataMock.unoptimizedTotalCount,
        hasActiveLoadError: maintenanceDataMock.hasActiveLoadError,
        hasLoadedActiveTab: maintenanceDataMock.hasLoadedActiveTab,
        refreshData: maintenanceDataMock.refreshData,
        retryActiveTab: maintenanceDataMock.retryActiveTab,
        setLocalDeletedImages: maintenanceDataMock.setLocalDeletedImages,
        setLocalUntaggedImages: maintenanceDataMock.setLocalUntaggedImages,
        setLocalUnoptimizedImages: maintenanceDataMock.setLocalUnoptimizedImages,
        setLocalMissingImages: maintenanceDataMock.setLocalMissingImages,
        setLocalDuplicateCandidates: maintenanceDataMock.setLocalDuplicateCandidates,
        setLocalIntermediateImages: maintenanceDataMock.setLocalIntermediateImages,
    }),
}));

vi.mock('../../../hooks/useToast', () => ({
    useToast: () => toastMock,
}));

vi.mock('../../../contexts/LibraryContext', () => ({
    useLibraryContext: () => libraryContextMock,
}));

vi.mock('./MaintenanceTabs', () => ({
    MAINTENANCE_TABS: [
        { id: 'missing', label: 'Missing' },
        { id: 'thumbnails', label: 'Thumbnails' },
        { id: 'duplicates', label: 'Duplicates' },
        { id: 'untagged', label: 'Untagged' },
        { id: 'intermediates', label: 'Intermediates' },
        { id: 'trash', label: 'Removed' },
    ],
    MaintenanceTabs: ({ activeTab, onTabChange }: { activeTab: MaintenanceTab; onTabChange: (tab: MaintenanceTab) => void }) => (
        <div data-testid="maintenance-tabs" data-active-tab={activeTab}>
            {(['missing', 'trash', 'untagged', 'thumbnails', 'duplicates', 'intermediates'] as MaintenanceTab[]).map((tab) => (
                <button key={tab} onClick={() => onTabChange(tab)}>
                    Tab {tab}
                </button>
            ))}
        </div>
    ),
}));

vi.mock('./LibraryHealth', () => ({
    LibraryHealth: ({ onScanComplete }: { onScanComplete: (ids: string[]) => void }) => (
        <div data-testid="library-health">
            <button onClick={() => onScanComplete(['missing-scan'])}>Scan Missing</button>
            <button onClick={() => onScanComplete([])}>Clear Missing Scan</button>
        </div>
    ),
}));

vi.mock('./MissingTab', () => ({
    MissingTab: ({
        images,
        onItemClick,
        onSelectAll,
        onDeleteSelected,
        onPurgeMissing,
        onViewImage,
        onRangeSelection,
        onBackgroundClick,
    }: {
        images: AIImage[];
        onItemClick: (id: string, index: number, event: React.MouseEvent) => void;
        onSelectAll: () => void;
        onDeleteSelected: () => void;
        onPurgeMissing: () => void;
        onViewImage: (id: string) => void;
        onRangeSelection: (indexes: number[], additive: boolean) => void;
        onBackgroundClick: () => void;
    }) => (
        <div>
            <div data-testid="missing-count">{images.length}</div>
            {images[0] && <button onClick={() => onViewImage(images[0].id)}>Open Missing Viewer</button>}
            {images[0] && <button onClick={(event) => onItemClick(images[0].id, 0, event)}>Select Missing Item</button>}
            <button onClick={onSelectAll}>Select All Missing</button>
            <button onClick={onDeleteSelected}>Delete Missing</button>
            <button onClick={onPurgeMissing}>Purge Missing</button>
            <button onClick={() => onRangeSelection([0], true)}>Range Missing</button>
            <button onClick={onBackgroundClick}>Clear Missing Selection</button>
        </div>
    ),
}));

vi.mock('./TrashTab', () => ({
    TrashTab: ({
        images,
        onSelectAll,
        onRestoreSelected,
        onDeleteSelected,
        onItemClick,
        busyAction,
    }: {
        images: AIImage[];
        onSelectAll: () => void;
        onRestoreSelected: () => void;
        onDeleteSelected: () => void;
        onItemClick: (id: string, index: number, event: React.MouseEvent) => void;
        busyAction: string | null;
    }) => (
        <div data-testid="trash-tab" data-busy={busyAction ?? ''}>
            <button onClick={onSelectAll}>Select All Trash</button>
            <button onClick={onRestoreSelected}>Restore Trash</button>
            <button onClick={onDeleteSelected}>Delete Trash</button>
            {images[0] && <button onClick={(event) => onItemClick(images[0].id, 0, event)}>Open Trash Viewer</button>}
        </div>
    ),
}));

vi.mock('./UntaggedTab', () => ({
    UntaggedTab: ({
        images,
        untaggedScope,
        onSelectAll,
        onRemoveFromLibrary,
        onScopeChange,
        onViewImage,
    }: {
        images: AIImage[];
        untaggedScope: 'global' | 'filtered';
        onSelectAll: () => void;
        onRemoveFromLibrary: () => void;
        onScopeChange: (scope: 'global' | 'filtered') => void;
        onViewImage: (id: string) => void;
    }) => (
        <div data-testid="untagged-tab" data-scope={untaggedScope}>
            <button onClick={onSelectAll}>Select All Untagged</button>
            <button onClick={onRemoveFromLibrary}>Remove Untagged</button>
            <button onClick={() => onScopeChange('filtered')}>Filter Untagged</button>
            {images[0] && <button onClick={() => onViewImage(images[0].id)}>Open Untagged Viewer</button>}
        </div>
    ),
}));

vi.mock('./ThumbnailsTab', () => ({
    ThumbnailsTab: ({
        images,
        selectedIds,
        thumbnailsScope,
        onItemClick,
        onSelectAll,
        onRegenerate,
        onScopeChange,
        onIncludeUpgradeableChange,
        onRepairComplete,
    }: {
        images: AIImage[];
        selectedIds: Set<string>;
        thumbnailsScope: 'global' | 'filtered';
        onItemClick: (id: string, index: number, event: React.MouseEvent) => void;
        onSelectAll: () => void;
        onRegenerate: (ids?: string[]) => void;
        onScopeChange: (scope: 'global' | 'filtered') => void;
        onIncludeUpgradeableChange: (include: boolean) => void;
        onRepairComplete: () => void;
    }) => (
        <div data-testid="thumbnails-tab" data-scope={thumbnailsScope}>
            {images[0] && <button onClick={(event) => onItemClick(images[0].id, 0, event)}>Open Thumbnail Viewer</button>}
            <button onClick={onSelectAll}>Select All Thumbnails</button>
            <button onClick={() => onRegenerate(Array.from(selectedIds))}>Regenerate Selected</button>
            <button onClick={() => onRegenerate()}>Regenerate All</button>
            <button onClick={() => onScopeChange('filtered')}>Filter Thumbnails</button>
            <button onClick={() => onIncludeUpgradeableChange(true)}>Include Upgradeable</button>
            <button onClick={onRepairComplete}>Repair Complete</button>
        </div>
    ),
}));

vi.mock('./IntermediatesTab', () => ({
    IntermediatesTab: ({
        images,
        scope,
        onSelectAll,
        onDeleteSelected,
        onUnmarkSelected,
        onScopeChange,
        onViewImage,
    }: {
        images: AIImage[];
        scope: 'global' | 'filtered';
        onSelectAll: () => void;
        onDeleteSelected: () => void;
        onUnmarkSelected: () => void;
        onScopeChange: (scope: 'global' | 'filtered') => void;
        onViewImage: (id: string) => void;
    }) => (
        <div data-testid="intermediates-tab" data-scope={scope}>
            <button onClick={onSelectAll}>Select All Intermediates</button>
            <button onClick={onDeleteSelected}>Delete Intermediates</button>
            <button onClick={onUnmarkSelected}>Unmark Intermediates</button>
            <button onClick={() => onScopeChange('filtered')}>Filter Intermediates</button>
            {images[0] && <button onClick={() => onViewImage(images[0].id)}>Open Intermediate Viewer</button>}
        </div>
    ),
}));

vi.mock('./DuplicateFinder', () => ({
    DuplicateFinder: ({
        images,
        onResolve,
        onRefresh,
        onViewImage,
        onCompareImages,
    }: {
        images: AIImage[];
        onResolve: (resolutions: Array<{ keepId: string; removeIds: string[] }>) => void;
        onRefresh: () => void;
        onViewImage: (id: string) => void;
        onCompareImages: (first: AIImage, second: AIImage) => void;
    }) => (
        <div data-testid="duplicate-finder">
            {images[0] && <button onClick={() => onViewImage(images[0].id)}>Open Duplicate Viewer</button>}
            {images.length > 1 && <button onClick={() => onCompareImages(images[0], images[1])}>Compare Duplicates</button>}
            {images.length > 1 && (
                <button onClick={() => onResolve([{ keepId: images[0].id, removeIds: [images[1].id] }])}>Resolve Duplicates</button>
            )}
            <button onClick={onRefresh}>Refresh Duplicates</button>
        </div>
    ),
}));

vi.mock('./ScanPlaceholder', () => ({
    ScanPlaceholder: ({
        tab,
        onStartScan,
    }: {
        tab: MaintenanceTab;
        onStartScan: (tab: MaintenanceTab, scope: 'global' | 'filtered') => void;
    }) => (
        <div>
            <button onClick={() => onStartScan(tab, 'filtered')}>Start {tab} Scan</button>
            <button onClick={() => onStartScan(tab, 'global')}>Start {tab} Global Scan</button>
        </div>
    ),
}));

vi.mock('../../../features/viewer/components/ImageViewer', () => ({
    ImageViewer: ({
        image,
        onDelete,
        onNext,
        onPrev,
        onClose,
        onToggleFavorite,
        onTogglePin,
        onSetCollectionMembership,
        onSearch,
        onOpenSettings,
        onRecoverMetadata,
        onOpenReferencedImage,
        onUpdatePrompt,
        onSetImageKind,
        isShortcutBlocked,
    }: {
        image: AIImage;
        onDelete?: () => void;
        onNext: () => void;
        onPrev: () => void;
        onClose: () => void;
        onToggleFavorite?: (id: string) => void;
        onTogglePin?: (id: string, pinned: boolean) => void;
        onSetCollectionMembership?: (imageId: string, collectionId: string, shouldBelong: boolean) => Promise<boolean>;
        onSearch: () => void;
        onOpenSettings: () => void;
        onOpenReferencedImage?: (imageId: string) => Promise<boolean>;
        onRecoverMetadata?: () => void;
        onUpdatePrompt?: (id: string, prompt: string) => void;
        onSetImageKind?: (id: string, sourceKindOverride: 'generated' | 'photograph' | 'other' | null) => void | Promise<void>;
        isShortcutBlocked?: boolean;
    }) => (
        <div
            data-testid="maintenance-viewer"
            data-image-id={image.id}
            data-prompt={image.metadata.positivePrompt}
            data-metadata={JSON.stringify(image.metadata)}
            data-original-chunks={JSON.stringify(image.originalChunks)}
            data-editable={String(Boolean(onUpdatePrompt))}
            data-kind-editable={String(Boolean(onSetImageKind))}
            data-shortcuts-blocked={String(isShortcutBlocked)}
        >
            {onDelete && <button onClick={onDelete}>Viewer Cleanup</button>}
            <button onClick={onNext}>Viewer Next</button>
            <button onClick={onPrev}>Viewer Previous</button>
            <button onClick={onClose}>Close Viewer</button>
            {onToggleFavorite && <button onClick={() => onToggleFavorite(image.id)}>Favorite Viewer</button>}
            {onTogglePin && <button onClick={() => onTogglePin(image.id, true)}>Pin Viewer</button>}
            {onSetCollectionMembership && (
                <button onClick={() => void onSetCollectionMembership(image.id, 'collection', true)}>Add Viewer Collection</button>
            )}
            {onSetCollectionMembership && (
                <button onClick={() => void onSetCollectionMembership(image.id, 'collection', false)}>Remove Viewer Collection</button>
            )}
            <button onClick={onSearch}>Viewer Search</button>
            <button onClick={onOpenSettings}>Viewer Settings</button>
            {onRecoverMetadata && <button onClick={onRecoverMetadata}>Recover Viewer Prompt</button>}
            {onOpenReferencedImage && <button onClick={() => void onOpenReferencedImage('hidden-reference')}>Open Viewer Reference</button>}
            {onSetImageKind && <button onClick={() => void onSetImageKind(image.id, 'other')}>Set Viewer Other</button>}
            {onSetImageKind && <button onClick={() => void onSetImageKind(image.id, null)}>Set Viewer Automatic</button>}
        </div>
    ),
}));

vi.mock('../../../features/viewer/components/VideoViewer', () => ({
    VideoViewer: ({
        video,
        onDelete,
        onClose,
        onToggleFavorite,
        onTogglePin,
        onUpdateNotes,
        onSetCollectionMembership,
    }: {
        video: VideoAsset;
        onDelete?: (id: string) => void;
        onClose: () => void;
        onToggleFavorite?: (id: string) => void;
        onTogglePin?: (id: string, pinned: boolean) => void;
        onUpdateNotes?: (id: string, notes: string) => void;
        onSetCollectionMembership?: (imageId: string, collectionId: string, shouldBelong: boolean) => Promise<boolean>;
    }) => (
        <div
            data-testid="maintenance-video-viewer"
            data-video-id={video.id}
            data-metadata={JSON.stringify(video.metadata)}
            data-original-chunks={JSON.stringify(video.originalChunks)}
            data-editable={String(Boolean(onUpdateNotes))}
        >
            {onDelete && <button onClick={() => onDelete(video.id)}>Video Cleanup</button>}
            <button onClick={onClose}>Close Video Viewer</button>
            {onToggleFavorite && <button onClick={() => onToggleFavorite(video.id)}>Favorite Video Viewer</button>}
            {onTogglePin && <button onClick={() => onTogglePin(video.id, true)}>Pin Video Viewer</button>}
            {onUpdateNotes && <button onClick={() => onUpdateNotes(video.id, 'video notes')}>Update Video Notes</button>}
            {onSetCollectionMembership && (
                <button onClick={() => void onSetCollectionMembership(video.id, 'collection', true)}>Add Video Collection</button>
            )}
        </div>
    ),
}));

vi.mock('../../../features/viewer/components/CompareModal', () => ({
    CompareModal: ({
        imageA,
        imageB,
        onClose,
        onToggleFavorite,
        onTogglePin,
    }: {
        imageA: AIImage;
        imageB: AIImage;
        onClose: () => void;
        onToggleFavorite: (id: string) => void;
        onTogglePin?: (id: string, pinned: boolean) => void;
    }) => (
        <div data-testid="compare-modal" data-pinned={`${!!imageA.isPinned},${!!imageB.isPinned}`}>
            <button onClick={onClose}>Close Compare</button>
            <button onClick={() => onToggleFavorite(imageA.id)}>Favorite Compare</button>
            {onTogglePin && <button onClick={() => onTogglePin(imageA.id, true)}>Pin Compare</button>}
            {onTogglePin && <button onClick={() => onTogglePin(imageB.id, true)}>Pin Compare B</button>}
        </div>
    ),
}));

vi.mock('../../../services/db/imageRepo', () => ({
    getImagesByIds: imageRepoMock.getImagesByIds,
    getRemovedImagesByIds: imageRepoMock.getRemovedImagesByIds,
}));

vi.mock('../../../services/thumbnailService', () => ({
    regenerateAllUnoptimized: thumbnailServiceMock.regenerateAllUnoptimized,
}));

vi.mock('../../../services/thumbnailConsumerRefresh', () => ({
    refreshThumbnailConsumers: thumbnailConsumerRefreshMock.refreshThumbnailConsumers,
}));

const createProps = (): React.ComponentProps<typeof MaintenanceView> => ({
    images: [],
    onResolveDuplicate: vi.fn().mockResolvedValue(undefined),
    onRestoreImages: vi.fn().mockResolvedValue(undefined),
    onSetIntermediate: vi.fn().mockResolvedValue(true),
    onRemoveFromLibrary: vi.fn().mockResolvedValue(undefined),
    onDeleteFile: vi.fn().mockResolvedValue({
        clearedIds: [],
        trashedIds: [],
        alreadyMissingIds: [],
        failedIds: [],
        cleanupPendingIds: [],
        thumbnailWarningIds: [],
        notFoundIds: [],
    }),
    onEmptyTrash: vi.fn().mockResolvedValue(undefined),
    onViewImage: vi.fn(),
    onRegenerateThumbnails: vi.fn().mockResolvedValue(undefined),
    maskedKeywords: [],
    onToggleFavorite: vi.fn(),
    onTogglePin: vi.fn(),
    onViewerOpenChange: vi.fn(),
    onOpenReferencedImage: vi.fn().mockResolvedValue(true),
    onSearch: vi.fn(),
    onOpenSettings: vi.fn(),
    isShortcutBlocked: false,
    onSetCollectionMembership: vi.fn().mockResolvedValue(true),
});

const renderView = (overrides: Partial<React.ComponentProps<typeof MaintenanceView>> = {}) => {
    const props = { ...createProps(), ...overrides };
    return { props, ...render(<MaintenanceView {...props} />) };
};

const setConfirmDelete = (confirmDelete: boolean) =>
    useSettingsStore.setState((state) => ({ settings: { ...state.settings, confirmDelete } }));

const queryQuestion = () => screen.queryByRole('dialog', { name: 'Remove from Library?' });

describe('MaintenanceView', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        maintenanceDataMock.isLoading = false;
        maintenanceDataMock.initializedTabs = new Set(['missing']);
        maintenanceDataMock.localDeletedImages = [];
        maintenanceDataMock.localUntaggedImages = [];
        maintenanceDataMock.localUnoptimizedImages = [];
        maintenanceDataMock.localDuplicateCandidates = [];
        maintenanceDataMock.localMissingImages = [];
        maintenanceDataMock.localIntermediateImages = [];
        maintenanceDataMock.unoptimizedTotalCount = 0;
        maintenanceDataMock.hasActiveLoadError = false;
        maintenanceDataMock.hasLoadedActiveTab = true;
        maintenanceDataMock.refreshData.mockResolvedValue(undefined);
        maintenanceDataMock.retryActiveTab.mockResolvedValue(undefined);
        maintenanceDataMock.setLocalMissingImages.mockImplementation((update) => {
            maintenanceDataMock.localMissingImages = typeof update === 'function' ? update(maintenanceDataMock.localMissingImages) : update;
        });
        imageRepoMock.getImagesByIds.mockResolvedValue([]);
        imageRepoMock.getRemovedImagesByIds.mockImplementation(async (ids: string[]) =>
            maintenanceDataMock.localDeletedImages.filter((image) => ids.includes(image.id))
        );
        thumbnailServiceMock.regenerateAllUnoptimized.mockResolvedValue(0);
        thumbnailConsumerRefreshMock.refreshThumbnailConsumers.mockResolvedValue(undefined);
        useLibraryStore.setState(useLibraryStore.getInitialState(), true);
        // Most tests here cover what a removal does, not the question before it.
        setConfirmDelete(false);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        useSettingsStore.setState(useSettingsStore.getInitialState(), true);
    });

    describe('removing from the viewer with Confirm Deletions on', () => {
        const openTwoMissing = () => {
            setConfirmDelete(true);
            maintenanceDataMock.localMissingImages = [
                createImage({ id: 'missing-1', isMissing: true }),
                createImage({ id: 'missing-2', isMissing: true }),
            ];
            const view = renderView({ onRemoveFromLibrary: vi.fn(async (ids: string[]) => removeLoadedImages(ids)) });
            fireEvent.click(screen.getByText('Open Missing Viewer'));
            return view;
        };

        it('asks above the viewer, and Cancel keeps the viewer on the same image', async () => {
            const { props } = openTwoMissing();
            fireEvent.click(screen.getByText('Viewer Next'));
            fireEvent.click(screen.getByText('Viewer Cleanup'));

            const question = screen.getByRole('dialog', { name: 'Remove from Library?' });
            // The viewers are at 100.
            expect(Number(question.parentElement?.style.zIndex)).toBeGreaterThan(100);
            // Otherwise the arrow keys would change the image the question is about.
            expect(screen.getByTestId('maintenance-viewer').getAttribute('data-shortcuts-blocked')).toBe('true');
            fireEvent.click(screen.getByText('Cancel'));

            await waitFor(() => expect(queryQuestion()).toBeNull());
            expect(props.onRemoveFromLibrary).not.toHaveBeenCalled();
            expect(screen.getByTestId('maintenance-viewer').getAttribute('data-image-id')).toBe('missing-2');
            expect(screen.getByTestId('maintenance-viewer').getAttribute('data-shortcuts-blocked')).toBe('false');
        });

        it('removes only the image on screen after the user confirms', async () => {
            const { props } = openTwoMissing();
            fireEvent.click(screen.getByText('Viewer Next'));
            fireEvent.click(screen.getByText('Viewer Cleanup'));
            expect(props.onRemoveFromLibrary).not.toHaveBeenCalled();
            fireEvent.click(screen.getByText('Confirm'));

            await waitFor(() => expect(screen.queryByTestId('maintenance-viewer')).toBeNull());
            expect(props.onRemoveFromLibrary).toHaveBeenCalledExactlyOnceWith(['missing-2']);
            await waitFor(() => expect(queryQuestion()).toBeNull());
        });

        // The dialog fades out, so its buttons still take a click for a moment after the answer.
        it.each([
            ['removes once when Confirm is clicked twice', 'Confirm', 1],
            ['removes nothing when Confirm is clicked just after Cancel', 'Cancel', 0],
        ])('%s', async (_name, firstClick, removals) => {
            const { props } = openTwoMissing();
            fireEvent.click(screen.getByText('Viewer Cleanup'));
            const confirm = screen.getByText('Confirm');
            fireEvent.click(screen.getByText(firstClick));
            expect(confirm.isConnected).toBe(true);
            fireEvent.click(confirm);

            await waitFor(() => expect(queryQuestion()).toBeNull());
            expect(props.onRemoveFromLibrary).toHaveBeenCalledTimes(removals);
        });

        it('asks for a video too', () => {
            setConfirmDelete(true);
            maintenanceDataMock.localMissingImages = [createVideo({ id: 'missing-video', isMissing: true })];
            const { props } = renderView();
            fireEvent.click(screen.getByText('Open Missing Viewer'));
            fireEvent.click(screen.getByText('Video Cleanup'));

            expect(queryQuestion()).not.toBeNull();
            expect(props.onRemoveFromLibrary).not.toHaveBeenCalled();
        });

        it('drops the question when the image leaves the library meanwhile, and does not ask it again on the next image', async () => {
            openTwoMissing();
            fireEvent.click(screen.getByText('Viewer Cleanup'));
            expect(queryQuestion()).not.toBeNull();
            act(() => removeLoadedImages(['missing-1']));
            await waitFor(() => expect(queryQuestion()).toBeNull());

            fireEvent.click(screen.getByText('Open Missing Viewer'));
            expect(screen.getByTestId('maintenance-viewer').getAttribute('data-image-id')).toBe('missing-2');
            expect(queryQuestion()).toBeNull();
        });

        it('refuses during an owner switch instead of asking first', () => {
            openTwoMissing();
            startOwnerSwitchForTest();
            try {
                fireEvent.click(screen.getByText('Viewer Cleanup'));
                expect(queryQuestion()).toBeNull();
                expect(toastMock.addToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
            } finally {
                endOwnerSwitchForTest();
            }
        });
    });

    describe.each([
        { button: 'Remove from Library in Missing', tab: 'missing', select: 'Select All Missing', remove: 'Delete Missing' },
        { button: 'Remove all from Library in Missing', tab: 'missing', select: null, remove: 'Purge Missing' },
        { button: 'Remove from Library in Untagged', tab: 'untagged', select: 'Select All Untagged', remove: 'Remove Untagged' },
    ])('$button with Confirm Deletions on', ({ tab, select, remove }) => {
        const pressRemove = async () => {
            if (select) fireEvent.click(await screen.findByText(select));
            fireEvent.click(screen.getByText(remove));
        };
        const openList = async () => {
            setConfirmDelete(true);
            const listed = [createImage({ id: 'a' }), createImage({ id: 'b' })];
            maintenanceDataMock.initializedTabs = new Set(['missing', 'untagged']);
            if (tab === 'missing') maintenanceDataMock.localMissingImages = listed;
            else maintenanceDataMock.localUntaggedImages = listed;
            maintenanceDataMock.setLocalUntaggedImages.mockImplementation((update) => {
                maintenanceDataMock.localUntaggedImages = update(maintenanceDataMock.localUntaggedImages);
            });
            const view = renderView();
            fireEvent.click(screen.getByText(`Tab ${tab}`));
            if (tab === 'untagged') await screen.findByTestId('untagged-tab');
            return view;
        };

        it('says how many items leave, and Cancel keeps them and the selection', async () => {
            const { props } = await openList();
            await pressRemove();

            expect(queryQuestion()?.textContent).toContain('Remove 2 items from Ambit');
            expect(props.onRemoveFromLibrary).not.toHaveBeenCalled();
            fireEvent.click(screen.getByText('Cancel'));
            await waitFor(() => expect(queryQuestion()).toBeNull());
            expect(props.onRemoveFromLibrary).not.toHaveBeenCalled();

            // Without selecting again.
            fireEvent.click(screen.getByText(remove));
            expect(queryQuestion()?.textContent).toContain('Remove 2 items from Ambit');
        });

        it('removes them once after the user confirms, even with a second click', async () => {
            const { props } = await openList();
            await pressRemove();
            const confirm = screen.getByText('Confirm');
            fireEvent.click(confirm);
            fireEvent.click(confirm);

            await waitFor(() => expect(queryQuestion()).toBeNull());
            expect(props.onRemoveFromLibrary).toHaveBeenCalledExactlyOnceWith(['a', 'b']);
            expect(maintenanceDataMock.refreshData.mock.calls.filter(([refreshed]) => refreshed === tab)).toHaveLength(1);
        });

        it('leaves out an item that left the list meanwhile, and drops the question with the last one', async () => {
            const { props } = await openList();
            await pressRemove();
            act(() => removeLoadedImages(['a']));
            expect(queryQuestion()?.textContent).toContain('Remove 1 item from Ambit');

            const confirm = screen.getByText('Confirm');
            act(() => removeLoadedImages(['b']));
            // Still clickable while it fades out.
            fireEvent.click(confirm);
            await waitFor(() => expect(queryQuestion()).toBeNull());
            expect(props.onRemoveFromLibrary).not.toHaveBeenCalled();
        });

        // A reload would change the list under the question.
        it('holds back reloads while it asks', async () => {
            const isPaused = () => maintenanceDataMock.recordPaused.mock.lastCall?.[0];
            await openList();
            expect(isPaused()).toBe(false);
            await pressRemove();
            expect(isPaused()).toBe(true);
            fireEvent.click(screen.getByText('Cancel'));
            expect(isPaused()).toBe(false);
        });

        it('refuses during an owner switch instead of asking first', async () => {
            await openList();
            startOwnerSwitchForTest();
            try {
                await pressRemove();
                expect(queryQuestion()).toBeNull();
                expect(toastMock.addToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
            } finally {
                endOwnerSwitchForTest();
            }
        });
    });

    it.each([
        ['only the selected items', ['Range Missing', 'Delete Missing'], ['a'], '1 item'],
        ['only the items listed when it asked', ['Purge Missing'], ['a', 'b'], '2 items'],
    ])('the list question removes %s', async (_name, clicks, removed, count) => {
        setConfirmDelete(true);
        const listed = [createImage({ id: 'a' }), createImage({ id: 'b' })];
        maintenanceDataMock.localMissingImages = listed;
        const { props } = renderView();
        clicks.forEach((label) => fireEvent.click(screen.getByText(label)));

        maintenanceDataMock.localMissingImages = [...listed, createImage({ id: 'new' })];
        act(() => useLibraryStore.getState().incrementLibraryContentVersion());
        expect(screen.getByTestId('missing-count').textContent).toBe('3');
        expect(queryQuestion()?.textContent).toContain(`Remove ${count} from Ambit`);
        fireEvent.click(screen.getByText('Confirm'));

        await waitFor(() => expect(queryQuestion()).toBeNull());
        expect(props.onRemoveFromLibrary).toHaveBeenCalledExactlyOnceWith(removed);
    });

    // Missing lists items whose file is gone, so the question must not promise to keep the file.
    it('does not say in Missing that the files stay on disk', () => {
        setConfirmDelete(true);
        maintenanceDataMock.localMissingImages = [createImage({ id: 'a', isMissing: true })];
        renderView();
        fireEvent.click(screen.getByText('Purge Missing'));
        expect(queryQuestion()?.textContent).toContain('Remove 1 item from Ambit?');
        expect(queryQuestion()?.textContent).not.toContain('keeping');
    });

    it.each(['image', 'video'] as const)('hydrates only the opened Removed %s for its viewer', async (mediaType) => {
        const light = mediaType === 'video' ? createVideo() : createImage();
        const full = {
            ...light,
            metadata: {
                ...light.metadata,
                model: 'Archived model',
                tool: GeneratorTool.COMFYUI,
                positivePrompt: 'Current prompt',
                negativePrompt: 'Original negative',
                steps: 28,
                workflowJson: '{"nodes":[]}',
            },
            originalChunks: { workflow: 'archived workflow' },
        };
        maintenanceDataMock.initializedTabs.add('trash');
        maintenanceDataMock.localDeletedImages = [light];
        imageRepoMock.getRemovedImagesByIds.mockResolvedValue([full]);
        renderView();
        fireEvent.click(screen.getByText('Tab trash'));
        expect(imageRepoMock.getRemovedImagesByIds).not.toHaveBeenCalled();
        fireEvent.click(await screen.findByText('Open Trash Viewer'));
        const viewerId = mediaType === 'video' ? 'maintenance-video-viewer' : 'maintenance-viewer';
        await waitFor(() => expect(screen.getByTestId(viewerId).getAttribute('data-metadata')).toBe(JSON.stringify(full.metadata)));
        expect(screen.getByTestId(viewerId).getAttribute('data-original-chunks')).toBe(JSON.stringify(full.originalChunks));
        expect(imageRepoMock.getRemovedImagesByIds).toHaveBeenCalledExactlyOnceWith([light.id]);
        expect(maintenanceDataMock.localDeletedImages[0]).toBe(light);
    });

    it('ignores a late Removed detail response after navigating to another item', async () => {
        const first = createImage({ id: 'first' });
        const second = createImage({ id: 'second' });
        maintenanceDataMock.initializedTabs.add('trash');
        maintenanceDataMock.localDeletedImages = [first, second];
        let resolveFirst!: (images: AIImage[]) => void;
        imageRepoMock.getRemovedImagesByIds
            .mockImplementationOnce(
                () =>
                    new Promise<AIImage[]>((resolve) => {
                        resolveFirst = resolve;
                    })
            )
            .mockResolvedValueOnce([{ ...second, metadata: { ...second.metadata, positivePrompt: 'Second full prompt' } }]);
        renderView();
        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Open Trash Viewer'));
        fireEvent.click(screen.getByText('Viewer Next'));
        await waitFor(() => expect(screen.getByTestId('maintenance-viewer').getAttribute('data-prompt')).toBe('Second full prompt'));
        await act(async () => resolveFirst([{ ...first, metadata: { ...first.metadata, positivePrompt: 'Late first prompt' } }]));
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-image-id')).toBe('second');
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-prompt')).toBe('Second full prompt');
        fireEvent.click(screen.getByText('Close Viewer'));
        expect(screen.queryByTestId('maintenance-viewer')).toBeNull();
    });

    it('reports failed Removed hydration and allows retry by reopening the viewer', async () => {
        const image = createImage();
        maintenanceDataMock.initializedTabs.add('trash');
        maintenanceDataMock.localDeletedImages = [image];
        imageRepoMock.getRemovedImagesByIds.mockRejectedValueOnce(new Error('sqlite busy'));
        renderView();
        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Open Trash Viewer'));
        await waitFor(() =>
            expect(toastMock.addToast).toHaveBeenCalledWith(
                'Could not load removed item details. Close and reopen the viewer to retry.',
                'error'
            )
        );
        fireEvent.click(screen.getByText('Close Viewer'));
        fireEvent.click(screen.getByText('Open Trash Viewer'));
        await waitFor(() => expect(imageRepoMock.getRemovedImagesByIds).toHaveBeenCalledTimes(2));
    });

    it('does not derive Missing tab results from gallery search images', () => {
        const galleryMissingImage = createImage({ id: 'gallery-missing', isMissing: true });

        renderView({ images: [galleryMissingImage] });

        expect(screen.getByTestId('missing-count').textContent).toBe('0');
    });

    it('uses remove-from-library cleanup from the Maintenance viewer', async () => {
        maintenanceDataMock.localMissingImages = [createImage({ id: 'missing-1', isMissing: true })];
        const onRemoveFromLibrary = vi.fn().mockResolvedValue(undefined);
        const onDeleteFile = vi.fn();

        renderView({ onRemoveFromLibrary, onDeleteFile });
        fireEvent.click(screen.getByText('Open Missing Viewer'));
        fireEvent.click(screen.getByText('Viewer Cleanup'));

        await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenCalledWith(['missing-1']));
        expect(onDeleteFile).not.toHaveBeenCalled();
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('missing', false, {
            scope: 'global',
            includeUpgradeable: undefined,
            runHashBackfill: false,
        });
    });

    it('opens maintenance videos in the video viewer and forwards generic actions', async () => {
        maintenanceDataMock.localMissingImages = [createVideo({ id: 'missing-video', isMissing: true })];
        const onRemoveFromLibrary = vi.fn().mockResolvedValue(undefined);
        const onToggleFavorite = vi.fn();
        const onTogglePin = vi.fn();
        const onUpdateNotes = vi.fn();
        const onSetCollectionMembership = vi.fn().mockResolvedValue(true);

        renderView({
            onRemoveFromLibrary,
            onToggleFavorite,
            onTogglePin,
            onUpdateNotes,
            onSetCollectionMembership,
        });
        fireEvent.click(screen.getByText('Open Missing Viewer'));

        expect(screen.getByTestId('maintenance-video-viewer').getAttribute('data-video-id')).toBe('missing-video');
        expect(screen.queryByTestId('maintenance-viewer')).toBeNull();
        fireEvent.click(screen.getByText('Favorite Video Viewer'));
        fireEvent.click(screen.getByText('Pin Video Viewer'));
        fireEvent.click(screen.getByText('Update Video Notes'));
        fireEvent.click(screen.getByText('Add Video Collection'));
        fireEvent.click(screen.getByText('Video Cleanup'));

        expect(onToggleFavorite).toHaveBeenCalledWith('missing-video');
        expect(onTogglePin).toHaveBeenCalledWith('missing-video', true);
        expect(onUpdateNotes).toHaveBeenCalledWith('missing-video', 'video notes');
        expect(onSetCollectionMembership).toHaveBeenCalledWith('missing-video', 'collection', true);
        await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenCalledWith(['missing-video']));
    });

    it('opens removed image and video records as read-only metadata', async () => {
        maintenanceDataMock.initializedTabs = new Set(['trash']);
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'trash-image', isDeleted: true })];
        const view = renderView();

        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Open Trash Viewer'));
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-editable')).toBe('false');
        expect(screen.queryByText('Recover Viewer Prompt')).toBeNull();
        expect(screen.queryByText('Favorite Viewer')).toBeNull();
        expect(screen.queryByText('Pin Viewer')).toBeNull();
        expect(screen.queryByText('Add Viewer Collection')).toBeNull();

        maintenanceDataMock.localDeletedImages = [createVideo({ id: 'trash-video', isDeleted: true })];
        view.rerender(<MaintenanceView {...view.props} />);
        fireEvent.click(await screen.findByText('Open Trash Viewer'));
        expect(screen.getByTestId('maintenance-video-viewer').getAttribute('data-editable')).toBe('false');
        expect(screen.queryByText('Favorite Video Viewer')).toBeNull();
        expect(screen.queryByText('Pin Video Viewer')).toBeNull();
        expect(screen.queryByText('Add Video Collection')).toBeNull();
    });

    it('fetches missing audit results from both the store and LibraryHealth', async () => {
        const storeImage = createImage({ id: 'missing-store', isMissing: true });
        const scanImage = createImage({ id: 'missing-scan', isMissing: true });
        imageRepoMock.getImagesByIds.mockResolvedValueOnce([storeImage]).mockResolvedValueOnce([scanImage]);

        renderView();
        act(() => {
            useLibraryStore.getState().setLastMissingScanResult({
                scanned: 10,
                total: 10,
                missingIds: ['missing-store'],
                sampleMissingPaths: ['missing-store.png'],
                wasCancelled: false,
            });
        });

        await waitFor(() => expect(imageRepoMock.getImagesByIds).toHaveBeenCalledWith(['missing-store']));
        fireEvent.click(await screen.findByText('Scan Missing'));
        await waitFor(() => expect(imageRepoMock.getImagesByIds).toHaveBeenCalledWith(['missing-scan']));
        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('1'));
        expect(imageRepoMock.getImagesByIds).toHaveBeenCalledTimes(2);

        fireEvent.click(screen.getByText('Clear Missing Scan'));
        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('0'));
    });

    it('clears the earlier fetched list when a rescan in the store finds nothing, without committing a stale frame', async () => {
        imageRepoMock.getImagesByIds.mockResolvedValueOnce([createImage({ id: 'missing-store', isMissing: true })]);
        const missingCountPerCommit: (string | null | undefined)[] = [];
        const props = createProps();
        render(
            <React.Profiler
                id="maintenance"
                onRender={() => missingCountPerCommit.push(document.querySelector('[data-testid="missing-count"]')?.textContent)}
            >
                <MaintenanceView {...props} />
            </React.Profiler>
        );
        act(() => {
            useLibraryStore.getState().setLastMissingScanResult({
                scanned: 10,
                total: 10,
                missingIds: ['missing-store'],
                sampleMissingPaths: ['missing-store.png'],
                wasCancelled: false,
            });
        });
        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('1'));

        missingCountPerCommit.length = 0;
        act(() => {
            useLibraryStore.getState().setLastMissingScanResult({
                scanned: 10,
                total: 10,
                missingIds: [],
                sampleMissingPaths: [],
                wasCancelled: false,
            });
        });

        expect(screen.getByTestId('missing-count').textContent).toBe('0');
        expect(missingCountPerCommit).not.toContain('1');
        expect(imageRepoMock.getImagesByIds).toHaveBeenCalledTimes(1);
    });

    it('logs failed missing-result hydration without breaking the tab', async () => {
        const failure = new Error('missing lookup failed');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        imageRepoMock.getImagesByIds.mockRejectedValueOnce(failure);

        renderView();
        fireEvent.click(await screen.findByText('Scan Missing'));

        await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Failed to fetch missing images', failure));
        expect(screen.getByTestId('missing-count').textContent).toBe('0');
    });

    it('cleans hydrated missing results through selected and viewer removal paths', async () => {
        const hydrated = createImage({ id: 'missing-scan', isMissing: true });
        imageRepoMock.getImagesByIds.mockResolvedValue([hydrated]);
        const onRemoveFromLibrary = vi.fn(async (ids: string[]) => removeLoadedImages(ids));
        renderView({ onRemoveFromLibrary });

        fireEvent.click(await screen.findByText('Scan Missing'));
        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('1'));
        fireEvent.click(screen.getByText('Select All Missing'));
        fireEvent.click(screen.getByText('Delete Missing'));
        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('0'));

        fireEvent.click(screen.getByText('Scan Missing'));
        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('1'));
        fireEvent.click(screen.getByText('Open Missing Viewer'));
        fireEvent.click(screen.getByText('Viewer Cleanup'));

        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('0'));
        expect(onRemoveFromLibrary).toHaveBeenCalledTimes(2);
        expect(onRemoveFromLibrary).toHaveBeenNthCalledWith(1, ['missing-scan']);
        expect(onRemoveFromLibrary).toHaveBeenNthCalledWith(2, ['missing-scan']);
    });

    // The library may no longer have a scanned image, for example after switching the InvokeAI owner.
    it.each([
        ['purging', ['Purge Missing']],
        ['deleting the selection', ['Select All Missing', 'Delete Missing']],
        ['viewer cleanup', ['Open Missing Viewer', 'Viewer Cleanup']],
    ])('drops a scanned image that was not in the library anymore after %s', async (_name, clicks) => {
        imageRepoMock.getImagesByIds.mockResolvedValue([createImage({ id: 'missing-scan', isMissing: true })]);
        renderView({ onRemoveFromLibrary: vi.fn().mockResolvedValue(undefined) });
        fireEvent.click(await screen.findByText('Scan Missing'));
        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('1'));

        clicks.forEach((label) => fireEvent.click(screen.getByText(label)));

        await waitFor(() => expect(screen.getByTestId('missing-count').textContent).toBe('0'));
    });

    it('purges the complete missing result and clears it immediately', async () => {
        maintenanceDataMock.localMissingImages = [
            createImage({ id: 'missing-a', isMissing: true }),
            createImage({ id: 'missing-b', isMissing: true }),
        ];
        const onRemoveFromLibrary = vi.fn(async (ids: string[]) => removeLoadedImages(ids));
        renderView({ onRemoveFromLibrary });

        fireEvent.click(screen.getByText('Purge Missing'));
        await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenLastCalledWith(['missing-a', 'missing-b']));
        await waitFor(() => expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('missing', false));
        expect(screen.getByTestId('missing-count').textContent).toBe('0');
    });

    it('restores selected rows and always confirms before moving Removed files to OS trash', async () => {
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'trash-a', isDeleted: true })];
        const onRestoreImages = vi.fn().mockResolvedValue(undefined);
        const onDeleteFile = vi.fn().mockResolvedValue({
            clearedIds: ['trash-a'],
            trashedIds: ['trash-a'],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        renderView({ onRestoreImages, onDeleteFile });

        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Restore Trash'));
        fireEvent.click(screen.getByText('Delete Trash'));
        expect(onRestoreImages).not.toHaveBeenCalled();
        expect(onDeleteFile).not.toHaveBeenCalled();
        fireEvent.click(await screen.findByText('Select All Trash'));
        fireEvent.click(screen.getByText('Restore Trash'));
        await waitFor(() => expect(onRestoreImages).toHaveBeenCalledWith(['trash-a']));

        fireEvent.click(screen.getByText('Select All Trash'));
        fireEvent.click(screen.getByText('Delete Trash'));
        expect(onDeleteFile).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog', { name: 'Move files to OS Trash?' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Move to OS Trash' }));
        await waitFor(() => expect(onDeleteFile).toHaveBeenCalledWith(['trash-a']));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('trash', false, { scope: 'global' });
    });

    it('blocks duplicate final-deletion confirmation while the first request is pending', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'trash']);
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'trash-a', isDeleted: true })];
        let resolveDelete: ((result: DeleteRemovedImagesResult) => void) | undefined;
        const onDeleteFile = vi.fn(
            () =>
                new Promise<DeleteRemovedImagesResult>((resolve) => {
                    resolveDelete = resolve;
                })
        );
        renderView({ onDeleteFile });

        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Select All Trash'));
        fireEvent.click(screen.getByText('Delete Trash'));
        const confirm = screen.getByRole('button', { name: 'Move to OS Trash' });
        fireEvent.click(confirm);
        fireEvent.click(confirm);

        expect(onDeleteFile).toHaveBeenCalledOnce();
        expect(screen.getByRole('button', { name: 'Processing...' })).toHaveProperty('disabled', true);

        await act(async () => {
            resolveDelete?.({
                clearedIds: ['trash-a'],
                trashedIds: ['trash-a'],
                alreadyMissingIds: [],
                failedIds: [],
                cleanupPendingIds: [],
                thumbnailWarningIds: [],
                notFoundIds: [],
            });
        });
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Move files to OS Trash?' })).toBeNull());
    });

    it('closes a completed deletion when only the Maintenance refresh fails', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        maintenanceDataMock.initializedTabs = new Set(['missing', 'trash']);
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'trash-a', isDeleted: true })];
        const onDeleteFile = vi.fn().mockResolvedValue({
            clearedIds: ['trash-a'],
            trashedIds: ['trash-a'],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        renderView({ onDeleteFile });

        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Select All Trash'));
        fireEvent.click(screen.getByText('Delete Trash'));
        maintenanceDataMock.refreshData.mockRejectedValueOnce(new Error('refresh failed'));
        fireEvent.click(screen.getByRole('button', { name: 'Move to OS Trash' }));

        await waitFor(() => expect(onDeleteFile).toHaveBeenCalledWith(['trash-a']));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Move files to OS Trash?' })).toBeNull());
        expect(maintenanceDataMock.setLocalDeletedImages).toHaveBeenCalledWith(expect.any(Function));
        expect(errorSpy).toHaveBeenCalledWith('[Maintenance] Deletion completed, but the view failed to refresh', expect.any(Error));
        expect(errorSpy).not.toHaveBeenCalledWith('[Maintenance] Removed deletion failed', expect.anything());
        errorSpy.mockRestore();
    });

    it('keeps only unresolved Removed entries selected for a retry', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'trash']);
        maintenanceDataMock.localDeletedImages = [
            createImage({ id: 'trash-a', isDeleted: true }),
            createImage({ id: 'trash-b', isDeleted: true }),
        ];
        const onDeleteFile = vi
            .fn()
            .mockResolvedValueOnce({
                clearedIds: ['trash-a'],
                trashedIds: ['trash-a'],
                alreadyMissingIds: [],
                failedIds: ['trash-b'],
                cleanupPendingIds: [],
                thumbnailWarningIds: [],
                notFoundIds: [],
            })
            .mockResolvedValueOnce({
                clearedIds: ['trash-b'],
                trashedIds: ['trash-b'],
                alreadyMissingIds: [],
                failedIds: [],
                cleanupPendingIds: [],
                thumbnailWarningIds: [],
                notFoundIds: [],
            });
        renderView({ onDeleteFile });

        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Select All Trash'));
        fireEvent.click(screen.getByText('Delete Trash'));
        fireEvent.click(screen.getByRole('button', { name: 'Move to OS Trash' }));
        await waitFor(() => expect(onDeleteFile).toHaveBeenCalledWith(['trash-a', 'trash-b']));

        fireEvent.click(screen.getByText('Delete Trash'));
        fireEvent.click(screen.getByRole('button', { name: 'Move to OS Trash' }));
        await waitFor(() => expect(onDeleteFile).toHaveBeenLastCalledWith(['trash-b']));
    });

    it('routes untagged and intermediate actions through their filtered scopes', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'untagged', 'intermediates']);
        maintenanceDataMock.localUntaggedImages = [createImage({ id: 'untagged-a' })];
        maintenanceDataMock.localIntermediateImages = [createImage({ id: 'intermediate-a', isIntermediate: true })];
        const onRemoveFromLibrary = vi.fn().mockResolvedValue(undefined);
        const onDeleteFile = vi.fn().mockResolvedValue({
            clearedIds: ['intermediate-a'],
            trashedIds: ['intermediate-a'],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        });
        const { props } = renderView({ onRemoveFromLibrary, onDeleteFile });

        fireEvent.click(screen.getByText('Tab untagged'));
        fireEvent.click(await screen.findByText('Filter Untagged'));
        fireEvent.click(screen.getByText('Select All Untagged'));
        fireEvent.click(screen.getByText('Remove Untagged'));
        await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenCalledWith(['untagged-a']));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('untagged', false, { scope: 'filtered' });

        fireEvent.click(screen.getByText('Tab intermediates'));
        fireEvent.click(await screen.findByText('Filter Intermediates'));
        fireEvent.click(screen.getByText('Unmark Intermediates'));
        expect(props.onSetIntermediate).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('Select All Intermediates'));
        fireEvent.click(screen.getByText('Unmark Intermediates'));
        await waitFor(() => expect(props.onSetIntermediate).toHaveBeenCalledWith(['intermediate-a'], false));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('intermediates', false, { scope: 'filtered' });

        fireEvent.click(screen.getByText('Select All Intermediates'));
        fireEvent.click(screen.getByText('Delete Intermediates'));
        expect(onRemoveFromLibrary).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button', { name: 'Move to OS Trash' }));
        await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenCalledWith(['intermediate-a']));
        await waitFor(() => expect(onDeleteFile).toHaveBeenCalledWith(['intermediate-a']));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('intermediates', false, { scope: 'filtered' });
    });

    // A list that falls back to the whole library after an action offers images outside the filter to Select all.
    describe.each([
        ['filtered', 'Scan', 'WHERE model_name = ?', ['model-a']],
        ['global', 'Global Scan', '', []],
    ] as const)('after a %s scan from the start screen', (scope, scanButton, where, params) => {
        const scan = async (tab: 'untagged' | 'intermediates' | 'thumbnails') => {
            const view = renderView();
            fireEvent.click(screen.getByText(`Tab ${tab}`));
            fireEvent.click(await screen.findByText(`Start ${tab} ${scanButton}`));
            expect(maintenanceDataMock.refreshData).toHaveBeenCalledExactlyOnceWith(tab, true, expect.objectContaining({ scope }));

            maintenanceDataMock.initializedTabs = new Set(['missing', tab]);
            view.rerender(<MaintenanceView {...view.props} />);
            expect((await screen.findByTestId(`${tab}-tab`)).getAttribute('data-scope')).toBe(scope);
            maintenanceDataMock.refreshData.mockClear();
            return view;
        };
        const expectReload = (tab: string) =>
            waitFor(() =>
                expect(maintenanceDataMock.refreshData).toHaveBeenCalledExactlyOnceWith(tab, false, expect.objectContaining({ scope }))
            );

        it('reloads Untagged in the same scope after a removal', async () => {
            maintenanceDataMock.localUntaggedImages = [createImage({ id: 'untagged-a' })];
            const { props } = await scan('untagged');
            fireEvent.click(screen.getByText('Select All Untagged'));
            fireEvent.click(screen.getByText('Remove Untagged'));
            await expectReload('untagged');
            expect(props.onRemoveFromLibrary).toHaveBeenCalledWith(['untagged-a']);
        });

        it.each(['unmark', 'delete'])('reloads Intermediates in the same scope after %s', async (action) => {
            maintenanceDataMock.localIntermediateImages = [createImage({ id: 'intermediate-a', isIntermediate: true })];
            const { props } = await scan('intermediates');
            fireEvent.click(screen.getByText('Select All Intermediates'));
            if (action === 'unmark') {
                fireEvent.click(screen.getByText('Unmark Intermediates'));
            } else {
                fireEvent.click(screen.getByText('Delete Intermediates'));
                fireEvent.click(screen.getByRole('button', { name: 'Move to OS Trash' }));
            }
            await expectReload('intermediates');
            expect(action === 'unmark' ? props.onSetIntermediate : props.onDeleteFile).toHaveBeenCalledOnce();
        });

        it('regenerates Thumbnails in the same scope', async () => {
            maintenanceDataMock.localUnoptimizedImages = [createImage({ id: 'thumb-a' })];
            await scan('thumbnails');
            fireEvent.click(screen.getByText('Regenerate All'));
            await expectReload('thumbnails');
            expect(thumbnailServiceMock.regenerateAllUnoptimized).toHaveBeenCalledExactlyOnceWith(
                expect.any(Function),
                expect.any(AbortSignal),
                where,
                params,
                false
            );
        });
    });

    // Images saved before the failure leave this list, so Delete must not still act on them.
    it('selects nothing for Delete after Move to Gallery failed partway', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'intermediates']);
        maintenanceDataMock.localIntermediateImages = [
            createImage({ id: 'intermediate-a', isIntermediate: true }),
            createImage({ id: 'intermediate-b', isIntermediate: true }),
        ];
        const { props } = renderView({ onSetIntermediate: vi.fn().mockResolvedValue(false) });

        fireEvent.click(screen.getByText('Tab intermediates'));
        fireEvent.click(await screen.findByText('Select All Intermediates'));
        maintenanceDataMock.refreshData.mockClear();
        fireEvent.click(screen.getByText('Unmark Intermediates'));
        await waitFor(() => expect(props.onSetIntermediate).toHaveBeenCalledWith(['intermediate-a', 'intermediate-b'], false));
        await waitFor(() => expect(maintenanceDataMock.refreshData).toHaveBeenCalled());

        fireEvent.click(screen.getByText('Delete Intermediates'));
        expect(screen.queryByRole('button', { name: 'Move to OS Trash' })).toBeNull();
    });

    it('does not permanently delete an intermediate when tombstoning fails', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'intermediates']);
        maintenanceDataMock.localIntermediateImages = [createImage({ id: 'intermediate-a', isIntermediate: true })];
        const failure = new Error('tombstone failed');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const onRemoveFromLibrary = vi.fn().mockRejectedValue(failure);
        const onDeleteFile = vi.fn();
        renderView({ onRemoveFromLibrary, onDeleteFile });

        try {
            fireEvent.click(screen.getByText('Tab intermediates'));
            fireEvent.click(await screen.findByText('Select All Intermediates'));
            fireEvent.click(screen.getByText('Delete Intermediates'));
            fireEvent.click(screen.getByRole('button', { name: 'Move to OS Trash' }));

            await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenCalledWith(['intermediate-a']));
            expect(onDeleteFile).not.toHaveBeenCalled();
            expect(screen.getByText(/deletion could not be completed/i)).toBeTruthy();
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('keeps restore selection available when persistence fails', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'trash']);
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'trash-a', isDeleted: true })];
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const onRestoreImages = vi.fn().mockRejectedValue(new Error('restore failed'));
        renderView({ onRestoreImages });

        try {
            fireEvent.click(screen.getByText('Tab trash'));
            fireEvent.click(await screen.findByText('Select All Trash'));
            fireEvent.click(screen.getByText('Restore Trash'));
            await waitFor(() => expect(onRestoreImages).toHaveBeenCalledWith(['trash-a']));

            fireEvent.click(screen.getByText('Restore Trash'));
            await waitFor(() => expect(onRestoreImages).toHaveBeenCalledTimes(2));
            expect(maintenanceDataMock.refreshData).not.toHaveBeenCalledWith('trash', false);
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('regenerates selected and filtered thumbnail work while restoring store progress state', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'thumbnails']);
        maintenanceDataMock.localUnoptimizedImages = [createImage({ id: 'thumb-a' }), createImage({ id: 'thumb-b' })];
        maintenanceDataMock.unoptimizedTotalCount = 2;
        thumbnailServiceMock.regenerateAllUnoptimized.mockImplementationOnce(async (onProgress) => {
            onProgress(2, 2);
            return 2;
        });
        const onRegenerateThumbnails = vi.fn().mockResolvedValue(undefined);
        renderView({ onRegenerateThumbnails });

        fireEvent.click(screen.getByText('Tab thumbnails'));
        fireEvent.click(await screen.findByText('Filter Thumbnails'));
        fireEvent.click(screen.getByText('Include Upgradeable'));
        fireEvent.click(screen.getByText('Select All Thumbnails'));
        fireEvent.click(screen.getByText('Regenerate Selected'));
        await waitFor(() => expect(onRegenerateThumbnails).toHaveBeenCalledWith(['thumb-a', 'thumb-b']));

        fireEvent.click(screen.getByText('Regenerate All'));
        await waitFor(() =>
            expect(thumbnailServiceMock.regenerateAllUnoptimized).toHaveBeenCalledWith(
                expect.any(Function),
                expect.any(AbortSignal),
                'WHERE model_name = ?',
                ['model-a'],
                true
            )
        );
        expect(useLibraryStore.getState().isRegeneratingThumbnails).toBe(false);
        expect(useLibraryStore.getState().thumbnailProgress).toBeNull();
        expect(useLibraryStore.getState().thumbnailAbortController).toBeNull();
        expect(thumbnailConsumerRefreshMock.refreshThumbnailConsumers).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByText('Repair Complete'));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('thumbnails', false, {
            scope: 'filtered',
            includeUpgradeable: true,
        });
    });

    it('reports regenerate-all failures and refreshes any thumbnails committed by earlier batches', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'thumbnails']);
        maintenanceDataMock.localUnoptimizedImages = [createImage({ id: 'thumb-a' })];
        maintenanceDataMock.unoptimizedTotalCount = 1;
        thumbnailServiceMock.regenerateAllUnoptimized.mockRejectedValueOnce(new Error('native repair failed'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        renderView();

        try {
            fireEvent.click(screen.getByText('Tab thumbnails'));
            fireEvent.click(await screen.findByText('Regenerate All'));

            await waitFor(() => expect(toastMock.addToast).toHaveBeenCalledWith('Thumbnail optimization failed partway through', 'error'));
            expect(thumbnailConsumerRefreshMock.refreshThumbnailConsumers).toHaveBeenCalledOnce();
            expect(useLibraryStore.getState().isRegeneratingThumbnails).toBe(false);
            expect(useLibraryStore.getState().thumbnailProgress).toBeNull();
            expect(useLibraryStore.getState().thumbnailAbortController).toBeNull();
        } finally {
            errorSpy.mockRestore();
        }
    });

    // #527: "Regenerate All" rewrites thumbnails of the owner-scoped view, so it waits for an owner switch.
    it('refuses Regenerate All while an InvokeAI owner switch is pending', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'thumbnails']);
        maintenanceDataMock.localUnoptimizedImages = [createImage({ id: 'thumb-a' })];
        maintenanceDataMock.unoptimizedTotalCount = 1;
        renderView();
        fireEvent.click(screen.getByText('Tab thumbnails'));
        const regenerateAll = await screen.findByText('Regenerate All');

        startOwnerSwitchForTest();
        try {
            fireEvent.click(regenerateAll);
            await waitFor(() => expect(toastMock.addToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info'));
            expect(thumbnailServiceMock.regenerateAllUnoptimized).not.toHaveBeenCalled();
            expect(useLibraryStore.getState().isRegeneratingThumbnails).toBe(false);
        } finally {
            endOwnerSwitchForTest();
        }
    });

    it('starts deferred scans and handles duplicate resolution and comparison callbacks', async () => {
        const duplicateA = createImage({ id: 'duplicate-a' });
        const duplicateB = createImage({ id: 'duplicate-b' });
        const onResolveDuplicate = vi.fn().mockResolvedValue(undefined);
        const onToggleFavorite = vi.fn();
        const onTogglePin = vi.fn();
        const onViewerOpenChange = vi.fn();
        const view = renderView({ onResolveDuplicate, onToggleFavorite, onTogglePin, onViewerOpenChange });

        fireEvent.click(screen.getByText('Tab duplicates'));
        fireEvent.click(await screen.findByText('Start duplicates Scan'));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('duplicates', true, {
            scope: 'global',
            includeUpgradeable: undefined,
            runHashBackfill: true,
        });

        maintenanceDataMock.initializedTabs = new Set(['missing', 'duplicates']);
        maintenanceDataMock.localDuplicateCandidates = [duplicateA, duplicateB];
        act(() => {
            useLibraryStore.setState({
                lastDuplicateScanResult: {
                    scanned: 2,
                    updated: 2,
                    missing: 0,
                    errors: 0,
                    remaining: 0,
                    wasCancelled: false,
                },
            });
        });
        view.rerender(<MaintenanceView {...view.props} />);

        expect(await screen.findByTestId('duplicate-finder')).toBeTruthy();
        fireEvent.click(screen.getByText('Resolve Duplicates'));
        await waitFor(() =>
            expect(onResolveDuplicate).toHaveBeenCalledWith([
                {
                    keepId: 'duplicate-a',
                    removeIds: ['duplicate-b'],
                },
            ])
        );
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('duplicates', false, {
            runHashBackfill: false,
        });
        fireEvent.click(screen.getByText('Refresh Duplicates'));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('duplicates', true, {
            runHashBackfill: true,
        });

        fireEvent.click(screen.getByText('Compare Duplicates'));
        expect(onViewerOpenChange).toHaveBeenLastCalledWith(true);
        fireEvent.click(screen.getByText('Favorite Compare'));
        fireEvent.click(screen.getByText('Pin Compare'));
        fireEvent.click(screen.getByText('Pin Compare B'));
        expect(onToggleFavorite).toHaveBeenCalledWith('duplicate-a');
        expect(onTogglePin).toHaveBeenCalledWith('duplicate-a', true);
        expect(onTogglePin).toHaveBeenCalledWith('duplicate-b', true);
        const pinnedInCompare = () => screen.getByTestId('compare-modal').getAttribute('data-pinned');
        expect(pinnedInCompare()).toBe('false,false');
        act(() => updateLoadedImage('duplicate-b', (image) => ({ ...image, isPinned: true })));
        expect(pinnedInCompare()).toBe('false,true');
        // The comparison must take back a pin that could not be saved, not only show the click.
        act(() => updateLoadedImage('duplicate-b', (image) => ({ ...image, isPinned: false })));
        expect(pinnedInCompare()).toBe('false,false');
        // A finished background scan can drop a compared image from the list; its buttons must keep working.
        maintenanceDataMock.localDuplicateCandidates = [];
        view.rerender(<MaintenanceView {...view.props} />);
        expect(findLoadedImage('duplicate-b')?.id).toBe('duplicate-b');
        fireEvent.click(screen.getByText('Close Compare'));
        expect(screen.queryByTestId('compare-modal')).toBeNull();
        expect(onViewerOpenChange).toHaveBeenLastCalledWith(false);
    });

    it('navigates the active maintenance list and forwards viewer actions', () => {
        maintenanceDataMock.localMissingImages = [createImage({ id: 'missing-a' }), createImage({ id: 'missing-b' })];
        const onToggleFavorite = vi.fn();
        const onTogglePin = vi.fn();
        const onViewerOpenChange = vi.fn();
        const onSetCollectionMembership = vi.fn().mockResolvedValue(true);
        const onRecoverMetadata = vi.fn();
        renderView({
            onToggleFavorite,
            onTogglePin,
            onViewerOpenChange,
            onSetCollectionMembership,
            onRecoverMetadata,
            isShortcutBlocked: true,
        });

        fireEvent.click(screen.getByText('Select Missing Item'));
        expect(onViewerOpenChange).toHaveBeenLastCalledWith(true);
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-image-id')).toBe('missing-a');
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-shortcuts-blocked')).toBe('true');
        fireEvent.click(screen.getByText('Viewer Next'));
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-image-id')).toBe('missing-b');
        fireEvent.click(screen.getByText('Viewer Next'));
        fireEvent.click(screen.getByText('Viewer Previous'));
        fireEvent.click(screen.getByText('Viewer Previous'));
        fireEvent.click(screen.getByText('Favorite Viewer'));
        fireEvent.click(screen.getByText('Pin Viewer'));
        expect(onToggleFavorite).toHaveBeenCalledWith('missing-a');
        expect(onTogglePin).toHaveBeenCalledWith('missing-a', true);
        fireEvent.click(screen.getByText('Add Viewer Collection'));
        fireEvent.click(screen.getByText('Remove Viewer Collection'));
        expect(onSetCollectionMembership).toHaveBeenNthCalledWith(1, 'missing-a', 'collection', true);
        expect(onSetCollectionMembership).toHaveBeenNthCalledWith(2, 'missing-a', 'collection', false);
        fireEvent.click(screen.getByText('Viewer Search'));
        fireEvent.click(screen.getByText('Viewer Settings'));
        fireEvent.click(screen.getByText('Recover Viewer Prompt'));
        expect(onRecoverMetadata).toHaveBeenCalledWith('missing-a');
        fireEvent.click(screen.getByText('Close Viewer'));
        expect(screen.queryByTestId('maintenance-viewer')).toBeNull();
        expect(onViewerOpenChange).toHaveBeenLastCalledWith(false);

        fireEvent.click(screen.getByText('Range Missing'));
        fireEvent.click(screen.getByText('Clear Missing Selection'));
    });

    // Maintenance shows its own lists, so a change that reached only the gallery looked as if it had failed (#707).
    it.each([
        ['missing', 'localMissingImages', 'setLocalMissingImages', 'Open Missing Viewer', 'image'],
        ['untagged', 'localUntaggedImages', 'setLocalUntaggedImages', 'Open Untagged Viewer', 'image'],
        ['thumbnails', 'localUnoptimizedImages', 'setLocalUnoptimizedImages', 'Open Thumbnail Viewer', 'image'],
        ['duplicates', 'localDuplicateCandidates', 'setLocalDuplicateCandidates', 'Open Duplicate Viewer', 'image'],
        ['duplicates', 'localDuplicateCandidates', 'setLocalDuplicateCandidates', 'Open Duplicate Viewer', 'video'],
        ['intermediates', 'localIntermediateImages', 'setLocalIntermediateImages', 'Open Intermediate Viewer', 'image'],
    ] as const)('shows a changed image of the %s tab in the open viewer (%s, %s, %s, %s)', async (tab, list, setter, open, mediaType) => {
        const listed = mediaType === 'video' ? createVideo() : createImage();
        maintenanceDataMock.initializedTabs.add(tab);
        maintenanceDataMock[list] = [listed];
        maintenanceDataMock[setter].mockImplementation((update: (previous: AIImage[]) => AIImage[]) => {
            maintenanceDataMock[list] = update(maintenanceDataMock[list]);
        });
        const view = renderView();
        fireEvent.click(screen.getByText(`Tab ${tab}`));
        fireEvent.click(await screen.findByText(open));
        const viewer = () => screen.getByTestId(mediaType === 'video' ? 'maintenance-video-viewer' : 'maintenance-viewer');
        expect(findLoadedImage(listed.id)).toBe(listed);

        const metadata = { ...listed.metadata, positivePrompt: 'Original prompt' };
        act(() => updateLoadedImage(listed.id, (current) => ({ ...current, metadata })));
        view.rerender(<MaintenanceView {...view.props} />);
        expect(viewer().getAttribute('data-metadata')).toBe(JSON.stringify(metadata));

        view.unmount();
        expect(findLoadedImage(listed.id)).toBeUndefined();
    });

    it('drops a removed image from every tab except Removed, and closes the viewer showing it', async () => {
        const [removed, kept] = [createImage({ id: 'removed' }), createImage({ id: 'kept' })];
        const lists = [
            ['localMissingImages', 'setLocalMissingImages'],
            ['localUntaggedImages', 'setLocalUntaggedImages'],
            ['localUnoptimizedImages', 'setLocalUnoptimizedImages'],
            ['localDuplicateCandidates', 'setLocalDuplicateCandidates'],
            ['localIntermediateImages', 'setLocalIntermediateImages'],
        ] as const;
        for (const [list, setter] of lists) {
            maintenanceDataMock[list] = [removed, kept];
            maintenanceDataMock[setter].mockImplementation((update: (previous: AIImage[]) => AIImage[]) => {
                maintenanceDataMock[list] = update(maintenanceDataMock[list]);
            });
        }
        maintenanceDataMock.localDeletedImages = [removed];
        renderView();
        fireEvent.click(screen.getByText('Open Missing Viewer'));
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-image-id')).toBe('removed');

        act(() => removeLoadedImages(['removed']));

        for (const [list] of lists) expect(maintenanceDataMock[list]).toEqual([kept]);
        expect(maintenanceDataMock.setLocalDeletedImages).not.toHaveBeenCalled();
        expect(screen.queryByTestId('maintenance-viewer')).toBeNull();
    });

    it('closes the comparison when one of its images is removed', async () => {
        maintenanceDataMock.initializedTabs.add('duplicates');
        maintenanceDataMock.localDuplicateCandidates = [createImage({ id: 'first' }), createImage({ id: 'second' })];
        renderView();
        fireEvent.click(screen.getByText('Tab duplicates'));
        fireEvent.click(await screen.findByText('Compare Duplicates'));

        act(() => removeLoadedImages(['other']));
        expect(screen.queryByTestId('compare-modal')).not.toBeNull();
        act(() => removeLoadedImages(['second']));
        expect(screen.queryByTestId('compare-modal')).toBeNull();
    });

    // Delete acts on the whole selection, also on images that are no longer listed.
    it('drops a removed image from the selection', async () => {
        maintenanceDataMock.localMissingImages = [createImage({ id: 'removed' }), createImage({ id: 'kept' })];
        const onRemoveFromLibrary = vi.fn().mockResolvedValue(undefined);
        renderView({ onRemoveFromLibrary });
        fireEvent.click(screen.getByText('Select All Missing'));

        act(() => removeLoadedImages(['removed']));
        fireEvent.click(screen.getByText('Delete Missing'));

        await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenCalledWith(['kept']));
    });

    it('drops images a reload no longer lists from the selection', async () => {
        maintenanceDataMock.localMissingImages = [createImage({ id: 'gone' }), createImage({ id: 'kept' })];
        const onRemoveFromLibrary = vi.fn().mockResolvedValue(undefined);
        renderView({ onRemoveFromLibrary });
        fireEvent.click(screen.getByText('Select All Missing'));

        maintenanceDataMock.localMissingImages = [createImage({ id: 'kept' }), createImage({ id: 'new' })];
        act(() => useLibraryStore.getState().incrementLibraryContentVersion());
        fireEvent.click(screen.getByText('Delete Missing'));

        await waitFor(() => expect(onRemoveFromLibrary).toHaveBeenCalledWith(['kept']));
    });

    // The scan does not mark files missing in the database, so reloading Missing would not return them.
    it('reads scanned missing images again after a sync, once the viewer is closed', async () => {
        imageRepoMock.getImagesByIds.mockResolvedValue([createImage({ id: 'missing-scan', notes: 'old' })]);
        renderView();
        fireEvent.click(await screen.findByText('Scan Missing'));
        fireEvent.click(await screen.findByText('Open Missing Viewer'));
        imageRepoMock.getImagesByIds.mockClear();
        imageRepoMock.getImagesByIds.mockResolvedValue([createImage({ id: 'missing-scan', notes: 'synced' })]);

        await act(async () => useLibraryStore.getState().incrementLibraryContentVersion());
        expect(imageRepoMock.getImagesByIds).not.toHaveBeenCalled();
        expect(findLoadedImage('missing-scan')?.notes).toBe('old');

        fireEvent.click(screen.getByText('Close Viewer'));
        await waitFor(() => expect(findLoadedImage('missing-scan')?.notes).toBe('synced'));
        expect(imageRepoMock.getImagesByIds).toHaveBeenCalledExactlyOnceWith(['missing-scan']);
    });

    const heldRead = () => {
        let end!: (images: AIImage[]) => void;
        imageRepoMock.getImagesByIds.mockReturnValueOnce(new Promise<AIImage[]>((resolve) => (end = resolve)));
        return (images: AIImage[]) => act(async () => end(images));
    };

    it('keeps what the latest scan found when an earlier read ends after it', async () => {
        const endEarlier = heldRead();
        imageRepoMock.getImagesByIds.mockResolvedValue([createImage({ id: 'missing-scan', notes: 'latest' })]);
        renderView();
        fireEvent.click(await screen.findByText('Scan Missing'));
        fireEvent.click(screen.getByText('Scan Missing'));
        await waitFor(() => expect(findLoadedImage('missing-scan')?.notes).toBe('latest'));

        await endEarlier([createImage({ id: 'missing-scan', notes: 'earlier' })]);

        expect(findLoadedImage('missing-scan')?.notes).toBe('latest');
    });

    it.each([
        ['here', () => fireEvent.click(screen.getByText('Clear Missing Scan'))],
        [
            'in Library Health',
            () =>
                act(() =>
                    useLibraryStore.getState().setLastMissingScanResult({
                        scanned: 1,
                        total: 1,
                        missingIds: [],
                        sampleMissingPaths: [],
                        wasCancelled: false,
                    })
                ),
        ],
    ])('stays empty after a scan %s found nothing, when an earlier read ends after it', async (_where, scan) => {
        const endEarlier = heldRead();
        renderView();
        fireEvent.click(await screen.findByText('Scan Missing'));
        scan();

        await endEarlier([createImage({ id: 'missing-scan' })]);

        expect(screen.getByTestId('missing-count').textContent).toBe('0');
    });

    // A reload would change the list under a question or an action about it.
    it('holds back reloads while it asks about files or restores and deletes them', async () => {
        maintenanceDataMock.initializedTabs = new Set(['trash']);
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'trash-a', isDeleted: true })];
        const isPaused = () => maintenanceDataMock.recordPaused.mock.lastCall?.[0];
        let endRestore!: () => void;
        renderView({ onRestoreImages: () => new Promise<void>((resolve) => (endRestore = resolve)) });
        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Select All Trash'));
        expect(isPaused()).toBe(false);

        fireEvent.click(screen.getByText('Delete Trash'));
        expect(isPaused()).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(isPaused()).toBe(false);

        fireEvent.click(screen.getByText('Restore Trash'));
        expect(isPaused()).toBe(true);
        await act(async () => endRestore());
        expect(isPaused()).toBe(false);
    });

    it('takes an image from the open tab, not from an older list of another tab', () => {
        maintenanceDataMock.initializedTabs.add('untagged');
        maintenanceDataMock.localMissingImages = [createImage({ notes: 'older' })];
        maintenanceDataMock.localUntaggedImages = [createImage({ notes: 'current' })];
        renderView();
        expect(findLoadedImage('image-1')?.notes).toBe('older');

        fireEvent.click(screen.getByText('Tab untagged'));

        expect(findLoadedImage('image-1')?.notes).toBe('current');
    });

    // useAppActions changes the listed copy; its tests cover what a new kind changes.
    it('passes image kind changes from the maintenance viewer on', () => {
        maintenanceDataMock.localMissingImages = [createImage({ id: 'photo-missing' })];
        const onSetImageKind = vi.fn().mockResolvedValue(undefined);
        renderView({ onSetImageKind });

        fireEvent.click(screen.getByText('Open Missing Viewer'));
        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-kind-editable')).toBe('true');
        fireEvent.click(screen.getByText('Set Viewer Other'));
        expect(onSetImageKind).toHaveBeenLastCalledWith('photo-missing', 'other');
        fireEvent.click(screen.getByText('Set Viewer Automatic'));
        expect(onSetImageKind).toHaveBeenLastCalledWith('photo-missing', null);
    });

    it('does not expose source-kind editing for Removed viewer records', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'trash']);
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'removed-image', isDeleted: true })];
        const onSetImageKind = vi.fn().mockResolvedValue(undefined);
        renderView({ onSetImageKind });

        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Open Trash Viewer'));

        expect(screen.getByTestId('maintenance-viewer').getAttribute('data-kind-editable')).toBe('false');
        expect(screen.queryByText('Set Viewer Other')).toBeNull();
        expect(screen.queryByText('Set Viewer Automatic')).toBeNull();
        expect(onSetImageKind).not.toHaveBeenCalled();
    });

    it('hands reference navigation to the global viewer and closes the maintenance viewer on success', async () => {
        maintenanceDataMock.localMissingImages = [createImage({ id: 'missing-a' })];
        const onOpenReferencedImage = vi.fn().mockResolvedValue(true);
        const onViewerOpenChange = vi.fn();
        renderView({ onOpenReferencedImage, onViewerOpenChange });

        fireEvent.click(screen.getByText('Select Missing Item'));
        fireEvent.click(screen.getByText('Open Viewer Reference'));

        await waitFor(() => expect(onOpenReferencedImage).toHaveBeenCalledWith('hidden-reference'));
        await waitFor(() => expect(screen.queryByTestId('maintenance-viewer')).toBeNull());
        expect(onViewerOpenChange).toHaveBeenLastCalledWith(false);
    });

    it('covers global thumbnail work, non-duplicate scans, and viewer cleanup variants', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'thumbnails', 'duplicates', 'trash']);
        maintenanceDataMock.localUnoptimizedImages = [createImage({ id: 'thumb-a' })];
        maintenanceDataMock.localDuplicateCandidates = [createImage({ id: 'duplicate-a' }), createImage({ id: 'duplicate-b' })];
        maintenanceDataMock.localDeletedImages = [createImage({ id: 'trash-a', isDeleted: true })];
        const onRemoveFromLibrary = vi.fn().mockResolvedValue(undefined);
        const view = renderView({ onRemoveFromLibrary, onTogglePin: undefined });

        fireEvent.click(screen.getByText('Tab thumbnails'));
        fireEvent.click(await screen.findByText('Regenerate All'));
        await waitFor(() =>
            expect(thumbnailServiceMock.regenerateAllUnoptimized).toHaveBeenCalledWith(
                expect.any(Function),
                expect.any(AbortSignal),
                '',
                [],
                false
            )
        );
        fireEvent.click(screen.getByText('Open Thumbnail Viewer'));
        fireEvent.click(screen.getByText('Viewer Cleanup'));
        await waitFor(() =>
            expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith(
                'thumbnails',
                false,
                expect.objectContaining({ scope: 'global', includeUpgradeable: false })
            )
        );

        maintenanceDataMock.initializedTabs = new Set();
        view.rerender(<MaintenanceView {...view.props} />);
        fireEvent.click(screen.getByText('Tab thumbnails'));
        fireEvent.click(await screen.findByText('Start thumbnails Scan'));
        expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith('thumbnails', true, {
            scope: 'filtered',
            includeUpgradeable: false,
            runHashBackfill: false,
        });

        maintenanceDataMock.initializedTabs = new Set(['missing', 'duplicates']);
        view.rerender(<MaintenanceView {...view.props} />);
        fireEvent.click(screen.getByText('Tab duplicates'));
        fireEvent.click(await screen.findByText('Compare Duplicates'));
        expect(screen.queryByText('Pin Compare')).toBeNull();

        fireEvent.click(screen.getByText('Tab trash'));
        fireEvent.click(await screen.findByText('Open Trash Viewer'));
        expect(screen.queryByText('Viewer Cleanup')).toBeNull();
    });

    it('refreshes every scoped viewer cleanup and drops stale viewer ids', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'untagged', 'duplicates', 'intermediates']);
        maintenanceDataMock.localUntaggedImages = [createImage({ id: 'untagged-a' })];
        maintenanceDataMock.localDuplicateCandidates = [createImage({ id: 'duplicate-a' })];
        maintenanceDataMock.localIntermediateImages = [createImage({ id: 'intermediate-a' })];
        const view = renderView();

        for (const [tab, openLabel] of [
            ['untagged', 'Open Untagged Viewer'],
            ['duplicates', 'Open Duplicate Viewer'],
            ['intermediates', 'Open Intermediate Viewer'],
        ] as const) {
            fireEvent.click(screen.getByText(`Tab ${tab}`));
            fireEvent.click(await screen.findByText(openLabel));
            fireEvent.click(screen.getByText('Viewer Cleanup'));
            await waitFor(() =>
                expect(maintenanceDataMock.refreshData).toHaveBeenCalledWith(tab, false, expect.objectContaining({ scope: 'global' }))
            );
        }

        fireEvent.click(screen.getByText('Tab duplicates'));
        fireEvent.click(await screen.findByText('Open Duplicate Viewer'));
        maintenanceDataMock.localDuplicateCandidates = [];
        view.rerender(<MaintenanceView {...view.props} />);
        expect(screen.queryByTestId('maintenance-viewer')).toBeNull();
    });

    it('ignores thumbnail regeneration when no callback was supplied', async () => {
        maintenanceDataMock.initializedTabs = new Set(['missing', 'thumbnails']);
        maintenanceDataMock.localUnoptimizedImages = [createImage({ id: 'thumb-a' })];
        renderView({ onRegenerateThumbnails: undefined });

        fireEvent.click(screen.getByText('Tab thumbnails'));
        fireEvent.click(await screen.findByText('Regenerate All'));

        expect(thumbnailServiceMock.regenerateAllUnoptimized).not.toHaveBeenCalled();
        expect(maintenanceDataMock.refreshData).not.toHaveBeenCalledWith('thumbnails', false, expect.anything());
    });

    it('shows the loading overlay while maintenance data is refreshing', () => {
        maintenanceDataMock.isLoading = true;
        renderView();

        expect(screen.getByText('Loading Missing data...')).toBeTruthy();
    });

    it('shows an inline retry when the initial tab load fails', () => {
        maintenanceDataMock.hasActiveLoadError = true;
        maintenanceDataMock.hasLoadedActiveTab = false;
        renderView();

        expect(screen.getByRole('alert').textContent).toContain("Couldn't load Missing data");
        expect(screen.queryByTestId('library-health')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /retry/i }));
        expect(maintenanceDataMock.retryActiveTab).toHaveBeenCalledTimes(1);
    });

    it('keeps last successful content visible when a refresh fails', () => {
        maintenanceDataMock.hasActiveLoadError = true;
        maintenanceDataMock.hasLoadedActiveTab = true;
        renderView();

        expect(screen.getByRole('alert').textContent).toContain('Showing the last loaded missing data');
        expect(screen.getByTestId('library-health')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /retry/i }));
        expect(maintenanceDataMock.retryActiveTab).toHaveBeenCalledTimes(1);
    });

    it('keeps an active-tab click inert and resets scroll on a real tab change', async () => {
        const scrollTo = vi.fn();
        Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
            configurable: true,
            value: scrollTo,
        });
        renderView();

        fireEvent.click(screen.getByText('Tab missing'));
        expect(scrollTo).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText('Tab trash'));
        await waitFor(() => expect(screen.getByTestId('maintenance-tabs').getAttribute('data-active-tab')).toBe('trash'));
        expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
    });

    it('connects the active tab to a busy-aware tab panel', () => {
        maintenanceDataMock.isLoading = true;
        renderView();

        const panel = screen.getByRole('tabpanel');
        expect(panel.id).toBe('maintenance-panel-missing');
        expect(panel.getAttribute('aria-labelledby')).toBe('maintenance-tab-missing');
        expect(panel.getAttribute('aria-busy')).toBe('true');
    });
});
