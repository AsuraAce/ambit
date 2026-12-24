import { useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AIImage, GeneratorTool, type ImageMetadata, type VideoGenerationMode, type VideoMetadataField } from '../types';
import { useToast } from './useToast';
import {
    deleteRemovedImagesFromDisk,
    getImagesByIds,
    rebuildFacetCache,
    rebuildFacetCacheIncremental,
    refreshFacetCacheForResourcesStrict,
    removeImagesFromLibrary,
    restoreRemovedImages,
    revertImageMetadata,
    toggleImageIntermediate,
    updateImageMetadataFields,
    updateImageNotesCol,
} from '../services/db/imageRepo';
import { useCollectionStore } from '../stores/collectionStore';
import { useLibraryStore } from '../stores/libraryStore';
import { useSearchStore } from '../stores/searchStore';
import { removeImagesFromQueryCaches, updateImagesQueryCaches } from '../utils/imageQueryCache';
import { beginImageFieldWrite, type MetadataEditField, type MetadataEditValue } from '../utils/imageFieldWrites';
import type { ActiveImageStateAdapter } from './activeImageState';
import { invalidateInvokeReferenceQueries } from '../services/db/invokeReferenceRepo';
import type { DeleteRemovedImagesResult, ExactDuplicateResolution, ExactDuplicateResolutionResult } from '../bindings';
import { assertNoOwnerSwitchPending, refuseWriteDuringOwnerSwitch } from '../services/invoke/ownerSwitchGuard';

interface UseAppHandlersProps {
    images: AIImage[];
    setImages: (update: AIImage[] | ((prev: AIImage[]) => AIImage[])) => void;
    // WatcherContext's refresh catches and logs its own failures, so call sites fire and forget.
    refreshMaintenanceCounts: () => Promise<void>;
    refreshHiddenAvailability: () => Promise<void>;
    activeImageState?: ActiveImageStateAdapter;
}

interface MetadataEdit {
    updates: Partial<ImageMetadata>;
    /** The fields marked as set by the user. */
    sourceFields: VideoMetadataField[];
    /** Names the field in the message about a failed save. */
    label: string;
    /** Whether the edit keeps the metadata it started from for "Revert to original". */
    keepsOriginal?: boolean;
}

/** The metadata edits and reverts of one image that are still running. */
interface MetadataWrites {
    running: number;
    /** Counts every write started, so a read can tell that a newer one overtook it. */
    started: number;
    /** A revert landed and the image has not been read back since. */
    reverted: boolean;
}

// An undefined value removes its key: the viewers let a key on the gallery row, even an undefined one,
// hide the value in the full record.
const patchKeys = <T extends object>(target: T | undefined, patch: Partial<T>): T => {
    const patched = { ...target, ...patch } as T;
    for (const key of Object.keys(patch) as (keyof T)[]) {
        if (patch[key] === undefined) Reflect.deleteProperty(patched, key);
    }
    return patched;
};

const applyMetadataEdit = (image: AIImage, value: MetadataEditValue): AIImage => {
    const metadata = patchKeys(image.metadata, value.metadata);
    if (Object.keys(value.fieldSources).length > 0) {
        metadata.fieldSources = patchKeys(metadata.fieldSources, value.fieldSources);
        if (Object.keys(metadata.fieldSources).length === 0) delete metadata.fieldSources;
    }
    return { ...image, metadata };
};

export const useAppHandlers = ({
    images,
    setImages,
    refreshMaintenanceCounts,
    refreshHiddenAvailability,
    activeImageState,
}: UseAppHandlersProps) => {
    const { addToast } = useToast();
    const queryClient = useQueryClient();
    const incrementFacetCacheVersion = useLibraryStore((state) => state.incrementFacetCacheVersion);
    const refreshCollections = useCollectionStore((state) => state.refreshCollections);
    const refreshSmartCounts = useCollectionStore((state) => state.refreshSmartCounts);

    const refreshFacets = () => {
        void rebuildFacetCache()
            .then(() => incrementFacetCacheVersion())
            .catch((error) => console.error('Failed to refresh facet cache', error));
    };
    const getImage = (id: string) => activeImageState?.getImage(id) ?? images.find((image) => image.id === id);
    const updateImage = (id: string, updater: (image: AIImage) => AIImage) => {
        const update = (image: AIImage) => (image.id === id ? updater(image) : image);
        if (activeImageState) {
            activeImageState.updateImage(id, updater);
        } else {
            setImages((prev) => prev.map(update));
        }
        // The gallery takes its rows from these caches again whenever one changes, so a change
        // missing here would disappear from it (#672).
        updateImagesQueryCaches(queryClient, update);
    };

    const refreshFacet = (facet: 'checkpoints' | 'tools') => {
        rebuildFacetCacheIncremental(facet)
            .then(() => incrementFacetCacheVersion())
            .catch((error) => console.error('Failed to refresh facet cache', error));
    };

    const metadataWritesRef = useRef(new Map<string, MetadataWrites>());

    const runMetadataWrite = async (id: string, write: () => Promise<void>, isRevert = false): Promise<void> => {
        const writes = metadataWritesRef.current.get(id) ?? { running: 0, started: 0, reverted: false };
        metadataWritesRef.current.set(id, writes);
        writes.running += 1;
        writes.started += 1;
        try {
            await write();
            if (isRevert) writes.reverted = true;
        } finally {
            writes.running -= 1;
            if (writes.running === 0 && !writes.reverted) metadataWritesRef.current.delete(id);
        }
    };

    // A revert replaces every metadata field, so the screen cannot tell what an edit that overlapped it left
    // behind. The last of them to end reads the image back instead (#672). Returns false if that read failed.
    const showRevertedImage = async (id: string): Promise<boolean> => {
        const writes = metadataWritesRef.current.get(id);
        if (!writes?.reverted || writes.running > 0) return true;

        const { started } = writes;
        const revertedImage = await getImagesByIds([id]).then(
            ([image]) => image,
            (error) => {
                console.error('[Metadata] Failed to read the reverted image', error);
                return undefined;
            }
        );
        if (writes.started !== started) return true;
        metadataWritesRef.current.delete(id);
        if (!revertedImage) {
            addToast('Metadata reverted, but the image could not be refreshed.', 'warning');
            return false;
        }

        // The revert leaves these fields alone, and a change to them may still be on its way to the database.
        updateImage(id, (current) => ({
            ...revertedImage,
            stack: current.stack,
            isFavorite: current.isFavorite,
            isPinned: current.isPinned,
            userMasked: current.userMasked,
            notes: current.notes,
        }));
        return true;
    };

    // Shows a metadata edit at once and saves it. A failed save puts back only what this edit changed (#498).
    const saveMetadataEdit = async (img: AIImage, field: MetadataEditField, edit: MetadataEdit): Promise<boolean> => {
        const { updates, sourceFields, label, keepsOriginal = true } = edit;
        const { id, metadata } = img;
        const next: MetadataEditValue = {
            metadata: updates,
            fieldSources: Object.fromEntries(sourceFields.map((key) => [key, 'user_override'])),
        };
        const previous: MetadataEditValue = {
            metadata: Object.fromEntries(Object.keys(updates).map((key) => [key, metadata[key as keyof ImageMetadata]])),
            fieldSources: Object.fromEntries(sourceFields.map((key) => [key, metadata.fieldSources?.[key]])),
        };
        const originalMetadata = img.originalMetadata || { ...metadata };

        updateImage(id, (current) => ({
            ...applyMetadataEdit(current, next),
            ...(keepsOriginal ? { originalMetadata: current.originalMetadata || originalMetadata } : {}),
        }));
        // Recorded after the optimistic update, so a throw there leaves no unsettled write behind.
        const write = beginImageFieldWrite(field, [{ id, previous, next }]);
        const originalWrite = beginImageFieldWrite(
            'originalMetadata',
            keepsOriginal ? [{ id, previous: img.originalMetadata, next: originalMetadata }] : []
        );
        try {
            await runMetadataWrite(id, () => updateImageMetadataFields(id, { ...updates }));
        } catch (error) {
            console.error(`[Metadata] Failed to save the ${label}`, error);
            const revert = write.settle([id]).get(id);
            const originalRevert = originalWrite.settle([id]).get(id);
            if (revert || originalRevert) {
                updateImage(id, (current) => ({
                    ...(revert ? applyMetadataEdit(current, revert[field]) : current),
                    ...originalRevert,
                }));
            }
            addToast(`Failed to save the ${label}`, 'error');
            await showRevertedImage(id);
            return false;
        }
        write.settle();
        originalWrite.settle();
        addToast('Updated', 'success');
        await showRevertedImage(id);
        return true;
    };

    const handleUpdatePrompt = async (id: string, prompt: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = getImage(id);
        if (!img) return;
        if ((img.metadata.positivePrompt ?? '') === prompt) return;

        await saveMetadataEdit(img, 'positivePrompt', {
            updates: { positivePrompt: prompt },
            sourceFields: ['positivePrompt'],
            label: 'prompt',
        });
    };

    const handleUpdateNegativePrompt = async (id: string, negativePrompt: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = getImage(id);
        if (!img) return;
        if ((img.metadata.negativePrompt ?? '') === negativePrompt) return;

        await saveMetadataEdit(img, 'negativePrompt', {
            updates: { negativePrompt },
            sourceFields: ['negativePrompt'],
            label: 'negative prompt',
        });
    };

    const handleUpdateModel = async (id: string, model: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = getImage(id);
        if (!img) return;
        const normalizedModel = model.trim();
        if (!normalizedModel || (img.metadata.overrideModel || img.metadata.model) === normalizedModel) return;

        const saved = await saveMetadataEdit(img, 'overrideModel', {
            updates: { overrideModel: normalizedModel },
            sourceFields: ['model', 'overrideModel'],
            label: 'model',
        });
        // Ensure filter panel is updated
        if (saved) refreshFacet('checkpoints');
    };

    const handleUpdateTool = async (id: string, tool: GeneratorTool) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = getImage(id);
        if (!img) return;
        if (img.metadata.tool === tool) return;

        const saved = await saveMetadataEdit(img, 'tool', { updates: { tool }, sourceFields: ['tool'], label: 'generator' });
        // Ensure filter panel is updated
        if (saved) refreshFacet('tools');
    };

    const handleUpdateVideoGenerationMode = async (id: string, generationMode: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = getImage(id);
        if (!img) return;
        if ((img.metadata.generationMode ?? 'unknown') === generationMode) return;

        await saveMetadataEdit(img, 'generationMode', {
            updates: { generationMode: generationMode as VideoGenerationMode, generationType: generationMode },
            sourceFields: ['generationMode', 'generationType'],
            label: 'generation mode',
            keepsOriginal: false,
        });
    };

    const handleGroupImages = (ids: string[]) => {
        const groupId = `stack_${Date.now()}`;
        setImages((prev) => prev.map((img) => (ids.includes(img.id) ? { ...img, groupId } : img)));
        addToast(`Grouped ${ids.length} images into a stack`, 'success');
    };

    const handleResolveDuplicate = async (resolutions: ExactDuplicateResolution[]) => {
        assertNoOwnerSwitchPending(addToast);
        let result: ExactDuplicateResolutionResult;
        try {
            const { resolveExactDuplicateGroups } = await import('../services/db/exactDuplicateRepo');
            result = await resolveExactDuplicateGroups(resolutions);
        } catch (error) {
            console.error('Failed to resolve exact duplicates', error);
            addToast('Could not resolve duplicates. Run the scan again and retry.', 'error');
            throw error;
        }

        const removedIds = new Set(result.removedIds);
        const keeperStates = new Map(result.keepers.map((keeper) => [keeper.id, keeper]));
        const applyKeeperState = (image: AIImage): AIImage => {
            const keeper = keeperStates.get(image.id);
            return keeper
                ? {
                      ...image,
                      isFavorite: keeper.isFavorite,
                      isPinned: keeper.isPinned,
                      userMasked: keeper.userMasked ?? undefined,
                  }
                : image;
        };
        setImages((previous) => previous.filter((image) => !removedIds.has(image.id)).map(applyKeeperState));
        removeImagesFromQueryCaches(queryClient, removedIds);
        updateImagesQueryCaches(queryClient, applyKeeperState);
        try {
            await Promise.all([queryClient.invalidateQueries({ queryKey: ['images'] }), invalidateInvokeReferenceQueries(queryClient)]);
        } catch (error) {
            console.error('Failed to refresh image queries after resolving duplicates', error);
        }
        addToast(`Moved ${result.removedIds.length} duplicate${result.removedIds.length === 1 ? '' : 's'} to Removed`, 'success');
        void refreshMaintenanceCounts();
        refreshFacets();
    };

    const handleRestoreImages = async (ids: string[]) => {
        assertNoOwnerSwitchPending(addToast);
        const result = await restoreRemovedImages(ids).catch((error) => {
            console.error('[Restore] Failed to restore removed images', error);
            addToast('Could not restore the selected items. Their Removed entries were kept.', 'error');
            throw error;
        });
        let refreshFailed = false;
        try {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['images'] }),
                invalidateInvokeReferenceQueries(queryClient),
                refreshHiddenAvailability(),
            ]);
        } catch (error) {
            refreshFailed = true;
            console.error('[Restore] Restored images, but failed to refresh dependent views', error);
        }
        addToast(`Restored ${result.affectedIds.length} item${result.affectedIds.length === 1 ? '' : 's'} to the library`, 'success');
        if (refreshFailed) {
            addToast('Items were restored, but some views may need a refresh.', 'warning');
        }
        if (result.membershipWarningIds.length > 0) {
            addToast(
                `${result.membershipWarningIds.length} restored ${result.membershipWarningIds.length === 1 ? 'item has' : 'items have'} legacy collection data that could not be recovered.`,
                'warning'
            );
        }
        void refreshMaintenanceCounts();
        void refreshFacetCacheForResourcesStrict(result.touchedResources)
            .then(() => incrementFacetCacheVersion())
            .catch((error) => console.error('Failed to refresh restored facet resources', error));
    };

    const handleRemoveFromLibrary = async (ids: string[]) => {
        assertNoOwnerSwitchPending(addToast);
        const result = await removeImagesFromLibrary(ids).catch((error) => {
            console.error('[Removed] Failed to remove images from the library', error);
            addToast('Could not remove the selected items. The library was left unchanged.', 'error');
            throw error;
        });

        const affectedIds = new Set(result.affectedIds);
        setImages((p) => p.filter((i) => !affectedIds.has(i.id)));
        removeImagesFromQueryCaches(queryClient, affectedIds);
        addToast(`Removed ${result.affectedIds.length} item${result.affectedIds.length === 1 ? '' : 's'} from the library`, 'success');
        void refreshMaintenanceCounts();
        try {
            await Promise.all([queryClient.invalidateQueries({ queryKey: ['images'] }), invalidateInvokeReferenceQueries(queryClient)]);
        } catch (error) {
            console.error('[Removed] Images were removed, but dependent views failed to refresh', error);
            addToast('Items were removed, but some views may need a refresh.', 'warning');
        }
        void refreshFacetCacheForResourcesStrict(result.touchedResources)
            .then(() => incrementFacetCacheVersion())
            .catch((error) => console.error('Failed to refresh affected facet resources', error));
    };

    const handleDeleteFile = async (ids: string[]): Promise<DeleteRemovedImagesResult> => {
        assertNoOwnerSwitchPending(addToast);
        try {
            const result = await deleteRemovedImagesFromDisk(ids);
            const unresolvedCount = result.failedIds.length + result.cleanupPendingIds.length;
            let dependentRefreshFailed = false;

            if (result.clearedIds.length > 0) {
                const clearedIds = new Set(result.clearedIds);
                setImages((previous) => previous.filter((image) => !clearedIds.has(image.id)));
                removeImagesFromQueryCaches(queryClient, clearedIds);
                void refreshMaintenanceCounts();
                try {
                    await Promise.all([
                        queryClient.invalidateQueries({ queryKey: ['images'] }),
                        invalidateInvokeReferenceQueries(queryClient),
                    ]);
                } catch (error) {
                    dependentRefreshFailed = true;
                    console.error('[Removed] Files were deleted, but dependent views failed to refresh', error);
                }
            }

            if (unresolvedCount === 0 && result.thumbnailWarningIds.length === 0 && result.notFoundIds.length === 0) {
                const recoveredCount = result.alreadyMissingIds.length;
                const message =
                    recoveredCount > 0
                        ? `Removed ${result.clearedIds.length} ${result.clearedIds.length === 1 ? 'entry' : 'entries'} from Ambit; ${recoveredCount} source ${recoveredCount === 1 ? 'file was' : 'files were'} already missing.`
                        : `Moved ${result.trashedIds.length} file${result.trashedIds.length === 1 ? '' : 's'} to OS trash and removed ${result.clearedIds.length === 1 ? 'it' : 'them'} from Ambit`;
                addToast(message, 'success');
            } else if (result.clearedIds.length > 0 || result.cleanupPendingIds.length > 0 || result.notFoundIds.length > 0) {
                const details = [
                    unresolvedCount > 0 ? `${unresolvedCount} still need attention` : null,
                    result.thumbnailWarningIds.length > 0 ? `${result.thumbnailWarningIds.length} had thumbnail cleanup warnings` : null,
                    result.notFoundIds.length > 0
                        ? `${result.notFoundIds.length} selected ${result.notFoundIds.length === 1 ? 'entry was' : 'entries were'} already unavailable`
                        : null,
                ].filter((detail): detail is string => detail !== null);
                addToast(
                    `Removed ${result.clearedIds.length} ${result.clearedIds.length === 1 ? 'entry' : 'entries'} from Ambit; ${details.join(' and ')}.`,
                    'warning'
                );
            } else {
                addToast('Failed to move selected files to OS trash. The Removed entries were kept.', 'error');
            }
            if (dependentRefreshFailed) {
                addToast('Files were deleted, but some views may need a refresh.', 'warning');
            }

            return result;
        } catch (error) {
            console.error('[Removed] Failed to delete selected files', error);
            addToast('Could not finish deleting the selected files. The Removed entries were kept.', 'error');
            throw error;
        }
    };

    const handleEmptyTrash = async () => {
        addToast('Removed items are now handled through the Removed tab actions.', 'info');
        void refreshMaintenanceCounts();
    };

    const handleUpdateNotes = async (id: string, notes: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = getImage(id);
        if (!img) return;
        if ((img.notes ?? '') === notes) return;

        updateImage(id, (current) => ({ ...current, notes }));
        // Recorded after the optimistic update, so a throw there leaves no unsettled write behind.
        const write = beginImageFieldWrite('notes', [{ id, previous: img.notes, next: notes }]);
        try {
            await updateImageNotesCol(id, notes);
            write.settle();
            addToast('Saved', 'success');
        } catch (error) {
            console.error('[Notes] Failed to persist notes', error);
            // Revert only the notes, so other changes to the image meanwhile stay (#492).
            const revert = write.settle([id]).get(id);
            if (revert) updateImage(id, (current) => ({ ...current, ...revert }));
            addToast('Failed to save notes', 'error');
        }
    };

    /** Returns whether every image was saved. The views that depend on the mark refresh in the background. */
    const handleSetIntermediate = async (ids: string[], isIntermediate: boolean): Promise<boolean> => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return false;
        let written = 0;
        try {
            for (const id of ids) {
                await toggleImageIntermediate(id, isIntermediate);
                written += 1;
            }
        } catch (error) {
            console.error('[Intermediate] Failed to update the intermediate mark', error);
            addToast('Failed to update the intermediate mark', 'error');
        }
        if (written > 0) {
            // The mark hides an image from the gallery, its counts and smart collections, and no watcher sees
            // a change that is only in the database (#703).
            void refreshMaintenanceCounts();
            // The collections refresh skips archived and prompt-search smart collections, so count the open one here.
            const activeCollectionId = useSearchStore.getState().filters.collectionId;
            void Promise.all([
                queryClient.invalidateQueries({ queryKey: ['images'] }),
                queryClient.invalidateQueries({ queryKey: ['libraryStats'] }),
                queryClient.invalidateQueries({ queryKey: ['parameterRanges'] }),
                refreshHiddenAvailability(),
                refreshCollections(true),
                activeCollectionId &&
                    refreshSmartCounts({
                        collectionIds: [activeCollectionId],
                        includeArchived: true,
                        includePromptSearch: true,
                        markPending: true,
                    }),
            ]).catch((error) => console.error('[Intermediate] Failed to refresh dependent views', error));
        }
        return written === ids.length;
    };

    const handleRevertMetadata = async (id: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        try {
            await runMetadataWrite(id, () => revertImageMetadata(id), true);
        } catch (error) {
            console.error('[Metadata] Failed to revert to the original', error);
            addToast('Failed to revert to the original', 'error');
            // An earlier revert may have landed and left the reading back to this one.
            await showRevertedImage(id);
            return;
        }
        if (!(await showRevertedImage(id))) return;

        // Revert can change tools and models, so we rebuild both incrementally
        Promise.all([rebuildFacetCacheIncremental('tools'), rebuildFacetCacheIncremental('checkpoints')])
            .then(() => incrementFacetCacheVersion())
            .catch((error) => console.error('Failed to refresh facet cache', error));

        addToast('Reverted to original', 'success');
    };

    return {
        handleUpdatePrompt,
        handleUpdateNegativePrompt,
        handleUpdateModel,
        handleUpdateTool,
        handleUpdateVideoGenerationMode,
        handleUpdateNotes,
        handleSetIntermediate,
        handleRevertMetadata,
        handleGroupImages,
        handleResolveDuplicate,
        handleRestoreImages,
        handleRemoveFromLibrary,
        handleDeleteFile,
        handleEmptyTrash,
    };
};
