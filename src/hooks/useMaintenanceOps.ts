import * as React from 'react';
import { useState, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AIImage, AppSettings, RecoveryStyle } from '../types';
import { useToast } from './useToast';
import { imageToAnalysisBase64 } from '../services/imageService';
import { useLibraryStore } from '../stores/libraryStore';
import { useSettingsStore } from '../stores/settingsStore';
import { getImagesByIds, refreshFacetCacheForResourcesStrict, removeImagesFromLibrary } from '../services/db/imageRepo';
import { saveMetadataEdit } from '../services/metadataEdits';
import { removeImagesFromQueryCaches } from '../utils/imageQueryCache';
import { findLoadedImage } from '../utils/loadedImages';
import { getEffectiveAiModel, getEffectiveAiThinkingMode, getEffectiveSystemPrompts } from '../utils/settingsUtils';
import { invalidateInvokeReferenceQueries } from '../services/db/invokeReferenceRepo';
import { refuseWriteDuringOwnerSwitch } from '../services/invoke/ownerSwitchGuard';

const RECOVERY_FAILED_MESSAGE = 'AI Prompt Recovery failed. Please try again.';

interface UseMaintenanceOpsProps {
    setImages: React.Dispatch<React.SetStateAction<AIImage[]>>;
    refreshCollections: () => Promise<void>;
    settings: AppSettings;
}

export const useMaintenanceOps = ({ setImages, refreshCollections, settings }: UseMaintenanceOpsProps) => {
    const { addToast } = useToast();
    const queryClient = useQueryClient();
    const [isRecoveringMetadata, setIsRecoveringMetadata] = useState(false);
    const incrementFacetCacheVersion = useLibraryStore((state) => state.incrementFacetCacheVersion);
    const effectiveAiModel = getEffectiveAiModel(settings);
    const effectiveAiThinkingMode = getEffectiveAiThinkingMode(settings);
    const effectiveSystemPrompts = getEffectiveSystemPrompts(settings);

    const deleteImages = useCallback(
        async (ids: string[]): Promise<boolean> => {
            if (refuseWriteDuringOwnerSwitch(addToast)) return false;
            const logPrefix = '[MaintenanceOps] removeFromLibrary';
            let rebuildSucceeded = false;

            try {
                console.info(`${logPrefix}: tombstoning images`, { count: ids.length });
                const result = await removeImagesFromLibrary(ids);
                const affectedIds = new Set(result.affectedIds);
                setImages((prev) => prev.filter((img) => !affectedIds.has(img.id)));
                removeImagesFromQueryCaches(queryClient, affectedIds);
                addToast(`Removed ${affectedIds.size} item${affectedIds.size === 1 ? '' : 's'} from the library`, 'success');

                try {
                    console.info(`${logPrefix}: refreshing collections`);
                    await refreshCollections();
                } catch (collectionRefreshError) {
                    console.error(`${logPrefix}: collection refresh failed`, collectionRefreshError);
                    addToast('Removed from library, but collections may need a refresh.', 'warning');
                }

                try {
                    await Promise.all([
                        queryClient.invalidateQueries({ queryKey: ['images'] }),
                        invalidateInvokeReferenceQueries(queryClient),
                    ]);
                } catch (queryRefreshError) {
                    console.error(`${logPrefix}: dependent view refresh failed`, queryRefreshError);
                    addToast('Removed from library, but some views may need a refresh.', 'warning');
                }

                try {
                    console.info(`${logPrefix}: refreshing affected facet resources`);
                    await refreshFacetCacheForResourcesStrict(result.touchedResources);
                    rebuildSucceeded = true;
                } catch (facetError) {
                    console.error(`${logPrefix}: facet refresh failed`, facetError);
                }

                if (rebuildSucceeded) {
                    incrementFacetCacheVersion();
                } else {
                    addToast('Library update succeeded, but filters may take a moment to refresh.', 'info');
                }
                return true;
            } catch (e) {
                console.error(`${logPrefix}: mutation failed`, e);
                addToast('Failed to update library state', 'error');
                return false;
            }
        },
        [setImages, addToast, refreshCollections, incrementFacetCacheVersion, queryClient]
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
