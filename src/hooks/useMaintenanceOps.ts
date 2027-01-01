import { useState, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AppSettings, RecoveryStyle } from '../types';
import { useToast } from './useToast';
import { imageToAnalysisBase64 } from '../services/imageService';
import { useLibraryStore } from '../stores/libraryStore';
import { useSettingsStore } from '../stores/settingsStore';
import { getImagesByIds, refreshFacetCacheForResourcesStrict, removeImagesFromLibrary } from '../services/db/imageRepo';
import { saveMetadataEdit } from '../services/metadataEdits';
import { findLoadedImage, removeLoadedImages } from '../utils/loadedImages';
import type { TouchedFacetResources } from '../utils/touchedFacetTypes';
import { getEffectiveAiModel, getEffectiveAiThinkingMode, getEffectiveSystemPrompts } from '../utils/settingsUtils';
import { invalidateInvokeReferenceQueries } from '../services/db/invokeReferenceRepo';
import { refuseWriteDuringOwnerSwitch } from '../services/invoke/ownerSwitchGuard';

const RECOVERY_FAILED_MESSAGE = 'AI Prompt Recovery failed. Please try again.';
const REMOVE_LOG_PREFIX = '[MaintenanceOps] removeFromLibrary';

interface UseMaintenanceOpsProps {
    refreshCollections: () => Promise<void>;
    settings: AppSettings;
}

export const useMaintenanceOps = ({ refreshCollections, settings }: UseMaintenanceOpsProps) => {
    const { addToast } = useToast();
    const queryClient = useQueryClient();
    const [isRecoveringMetadata, setIsRecoveringMetadata] = useState(false);
    const incrementFacetCacheVersion = useLibraryStore((state) => state.incrementFacetCacheVersion);
    const incrementLibraryContentVersion = useLibraryStore((state) => state.incrementLibraryContentVersion);
    const effectiveAiModel = getEffectiveAiModel(settings);
    const effectiveAiThinkingMode = getEffectiveAiThinkingMode(settings);
    const effectiveSystemPrompts = getEffectiveSystemPrompts(settings);

    /** Reads again what a removal changes besides the images themselves. Reports its own failures. */
    const refreshAfterRemoval = useCallback(
        async (touchedResources: TouchedFacetResources): Promise<void> => {
            try {
                console.info(`${REMOVE_LOG_PREFIX}: refreshing collections`);
                await refreshCollections();
            } catch (collectionRefreshError) {
                console.error(`${REMOVE_LOG_PREFIX}: collection refresh failed`, collectionRefreshError);
                addToast('Removed from library, but collections may need a refresh.', 'warning');
            }

            try {
                await Promise.all([queryClient.invalidateQueries({ queryKey: ['images'] }), invalidateInvokeReferenceQueries(queryClient)]);
            } catch (queryRefreshError) {
                console.error(`${REMOVE_LOG_PREFIX}: dependent view refresh failed`, queryRefreshError);
                addToast('Removed from library, but some views may need a refresh.', 'warning');
            }

            try {
                console.info(`${REMOVE_LOG_PREFIX}: refreshing affected facet resources`);
                await refreshFacetCacheForResourcesStrict(touchedResources);
                incrementFacetCacheVersion();
            } catch (facetError) {
                console.error(`${REMOVE_LOG_PREFIX}: facet refresh failed`, facetError);
                addToast('Library update succeeded, but filters may take a moment to refresh.', 'info');
            }
        },
        [addToast, refreshCollections, incrementFacetCacheVersion, queryClient]
    );

    /** Resolves once the images are out of the library and the open views; the rest refreshes after that (#526). */
    const deleteImages = useCallback(
        async (ids: string[]): Promise<boolean> => {
            if (refuseWriteDuringOwnerSwitch(addToast)) return false;

            try {
                console.info(`${REMOVE_LOG_PREFIX}: tombstoning images`, { count: ids.length });
                const result = await removeImagesFromLibrary(ids);
                const affectedIds = new Set(result.affectedIds);
                removeLoadedImages(affectedIds);
                incrementLibraryContentVersion();
                addToast(`Removed ${affectedIds.size} item${affectedIds.size === 1 ? '' : 's'} from the library`, 'success');
                void refreshAfterRemoval(result.touchedResources);
                return true;
            } catch (e) {
                console.error(`${REMOVE_LOG_PREFIX}: mutation failed`, e);
                addToast('Failed to update library state', 'error');
                return false;
            }
        },
        [addToast, refreshAfterRemoval, incrementLibraryContentVersion]
    );

    const recoverMetadata = useCallback(
        async (targetId: string, style: RecoveryStyle): Promise<boolean> => {
            if (refuseWriteDuringOwnerSwitch(addToast)) return false;
            setIsRecoveringMetadata(true);
            try {
                const img = findLoadedImage(targetId) ?? (await getImagesByIds([targetId]))[0];
                if (!img) {
                    addToast('Prompt Recovery could not find this image in the library.', 'error');
                    return false;
                }

                const base64 = await imageToAnalysisBase64(img.id);
                const apiKey = useSettingsStore.getState().geminiApiKey;
                if (!apiKey) throw new Error('No API Key');

                const { recoverImageMetadata } = await import('../services/geminiService');
                const recoveredMeta = await recoverImageMetadata(
                    base64,
                    style,
                    apiKey,
                    effectiveAiModel,
                    effectiveSystemPrompts,
                    effectiveAiThinkingMode
                );
                // An owner switch may have started during the wait; keep this check free of awaits before the save (#715).
                if (refuseWriteDuringOwnerSwitch(addToast)) return false;
                // The image may have been edited or reverted during the wait, so start from what is shown now (#677).
                return await saveMetadataEdit(findLoadedImage(img.id) ?? img, 'positivePrompt', addToast, {
                    updates: { positivePrompt: recoveredMeta.positivePrompt ?? '' },
                    sourceFields: ['positivePrompt'],
                    keepsOriginal: false,
                    savedMessage: 'Metadata recovered successfully!',
                    failedMessage: RECOVERY_FAILED_MESSAGE,
                });
            } catch (e) {
                console.error(e);
                addToast(RECOVERY_FAILED_MESSAGE, 'error');
                return false;
            } finally {
                setIsRecoveringMetadata(false);
            }
        },
        [effectiveAiModel, effectiveAiThinkingMode, effectiveSystemPrompts, addToast]
    );

    return {
        isRecoveringMetadata,
        deleteImages,
        recoverMetadata,
    };
};
