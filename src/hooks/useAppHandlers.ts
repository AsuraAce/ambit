import { useQueryClient } from '@tanstack/react-query';
import { AIImage, GeneratorTool, type VideoGenerationMode } from '../types';
import { useToast } from './useToast';
import {
    deleteRemovedImagesFromDisk,
    rebuildFacetCache,
    rebuildFacetCacheIncremental,
    refreshFacetCacheForResourcesStrict,
    removeImagesFromLibrary,
    restoreRemovedImages,
    toggleImageIntermediate,
    updateImageNotesCol,
} from '../services/db/imageRepo';
import { revertMetadata, saveMetadataEdit } from '../services/metadataEdits';
import { useCollectionStore } from '../stores/collectionStore';
import { useLibraryStore } from '../stores/libraryStore';
import { useSearchStore } from '../stores/searchStore';
import { removeImagesFromQueryCaches, updateImagesQueryCaches } from '../utils/imageQueryCache';
import { beginImageFieldWrite } from '../utils/imageFieldWrites';
import { findLoadedImage, updateLoadedImage } from '../utils/loadedImages';
import { invalidateInvokeReferenceQueries } from '../services/db/invokeReferenceRepo';
import type { DeleteRemovedImagesResult, ExactDuplicateResolution, ExactDuplicateResolutionResult } from '../bindings';
import { assertNoOwnerSwitchPending, refuseWriteDuringOwnerSwitch } from '../services/invoke/ownerSwitchGuard';

interface UseAppHandlersProps {
    setImages: (update: AIImage[] | ((prev: AIImage[]) => AIImage[])) => void;
    // WatcherContext's refresh catches and logs its own failures, so call sites fire and forget.
    refreshMaintenanceCounts: () => Promise<void>;
    refreshHiddenAvailability: () => Promise<void>;
}

export const useAppHandlers = ({ setImages, refreshMaintenanceCounts, refreshHiddenAvailability }: UseAppHandlersProps) => {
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

    const refreshFacet = (facet: 'checkpoints' | 'tools') => {
        rebuildFacetCacheIncremental(facet)
            .then(() => incrementFacetCacheVersion())
            .catch((error) => console.error('Failed to refresh facet cache', error));
    };

    const handleUpdatePrompt = async (id: string, prompt: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = findLoadedImage(id);
        if (!img) return;
        if ((img.metadata.positivePrompt ?? '') === prompt) return;

        await saveMetadataEdit(img, 'positivePrompt', addToast, {
            updates: { positivePrompt: prompt },
            sourceFields: ['positivePrompt'],
            failedMessage: 'Failed to save the prompt',
        });
    };

    const handleUpdateNegativePrompt = async (id: string, negativePrompt: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = findLoadedImage(id);
        if (!img) return;
        if ((img.metadata.negativePrompt ?? '') === negativePrompt) return;

        await saveMetadataEdit(img, 'negativePrompt', addToast, {
            updates: { negativePrompt },
            sourceFields: ['negativePrompt'],
            failedMessage: 'Failed to save the negative prompt',
        });
    };

    const handleUpdateModel = async (id: string, model: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = findLoadedImage(id);
        if (!img) return;
        const normalizedModel = model.trim();
        if (!normalizedModel || (img.metadata.overrideModel || img.metadata.model) === normalizedModel) return;

        const saved = await saveMetadataEdit(img, 'overrideModel', addToast, {
            updates: { overrideModel: normalizedModel },
            sourceFields: ['model', 'overrideModel'],
            failedMessage: 'Failed to save the model',
        });
        // Ensure filter panel is updated
        if (saved) refreshFacet('checkpoints');
    };

    const handleUpdateTool = async (id: string, tool: GeneratorTool) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = findLoadedImage(id);
        if (!img) return;
        if (img.metadata.tool === tool) return;

        const saved = await saveMetadataEdit(img, 'tool', addToast, {
            updates: { tool },
            sourceFields: ['tool'],
            failedMessage: 'Failed to save the generator',
        });
        // Ensure filter panel is updated
        if (saved) refreshFacet('tools');
    };

    const handleUpdateVideoGenerationMode = async (id: string, generationMode: string) => {
        if (refuseWriteDuringOwnerSwitch(addToast)) return;
        const img = findLoadedImage(id);
        if (!img) return;
        if ((img.metadata.generationMode ?? 'unknown') === generationMode) return;

        await saveMetadataEdit(img, 'generationMode', addToast, {
            updates: { generationMode: generationMode as VideoGenerationMode, generationType: generationMode },
            sourceFields: ['generationMode', 'generationType'],
            failedMessage: 'Failed to save the generation mode',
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
        const img = findLoadedImage(id);
        if (!img) return;
        if ((img.notes ?? '') === notes) return;

        updateLoadedImage(id, (current) => ({ ...current, notes }));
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
            if (revert) updateLoadedImage(id, (current) => ({ ...current, ...revert }));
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
        if (!(await revertMetadata(id, addToast))) return;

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
