import { useQuery } from '@tanstack/react-query';
import { useSearch } from '../../../contexts/SearchContext';
import { useHeldWhile } from '../../../hooks/useHeldWhile';
import { getBrowserMockFacets } from '../../../services/browserMockData';
import { getFacets } from '../../../services/db/searchRepo';
import { isBrowserMockMode } from '../../../services/runtime';
import { isOwnerSwitchPending, useInvokeOwnerScopeStore } from '../../../stores/invokeOwnerScopeStore';
import { useLibraryStore } from '../../../stores/libraryStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { createDefaultFilters } from '../../../utils/filterState';
import { getInvokeOwnerQueryScopeKey } from '../../../utils/invokeOwnerQueryScope';
import { getPrivacyScopeMaskedKeywords } from '../../../utils/maskingUtils';
import { buildSqlWhereClause } from '../../../utils/sqlHelpers';

const NO_MODEL_OPTIONS: string[] = [];

const normalizeModelOptions = (values: readonly string[]): string[] => {
    const unique = new Map<string, string>();

    for (const value of values) {
        const trimmed = value.trim();
        if (!trimmed || trimmed.toLocaleLowerCase() === 'unknown') continue;
        const key = trimmed.toLocaleLowerCase();
        if (!unique.has(key)) unique.set(key, trimmed);
    }

    return Array.from(unique.values()).sort((left, right) => left.localeCompare(right));
};

/**
 * Checkpoint names the model editor suggests: every name the library's visible images use, plus local model files.
 * In privacy hide mode a name used only by hidden images is not suggested (#649). The key holds the privacy scope and
 * the owner scope and the query keeps no placeholder, so a scope change never hands out the previous scope's names.
 * The one hold is an owner switch, where the list keeps the names of the owner the gallery still shows.
 */
export const useLibraryModelOptions = (): string[] => {
    const settings = useSettingsStore((state) => state.settings);
    const privacyEnabled = useSettingsStore((state) => state.privacyEnabled);
    // Withheld while the privacy mask index or owner scope is not ready for the current rules, as the filter panel is.
    const { privacyExposureBlocked } = useSearch();
    // During an owner switch the gallery still shows the previous owner's images, and the facets keep that owner's
    // names; the read already follows the target owner, so the list keeps the previous owner's names too.
    const ownerSwitchPending = useInvokeOwnerScopeStore(isOwnerSwitchPending);
    const facetCacheVersion = useLibraryStore((state) => state.facetCacheVersion);
    const maskedKeywords = getPrivacyScopeMaskedKeywords(settings);
    const invokeOwnerScopeKey = useInvokeOwnerScopeStore((state) =>
        getInvokeOwnerQueryScopeKey(settings.invokeAiPath, state.ownerScopeState)
    );
    const useBrowserMocks = isBrowserMockMode();
    const query = useQuery({
        queryKey: [
            'viewer',
            'model-options',
            facetCacheVersion,
            useBrowserMocks,
            privacyEnabled,
            settings.maskingMode,
            maskedKeywords,
            invokeOwnerScopeKey,
        ],
        queryFn: async () => {
            if (useBrowserMocks) return normalizeModelOptions(getBrowserMockFacets().checkpoints.map((item) => item.name));

            // The library's default view: with no privacy filter this is the facet cache's own scope.
            const { where, params } = buildSqlWhereClause(createDefaultFilters(), privacyEnabled, settings.maskingMode, maskedKeywords);
            const { checkpoints } = await getFacets(where, params, ['checkpoints'], { assetScope: 'all' });
            return normalizeModelOptions(checkpoints.map((item) => item.name));
        },
        enabled: !privacyExposureBlocked,
        staleTime: 1000 * 60 * 5,
    });

    return useHeldWhile(ownerSwitchPending, privacyExposureBlocked ? NO_MODEL_OPTIONS : (query.data ?? NO_MODEL_OPTIONS));
};
