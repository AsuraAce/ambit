import { useQuery } from '@tanstack/react-query';
import { commands, ParameterRanges } from '../bindings';
import { FilterState } from '../types';
import { useSettings } from '../contexts/SettingsContext';
import { useCollections } from '../contexts/CollectionContext';
import { useLibraryStore } from '../stores/libraryStore';
import { buildSqlWhereClause } from '../utils/sqlHelpers';
import { isBrowserMockMode } from '../services/runtime';
import { getBrowserMockImages } from '../services/browserMockData';
import { useDebouncedSideQueryFilters } from './useDebouncedSideQueryFilters';
import { useSettingsStore } from '../stores/settingsStore';
import { isKnownInvokeImageAsset } from '../utils/invokeImageSource';
import { getEffectiveMaskedKeywords } from '../utils/maskingUtils';
import { isInvokeOwnerScopeAdmitted, useInvokeOwnerScopeStore } from '../stores/invokeOwnerScopeStore';
import { getInvokeOwnerQueryScopeKey } from '../utils/invokeOwnerQueryScope';
import { hasMatchingPrivacyScope } from '../utils/privacyQueryScope';

// Privacy enabled, masking mode and masked keywords start at index 11 of the parameter-ranges key.
const PARAMETER_RANGES_KEY_PRIVACY_AT = 11;

const EMPTY_PARAMETER_RANGES: ParameterRanges = {
    steps: null,
    cfg: null,
    denoisingStrength: null,
    samplers: [],
    generationTypes: [],
    controlNets: [],
    ipAdapters: [],
    guidanceSubtypes: {},
};

/**
 * Hook to fetch parameter ranges for dynamic filter UI.
 * Returns min/max for numeric parameters and distinct values for categorical ones.
 *
 * DISJUNCTIVE: Samplers and Generation Types exclude their OWN filter from the query
 *              to prevent self-filtering while still respecting global filters.
 * GLOBAL: Steps and CFG ranges remain global (ignoring filters) for UI stability.
 */
export function useParameterRangesQuery(filters: FilterState) {
    const { settings, privacyEnabled } = useSettings();
    const { collections: allCollections } = useCollections();
    const browserMockMode = isBrowserMockMode();
    const invokeQueriesAdmitted = useInvokeOwnerScopeStore((state) =>
        isInvokeOwnerScopeAdmitted(settings.invokeAiPath, state.ownerScopeState)
    );
    const invokeOwnerScopeKey = useInvokeOwnerScopeStore((state) =>
        getInvokeOwnerQueryScopeKey(settings.invokeAiPath, state.ownerScopeState)
    );
    const privacyMaskIndexStatus = useSettingsStore((state) => state.privacyMaskIndexStatus);
    const privacyBlocked = privacyEnabled && !browserMockMode && privacyMaskIndexStatus !== 'ready';
    const facetCacheVersion = useLibraryStore((state) => state.facetCacheVersion);
    const sideQueryFilters = useDebouncedSideQueryFilters(filters);
    const searchQueryKey = sideQueryFilters.searchQuery.trim();
    const effectiveMaskedKeywords = getEffectiveMaskedKeywords(settings);

    // Refetch when filters or context changes (exclude sampler/genType to reduce rerenders)
    const queryKey = [
        'parameterRanges',
        sideQueryFilters.collectionId,
        searchQueryKey,
        sideQueryFilters.dateRange,
        sideQueryFilters.dateFrom,
        sideQueryFilters.dateTo,
        sideQueryFilters.models,
        sideQueryFilters.tools,
        sideQueryFilters.loras,
        sideQueryFilters.showInvokeImageAssets,
        facetCacheVersion,
        // Intentionally EXCLUDE samplers and generationTypes from query key
        // so selecting them doesn't cause a refetch (Disjunctive)
        privacyEnabled,
        settings.maskingMode,
        effectiveMaskedKeywords,
        invokeOwnerScopeKey,
    ] as const;
    const query = useQuery<ParameterRanges>({
        queryKey,
        queryFn: async () => {
            if (browserMockMode) {
                const images = getBrowserMockImages().filter(
                    (image) => sideQueryFilters.showInvokeImageAssets || !isKnownInvokeImageAsset(image.invokeImageCategory)
                );
                const steps = images.map((image) => image.metadata.steps);
                const cfg = images.map((image) => image.metadata.cfg);
                return {
                    steps: { min: Math.min(...steps), max: Math.max(...steps) },
                    cfg: { min: Math.min(...cfg), max: Math.max(...cfg) },
                    denoisingStrength: null,
                    samplers: Array.from(new Set(images.map((image) => image.metadata.sampler))),
                    generationTypes: Array.from(new Set(images.map((image) => image.metadata.generationType ?? 'unknown'))),
                    controlNets: Array.from(new Set(images.flatMap((image) => image.metadata.controlNets ?? []))),
                    ipAdapters: Array.from(new Set(images.flatMap((image) => image.metadata.ipAdapters ?? []))),
                    guidanceSubtypes: {},
                };
            }

            // Build Where Clause EXCLUDING samplers and generationTypes (Disjunctive Faceting)
            // This ensures that selecting "Euler a" doesn't hide other samplers,
            // and selecting "txt2img" doesn't hide other generation types.
            const { where, params, collectionId, loraName } = buildSqlWhereClause(
                sideQueryFilters,
                privacyEnabled,
                settings.maskingMode,
                effectiveMaskedKeywords,
                allCollections,
                false,
                ['samplers', 'generationTypes', 'controlNets', 'ipAdapters'] // Exclude these from WHERE clause
            );

            const result = await commands.getParameterRanges(where, JSON.stringify(params), collectionId ?? null, loraName ?? null);

            if (result.status === 'error') {
                throw new Error(result.error);
            }
            return result.data;
        },
        enabled: invokeQueriesAdmitted && !privacyBlocked,
        staleTime: 5 * 60 * 1000, // 5 minutes
        gcTime: 30 * 60 * 1000, // 30 minutes cache
        // Filter changes keep the last names; a privacy or owner-scope change reads as loading, because the
        // old sampler, ControlNet and IP-Adapter names may come from images the new rules hide.
        placeholderData: (previousData, previousQuery) =>
            hasMatchingPrivacyScope(previousQuery?.queryKey, queryKey, PARAMETER_RANGES_KEY_PRIVACY_AT) ? previousData : undefined,
    });

    return privacyBlocked || !invokeQueriesAdmitted ? { ...query, data: EMPTY_PARAMETER_RANGES } : query;
}
