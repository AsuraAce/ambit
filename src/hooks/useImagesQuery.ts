import { useMemo } from 'react';
import { useInfiniteQuery, useQuery, type InfiniteData, type Query, type QueryPersister } from '@tanstack/react-query';
import { measureStartupPhase } from '../utils/startupDiagnostics';
import { AIImage, FilterState, SortOption, AppSettings, Collection, PaginationCursor } from '../types';
import { searchImages, countImages, countGlobalImages } from '../services/db/searchRepo';
import { buildSqlWhereClause } from '../utils/sqlHelpers';
import { isBrowserMockMode } from '../services/runtime';
import { searchBrowserMockImages } from '../services/browserMockData';
import { getEffectiveMaskedKeywords } from '../utils/maskingUtils';
import { useInvokeOwnerScopeStore } from '../stores/invokeOwnerScopeStore';
import { getInvokeOwnerQueryScopeKey } from '../utils/invokeOwnerQueryScope';
import { hasMatchingPrivacyScope } from '../utils/privacyQueryScope';
import { getImageCountsQueryKey, withPinnedFirst } from '../utils/imageQueryCache';
import { readWithChanges } from '../utils/loadedImages';

interface UseImagesQueryProps {
    filters: FilterState;
    sortOption: SortOption;
    settings: AppSettings;
    privacyEnabled: boolean;
    allCollections: Collection[];
    settingsLoaded?: boolean;
}

export type ImagesQueryKey = readonly [
    'images',
    FilterState,
    SortOption,
    boolean,
    AppSettings['maskingMode'],
    AppSettings['maskedKeywords'],
    string | null,
    string,
];

// Privacy enabled, masking mode and masked keywords start at index 3 of the images key.
const IMAGES_KEY_PRIVACY_AT = 3;

// Each collection, smart collection and the Library is its own view. A newly opened view must never
// show the previous view's page or count, which would put images from outside it on screen (#479).
const isSameView = (previousKey: readonly unknown[] | undefined, currentKey: ImagesQueryKey): boolean => {
    const previousFilters = previousKey?.[1];
    return (
        typeof previousFilters === 'object' &&
        previousFilters !== null &&
        'collectionId' in previousFilters &&
        previousFilters.collectionId === currentKey[1].collectionId
    );
};

const canKeepPreviousResult = (previousKey: readonly unknown[] | undefined, currentKey: ImagesQueryKey): boolean =>
    isSameView(previousKey, currentKey) && hasMatchingPrivacyScope(previousKey, currentKey, IMAGES_KEY_PRIVACY_AT);

interface ImagesPage {
    images: AIImage[];
    /** Where the read ended, if it filled the page. The images above change after it: pins move, removals shorten. */
    nextCursor?: PaginationCursor;
}

type LoadedPages = InfiniteData<ImagesPage, PaginationCursor | undefined>;

const PAGE_SIZE = 1000;

const toImagesPage = (images: AIImage[], sortOption: SortOption): ImagesPage => {
    const last = images.at(-1);
    if (!last || images.length < PAGE_SIZE) return { images };

    let val: string | number;
    // The query sorts by path, and an image's id is its path.
    if (sortOption === 'name_asc' || sortOption === 'name_desc') val = last.id;
    else if (sortOption === 'size_asc' || sortOption === 'size_desc') val = last.fileSize || 0;
    else val = last.displayTimestamp ?? last.timestamp;

    return { images, nextCursor: { val, id: last.id, isPinned: last.isPinned ? 1 : 0 } };
};

/**
 * Keeps what the user changes while pages load (#679). `persister` is the one option that wraps a whole
 * load: a refresh reads every loaded page in turn, and a change can come after its page was read. The
 * types describe a single page, but an infinite query passes and expects all of them.
 */
const keepChangesWhileLoading = (prioritizePinned: boolean) =>
    (async (load: (context: unknown) => Promise<LoadedPages>, context: unknown, query: Query) => {
        let loaded = await readWithChanges(
            () => load(context),
            (result, change) => ({ ...result, pages: result.pages.map((page) => ({ ...page, images: change(page.images) })) })
        );
        const shownPages = (query.state.data as LoadedPages | undefined)?.pages;
        if (query.state.fetchMeta?.fetchMore && shownPages) {
            // Loading more returns the earlier pages as they were when it started: keep the current ones.
            const newPages = loaded.pages.slice(shownPages.length);
            // An unpinned image waits at the end of the list until the page it belongs to is read.
            const newIds = new Set(newPages.flatMap((page) => page.images.map(({ id }) => id)));
            const keptPages = shownPages.map((page) => ({ ...page, images: page.images.filter(({ id }) => !newIds.has(id)) }));
            loaded = { ...loaded, pages: [...keptPages, ...newPages] };
        }
        // A pin changed meanwhile moves its image, as it does when nothing is loading.
        return prioritizePinned ? { ...loaded, pages: withPinnedFirst(loaded.pages) } : loaded;
    }) as unknown as QueryPersister<ImagesPage, ImagesQueryKey, PaginationCursor | undefined>;

export const useImagesQuery = ({
    filters,
    sortOption,
    settings,
    privacyEnabled,
    allCollections,
    settingsLoaded = true,
}: UseImagesQueryProps) => {
    const useBrowserMocks = isBrowserMockMode();
    const effectiveMaskedKeywords = getEffectiveMaskedKeywords(settings);
    const invokeOwnerScopeKey = useInvokeOwnerScopeStore((state) =>
        getInvokeOwnerQueryScopeKey(settings.invokeAiPath, state.ownerScopeState)
    );

    // Stable reference: only track the active collection's smart filter definition
    const activeCollectionId = filters.collectionId;
    const activeCollection = useMemo(() => allCollections.find((c) => c.id === activeCollectionId), [allCollections, activeCollectionId]);

    // Create stable fingerprint of smart collection filters (if any)
    // This prevents cache invalidation when unrelated collection counts change
    const activeCollectionFilters = activeCollection?.filters;
    const smartFilterHash = useMemo(
        () => (activeCollectionFilters ? JSON.stringify(activeCollectionFilters) : null),
        [activeCollectionFilters]
    );

    const imagesQueryKey = useMemo<ImagesQueryKey>(
        () => [
            'images',
            filters,
            sortOption,
            privacyEnabled,
            settings.maskingMode,
            effectiveMaskedKeywords,
            smartFilterHash,
            invokeOwnerScopeKey,
        ],
        [effectiveMaskedKeywords, filters, invokeOwnerScopeKey, privacyEnabled, settings.maskingMode, smartFilterHash, sortOption]
    );

    const prioritizePinned = filters.collectionId !== null;

    const buildWhere = () => buildSqlWhereClause(filters, privacyEnabled, settings.maskingMode, effectiveMaskedKeywords, allCollections);

    const query = useInfiniteQuery({
        queryKey: imagesQueryKey,
        queryFn: async ({ pageParam, signal }) => {
            // Leaving the view drops the result of its load, so the pages still to come are not read.
            signal.throwIfAborted();
            if (useBrowserMocks) {
                const cursor = pageParam;
                const page = searchBrowserMockImages(filters, sortOption, PAGE_SIZE, cursor?.id, { privacyEnabled, settings });
                return toImagesPage(page.images, sortOption);
            }

            const { where, params, collectionId, loraName } = buildWhere();

            let sortField = 'display_timestamp';
            let sortOrder: 'ASC' | 'DESC' = 'DESC';

            switch (sortOption) {
                case 'date_asc':
                    sortField = 'display_timestamp';
                    sortOrder = 'ASC';
                    break;
                case 'name_asc':
                    sortField = 'path';
                    sortOrder = 'ASC';
                    break;
                case 'name_desc':
                    sortField = 'path';
                    sortOrder = 'DESC';
                    break;
                case 'size_desc':
                    sortField = 'file_size';
                    sortOrder = 'DESC';
                    break;
                case 'size_asc':
                    sortField = 'file_size';
                    sortOrder = 'ASC';
                    break;
                case 'date_desc':
                default:
                    sortField = 'display_timestamp';
                    sortOrder = 'DESC';
                    break;
            }

            // The first page never waits for its counts, which run in their own query below.
            // collectionId/loraName enables INNER JOIN optimization for filtered queries
            if (pageParam === undefined) {
                const startedAt = performance.now();
                const images = await measureStartupPhase('first-page', () =>
                    searchImages(where, params, PAGE_SIZE, sortField, sortOrder, prioritizePinned, collectionId, loraName, undefined)
                );
                const elapsedMs = Math.round(performance.now() - startedAt);
                console.log(`[Perf] useImagesQuery: initial fetch ${elapsedMs}ms, returned ${images.length} images`);
                return toImagesPage(images, sortOption);
            } else {
                const cursor = pageParam;
                const startedAt = performance.now();
                const images = await searchImages(
                    where,
                    params,
                    PAGE_SIZE,
                    sortField,
                    sortOrder,
                    prioritizePinned,
                    collectionId,
                    loraName,
                    cursor
                );
                const elapsedMs = Math.round(performance.now() - startedAt);
                console.log(`[Perf] useImagesQuery: load more ${elapsedMs}ms`);
                return toImagesPage(images, sortOption);
            }
        },
        persister: keepChangesWhileLoading(prioritizePinned),
        initialPageParam: undefined as PaginationCursor | undefined,
        getNextPageParam: (lastPage) => lastPage.nextCursor,
        placeholderData: (previousData, previousQuery) => {
            if (!previousData) return undefined;

            // Search, filter and sort changes inside one view retain their prior page, including an
            // empty one, so typing does not flicker. Opening another view, or changing the privacy
            // scope, fails closed until the new page is ready.
            return canKeepPreviousResult(previousQuery?.queryKey, imagesQueryKey) ? previousData : undefined;
        },
        gcTime: 1000 * 60 * 10,
        enabled: settingsLoaded, // Wait for settings to load before fetching to prevent duplicate queries
    });

    // Nested under the images key, so every invalidation of ['images'] refreshes the counts too.
    const countsQuery = useQuery({
        queryKey: getImageCountsQueryKey(imagesQueryKey),
        queryFn: async () => {
            if (useBrowserMocks) {
                const { totalCount, globalCount } = searchBrowserMockImages(filters, sortOption, 1, undefined, {
                    privacyEnabled,
                    settings,
                });
                return { totalCount, globalCount };
            }

            const { where, params, collectionId, loraName } = buildWhere();
            const [totalCount, globalCount] = await Promise.all([
                countImages(where, params, collectionId, loraName),
                countGlobalImages(), // Fast path: no JOIN, simple indexed count
            ]);
            return { totalCount, globalCount };
        },
        // Like the page, a search or sort change keeps the last count until the new one arrives.
        // Opening another view, or a privacy or owner-scope change, reads as loading ("—"): the old
        // count would describe images this view or scope does not show.
        // The counts key is the images key plus 'counts', so the check compares that prefix.
        placeholderData: (previousData, previousQuery) =>
            previousData && canKeepPreviousResult(previousQuery?.queryKey.slice(0, -1), imagesQueryKey) ? previousData : undefined,
        gcTime: 1000 * 60 * 10,
        enabled: settingsLoaded,
    });

    return {
        ...query,
        queryKey: imagesQueryKey,
        counts: countsQuery.data,
        /** The counts shown are the previous search's, kept while this one's count loads. */
        countsArePlaceholder: countsQuery.isPlaceholderData,
        // The read failed and nothing is cached: the counts stay unknown until the next refresh.
        countsFailed: countsQuery.isError && countsQuery.data === undefined,
    };
};
