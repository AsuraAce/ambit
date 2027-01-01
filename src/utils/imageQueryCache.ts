import type { InfiniteData, Query, QueryClient, QueryKey } from '@tanstack/react-query';
import type { AIImage, FilterState } from '../types';

interface ImagesPage {
    images: AIImage[];
}

type ImagesQueryData = InfiniteData<ImagesPage, unknown>;

export interface ImageCounts {
    totalCount: number;
    globalCount: number;
}

const IMAGE_COUNTS_KEY = 'counts';

/** The counts for an images query sit under its key, so invalidating ['images'] refreshes both. */
export const getImageCountsQueryKey = <Key extends QueryKey>(imagesQueryKey: Key) => [...imagesQueryKey, IMAGE_COUNTS_KEY] as const;

const getImagesQueriesData = (queryClient: QueryClient) =>
    queryClient.getQueriesData<ImagesQueryData>({
        queryKey: ['images'],
        predicate: (query) => query.queryKey[query.queryKey.length - 1] !== IMAGE_COUNTS_KEY,
    });

interface ImageQueryOrderOptions {
    previousOrder?: readonly AIImage[];
    nextOrder?: readonly AIImage[];
    reorderQueryKey?: QueryKey;
}

export const hasSameImageOrder = (images: readonly AIImage[], order: readonly AIImage[]): boolean =>
    images.length === order.length && images.every((image, index) => image.id === order[index]?.id);

const pageImagesChanged = (pages: ImagesPage[], nextPages: ImagesPage[]): boolean =>
    pages.some(
        (page, pageIndex) =>
            page.images.length !== nextPages[pageIndex]?.images.length ||
            page.images.some((image, imageIndex) => image !== nextPages[pageIndex]?.images[imageIndex])
    );

const repartitionImages = <Page extends ImagesPage>(images: readonly AIImage[], pages: Page[]): Page[] => {
    let offset = 0;
    return pages.map((page) => {
        const pageLength = page.images.length;
        const nextImages = images.slice(offset, offset + pageLength);
        offset += pageLength;
        return { ...page, images: nextImages };
    });
};

/** The pages with every pinned image before the others, each group in the order it had. */
export const withPinnedFirst = <Page extends ImagesPage>(pages: Page[]): Page[] => {
    const images = pages.flatMap((page) => page.images);
    const ordered = [...images.filter((image) => image.isPinned), ...images.filter((image) => !image.isPinned)];
    return hasSameImageOrder(images, ordered) ? pages : repartitionImages(ordered, pages);
};

export const queryKeysMatch = (left: QueryKey, right: QueryKey): boolean =>
    left === right || JSON.stringify(left) === JSON.stringify(right);

const updateImagesQueryData = (
    data: ImagesQueryData,
    queryKey: QueryKey,
    updateImage: (image: AIImage) => AIImage,
    options: ImageQueryOrderOptions
): ImagesQueryData => {
    const originalImages = data.pages.flatMap((page) => page.images);
    const shouldReorder =
        !!options.reorderQueryKey &&
        !!options.previousOrder &&
        !!options.nextOrder &&
        queryKeysMatch(queryKey, options.reorderQueryKey) &&
        hasSameImageOrder(originalImages, options.previousOrder);

    let changed = false;
    const pages = data.pages.map((page) => {
        let pageChanged = false;
        const images = page.images.map((image) => {
            const nextImage = updateImage(image);
            if (nextImage !== image) pageChanged = true;
            return nextImage;
        });

        if (!pageChanged) return page;
        changed = true;
        return { ...page, images };
    });

    if (shouldReorder && options.nextOrder) {
        const patchedById = new Map(pages.flatMap((page) => page.images).map((image) => [image.id, image]));
        const orderedImages = options.nextOrder.map((image) => patchedById.get(image.id) ?? image);
        const orderedPages = repartitionImages(orderedImages, pages);
        return changed || pageImagesChanged(data.pages, orderedPages) ? { ...data, pages: orderedPages } : data;
    }

    return changed ? { ...data, pages } : data;
};

/** Sets a query's data and leaves it as outdated as it was; setting data alone marks it as just loaded. */
const patchQueryData = (queryClient: QueryClient, queryKey: QueryKey, data: ImagesQueryData): void => {
    const state = queryClient.getQueryState(queryKey);
    // Leaving a view cancels its reload and returns to the state set here, without the invalidated mark
    // added below. Only the age then still says that the data is outdated.
    queryClient.setQueryData(queryKey, data, { updatedAt: state?.isInvalidated ? 0 : state?.dataUpdatedAt });
    if (state?.isInvalidated) {
        void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
    }
};

export const updateImagesQueryCaches = (
    queryClient: QueryClient,
    updateImage: (image: AIImage) => AIImage,
    options: ImageQueryOrderOptions = {}
): void => {
    getImagesQueriesData(queryClient).forEach(([queryKey, data]) => {
        if (!data) return;
        const nextData = updateImagesQueryData(data, queryKey, updateImage, options);
        if (nextData === data) return;
        patchQueryData(queryClient, queryKey, nextData);
    });
};

const showsCollection = (queryKey: QueryKey, collectionId: string): boolean => {
    const filters = queryKey[1];
    return typeof filters === 'object' && filters !== null && 'collectionId' in filters && filters.collectionId === collectionId;
};

/**
 * Runs one try of a query's load, and reloads the query afterwards if it is still outdated. The end of every
 * load clears the outdated mark, but two loads do not answer it: a first load goes on when a reload is asked
 * for, with a read that can be older than the change (#739), and loading more cancels a running reload (#740).
 * Call it from the query's `persister`, which wraps the whole load.
 */
export const loadAndKeepOutdated = async <Data>(queryClient: QueryClient, query: Query, load: () => Promise<Data>): Promise<Data> => {
    const isFirstLoad = query.state.data === undefined;
    const isLoadingMore = !!query.state.fetchMeta?.fetchMore;
    // A change saved before this read started is in what it reads.
    if (isFirstLoad && query.state.isInvalidated) query.setState({ isInvalidated: false });

    const loading = load();
    const wholeLoad = query.promise ?? loading;
    const data = await loading;

    // Without the mark, age 0 says the same: see patchQueryData.
    const isOutdated = query.state.isInvalidated || (!isFirstLoad && query.state.dataUpdatedAt === 0);
    if ((isFirstLoad || isLoadingMore) && isOutdated) {
        // The query waits for the same promise since before this load began, so it has stored the data and
        // cleared the mark when this runs. A load that was left is rejected and needs no reload.
        wholeLoad.then(
            () => void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }),
            () => {}
        );
    }
    return data;
};

/**
 * Stops the loads of a collection's views that have nothing loaded yet; call it before asking for a reload.
 * Such a first load goes on when a reload is asked for, and shows images that left the collection after its
 * read started (#730). In a view that has loaded before, asking for a reload cancels the running load.
 */
export const cancelFirstLoads = (queryClient: QueryClient, collectionId: string): Promise<void> =>
    queryClient.cancelQueries({
        queryKey: ['images'],
        predicate: ({ queryKey, state }) => state.data === undefined && showsCollection(queryKey, collectionId),
    });

/**
 * Marks the views whose list depends on pins as outdated: collections, which show pinned images first, and
 * the pinned-only filter. `shownQueryKey` is the view that already shows the change, if there is one.
 */
export const invalidateOtherPinViews = (queryClient: QueryClient, shownQueryKey?: QueryKey): Promise<void> =>
    queryClient.invalidateQueries({
        queryKey: ['images'],
        predicate: ({ queryKey }) => {
            const filters = queryKey[1] as Partial<FilterState> | undefined;
            const dependsOnPins = !!filters?.collectionId || !!filters?.pinnedOnly;
            return dependsOnPins && !(shownQueryKey && queryKeysMatch(queryKey.slice(0, shownQueryKey.length), shownQueryKey));
        },
    });

/**
 * Drops images from the gallery's saved pages: everywhere for images that left the library, or with
 * `collectionId` only from that collection's views, for images that stay in the library.
 */
export const removeImagesFromQueryCaches = (queryClient: QueryClient, ids: Iterable<string>, collectionId?: string): void => {
    const idSet = new Set(ids);
    if (idSet.size === 0) return;

    getImagesQueriesData(queryClient).forEach(([queryKey, data]) => {
        if (!data || (collectionId !== undefined && !showsCollection(queryKey, collectionId))) return;

        const removedIds = new Set<string>();
        const pages = data.pages.map((page) => {
            const images = page.images.filter((image) => {
                if (!idSet.has(image.id)) return true;
                removedIds.add(image.id);
                return false;
            });
            return images.length === page.images.length ? page : { ...page, images };
        });

        if (removedIds.size === 0) return;

        patchQueryData(queryClient, queryKey, { ...data, pages });

        const removedCount = removedIds.size;
        queryClient.setQueryData<ImageCounts>(getImageCountsQueryKey(queryKey), (counts) =>
            counts
                ? {
                      totalCount: Math.max(0, counts.totalCount - removedCount),
                      globalCount: collectionId === undefined ? Math.max(0, counts.globalCount - removedCount) : counts.globalCount,
                  }
                : counts
        );
    });
};

/**
 * The field values a failed optimistic write puts back, by image id. Only the images the write
 * touched (#484), and only the fields it changed, so other actions' changes stay (#492).
 */
export type ImageFieldReverts = ReadonlyMap<string, Partial<AIImage>>;

export const revertImageFields = (image: AIImage, reverts: ImageFieldReverts): AIImage => {
    const patch = reverts.get(image.id);
    return patch ? { ...image, ...patch } : image;
};

/**
 * Reverts an optimistic change in the store's image list the way updateImagesQueryCaches does in the
 * caches: each image in `reverts` gets its reverted fields back, and `nextOrder` returns only
 * while the list still has `previousOrder`. A list that now belongs to another view keeps its own images.
 */
export const revertImageFieldsInList = (
    images: AIImage[],
    reverts: ImageFieldReverts,
    options: Pick<ImageQueryOrderOptions, 'previousOrder' | 'nextOrder'> = {}
): AIImage[] => {
    const revert = (image: AIImage) => revertImageFields(image, reverts);
    if (options.previousOrder && options.nextOrder && hasSameImageOrder(images, options.previousOrder)) {
        const currentById = new Map(images.map((image) => [image.id, image]));
        return options.nextOrder.map((image) => revert(currentById.get(image.id) ?? image));
    }
    const reverted = images.map(revert);
    return reverted.some((image, index) => image !== images[index]) ? reverted : images;
};
