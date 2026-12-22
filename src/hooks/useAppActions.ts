import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AIImage, RecoveryStyle, getDetectedSourceKind, isVideoAsset, type SourceKind } from '../types';
import { useToast } from './useToast';
import { useSearchStore } from '../stores/searchStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useCollectionStore } from '../stores/collectionStore';
import {
    flagWriteDeadline,
    rebuildThumbnailFacetCache,
    setImageSourceKind,
    setImageMasks,
    toggleImageFavorite,
    toggleImagePin,
} from '../services/db/imageRepo';
import { backfillParameterColumns } from '../services/db/maintenanceRepo';
import { useLibraryStore } from '../stores/libraryStore';
import {
    hasSameImageOrder,
    patchImageFlagsInQueryCaches,
    revertImageFieldsInList,
    revertImageFieldsInQueryCaches,
    updateImagesQueryCaches,
} from '../utils/imageQueryCache';
import { beginImageFieldWrite, type ImageFieldChange } from '../utils/imageFieldWrites';
import { applyOptimisticPinOrder } from '../utils/imageOptimisticUpdates';
import type { ImagesQueryKey } from './useImagesQuery';
import type { ActiveImageStateAdapter } from './activeImageState';
import { refuseWriteDuringOwnerSwitch } from '../services/invoke/ownerSwitchGuard';

interface AppActionFileOps {
    deleteImages: (ids: string[]) => Promise<boolean>;
    exportImages: (filename: string, ids: Set<string> | string[], destinationFolder: string, onComplete?: () => void) => Promise<void>;
    recoverMetadata?: (targetId: string, style: RecoveryStyle) => Promise<AIImage | null>;
}

interface AppActionModalManager {
    openModal: (key: 'settings' | 'deleteConfirm' | 'recovery' | 'export') => void;
    closeModal: (key: 'deleteConfirm' | 'recovery' | 'export') => void;
    pendingViewerDeleteId: string | null;
    setPendingViewerDeleteId: React.Dispatch<React.SetStateAction<string | null>>;
    setInitialSettingsTab?: (tab: 'intelligence') => void;
}

interface UseAppActionsProps {
    viewingImageId: string | null;
    selectedImageIndex: number | null;
    setSelectedImageIndex: React.Dispatch<React.SetStateAction<number | null>>;
    viewerImages: AIImage[];
    setViewerSessionImages: React.Dispatch<React.SetStateAction<AIImage[] | null>>;
    fileOps: AppActionFileOps;
    selectedIds: Set<string>;
    setSelectedIds: React.Dispatch<React.SetStateAction<Set<string>>>;
    lastSelectedId: string | null;
    imagesQueryKey: ImagesQueryKey;
    modalManager: AppActionModalManager; // Renamed from modals
    activeImageState?: ActiveImageStateAdapter;
}

interface SingleImageActionOptions {
    showToast?: boolean;
}

interface PendingMetadataRecovery {
    targetId: string;
    onRecovered?: (image: AIImage) => void;
}

/** What a flag write changes: each image's value before it, from the gallery or the opened asset. */
const flagChanges = <F extends 'isFavorite' | 'isPinned'>(
    field: F,
    ids: readonly string[],
    next: AIImage[F],
    previousImages: readonly AIImage[],
    previousActiveImage?: AIImage
): ImageFieldChange<F>[] => {
    const previousById = new Map(previousImages.map((image) => [image.id, image]));
    if (previousActiveImage) previousById.set(previousActiveImage.id, previousActiveImage);
    return ids.flatMap((id) => {
        const previous = previousById.get(id);
        return previous ? [{ id, previous: previous[field], next } as ImageFieldChange<F>] : [];
    });
};

export const useAppActions = ({
    viewingImageId,
    selectedImageIndex,
    setSelectedImageIndex,
    viewerImages,
    setViewerSessionImages,
    fileOps,
    selectedIds,
    setSelectedIds,
    lastSelectedId,
    imagesQueryKey,
    modalManager: modals, // Destructure with alias for minimum logic change
    activeImageState,
}: UseAppActionsProps) => {
    const { addToast } = useToast();
    const queryClient = useQueryClient();
    const pendingMetadataRecoveryRef = React.useRef<PendingMetadataRecovery | null>(null);

    // Store access
    const images = useSearchStore((s) => s.images);
    const setImages = useSearchStore((s) => s.setImages);
    const filters = useSearchStore((s) => s.filters);

    const settings = useSettingsStore((s) => s.settings);
    const privacyEnabled = useSettingsStore((s) => s.privacyEnabled);
    const setPrivacyEnabled = useSettingsStore((s) => s.setPrivacyEnabled);

    const refreshCollections = useCollectionStore((s) => s.refreshCollections);
    const refreshSmartCounts = useCollectionStore((s) => s.refreshSmartCounts);

    const { openModal, closeModal, pendingViewerDeleteId, setPendingViewerDeleteId } = modals;
    const getImage = (id: string) => activeImageState?.getImage(id) ?? images.find((image) => image.id === id);
    const updateImage = (id: string, updater: (image: AIImage) => AIImage) => {
        if (activeImageState) {
            activeImageState.updateImage(id, updater);
            return;
        }
        setImages((prev) => prev.map((image) => (image.id === id ? updater(image) : image)));
    };

    const refreshCollectionsAfterImageFlagChange = React.useCallback(() => {
        void refreshCollections(true);

        if (!filters.collectionId) return;

        void refreshSmartCounts({
            collectionIds: [filters.collectionId],
            includeArchived: true,
            includePromptSearch: true,
            markPending: true,
        });
    }, [filters.collectionId, refreshCollections, refreshSmartCounts]);

    // A bulk flag write that fails partway leaves the earlier images changed in the database, so
    // reload the gallery and collection counts from it after the rollback.
    const resyncAfterPartialFlagWrite = React.useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: ['images'] });
        refreshCollectionsAfterImageFlagChange();
    }, [queryClient, refreshCollectionsAfterImageFlagChange]);

    const persistPinChanges = React.useCallback(
        async (
            ids: string[],
            isPinned: boolean,
            previousImages: typeof images,
            optimisticImages: typeof images,
            errorMessage: string,
            previousActiveImage?: AIImage,
            restoreGallery = true
        ) => {
            // One write at a time: each retries while the library is busy, and a large selection in
            // parallel would hold every pooled connection and stall gallery reads. All of them share
            // one deadline from the click, so a bulk toggle fails within about 15 s, not 15 s per image.
            const deadline = flagWriteDeadline();
            const changes = flagChanges('isPinned', ids, isPinned, previousImages, previousActiveImage);
            const write = beginImageFieldWrite('isPinned', changes);
            let written = 0;
            try {
                for (const id of ids) {
                    await toggleImagePin(id, isPinned, deadline);
                    written += 1;
                }
                write.settle();
                if (!restoreGallery) {
                    void queryClient.invalidateQueries({ queryKey: ['images'] });
                }
                refreshCollectionsAfterImageFlagChange();
            } catch (error) {
                console.error('[Pin] Failed to persist pin state', error);
                // Revert only the pins that did not land, on the images this write touched: the user
                // may have opened another view (#484) or changed other fields meanwhile (#492).
                const reverts = write.settle(ids.slice(written));
                if (restoreGallery && reverts.size > 0) {
                    // The snapshot order fits only when every image goes back to the pin this write
                    // found. Otherwise, or once the list has moved on, the reverted pins stay where they
                    // are, so reload the list from the database to sort them again.
                    const fullRevert = changes.every(
                        (change) => reverts.has(change.id) && reverts.get(change.id)?.isPinned === change.previous
                    );
                    if (!fullRevert || !hasSameImageOrder(useSearchStore.getState().images, optimisticImages)) {
                        void queryClient.invalidateQueries({ queryKey: ['images'] });
                    }
                    const order = fullRevert ? { previousOrder: optimisticImages, nextOrder: previousImages } : {};
                    setImages((current) => revertImageFieldsInList(current, reverts, order));
                    revertImageFieldsInQueryCaches(queryClient, reverts, { ...order, reorderQueryKey: imagesQueryKey });
                } else if (!restoreGallery) {
                    revertImageFieldsInQueryCaches(queryClient, reverts);
                }
                const activeRevert = previousActiveImage && reverts.get(previousActiveImage.id);
                if (previousActiveImage && activeRevert && activeImageState) {
                    activeImageState.updateImage(previousActiveImage.id, (image) => ({ ...image, ...activeRevert }));
                }
                // The images before the failure did change in the database: reload counts and lists.
                if (written > 0) resyncAfterPartialFlagWrite();
                addToast(errorMessage, 'error');
            }
        },
        [
            refreshCollectionsAfterImageFlagChange,
            resyncAfterPartialFlagWrite,
            setImages,
            addToast,
            queryClient,
            imagesQueryKey,
            activeImageState,
        ]
    );

    const persistFavoriteChanges = React.useCallback(
        async (ids: string[], isFavorite: boolean, previousImages: typeof images, previousActiveImage?: AIImage, restoreGallery = true) => {
            // One write at a time with one deadline from the click, as for pins above.
            const deadline = flagWriteDeadline();
            const write = beginImageFieldWrite(
                'isFavorite',
                flagChanges('isFavorite', ids, isFavorite, previousImages, previousActiveImage)
            );
            let written = 0;
            try {
                for (const id of ids) {
                    await toggleImageFavorite(id, isFavorite, deadline);
                    written += 1;
                }
                write.settle();
                refreshCollectionsAfterImageFlagChange();
            } catch (error) {
                console.error('[Favorite] Failed to persist favorite state', error);
                // As for pins: only the favorites that did not land, and only that field (#484, #492).
                const reverts = write.settle(ids.slice(written));
                if (restoreGallery) {
                    setImages((current) => revertImageFieldsInList(current, reverts));
                }
                revertImageFieldsInQueryCaches(queryClient, reverts);
                const activeRevert = previousActiveImage && reverts.get(previousActiveImage.id);
                if (previousActiveImage && activeRevert && activeImageState) {
                    activeImageState.updateImage(previousActiveImage.id, (image) => ({ ...image, ...activeRevert }));
                }
                if (written > 0) resyncAfterPartialFlagWrite();
                addToast('Failed to update favorite state', 'error');
            }
        },
        [addToast, queryClient, refreshCollectionsAfterImageFlagChange, resyncAfterPartialFlagWrite, setImages, activeImageState]
    );

    const executeDeleteByIds = React.useCallback(
        async (ids: string[], targetDeleteId: string | null) => {
            if (refuseWriteDuringOwnerSwitch(addToast)) return;
            const deleted = await fileOps.deleteImages(ids);
            if (!deleted) return;

            if (targetDeleteId) {
                const idx = viewerImages.findIndex((img) => img.id === targetDeleteId);
                if (idx !== -1) {
                    const remainingViewerImages = viewerImages.filter((img) => !ids.includes(img.id));
                    let nextIndex: number | null = idx;
                    if (remainingViewerImages.length === 0) nextIndex = null;
                    else if (idx >= remainingViewerImages.length) nextIndex = remainingViewerImages.length - 1;
                    setViewerSessionImages(remainingViewerImages.length > 0 ? remainingViewerImages : null);
                    setSelectedImageIndex(nextIndex);
                } else {
                    activeImageState?.removeImage(targetDeleteId);
                }
            } else {
                setSelectedIds(new Set());
            }
            closeModal('deleteConfirm');
            setPendingViewerDeleteId(null);
        },
        [
            addToast,
            fileOps,
            viewerImages,
            setViewerSessionImages,
            setSelectedImageIndex,
            setSelectedIds,
            closeModal,
            setPendingViewerDeleteId,
            activeImageState,
        ]
    );

    const executeDelete = React.useCallback(async () => {
        const ids = pendingViewerDeleteId ? [pendingViewerDeleteId] : Array.from(selectedIds);
        await executeDeleteByIds(ids, pendingViewerDeleteId);
    }, [pendingViewerDeleteId, selectedIds, executeDeleteByIds]);

    const requestDeleteForId = React.useCallback(
        (id: string) => {
            if (refuseWriteDuringOwnerSwitch(addToast)) return;
            setPendingViewerDeleteId(id);
            if (settings.confirmDelete) {
                openModal('deleteConfirm');
                return;
            }

            void executeDeleteByIds([id], id);
        },
        [addToast, settings.confirmDelete, openModal, setPendingViewerDeleteId, executeDeleteByIds]
    );

    const handleDeleteViewerImage = (id: string) => {
        requestDeleteForId(id);
    };

    const handleExportConfirm = async (filename: string, folder: string, ids?: Set<string>) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const targetIds = ids || selectedIds;
        await fileOps.exportImages(filename, targetIds, folder, () => {
            if (!ids) setSelectedIds(new Set());
            closeModal('export');
        });
    };

    const handleBulkFavorite = () => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const anyUnfavorite = images.some((img) => selectedIds.has(img.id) && !img.isFavorite);
        const previousImages = images;
        const ids = Array.from(selectedIds);

        setImages((prev) => prev.map((img) => (selectedIds.has(img.id) ? { ...img, isFavorite: anyUnfavorite } : img)));
        patchImageFlagsInQueryCaches(queryClient, ids, { isFavorite: anyUnfavorite });

        void persistFavoriteChanges(ids, anyUnfavorite, previousImages);

        addToast(
            `${anyUnfavorite ? 'Favorited' : 'Unfavorited'} ${selectedIds.size} ${selectedIds.size === 1 ? 'item' : 'items'}`,
            'success'
        );
    };

    const handleFavoriteImage = (id: string, options: SingleImageActionOptions = {}) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = getImage(id);
        if (!img) return;

        const newFavorite = !img.isFavorite;
        const previousImages = images;
        const isInCurrentQuery = images.some((image) => image.id === id);

        updateImage(id, (item) => ({ ...item, isFavorite: newFavorite }));
        patchImageFlagsInQueryCaches(queryClient, [id], { isFavorite: newFavorite });
        void persistFavoriteChanges([id], newFavorite, previousImages, img, isInCurrentQuery);

        if (options.showToast) {
            addToast(newFavorite ? 'Liked' : 'Unliked', newFavorite ? 'success' : 'info');
        }
    };

    const handleBulkPin = () => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const anyUnpinned = images.some((img) => selectedIds.has(img.id) && !img.isPinned);
        const previousImages = images;
        const ids = Array.from(selectedIds);
        const nextImages = applyOptimisticPinOrder(previousImages, ids, anyUnpinned, !!filters.collectionId);

        setImages(nextImages);
        patchImageFlagsInQueryCaches(
            queryClient,
            ids,
            { isPinned: anyUnpinned },
            {
                previousOrder: previousImages,
                nextOrder: nextImages,
                reorderQueryKey: imagesQueryKey,
            }
        );

        addToast(`${anyUnpinned ? 'Pinned' : 'Unpinned'} ${selectedIds.size} ${selectedIds.size === 1 ? 'item' : 'items'}`, 'info');
        void persistPinChanges(ids, anyUnpinned, previousImages, nextImages, 'Failed to update pinned images');
        // await queryClient.invalidateQueries({ queryKey: ['libraryStats'] });
    };

    const handleBulkMask = async (targetId?: string, overrideValue?: boolean | null) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        let idsToToggle = new Set<string>();

        if (targetId) {
            idsToToggle = new Set([targetId]);
        } else {
            if (selectedIds.size > 0) idsToToggle = new Set(selectedIds);
            else if (lastSelectedId) idsToToggle.add(lastSelectedId);
        }

        if (idsToToggle.size === 0) return;

        const updateMaskedImage = (image: AIImage): AIImage => {
            if (!idsToToggle.has(image.id)) return image;

            let newValue = overrideValue;
            if (newValue === undefined) {
                const currentImage = images.find((candidate) => candidate.id === image.id);
                if (!currentImage) return image;
                newValue = !currentImage.userMasked;
            }

            const userMasked = newValue !== null ? newValue : undefined;
            return image.userMasked === userMasked ? image : { ...image, userMasked };
        };

        const masks: { id: string; userMasked: boolean | null }[] = [];
        idsToToggle.forEach((id) => {
            if (overrideValue !== undefined) {
                masks.push({ id, userMasked: overrideValue });
            } else {
                const img = images.find((i) => i.id === id);
                if (img) masks.push({ id, userMasked: !img.userMasked });
            }
        });

        const previousById = new Map(images.map((image) => [image.id, image]));
        setImages((prev) => prev.map(updateMaskedImage));
        updateImagesQueryCaches(queryClient, updateMaskedImage);

        // Recorded after the optimistic update, so a throw there leaves no unsettled write behind.
        const write = beginImageFieldWrite(
            'userMasked',
            masks.flatMap(({ id, userMasked }) => {
                const previous = previousById.get(id);
                return previous ? [{ id, previous: previous.userMasked, next: userMasked ?? undefined }] : [];
            })
        );
        // One statement for the whole selection: one write per image, all at once, made most of a
        // bulk mask fail with "database is locked" and the images looked masked until a reload (#463).
        try {
            if (masks.length > 0) await setImageMasks(masks);
            write.settle();
        } catch (error) {
            console.error('[Mask] Failed to persist content mask', error);
            // Revert only the mask, so other actions' changes to these images stay (#492).
            const reverts = write.settle(masks.map(({ id }) => id));
            setImages((current) => revertImageFieldsInList(current, reverts));
            revertImageFieldsInQueryCaches(queryClient, reverts);
            // A selection with an image outside the library scope still masks the others.
            void queryClient.invalidateQueries({ queryKey: ['images'] });
            addToast('Failed to update content mask', 'error');
            return;
        }
        await rebuildThumbnailFacetCache();
        useLibraryStore.getState().incrementFacetCacheVersion();
        void refreshCollections(true);
        await queryClient.invalidateQueries({ queryKey: ['libraryStats'] });

        if (privacyEnabled && settings.maskingMode === 'hide') {
            await queryClient.invalidateQueries({ queryKey: ['images'] });
            await queryClient.invalidateQueries({ queryKey: ['parameterRanges'] });
        }

        let message: string;
        const count = idsToToggle.size;
        const s = count === 1 ? '' : 's';

        if (overrideValue === true) message = `${count} item${s} Manually Masked`;
        else if (overrideValue === false) message = `${count} item${s} Unmasked`;
        else if (overrideValue === null) message = `${count} item${s} Reset to Auto Mask`;
        else message = `${count} item${s} Mask Toggled`;

        addToast(message, 'info');
    };

    const handleSetImageSourceKind = React.useCallback(
        async (ids: string[], sourceKindOverride: SourceKind | null) => {
            if (ids.length === 0) return;
            if (refuseWriteDuringOwnerSwitch(addToast)) return;

            try {
                await setImageSourceKind(ids, sourceKindOverride);
                const idSet = new Set(ids);
                const patchImage = (image: AIImage): AIImage => {
                    if (!idSet.has(image.id)) return image;
                    const effectiveKind = sourceKindOverride ?? getDetectedSourceKind(image);
                    return {
                        ...image,
                        sourceKindOverride: sourceKindOverride ?? undefined,
                        sourceKind: effectiveKind,
                        displayTimestamp: effectiveKind === 'photograph' ? (image.captureWallTimeMs ?? image.timestamp) : image.timestamp,
                    };
                };

                setImages((previous) => previous.map(patchImage));
                setViewerSessionImages((previous) => previous?.map(patchImage) ?? null);
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: ['images'] }),
                    queryClient.invalidateQueries({ queryKey: ['libraryStats'] }),
                    queryClient.invalidateQueries({ queryKey: ['parameterRanges'] }),
                ]);
                refreshCollectionsAfterImageFlagChange();

                const label =
                    sourceKindOverride === null
                        ? 'Automatic'
                        : sourceKindOverride === 'photograph'
                          ? 'Photo'
                          : sourceKindOverride === 'generated'
                            ? 'Generated'
                            : 'Other';
                addToast(`${ids.length === 1 ? 'Image' : `${ids.length} images`} set to ${label}`, 'success');
            } catch (error) {
                console.error('[ImageKind] Failed to update source kind', error);
                addToast('Failed to update image kind', 'error');
                throw error;
            }
        },
        [addToast, queryClient, refreshCollectionsAfterImageFlagChange, setImages, setViewerSessionImages]
    );

    const handleTogglePrivacy = () => {
        const next = !privacyEnabled;
        setPrivacyEnabled(next);
        addToast(next ? 'Privacy Mode Enabled' : 'Privacy Mode Disabled (Hidden/Blurred items revealed)', 'info');
    };

    const resolveMetadataRecoveryTargetId = (targetId?: string) =>
        targetId ||
        viewingImageId ||
        (selectedImageIndex !== null ? viewerImages[selectedImageIndex]?.id : null) ||
        (selectedIds.size > 0 ? Array.from(selectedIds)[0] : null);

    const openMetadataRecovery = (targetId?: string, onRecovered?: (image: AIImage) => void) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const resolvedTargetId = resolveMetadataRecoveryTargetId(targetId);
        if (!resolvedTargetId) {
            addToast('Select an image before starting Prompt Recovery.', 'error');
            return;
        }
        const target = viewerImages.find((image) => image.id === resolvedTargetId) ?? images.find((image) => image.id === resolvedTargetId);
        if (target && isVideoAsset(target)) {
            addToast('Prompt Recovery is currently image-only.', 'info');
            return;
        }

        const currentSettings = useSettingsStore.getState();
        if (!currentSettings.settings.enableAI || !currentSettings.geminiApiKey) {
            pendingMetadataRecoveryRef.current = null;
            modals.setInitialSettingsTab?.('intelligence');
            openModal('settings');
            addToast('Enable AI features and configure a Gemini API key in Settings to use Prompt Recovery.', 'info');
            return;
        }

        pendingMetadataRecoveryRef.current = { targetId: resolvedTargetId, onRecovered };
        openModal('recovery');
    };

    const executeMetadataRecovery = async (style: RecoveryStyle) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const pendingRecovery = pendingMetadataRecoveryRef.current;
        const targetId = pendingRecovery?.targetId ?? resolveMetadataRecoveryTargetId();
        if (!targetId) {
            addToast('Select an image before starting Prompt Recovery.', 'error');
            return;
        }

        const currentSettings = useSettingsStore.getState();
        if (!currentSettings.settings.enableAI || !currentSettings.geminiApiKey) {
            pendingMetadataRecoveryRef.current = null;
            closeModal('recovery');
            modals.setInitialSettingsTab?.('intelligence');
            openModal('settings');
            addToast('Enable AI features and configure a Gemini API key in Settings to use Prompt Recovery.', 'info');
            return;
        }

        if (!fileOps.recoverMetadata) {
            addToast('Prompt Recovery is unavailable in this runtime.', 'error');
            return;
        }

        const recoveredImage = await fileOps.recoverMetadata(targetId, style);
        if (!recoveredImage) return;

        pendingMetadataRecoveryRef.current = null;
        closeModal('recovery');
        pendingRecovery?.onRecovered?.(recoveredImage);
    };

    const handlePinImage = (id: string, newPinned: boolean, options: SingleImageActionOptions = { showToast: true }) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const previousActiveImage = getImage(id);
        const previousImages = images;
        const isInCurrentQuery = images.some((image) => image.id === id);
        const nextImages = isInCurrentQuery
            ? applyOptimisticPinOrder(previousImages, [id], newPinned, !!filters.collectionId)
            : previousImages;

        if (isInCurrentQuery) {
            setImages(nextImages);
            patchImageFlagsInQueryCaches(
                queryClient,
                [id],
                { isPinned: newPinned },
                {
                    previousOrder: previousImages,
                    nextOrder: nextImages,
                    reorderQueryKey: imagesQueryKey,
                }
            );
        } else if (activeImageState) {
            activeImageState.updateImage(id, (image) => ({ ...image, isPinned: newPinned }));
            patchImageFlagsInQueryCaches(queryClient, [id], { isPinned: newPinned });
        }

        if (options.showToast !== false) {
            addToast(newPinned ? 'Pinned to top' : 'Unpinned', 'info');
        }
        void persistPinChanges(
            [id],
            newPinned,
            previousImages,
            nextImages,
            'Failed to update pinned state',
            previousActiveImage,
            isInCurrentQuery
        );
        // await queryClient.invalidateQueries({ queryKey: ['libraryStats'] });
    };

    const handleShortcutFavorite = () => {
        if (selectedImageIndex !== null && images[selectedImageIndex]) {
            handleFavoriteImage(images[selectedImageIndex].id);
        } else {
            handleBulkFavorite();
        }
    };

    const handleShortcutPin = () => {
        if (selectedImageIndex !== null && images[selectedImageIndex]) {
            handlePinImage(images[selectedImageIndex].id, !images[selectedImageIndex].isPinned);
        } else {
            handleBulkPin();
        }
    };

    const runBackfill = async () => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        addToast('Starting background backfill...', 'info');
        const count = await backfillParameterColumns();
        if (count > 0) {
            addToast(`Backfill complete: ${count} images updated`, 'success');
            await queryClient.invalidateQueries({ queryKey: ['libraryStats'] });
            await queryClient.invalidateQueries({ queryKey: ['parameterRanges'] });
        } else {
            addToast('Backfill complete: No images needed updating', 'success');
        }
    };

    return {
        executeDelete,
        requestDeleteForId,
        handleDeleteViewerImage,
        handleExportConfirm,
        handleBulkFavorite,
        handleBulkPin,
        handleBulkMask,
        handleSetImageSourceKind,
        handleTogglePrivacy,
        openMetadataRecovery,
        executeMetadataRecovery,
        handleFavoriteImage,
        handlePinImage,
        handleShortcutFavorite,
        handleShortcutPin,
        toggleFavorite: handleFavoriteImage,
        runBackfill,
    };
};
