import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AIImage, RecoveryStyle, getDetectedSourceKind, isVideoAsset, type SourceKind } from '../types';
import { useToast } from './useToast';
import { useSearchStore } from '../stores/searchStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useCollectionStore } from '../stores/collectionStore';
import {
    flagWriteDeadline,
    getImagesByIds,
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
    invalidateOtherPinViews,
    revertImageFields,
    revertImageFieldsInList,
    updateImagesQueryCaches,
} from '../utils/imageQueryCache';
import { beginImageFieldWrite, type ImageFieldChange } from '../utils/imageFieldWrites';
import { findLoadedImage, onlyImage, readImagesWithChanges, showImageFieldWrite, updateLoadedImages } from '../utils/loadedImages';
import { applyOptimisticPinOrder } from '../utils/imageOptimisticUpdates';
import type { ImagesQueryKey } from './useImagesQuery';
import { refuseWriteDuringOwnerSwitch } from '../services/invoke/ownerSwitchGuard';

interface AppActionFileOps {
    deleteImages: (ids: string[]) => Promise<boolean>;
    exportImages: (filename: string, ids: Set<string> | string[], destinationFolder: string, onComplete?: () => void) => Promise<void>;
    recoverMetadata?: (targetId: string, style: RecoveryStyle) => Promise<boolean>;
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
    viewerImages: AIImage[];
    fileOps: AppActionFileOps;
    selectedIds: Set<string>;
    setSelectedIds: React.Dispatch<React.SetStateAction<Set<string>>>;
    lastSelectedId: string | null;
    imagesQueryKey: ImagesQueryKey;
    modalManager: AppActionModalManager; // Renamed from modals
}

interface SingleImageActionOptions {
    showToast?: boolean;
}

const MASK_ERROR_MESSAGE = 'Failed to update content mask';

/** What a flag write changes: each image's value before it, from `previousImages`. */
const flagChanges = <F extends 'isFavorite' | 'isPinned'>(
    field: F,
    ids: readonly string[],
    next: AIImage[F],
    previousImages: readonly AIImage[]
): ImageFieldChange<F>[] => {
    const previousById = new Map(previousImages.map((image) => [image.id, image]));
    return ids.flatMap((id) => {
        const previous = previousById.get(id);
        return previous ? [{ id, previous: previous[field], next } as ImageFieldChange<F>] : [];
    });
};

export const useAppActions = ({
    viewingImageId,
    selectedImageIndex,
    viewerImages,
    fileOps,
    selectedIds,
    setSelectedIds,
    lastSelectedId,
    imagesQueryKey,
    modalManager: modals, // Destructure with alias for minimum logic change
}: UseAppActionsProps) => {
    const { addToast } = useToast();
    const queryClient = useQueryClient();
    const pendingRecoveryTargetIdRef = React.useRef<string | null>(null);
    const pendingMaskWritesRef = React.useRef(new Set<Promise<void>>());
    /** For each running mask toggle, the images given a fixed mask since it began. */
    const masksSetDuringTogglesRef = React.useRef(new Set<Set<string>>());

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

    // Read from the store at the time of the click: a visible cell keeps the handler of an earlier render
    // while more images load (#720).
    const galleryImages = () => useSearchStore.getState().images;

    // The gallery first: it reloads after a sync, while the Maintenance lists can still hold older flags.
    const findImages = (ids: readonly string[]): AIImage[] => {
        const galleryById = new Map(galleryImages().map((image) => [image.id, image]));
        return ids.flatMap((id) => galleryById.get(id) ?? findLoadedImage(id) ?? []);
    };

    // A selection survives a search or filter change, so it can hold images that no open view does.
    // The whole selection then comes from the database, as the views can change during the read (#719).
    const changeSelectedImages = async (
        change: (selected: AIImage[], wasRead: boolean) => void | Promise<void>,
        errorMessage: string,
        ids: string[] = Array.from(selectedIds),
        writesToAwait?: ReadonlySet<Promise<void>>
    ): Promise<void> => {
        const loaded = findImages(ids);
        if (loaded.length === ids.length) return change(loaded, false);

        try {
            // Before the read starts: it would put the changes still being saved at its start on top of the rows.
            if (writesToAwait?.size) await Promise.allSettled(writesToAwait);
            const read = await readImagesWithChanges(() => getImagesByIds(ids, { light: true }));
            if (refuseWriteDuringOwnerSwitch(addToast)) return;
            if (read.length === 0) throw new Error('None of the selected images are in the library');
            // Not awaited here: an async change reports its own failures, as it does for loaded images.
            return change(read, true);
        } catch (error) {
            console.error('[Selection] Failed to change the selected images', error);
            addToast(errorMessage, 'error');
        }
    };

    // Pinned images come first only in a collection.
    const pinnedFirstSort = filters.collectionId ? imagesQueryKey[2] : null;

    // Pin order belongs to the gallery alone, so it is a step of its own after the pins changed everywhere.
    // It applies only while the list still has `previousOrder`.
    const reorderGallery = React.useCallback(
        (previousOrder: AIImage[], nextOrder: AIImage[]) => {
            setImages((current) => revertImageFieldsInList(current, new Map(), { previousOrder, nextOrder }));
            updateImagesQueryCaches(queryClient, (image) => image, { previousOrder, nextOrder, reorderQueryKey: imagesQueryKey });
        },
        [imagesQueryKey, queryClient, setImages]
    );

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
            previousImages: AIImage[],
            errorMessage: string,
            /** The gallery's order before and after the change; left out for an image it does not hold. */
            order?: { previous: AIImage[]; next: AIImage[] }
        ) => {
            // One write at a time: each retries while the library is busy, and a large selection in
            // parallel would hold every pooled connection and stall gallery reads. All of them share
            // one deadline from the click, so a bulk toggle fails within about 15 s, not 15 s per image.
            const deadline = flagWriteDeadline();
            const changes = flagChanges('isPinned', ids, isPinned, previousImages);
            const write = beginImageFieldWrite('isPinned', changes);
            // After a sort or search change the previous list stays on screen while the open view loads. The
            // pin then changed that list, and the open view needs a reload like the others (#739).
            const shownQueryKey = queryClient.getQueryData(imagesQueryKey) ? imagesQueryKey : undefined;
            let written = 0;
            try {
                for (const id of ids) {
                    await toggleImagePin(id, isPinned, deadline);
                    written += 1;
                }
                write.settle();
                if (order) {
                    // Another view may not hold the image yet, and would never load it at its new place (#737).
                    void invalidateOtherPinViews(queryClient, shownQueryKey);
                } else {
                    void queryClient.invalidateQueries({ queryKey: ['images'] });
                }
                refreshCollectionsAfterImageFlagChange();
            } catch (error) {
                console.error('[Pin] Failed to persist pin state', error);
                // Revert only the pins that did not land, on the images this write touched: the user
                // may have opened another view (#484) or changed other fields meanwhile (#492).
                const reverts = write.settle(ids.slice(written));
                showImageFieldWrite((image) => revertImageFields(image, reverts));
                if (order && reverts.size > 0) {
                    // The snapshot order fits only when every image goes back to the pin this write
                    // found. Otherwise, or once the list has moved on, the reverted pins stay where they
                    // are, so reload the list from the database to sort them again.
                    const fullRevert = changes.every(
                        (change) => reverts.has(change.id) && reverts.get(change.id)?.isPinned === change.previous
                    );
                    if (!fullRevert || !hasSameImageOrder(useSearchStore.getState().images, order.next)) {
                        void queryClient.invalidateQueries({ queryKey: ['images'] });
                    }
                    if (fullRevert) reorderGallery(order.next, order.previous);
                } else if (reverts.size > 0) {
                    // A reload during the write can have put the pins first.
                    void queryClient.invalidateQueries({ queryKey: ['images'] });
                }
                // The images before the failure did change in the database: reload counts and lists.
                if (written > 0) resyncAfterPartialFlagWrite();
                addToast(errorMessage, 'error');
            }
        },
        [refreshCollectionsAfterImageFlagChange, resyncAfterPartialFlagWrite, reorderGallery, addToast, queryClient, imagesQueryKey]
    );

    const persistFavoriteChanges = React.useCallback(
        async (ids: string[], isFavorite: boolean, previousImages: AIImage[]) => {
            // One write at a time with one deadline from the click, as for pins above.
            const deadline = flagWriteDeadline();
            const write = beginImageFieldWrite('isFavorite', flagChanges('isFavorite', ids, isFavorite, previousImages));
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
                showImageFieldWrite((image) => revertImageFields(image, reverts));
                if (written > 0) resyncAfterPartialFlagWrite();
                addToast('Failed to update favorite state', 'error');
            }
        },
        [addToast, refreshCollectionsAfterImageFlagChange, resyncAfterPartialFlagWrite]
    );

    const executeDeleteByIds = React.useCallback(
        async (ids: string[], targetDeleteId: string | null) => {
            if (refuseWriteDuringOwnerSwitch(addToast)) return;
            const deleted = await fileOps.deleteImages(ids);
            if (!deleted) return;

            if (!targetDeleteId) setSelectedIds(new Set());
            closeModal('deleteConfirm');
            setPendingViewerDeleteId(null);
        },
        [addToast, fileOps, setSelectedIds, closeModal, setPendingViewerDeleteId]
    );

    const executeDelete = React.useCallback(async () => {
        const ids = pendingViewerDeleteId ? [pendingViewerDeleteId] : Array.from(selectedIds);
        await executeDeleteByIds(ids, pendingViewerDeleteId);
    }, [pendingViewerDeleteId, selectedIds, executeDeleteByIds]);

    const requestDeleteForId = React.useCallback(
        (id: string) => {
            if (refuseWriteDuringOwnerSwitch(addToast)) return;
            if (settings.confirmDelete) {
                setPendingViewerDeleteId(id);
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
        void changeSelectedImages((selected) => {
            const ids = new Set(selected.map((img) => img.id));
            const anyUnfavorite = selected.some((img) => !img.isFavorite);

            showImageFieldWrite((img) => (ids.has(img.id) ? { ...img, isFavorite: anyUnfavorite } : img));
            void persistFavoriteChanges([...ids], anyUnfavorite, selected);

            addToast(`${anyUnfavorite ? 'Favorited' : 'Unfavorited'} ${ids.size} ${ids.size === 1 ? 'item' : 'items'}`, 'success');
        }, 'Failed to update favorite state');
    };

    const handleFavoriteImage = (id: string, options: SingleImageActionOptions = {}) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const [img] = findImages([id]);
        if (!img) return;

        const newFavorite = !img.isFavorite;
        showImageFieldWrite(onlyImage(id, (item) => ({ ...item, isFavorite: newFavorite })));
        void persistFavoriteChanges([id], newFavorite, [img]);

        if (options.showToast) {
            addToast(newFavorite ? 'Liked' : 'Unliked', newFavorite ? 'success' : 'info');
        }
    };

    /** The gallery's order before and after a pin change; undefined when it does not hold every image, so that it reloads. */
    const galleryPinOrder = (ids: ReadonlySet<string>, isPinned: boolean) => {
        const previous = galleryImages();
        if (previous.filter((image) => ids.has(image.id)).length < ids.size) return undefined;
        return { previous, next: applyOptimisticPinOrder(previous, ids, isPinned, pinnedFirstSort) };
    };

    const handleBulkPin = () => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const errorMessage = 'Failed to update pinned images';
        void changeSelectedImages((selected, wasRead) => {
            const ids = new Set(selected.map((img) => img.id));
            const anyUnpinned = selected.some((img) => !img.isPinned);
            // Another view with another sort can have opened during a read, so the gallery then reloads.
            const order = wasRead ? undefined : galleryPinOrder(ids, anyUnpinned);

            showImageFieldWrite((image) => (ids.has(image.id) ? { ...image, isPinned: anyUnpinned } : image));
            if (order) reorderGallery(order.previous, order.next);

            addToast(`${anyUnpinned ? 'Pinned' : 'Unpinned'} ${ids.size} ${ids.size === 1 ? 'item' : 'items'}`, 'info');
            void persistPinChanges([...ids], anyUnpinned, selected, errorMessage, order);
            // await queryClient.invalidateQueries({ queryKey: ['libraryStats'] });
        }, errorMessage);
    };

    const handleBulkMask = async (targetId?: string, overrideValue?: boolean | null) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        let ids: string[] = [];

        if (targetId) ids = [targetId];
        else if (selectedIds.size > 0) ids = Array.from(selectedIds);
        // Opening an image sets it too, and it outlives a search: never change an image that is neither selected nor shown.
        else if (lastSelectedId && findImages([lastSelectedId]).length > 0) ids = [lastSelectedId];

        if (ids.length === 0) return;

        if (overrideValue !== undefined) {
            masksSetDuringTogglesRef.current.forEach((setIds) => ids.forEach((id) => setIds.add(id)));
            const masks = ids.map((id) => ({ id, userMasked: overrideValue }));
            await persistMaskChanges(masks, findImages(ids), overrideValue);
            return;
        }

        // Only a toggle needs each image's own mask, so only a toggle reads the images no open view holds (#735).
        // A fixed mask set during that read is the later action, so it stays.
        const setMeanwhile = new Set<string>();
        masksSetDuringTogglesRef.current.add(setMeanwhile);
        try {
            await changeSelectedImages(
                async (selected) => {
                    const toggled = selected.filter((image) => !setMeanwhile.has(image.id));
                    if (toggled.length === 0) return;
                    const masks = toggled.map((image) => ({ id: image.id, userMasked: !image.userMasked }));
                    await persistMaskChanges(masks, toggled);
                },
                MASK_ERROR_MESSAGE,
                ids,
                // A mask being saved on an image that no view holds shows only in the database, so it lands first.
                pendingMaskWritesRef.current
            );
        } finally {
            masksSetDuringTogglesRef.current.delete(setMeanwhile);
        }
    };

    const persistMaskChanges = async (
        masks: { id: string; userMasked: boolean | null }[],
        previousImages: AIImage[],
        overrideValue?: boolean | null
    ) => {
        const previousById = new Map(previousImages.map((image) => [image.id, image]));
        const maskById = new Map(masks.map(({ id, userMasked }) => [id, userMasked ?? undefined]));
        showImageFieldWrite((image) => {
            if (!maskById.has(image.id)) return image;
            const userMasked = maskById.get(image.id);
            return image.userMasked === userMasked ? image : { ...image, userMasked };
        });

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
        const writing = setImageMasks(masks);
        pendingMaskWritesRef.current.add(writing);
        try {
            await writing;
            write.settle();
        } catch (error) {
            console.error('[Mask] Failed to persist content mask', error);
            // Revert only the mask, so other actions' changes to these images stay (#492).
            const reverts = write.settle(masks.map(({ id }) => id));
            showImageFieldWrite((image) => revertImageFields(image, reverts));
            // A selection with an image outside the library scope still masks the others.
            void queryClient.invalidateQueries({ queryKey: ['images'] });
            addToast(MASK_ERROR_MESSAGE, 'error');
            return;
        } finally {
            pendingMaskWritesRef.current.delete(writing);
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
        const count = masks.length;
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
                updateLoadedImages((image) => {
                    if (!idSet.has(image.id)) return image;
                    const effectiveKind = sourceKindOverride ?? getDetectedSourceKind(image);
                    return {
                        ...image,
                        sourceKindOverride: sourceKindOverride ?? undefined,
                        sourceKind: effectiveKind,
                        displayTimestamp: effectiveKind === 'photograph' ? (image.captureWallTimeMs ?? image.timestamp) : image.timestamp,
                    };
                });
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
        [addToast, queryClient, refreshCollectionsAfterImageFlagChange]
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

    const openMetadataRecovery = (targetId?: string) => {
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
            pendingRecoveryTargetIdRef.current = null;
            modals.setInitialSettingsTab?.('intelligence');
            openModal('settings');
            addToast('Enable AI features and configure a Gemini API key in Settings to use Prompt Recovery.', 'info');
            return;
        }

        pendingRecoveryTargetIdRef.current = resolvedTargetId;
        openModal('recovery');
    };

    const executeMetadataRecovery = async (style: RecoveryStyle) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const targetId = pendingRecoveryTargetIdRef.current ?? resolveMetadataRecoveryTargetId();
        if (!targetId) {
            addToast('Select an image before starting Prompt Recovery.', 'error');
            return;
        }

        const currentSettings = useSettingsStore.getState();
        if (!currentSettings.settings.enableAI || !currentSettings.geminiApiKey) {
            pendingRecoveryTargetIdRef.current = null;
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

        if (!(await fileOps.recoverMetadata(targetId, style))) return;

        pendingRecoveryTargetIdRef.current = null;
        closeModal('recovery');
    };

    const handlePinImage = (id: string, newPinned: boolean, options: SingleImageActionOptions = { showToast: true }) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const previousImages = findImages([id]);
        const order = galleryPinOrder(new Set([id]), newPinned);

        showImageFieldWrite(onlyImage(id, (image) => ({ ...image, isPinned: newPinned })));
        if (order) reorderGallery(order.previous, order.next);

        if (options.showToast !== false) {
            addToast(newPinned ? 'Pinned to top' : 'Unpinned', 'info');
        }
        void persistPinChanges([id], newPinned, previousImages, 'Failed to update pinned state', order);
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
