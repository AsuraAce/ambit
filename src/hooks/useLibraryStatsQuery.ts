import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AssetScope, FilterState, AppSettings, Collection, FacetType } from '../types';
import {
    getFacets,
    getKeywordStats,
    getLibraryStatsSummary,
    Facets,
    LibraryStats,
    LibraryStatsSummary,
    getValidFacetNames,
    ValidFacetNames,
    type ScopedFacetCountInput,
} from '../services/db/searchRepo';
import { buildSqlWhereClause } from '../utils/sqlHelpers';
import { useLibraryStore } from '../stores/libraryStore';
import { isBrowserMockMode } from '../services/runtime';
import {
    getBrowserMockFacets,
    getBrowserMockKeywordStats,
    getBrowserMockStatsSummary,
    getBrowserMockValidFacetNames,
} from '../services/browserMockData';
import { useDebouncedSideQueryFilters } from './useDebouncedSideQueryFilters';
import { getEffectiveMaskedKeywords } from '../utils/maskingUtils';
import { useInvokeOwnerScopeStore } from '../stores/invokeOwnerScopeStore';
import { getInvokeOwnerQueryScopeKey } from '../utils/invokeOwnerQueryScope';
import { hasMatchingPrivacyScope } from '../utils/privacyQueryScope';
import { loadAndKeepOutdated } from '../utils/imageQueryCache';

// Privacy enabled, masking mode and masked keywords start at these indexes of each stats key.
const FACETS_KEY_PRIVACY_AT = 5;
const STATS_SUMMARY_KEY_PRIVACY_AT = 4;
const VALID_NAMES_KEY_PRIVACY_AT = 4;

interface UseLibraryStatsQueryProps {
    filters: FilterState;
    settings: AppSettings;
    privacyEnabled: boolean;
    allCollections: Collection[];
    settingsLoaded?: boolean;
    assetScope?: AssetScope;
    validFacetsEnabled?: boolean;
    keywordStatsEnabled?: boolean;
}

const INITIAL_STATS_SUMMARY: LibraryStatsSummary = {
    totalImages: 0,
    totalGenerations: 0,
    avgSteps: 0,
    estSizeMB: '0',
    modelStats: [],
};

const INITIAL_KEYWORD_STATS: LibraryStats['keywordStats'] = [];

const INITIAL_FACETS: Facets = {
    checkpoints: [],
    loras: [],
    embeddings: [],
    hypernetworks: [],
    controlNets: [],
    ipAdapters: [],
    tools: [],
};

const getSelfExcludedFacetTypes = (filters: FilterState): FacetType[] => {
    const facetTypes: FacetType[] = [];

    if (filters.loras.length > 0 && filters.matchModes?.loras !== 'all') facetTypes.push('loras');
    if (filters.embeddings.length > 0 && filters.matchModes?.embeddings !== 'all') facetTypes.push('embeddings');
    if (filters.hypernetworks.length > 0 && filters.matchModes?.hypernetworks !== 'all') facetTypes.push('hypernetworks');
    if (filters.tools.length > 0 && filters.matchModes?.tools !== 'all') facetTypes.push('tools');
    if (filters.models.length > 0) facetTypes.push('checkpoints');
    if (filters.controlNets.length > 0 && filters.matchModes?.controlNets !== 'all') facetTypes.push('controlNets');
    if (filters.ipAdapters.length > 0 && filters.matchModes?.ipAdapters !== 'all') facetTypes.push('ipAdapters');

    return facetTypes;
};

const getExcludeKeyForFacetType = (facetType: FacetType): string => {
    if (facetType === 'checkpoints') return 'models';
    return facetType;
};

const hasRangeFilter = (value: number | null | undefined): boolean => value !== undefined && value !== null;

export const shouldFetchValidFacets = (filters: FilterState, privacyEnabled: boolean, maskingMode: AppSettings['maskingMode']): boolean => {
    return (
        filters.models.length > 0 ||
        filters.loras.length > 0 ||
        filters.embeddings.length > 0 ||
        filters.hypernetworks.length > 0 ||
        filters.tools.length > 0 ||
        filters.samplers.length > 0 ||
        filters.generationTypes.length > 0 ||
        filters.controlNets.length > 0 ||
        filters.ipAdapters.length > 0 ||
        !!filters.collectionId ||
        filters.searchQuery.trim().length > 0 ||
        filters.dateRange !== 'all' ||
        !!filters.dateFrom ||
        !!filters.dateTo ||
        filters.favoritesOnly ||
        !!filters.pinnedOnly ||
        hasRangeFilter(filters.minSteps) ||
        hasRangeFilter(filters.maxSteps) ||
        hasRangeFilter(filters.minCfg) ||
        hasRangeFilter(filters.maxCfg) ||
        (privacyEnabled && maskingMode === 'hide')
    );
};

export const useLibraryStatsQuery = ({
    filters,
    settings,
    privacyEnabled,
    allCollections,
    settingsLoaded = true,
    assetScope = 'used',
    validFacetsEnabled = true,
    keywordStatsEnabled = false,
}: UseLibraryStatsQueryProps) => {
    const queryClient = useQueryClient();
    const useBrowserMocks = isBrowserMockMode();
    const sideQueryFilters = useDebouncedSideQueryFilters(filters);
    const effectiveMaskedKeywords = getEffectiveMaskedKeywords(settings);
    const invokeOwnerScopeKey = useInvokeOwnerScopeStore((state) =>
        getInvokeOwnerQueryScopeKey(settings.invokeAiPath, state.ownerScopeState)
    );
    // Filter and search changes keep the last result, so the panel does not flicker. A privacy or owner-scope
    // change reads as loading instead: the old names and counts may come from images the new rules hide.
    const retainWithinPrivacyScope =
        (currentKey: readonly unknown[], privacyAt: number) =>
        <T>(previousData: T | undefined, previousQuery: { queryKey: readonly unknown[] } | undefined): T | undefined =>
            hasMatchingPrivacyScope(previousQuery?.queryKey, currentKey, privacyAt) ? previousData : undefined;

    // Stable reference: track the active collection scope that affects generated SQL.
    const activeCollectionId = sideQueryFilters.collectionId;
    const activeCollection = useMemo(() => allCollections.find((c) => c.id === activeCollectionId), [allCollections, activeCollectionId]);

    const activeCollectionFilters = activeCollection?.filters;
    const activeCollectionManualExclusions = activeCollection?.manualExclusions;
    const smartFilterHash = useMemo(
        () =>
            activeCollectionFilters
                ? JSON.stringify({
                      filters: activeCollectionFilters,
                      manualExclusions: activeCollectionManualExclusions ?? [],
                  })
                : null,
        [activeCollectionFilters, activeCollectionManualExclusions]
    );

    const ALL_FACET_TYPES: FacetType[] = ['checkpoints', 'loras', 'embeddings', 'hypernetworks', 'controlNets', 'ipAdapters', 'tools'];

    const fetchValidFacets = useMemo(
        () => validFacetsEnabled && shouldFetchValidFacets(sideQueryFilters, privacyEnabled, settings.maskingMode),
        [sideQueryFilters, privacyEnabled, settings.maskingMode, validFacetsEnabled]
    );

    // Subscribe to facet cache version - when cache is rebuilt, this changes and triggers refetch.
    const facetCacheVersion = useLibraryStore((s) => s.facetCacheVersion);
    // The summary's long scans wait for an owner-cache repair, which they would starve of
    // database connections; the charts keep their last values or show loading meanwhile.
    const isOwnerCacheRepairing = useLibraryStore((s) => s.isOwnerCacheRepairing);
    // The filter lists wait only until the repair has refreshed them.
    const areFacetsHeldForRepair = useLibraryStore((s) => s.areFacetsHeldForRepair);
    const keywordStatsSemanticKey = useMemo(
        () =>
            JSON.stringify({
                dataRevision: facetCacheVersion,
                filters: sideQueryFilters,
                smartCollectionRules: smartFilterHash,
                privacy: {
                    enabled: privacyEnabled,
                    maskingMode: settings.maskingMode,
                    maskedKeywords: effectiveMaskedKeywords,
                },
                invokeOwnerScopeKey,
            }),
        [
            effectiveMaskedKeywords,
            facetCacheVersion,
            invokeOwnerScopeKey,
            privacyEnabled,
            settings.maskingMode,
            sideQueryFilters,
            smartFilterHash,
        ]
    );

    const queryInput = useMemo(() => {
        if (useBrowserMocks || !settingsLoaded) return null;

        return buildSqlWhereClause(sideQueryFilters, privacyEnabled, settings.maskingMode, effectiveMaskedKeywords, allCollections);
    }, [allCollections, privacyEnabled, effectiveMaskedKeywords, settings.maskingMode, settingsLoaded, sideQueryFilters, useBrowserMocks]);

    const selfExcludedFacetTypes = useMemo(() => getSelfExcludedFacetTypes(sideQueryFilters), [sideQueryFilters]);

    const scopedCountOverrides = useMemo<Partial<Record<FacetType, ScopedFacetCountInput>> | undefined>(() => {
        if (useBrowserMocks || !settingsLoaded || selfExcludedFacetTypes.length === 0) return undefined;

        const overrides: Partial<Record<FacetType, ScopedFacetCountInput>> = {};

        for (const facetType of selfExcludedFacetTypes) {
            const partial = buildSqlWhereClause(
                sideQueryFilters,
                privacyEnabled,
                settings.maskingMode,
                effectiveMaskedKeywords,
                allCollections,
                false,
                [getExcludeKeyForFacetType(facetType)]
            );

            overrides[facetType] = {
                whereClause: partial.where,
                params: partial.params,
                collectionId: partial.collectionId,
                loraName: partial.loraName,
            };
        }

        return Object.keys(overrides).length > 0 ? overrides : undefined;
    }, [
        allCollections,
        privacyEnabled,
        selfExcludedFacetTypes,
        effectiveMaskedKeywords,
        settings.maskingMode,
        settingsLoaded,
        sideQueryFilters,
        useBrowserMocks,
    ]);

    const facetsQueryKey = [
        'libraryStats',
        'facets',
        facetCacheVersion,
        assetScope,
        sideQueryFilters,
        privacyEnabled,
        settings.maskingMode,
        effectiveMaskedKeywords,
        smartFilterHash,
        invokeOwnerScopeKey,
    ] as const;
    const facetsQuery = useQuery({
        queryKey: facetsQueryKey,
        queryFn: async () => {
            if (useBrowserMocks) {
                return getBrowserMockFacets(sideQueryFilters);
            }

            return getFacets(queryInput!.where, queryInput!.params, ALL_FACET_TYPES, {
                assetScope,
                collectionId: queryInput!.collectionId,
                loraName: queryInput!.loraName,
                scopedCountOverrides,
                // Leaves the repair and the gallery room to read.
                countOneSearchAtATime: useLibraryStore.getState().isOwnerCacheRepairing,
            });
        },
        // A change saved during the first load reloads the query once afterwards (#769).
        persister: (load, context, query) => loadAndKeepOutdated(context.client, query, async () => load(context)),
        placeholderData: retainWithinPrivacyScope(facetsQueryKey, FACETS_KEY_PRIVACY_AT),
        staleTime: 1000 * 60 * 5,
        enabled: settingsLoaded && !areFacetsHeldForRepair,
    });
    // A held facet scan with nothing to show yet reads as loading, never as empty lists.
    const isFacetsHeld = areFacetsHeldForRepair && facetsQuery.data === undefined;

    const statsSummaryQueryKey = [
        'libraryStats',
        'summary',
        facetCacheVersion,
        sideQueryFilters,
        privacyEnabled,
        settings.maskingMode,
        effectiveMaskedKeywords,
        smartFilterHash,
        invokeOwnerScopeKey,
    ] as const;
    const statsSummaryQuery = useQuery({
        queryKey: statsSummaryQueryKey,
        queryFn: async () => {
            if (useBrowserMocks) {
                return getBrowserMockStatsSummary(sideQueryFilters);
            }

            const { where, params, collectionId, loraName } = queryInput!;
            return getLibraryStatsSummary(where, params, collectionId, loraName);
        },
        persister: (load, context, query) => loadAndKeepOutdated(context.client, query, async () => load(context)),
        placeholderData: retainWithinPrivacyScope(statsSummaryQueryKey, STATS_SUMMARY_KEY_PRIVACY_AT),
        staleTime: 1000 * 60 * 5,
        enabled: settingsLoaded && !isOwnerCacheRepairing,
    });
    const isStatsSummaryLoading = statsSummaryQuery.isLoading || (isOwnerCacheRepairing && statsSummaryQuery.isPending);
    const [activeSummaryVersion, setActiveSummaryVersion] = useState(0);
    const [activeSummarySemanticKey, setActiveSummarySemanticKey] = useState<string | null>(null);

    // Each time the summary query settles (or any of its inputs change while settled), record its semantic key
    // and bump the summary version. This adjusts state during render, so the keyword query enables in the same commit.
    const summarySettleInputs = `${statsSummaryQuery.dataUpdatedAt}|${statsSummaryQuery.isFetching}|${statsSummaryQuery.isPlaceholderData}|${statsSummaryQuery.status}|${keywordStatsSemanticKey}`;
    const [handledSummarySettleInputs, setHandledSummarySettleInputs] = useState<string | null>(null);
    if (handledSummarySettleInputs !== summarySettleInputs) {
        setHandledSummarySettleInputs(summarySettleInputs);
        if (statsSummaryQuery.status === 'success' && !statsSummaryQuery.isFetching && !statsSummaryQuery.isPlaceholderData) {
            setActiveSummarySemanticKey(keywordStatsSemanticKey);
            setActiveSummaryVersion((version) => version + 1);
        }
    }
    const keywordStatsQueryKey = useMemo(
        () => ['libraryKeywordStats', keywordStatsSemanticKey, activeSummaryVersion] as const,
        [activeSummaryVersion, keywordStatsSemanticKey]
    );

    useEffect(() => {
        if (!keywordStatsEnabled) {
            void queryClient.cancelQueries({ queryKey: ['libraryKeywordStats'] });
            return;
        }

        return () => {
            void queryClient.cancelQueries({ queryKey: keywordStatsQueryKey, exact: true });
        };
    }, [keywordStatsEnabled, keywordStatsQueryKey, queryClient]);

    const validNamesQueryKey = [
        'libraryStats',
        'validNames',
        facetCacheVersion,
        sideQueryFilters,
        privacyEnabled,
        settings.maskingMode,
        effectiveMaskedKeywords,
        smartFilterHash,
        validFacetsEnabled,
        invokeOwnerScopeKey,
    ] as const;
    const validNamesQuery = useQuery({
        queryKey: validNamesQueryKey,
        queryFn: async () => {
            if (useBrowserMocks) {
                return fetchValidFacets ? getBrowserMockValidFacetNames(sideQueryFilters) : null;
            }

            if (!fetchValidFacets) {
                return null as ValidFacetNames | null;
            }

            const { where, params, collectionId, loraName } = queryInput!;

            const baseValidNames = await getValidFacetNames(where, params, collectionId, loraName);

            let finalValidNames = baseValidNames ? { ...baseValidNames } : null;

            if (finalValidNames && selfExcludedFacetTypes.length > 0 && fetchValidFacets) {
                const extraQueries = selfExcludedFacetTypes.map(async (cat) => {
                    const partial = buildSqlWhereClause(
                        sideQueryFilters,
                        privacyEnabled,
                        settings.maskingMode,
                        effectiveMaskedKeywords,
                        allCollections,
                        false,
                        [getExcludeKeyForFacetType(cat)]
                    );

                    const result = await getValidFacetNames(partial.where, partial.params, partial.collectionId, partial.loraName);
                    return { cat, validNames: result?.[cat] ?? null };
                });

                const extraResults = await Promise.all(extraQueries);

                if (extraResults.some(({ validNames }) => validNames === null)) {
                    finalValidNames = null;
                } else {
                    extraResults.forEach(({ cat, validNames }) => {
                        finalValidNames![cat] = validNames!;
                    });
                }
            }

            return finalValidNames;
        },
        persister: (load, context, query) => loadAndKeepOutdated(context.client, query, async () => load(context)),
        placeholderData: retainWithinPrivacyScope(validNamesQueryKey, VALID_NAMES_KEY_PRIVACY_AT),
        staleTime: 1000 * 60 * 5,
        enabled: settingsLoaded,
    });

    const keywordQuery = useQuery({
        // Keep keywords on a separate root key so broad library-stats invalidations
        // refresh the cheap summary first before restarting the prompt scan.
        queryKey: keywordStatsQueryKey,
        queryFn: async ({ signal }) => {
            if (useBrowserMocks) {
                return {
                    summaryVersion: activeSummaryVersion,
                    semanticKey: keywordStatsSemanticKey,
                    keywordStats: getBrowserMockKeywordStats(sideQueryFilters),
                };
            }

            const { where, params, collectionId, loraName } = queryInput!;
            return {
                summaryVersion: activeSummaryVersion,
                semanticKey: keywordStatsSemanticKey,
                keywordStats: await getKeywordStats(where, params, collectionId, loraName, signal),
            };
        },
        // No placeholder: keyword stats show only a result whose semantic key, privacy scope included, is current.
        staleTime: 1000 * 60 * 5,
        enabled:
            keywordStatsEnabled &&
            settingsLoaded &&
            activeSummaryVersion > 0 &&
            activeSummarySemanticKey === keywordStatsSemanticKey &&
            statsSummaryQuery.status === 'success' &&
            !statsSummaryQuery.isFetching &&
            !statsSummaryQuery.isPlaceholderData,
    });

    const keywordStatsAreCurrent = useMemo(
        () =>
            Boolean(keywordQuery.data) &&
            keywordQuery.data?.summaryVersion === activeSummaryVersion &&
            keywordQuery.data?.semanticKey === keywordStatsSemanticKey,
        [activeSummaryVersion, keywordQuery.data, keywordStatsSemanticKey]
    );

    const currentKeywordStats = keywordStatsAreCurrent ? (keywordQuery.data?.keywordStats ?? INITIAL_KEYWORD_STATS) : INITIAL_KEYWORD_STATS;

    const isKeywordStatsLoading =
        keywordStatsEnabled &&
        statsSummaryQuery.status === 'success' &&
        !statsSummaryQuery.isFetching &&
        !statsSummaryQuery.isPlaceholderData &&
        !keywordStatsAreCurrent;

    const combinedStats = useMemo<LibraryStats>(
        () => ({
            ...(statsSummaryQuery.data ?? INITIAL_STATS_SUMMARY),
            keywordStats: currentKeywordStats,
        }),
        [currentKeywordStats, statsSummaryQuery.data]
    );

    return {
        data: {
            facets: facetsQuery.data ?? INITIAL_FACETS,
            stats: combinedStats,
            validNames: validNamesQuery.data ?? null,
        },
        isLoading: facetsQuery.isLoading || isFacetsHeld || isStatsSummaryLoading || validNamesQuery.isLoading || keywordQuery.isLoading,
        isFetching: facetsQuery.isFetching || statsSummaryQuery.isFetching || validNamesQuery.isFetching || keywordQuery.isFetching,
        isFacetsLoading: facetsQuery.isLoading || isFacetsHeld,
        isFacetsFetching: facetsQuery.isFetching || isFacetsHeld,
        isStatsSummaryLoading,
        isKeywordStatsLoading,
    };
};
