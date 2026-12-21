import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { Collection } from '../types';
import { appRepository } from '../services/repository';
import { shouldAutoRefreshSmartCollectionSummary } from '../utils/smartCollectionRefresh';
import {
    cacheSmartCollectionCount,
    deleteCollectionFromDb,
    ensureCollectionSchema,
    getAllCollectionsWithStats,
    getOrdinaryCollectionCounts,
    getCollectionImageIdsStrict,
    getCollectionThumbnailSummaries,
    getScopedCollectionRows,
    getSmartCollectionSummaries,
    migrateLegacyCollections,
} from '../services/db/collectionRepo';
import { countsHidePrivateImages, type CollectionCountPrivacy } from '../utils/sqlHelpers';
import { useLibraryStore } from './libraryStore';
import { useSettingsStore } from './settingsStore';
import { startupDiagnostics } from '../utils/startupDiagnostics';
import { getCollectionCount } from '../utils/collectionCount';
import { isBrowserMockMode } from '../services/runtime';
import { throwIfInvokeAborted } from '../services/invoke/abort';

let preparationPromise: Promise<void> | null = null;
let initPromise: Promise<boolean> | null = null;
let initPromiseGeneration: number | null = null;
let initializationGeneration = 0;
let initialHydrationCompleted = false;
let pendingInitialHydrationGeneration: number | null = null;
let collectionRefreshRunId = 0;
let smartCountRunId = 0;
const smartCountRunsByCollection = new Map<string, { runId: number; includesPromptSearch: boolean }>();
// Smart collections outside the background refresh (archived, or an unpinned prompt search) that
// were counted on demand. Hide-mode rows carry no smart count, so these are counted again after them.
const onDemandSmartIds = new Set<string>();
let thumbnailRefreshRunId = 0;
type CountTicket = { generation: number; revision: number };
let ordinaryCountRead: { ticket: CountTicket; promise: Promise<Map<string, number>> } | null = null;
let pendingOrdinaryCounts: CountTicket | null = null;
let ordinaryCountHydration: Promise<void> | null = null;
// The generation whose counts `collections` shows. Counts are kept across a held read only
// within one generation: a new owner scope never shows the previous owner's counts.
let publishedCollectionsGeneration: number | null = null;
let pendingSmartRefresh: RefreshSmartCountsOptions | null = null;
// Bumped when the privacy mask changes. A thumbnail read before then may show an image that is
// now hidden, so `collections` carries thumbnails over a repair only while its thumbnails were
// read under the current epoch.
let thumbnailPrivacyEpoch = 0;
let publishedThumbnailsEpoch = 0;

const mergeSmartRefreshes = (held: RefreshSmartCountsOptions | null, next: RefreshSmartCountsOptions): RefreshSmartCountsOptions => {
    if (!held) return { ...next, delayMs: undefined, consistency: undefined };
    return {
        includeArchived: held.includeArchived || next.includeArchived,
        collectionIds: held.collectionIds && next.collectionIds ? [...new Set([...held.collectionIds, ...next.collectionIds])] : undefined,
        includeThumbnails: held.includeThumbnails !== false || next.includeThumbnails !== false,
        includePromptSearch: held.includePromptSearch || next.includePromptSearch,
        markPending: held.markPending || next.markPending,
    };
};

const isBackgroundSmartRefreshed = (collection: Collection) =>
    !collection.isArchived && shouldAutoRefreshSmartCollectionSummary(collection);

// Whether a smart refresh with these options counts the collection.
const requestsSmartCount = (collection: Collection, options: RefreshSmartCountsOptions, allowedIds: ReadonlySet<string> | null) =>
    !!collection.filters &&
    (options.includeArchived || !collection.isArchived) &&
    (!allowedIds || allowedIds.has(collection.id)) &&
    (options.includePromptSearch || shouldAutoRefreshSmartCollectionSummary(collection));

// Smart refreshes held during a repair, to be replayed merged when it ends. Each request recorded
// its on-demand ids when it was made, so the merged replay, which counts more, records none.
const heldSmartRefreshes = new WeakSet<RefreshSmartCountsOptions>();

// Records the smart collections a request asks to count on demand, from the request itself: the
// ids it names (a selected or edited collection) or, for the archived section, the archived
// collections it counts. An authoritative sweep (the owner-cache repair) and a replayed held
// refresh count everything once and record nothing, so an unopened prompt search stays uncounted.
const recordOnDemandSmartIds = (collections: Collection[], options: RefreshSmartCountsOptions) => {
    if (heldSmartRefreshes.has(options)) return;
    if (!options.collectionIds && options.consistency === 'authoritative') return;
    const allowedIds = options.collectionIds ? new Set(options.collectionIds) : null;
    collections.forEach((collection) => {
        if (requestsSmartCount(collection, options, allowedIds) && !isBackgroundSmartRefreshed(collection)) {
            onDemandSmartIds.add(collection.id);
        }
    });
};

// The refresh that counts the on-demand smart collections again, or null when there are none.
const onDemandSmartRefresh = (
    collections: Collection[],
    options: Pick<RefreshSmartCountsOptions, 'includeThumbnails' | 'delayMs'>
): RefreshSmartCountsOptions | null => {
    const collectionIds = collections
        .filter((collection) => !!collection.filters && onDemandSmartIds.has(collection.id))
        .map((collection) => collection.id);
    if (collectionIds.length === 0) return null;
    return { ...options, collectionIds, includeArchived: true, includePromptSearch: true, markPending: true };
};

// Keeps each ordinary collection's last count, marked stale, while its next read is held.
const retainHeldCounts = (cols: Collection[], previous: Collection[]): Collection[] => {
    const previousById = new Map(previous.map((collection) => [collection.id, collection]));
    return cols.map((collection) => {
        if (collection.filters || collection.countState !== 'pending') return collection;
        const last = previousById.get(collection.id);
        if (!last || last.filters || last.count === undefined || (last.countState !== 'ready' && last.countState !== 'stale')) {
            return collection;
        }
        return { ...collection, count: last.count, countState: 'stale' };
    });
};

// Keeps each collection's last thumbnail while a repair has cleared the cached one, so the
// sidebar does not fall back to placeholders until the repaired thumbnails are read.
const retainLastThumbnails = (cols: Collection[], previous: Collection[]): Collection[] => {
    const previousById = new Map(previous.map((collection) => [collection.id, collection]));
    return cols.map((collection) => {
        const last = previousById.get(collection.id);
        if (collection.thumbnail || collection.safeThumbnail || !last || (!last.thumbnail && !last.safeThumbnail)) return collection;
        if (collection.customThumbnail !== last.customThumbnail) return collection;
        return {
            ...collection,
            thumbnail: last.thumbnail,
            safeThumbnail: last.safeThumbnail,
            thumbnailIsSensitive: last.thumbnailIsSensitive,
            thumbnailSourceKind: last.thumbnailSourceKind,
        };
    });
};

// Counts follow the gallery rows' privacy scope: in hide mode they leave hidden images out (#573).
const readCountPrivacy = (): CollectionCountPrivacy => {
    const { privacyEnabled, settings } = useSettingsStore.getState();
    return { privacyEnabled, maskingMode: settings.maskingMode };
};

const isCurrentCountTicket = (ticket: CountTicket) =>
    ticket.generation === initializationGeneration && ticket.revision === collectionRefreshRunId;

// Runtime authoritative reads and deferred reads share the same physical operation
// only for the same revision. Superseded waiters never start another query.
const readOrdinaryCounts = async (ticket: CountTicket): Promise<Map<string, number>> => {
    while (ordinaryCountRead) {
        const running = ordinaryCountRead;
        if (running.ticket.generation === ticket.generation && running.ticket.revision === ticket.revision) {
            return running.promise;
        }
        try {
            await running.promise;
        } catch {
            /* The next revision has its own outcome. */
        }
    }
    if (!isCurrentCountTicket(ticket)) throw new Error(COLLECTION_REFRESH_SUPERSEDED_ERROR);
    const read = { ticket, promise: getOrdinaryCollectionCounts(readCountPrivacy()) };
    ordinaryCountRead = read;
    try {
        return await read.promise;
    } finally {
        if (ordinaryCountRead === read) ordinaryCountRead = null;
    }
};

const invalidateCollectionRefreshes = () => {
    collectionRefreshRunId += 1;
    return collectionRefreshRunId;
};

const STARTUP_SMART_COUNT_DELAY_MS = 1500;
const SMART_COUNT_YIELD_MS = 25;
const COLLECTION_THUMBNAIL_CHUNK_SIZE = 48;
const COLLECTION_THUMBNAIL_YIELD_MS = 25;
const COLLECTION_REFRESH_SUPERSEDED_ERROR = 'Collection refresh was superseded by initialization generation.';
const COLLECTION_SUMMARIES_SUPERSEDED_ERROR = 'Collection summary refresh was superseded by initialization generation.';

const prepareCollectionStorage = async (): Promise<void> => {
    const schemaStartedAt = performance.now();
    await ensureCollectionSchema();
    console.info(`[Startup] Collection schema check completed in ${Math.round(performance.now() - schemaStartedAt)}ms`);

    // This is intentionally a row-only read. The first counted snapshot belongs to
    // the owner that is admitted after storage preparation completes.
    const existingScopedRows = await getScopedCollectionRows();

    try {
        const legacyState = await appRepository.load();
        const shouldMigrate = (legacyState.collectionStorageVersion ?? 0) < 1;

        if (shouldMigrate) {
            const legacyCols = legacyState.collections || [];
            const legacySmart = legacyState.smartCollections || [];
            const hasLegacyData = legacyCols.length > 0 || legacySmart.length > 0;

            if (hasLegacyData) {
                console.log(
                    `[CollectionStore] Starting migration from JSON (${legacyCols.length} regular, ${legacySmart.length} smart)...`
                );
                await migrateLegacyCollections([...legacyCols, ...legacySmart]);
            }

            // The native import receipt makes a retry safe when this JSON marker
            // write fails after the import has already committed.
            await appRepository.update((current) => ({
                ...current,
                collections: [],
                smartCollections: [],
                collectionStorageVersion: 1,
            }));
            console.log('[CollectionStore] Legacy collection migration completed.');
        }
    } catch (error) {
        // Keep the JSON arrays and storage-version marker unchanged. A future
        // startup can safely retry because the native import has its own receipt.
        console.error('[CollectionStore] Migration failed', error);
    }

    for (const collection of existingScopedRows) {
        if (!['c1', 'c2', 'c3'].includes(collection.id)) continue;

        try {
            const imageIds = await getCollectionImageIdsStrict(collection.id);
            if (imageIds.length === 0) {
                console.log(`[CollectionStore] Removing legacy empty collection: ${collection.name} (${collection.id})`);
                await deleteCollectionFromDb(collection.id);
            }
        } catch (error) {
            // A failed lookup is unknown membership, never evidence that deletion is safe.
            console.error('[CollectionStore] Failed to inspect legacy mock collection', error);
        }
    }
};

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const chunk = <T>(items: T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
};

const shouldShowThumbnailHydrationPending = (collection: Collection, force: boolean): boolean => {
    if (collection.filters) return false;
    if (collection.customThumbnail) return true;

    const imageCount = getCollectionCount(collection);
    if (force) return imageCount === undefined || imageCount > 0;
    if (collection.thumbnail) return false;

    return imageCount === undefined || imageCount > 0;
};

const shouldHydrateCollectionThumbnail = (collection: Collection, force: boolean): boolean =>
    shouldShowThumbnailHydrationPending(collection, force);

const sortForThumbnailHydration = (collections: Collection[]): Collection[] =>
    [...collections].sort((a, b) => {
        if (!!a.isPinned !== !!b.isPinned) return a.isPinned ? -1 : 1;
        return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
    });

const buildPendingThumbnailMap = (collections: Collection[], force: boolean): Record<string, true> =>
    Object.fromEntries(
        collections
            .filter((collection) => shouldShowThumbnailHydrationPending(collection, force))
            .map((collection) => [collection.id, true] as const)
    );

interface RefreshSmartCountsOptions {
    includeArchived?: boolean;
    collectionIds?: string[];
    delayMs?: number;
    includeThumbnails?: boolean;
    includePromptSearch?: boolean;
    markPending?: boolean;
    consistency?: 'best_effort' | 'authoritative';
    /** Stops the refresh at its next collection and rejects it, even when it is not authoritative. */
    signal?: AbortSignal;
}

export interface CollectionRefreshOptions {
    includeThumbnails?: boolean;
    /**
     * Keeps each collection's last thumbnail until the next one is read. Only a repair whose
     * owner scope and visibility did not change may pass it; a generation change or a privacy
     * mask change since those thumbnails were read always drops them.
     */
    retainThumbnails?: boolean;
    scheduleSmartRefresh?: boolean;
    consistency?: 'best_effort' | 'authoritative';
    /** Stops a thumbnail refresh at its next batch and rejects it, even when it is not authoritative. */
    signal?: AbortSignal;
}

export interface CollectionInitializationOptions {
    generation?: number;
    deferHydration?: boolean;
}

type RefreshSmartCountsInput = RefreshSmartCountsOptions | Collection[];

interface CollectionState {
    collections: Collection[];
    isLoaded: boolean;
    initializationError: boolean;
    hasOpenedGallery: boolean;
    ordinaryCountsReady: boolean;
    thumbnailHydrationPendingIds: Record<string, true>;
    smartSummaryPendingIds: Record<string, true>;

    // Actions
    prepareInitialization: () => Promise<void>;
    invalidateInitialization: () => number;
    getInitializationGeneration: () => number;
    setOrdinaryCountsReady: (ready: boolean) => void;
    invalidateRetainedThumbnails: () => void;
    invalidatePrivacyScopedCounts: (hidBefore?: boolean) => void;
    refreshPrivacyScopedCounts: () => void;
    refreshPendingOrdinaryCounts: () => Promise<void>;
    retryOrdinaryCounts: () => void;
    initialize: (options?: CollectionInitializationOptions) => Promise<boolean>;
    finishInitializationHydration: (generation: number, authoritativeSummaries?: boolean) => void;
    refreshCollections: (debounced?: boolean, options?: CollectionRefreshOptions) => Promise<void>;
    refreshCollectionThumbnails: (debounced?: boolean, force?: boolean, options?: CollectionRefreshOptions) => Promise<void>;
    refreshSmartCounts: (input?: RefreshSmartCountsInput) => Promise<void>;
    setCollections: (collections: Collection[] | ((prev: Collection[]) => Collection[])) => void;
}

interface SupersedingDebounce {
    timer: ReturnType<typeof setTimeout> | null;
    resolve: (() => void) | null;
}

const collectionDebounce: SupersedingDebounce = { timer: null, resolve: null };
const thumbnailDebounce: SupersedingDebounce = { timer: null, resolve: null };
const scheduleSupersedingDebounce = (state: SupersedingDebounce, task: () => Promise<void>): Promise<void> => {
    if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
        state.resolve?.();
        state.resolve = null;
    }
    return new Promise((resolve, reject) => {
        // The async body settles the returned promise, so failures reach the caller.
        const timer = setTimeout(
            () =>
                void (async () => {
                    try {
                        await task();
                        resolve();
                    } catch (error) {
                        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- forwards whatever the scheduled task threw so the caller sees the original failure
                        reject(error);
                    } finally {
                        if (state.timer === timer) {
                            state.timer = null;
                            state.resolve = null;
                        }
                    }
                })(),
            300
        );
        state.timer = timer;
        state.resolve = resolve;
    });
};
let authoritativeCollectionRefreshTail: Promise<void> = Promise.resolve();

export const useCollectionStore = create<CollectionState>()(
    devtools(
        (set, get) => ({
            collections: [],
            isLoaded: false,
            initializationError: false,
            hasOpenedGallery: false,
            ordinaryCountsReady: false,
            thumbnailHydrationPendingIds: {},
            smartSummaryPendingIds: {},

            setOrdinaryCountsReady: (ready) => {
                set({ ordinaryCountsReady: ready, hasOpenedGallery: get().hasOpenedGallery || ready });
                if (!ready) return;
                void get().refreshPendingOrdinaryCounts();
                if (pendingSmartRefresh) {
                    const held = pendingSmartRefresh;
                    pendingSmartRefresh = null;
                    void get().refreshSmartCounts(held);
                }
            },

            invalidateRetainedThumbnails: () => {
                thumbnailPrivacyEpoch += 1;
            },

            // Called when what hide mode leaves out may have changed. `hidBefore` says whether counts
            // hid private images before the change; it defaults to now, as for a mask change. Blur
            // mode counts every image, so a change with blur on both sides leaves counts alone.
            // Otherwise every read already running (rows, ordinary counts, smart counts) counted under
            // the old scope, so none of them publishes: a refresh in flight starts again, or the
            // caller's next refresh replaces it. The superseded smart reads give up their pending
            // badges. In hide mode no count read under the old scope stays on screen meanwhile.
            invalidatePrivacyScopedCounts: (hidBefore) => {
                const hidesNow = countsHidePrivateImages(readCountPrivacy());
                if (!hidesNow && !(hidBefore ?? hidesNow)) return;
                invalidateCollectionRefreshes();
                pendingOrdinaryCounts = null;
                const supersededSmartIds = [...smartCountRunsByCollection.keys()];
                smartCountRunId += 1;
                smartCountRunsByCollection.clear();
                set((state) => {
                    const smartSummaryPendingIds = { ...state.smartSummaryPendingIds };
                    supersededSmartIds.forEach((id) => delete smartSummaryPendingIds[id]);
                    if (!hidesNow) return { smartSummaryPendingIds };
                    return {
                        smartSummaryPendingIds,
                        collections: state.collections.map((collection) =>
                            collection.filters
                                ? { ...collection, count: undefined }
                                : { ...collection, count: undefined, countState: 'pending' }
                        ),
                    };
                });
            },

            // Reads the hide-mode counts again without touching rows or thumbnails, so a caller can
            // count right after the privacy mask index changed, before its thumbnail caches are rebuilt.
            refreshPrivacyScopedCounts: () => {
                if (!get().isLoaded || !countsHidePrivateImages(readCountPrivacy())) return;
                if (get().collections.some((collection) => !collection.filters)) {
                    pendingOrdinaryCounts = { generation: initializationGeneration, revision: collectionRefreshRunId };
                    void get().refreshPendingOrdinaryCounts();
                }
                void get().refreshSmartCounts({ includeArchived: false, includeThumbnails: false });
                const onDemand = onDemandSmartRefresh(get().collections, { includeThumbnails: false });
                if (onDemand) void get().refreshSmartCounts(onDemand);
            },

            refreshPendingOrdinaryCounts: async () => {
                if (!get().ordinaryCountsReady || !pendingOrdinaryCounts) return;
                if (ordinaryCountHydration) return ordinaryCountHydration;
                const hydration = (async () => {
                    while (get().ordinaryCountsReady && pendingOrdinaryCounts) {
                        const ticket: CountTicket = pendingOrdinaryCounts;
                        pendingOrdinaryCounts = null;
                        if (!isCurrentCountTicket(ticket)) continue;
                        try {
                            const counts = await readOrdinaryCounts(ticket);
                            if (!isCurrentCountTicket(ticket)) continue;
                            if (!get().ordinaryCountsReady) {
                                pendingOrdinaryCounts = ticket;
                                return;
                            }
                            set((state) => ({
                                collections: state.collections.map((collection) =>
                                    collection.filters
                                        ? collection
                                        : {
                                              ...collection,
                                              count: counts.get(collection.id) ?? 0,
                                              countState: 'ready',
                                          }
                                ),
                            }));
                        } catch {
                            if (!isCurrentCountTicket(ticket)) continue;
                            set((state) => ({
                                collections: state.collections.map((collection) =>
                                    collection.filters ? collection : { ...collection, count: undefined, countState: 'failed' }
                                ),
                            }));
                            // The repository retains classified timing evidence. No automatic retry.
                            console.warn('[Collections] Ordinary counts unavailable.');
                        }
                    }
                })();
                ordinaryCountHydration = hydration;
                try {
                    await hydration;
                } finally {
                    if (ordinaryCountHydration === hydration) ordinaryCountHydration = null;
                    if (get().ordinaryCountsReady && pendingOrdinaryCounts) void get().refreshPendingOrdinaryCounts();
                }
            },

            retryOrdinaryCounts: () => {
                if (!get().collections.some((collection) => !collection.filters && collection.countState === 'failed')) return;
                pendingOrdinaryCounts = { generation: initializationGeneration, revision: collectionRefreshRunId };
                set((state) => ({
                    collections: state.collections.map((collection) =>
                        collection.filters ? collection : { ...collection, count: undefined, countState: 'pending' }
                    ),
                }));
                void get().refreshPendingOrdinaryCounts();
            },

            refreshCollections: async (debounced = false, options = {}) => {
                const isAuthoritative = options.consistency === 'authoritative';
                const refreshGeneration = initializationGeneration;
                const thumbnailEpoch = thumbnailPrivacyEpoch;
                // Counts wait for the gallery to open and for any repair, which holds `ordinaryCountsReady`.
                const deferCounts = (!get().hasOpenedGallery || !get().ordinaryCountsReady) && !isBrowserMockMode();
                const requestedRunId = invalidateCollectionRefreshes();
                pendingOrdinaryCounts = null;
                const run = async (initialRunId: number) => {
                    let currentRunId = initialRunId;
                    try {
                        while (true) {
                            if (refreshGeneration !== initializationGeneration) {
                                if (isAuthoritative) throw new Error(COLLECTION_REFRESH_SUPERSEDED_ERROR);
                                return;
                            }
                            let cols: Collection[];
                            try {
                                cols = await getAllCollectionsWithStats({
                                    includeThumbnails: options.includeThumbnails,
                                    privacy: readCountPrivacy(),
                                    ...(deferCounts
                                        ? { includeCounts: false }
                                        : {
                                              readCounts: () =>
                                                  readOrdinaryCounts({ generation: refreshGeneration, revision: currentRunId }),
                                          }),
                                });
                            } catch (error) {
                                if (
                                    isAuthoritative &&
                                    refreshGeneration === initializationGeneration &&
                                    currentRunId !== collectionRefreshRunId
                                ) {
                                    currentRunId = invalidateCollectionRefreshes();
                                    continue;
                                }
                                throw error;
                            }
                            if (refreshGeneration !== initializationGeneration) {
                                if (isAuthoritative) throw new Error(COLLECTION_REFRESH_SUPERSEDED_ERROR);
                                return;
                            }
                            if (currentRunId !== collectionRefreshRunId) {
                                if (isAuthoritative) {
                                    currentRunId = invalidateCollectionRefreshes();
                                    continue;
                                }
                                return;
                            }

                            const sameGeneration = publishedCollectionsGeneration === refreshGeneration;
                            const retainThumbnails =
                                !!options.retainThumbnails &&
                                sameGeneration &&
                                publishedThumbnailsEpoch === thumbnailPrivacyEpoch &&
                                thumbnailEpoch === thumbnailPrivacyEpoch;
                            set((state) => {
                                const counted = deferCounts && sameGeneration ? retainHeldCounts(cols, state.collections) : cols;
                                return { collections: retainThumbnails ? retainLastThumbnails(counted, state.collections) : counted };
                            });
                            publishedCollectionsGeneration = refreshGeneration;
                            if (!retainThumbnails) publishedThumbnailsEpoch = thumbnailEpoch;
                            if (deferCounts && cols.some((collection) => !collection.filters)) {
                                pendingOrdinaryCounts = { generation: refreshGeneration, revision: currentRunId };
                                void get().refreshPendingOrdinaryCounts();
                            }

                            // Lazily fetch visible smart counts in the background.
                            if (options.scheduleSmartRefresh !== false) {
                                void get().refreshSmartCounts({ includeArchived: false, delayMs: 500, markPending: true });
                                const onDemand = countsHidePrivateImages(readCountPrivacy())
                                    ? onDemandSmartRefresh(get().collections, { delayMs: 500 })
                                    : null;
                                if (onDemand) void get().refreshSmartCounts(onDemand);
                            }
                            return;
                        }
                    } catch (e) {
                        // A replacement owns the pending badges once it supersedes
                        // their background read. Failure must leave a retryable state,
                        // but must never publish into a newer refresh or owner scope.
                        if (isCurrentCountTicket({ generation: refreshGeneration, revision: currentRunId })) {
                            set((state) => ({
                                collections: state.collections.map((collection) =>
                                    !collection.filters && collection.countState === 'pending'
                                        ? { ...collection, count: undefined, countState: 'failed' }
                                        : collection
                                ),
                            }));
                        }
                        console.error('[CollectionStore] Failed to refresh collections', e);
                        if (isAuthoritative) throw e;
                    }
                };

                if (isAuthoritative) {
                    const authoritativeRun = authoritativeCollectionRefreshTail.then(() => run(invalidateCollectionRefreshes()));
                    authoritativeCollectionRefreshTail = authoritativeRun.catch(() => undefined);
                    await authoritativeRun;
                    return;
                }

                if (debounced) {
                    return scheduleSupersedingDebounce(collectionDebounce, () => run(requestedRunId));
                }
                await run(requestedRunId);
            },

            refreshCollectionThumbnails: async (debounced = false, force = false, options = {}) => {
                const isAuthoritative = options.consistency === 'authoritative';
                const refreshGeneration = initializationGeneration;
                const run = async () => {
                    const runId = ++thumbnailRefreshRunId;
                    const thumbnailEpoch = thumbnailPrivacyEpoch;
                    const isSuperseded = () =>
                        refreshGeneration !== initializationGeneration ||
                        runId !== thumbnailRefreshRunId ||
                        thumbnailEpoch !== thumbnailPrivacyEpoch;
                    let wasSuperseded = false;
                    try {
                        if (refreshGeneration !== initializationGeneration) {
                            if (isAuthoritative) throw new Error(COLLECTION_SUMMARIES_SUPERSEDED_ERROR);
                            return;
                        }
                        const currentCollections = sortForThumbnailHydration(
                            get().collections.filter((collection) => shouldHydrateCollectionThumbnail(collection, force))
                        );
                        set({ thumbnailHydrationPendingIds: buildPendingThumbnailMap(currentCollections, force) });

                        if (currentCollections.length === 0) return;

                        // A forced refresh replaces thumbnails that are already showing, so it applies
                        // the whole set at once instead of changing the sidebar batch by batch.
                        const forcedSummaries: Awaited<ReturnType<typeof getCollectionThumbnailSummaries>> = {};
                        for (const collectionBatch of chunk(currentCollections, COLLECTION_THUMBNAIL_CHUNK_SIZE)) {
                            throwIfInvokeAborted(options.signal);
                            if (isSuperseded()) {
                                wasSuperseded = true;
                                break;
                            }

                            // Existing callers pass no signal; only a stoppable refresh passes one down to the repo writes.
                            const summaries = options.signal
                                ? await getCollectionThumbnailSummaries(collectionBatch, { signal: options.signal })
                                : await getCollectionThumbnailSummaries(collectionBatch);
                            throwIfInvokeAborted(options.signal);
                            if (isSuperseded()) {
                                wasSuperseded = true;
                                break;
                            }

                            if (force) {
                                Object.assign(forcedSummaries, summaries);
                                await delay(COLLECTION_THUMBNAIL_YIELD_MS);
                                continue;
                            }

                            set((state) => ({
                                collections: state.collections.map((collection) => {
                                    const summary = summaries[collection.id];
                                    return summary ? { ...collection, ...summary } : collection;
                                }),
                                thumbnailHydrationPendingIds: Object.fromEntries(
                                    Object.entries(state.thumbnailHydrationPendingIds).filter(
                                        ([collectionId]) => !collectionBatch.some((collection) => collection.id === collectionId)
                                    )
                                ),
                            }));

                            await delay(COLLECTION_THUMBNAIL_YIELD_MS);
                        }
                        if (force && !wasSuperseded) {
                            set((state) => ({
                                collections: state.collections.map((collection) => {
                                    const summary = forcedSummaries[collection.id];
                                    return summary ? { ...collection, ...summary } : collection;
                                }),
                                thumbnailHydrationPendingIds: {},
                            }));
                        }
                        if (wasSuperseded) {
                            if (isAuthoritative) {
                                if (refreshGeneration !== initializationGeneration) {
                                    throw new Error(COLLECTION_SUMMARIES_SUPERSEDED_ERROR);
                                }
                                await get().refreshCollectionThumbnails(false, force, options);
                                return;
                            }
                            // A privacy mask change stopped this run and no newer run replaced it, so
                            // nothing else clears the skeletons; the collection refresh that follows
                            // the change reads fresh thumbnails.
                            if (runId === thumbnailRefreshRunId) set({ thumbnailHydrationPendingIds: {} });
                        }
                    } catch (e) {
                        if (runId === thumbnailRefreshRunId) {
                            set({ thumbnailHydrationPendingIds: {} });
                        }
                        if (options.signal?.aborted) throw e;
                        console.error('[CollectionStore] Failed to refresh collection thumbnails', e);
                        if (isAuthoritative) throw e;
                    }
                };

                if (debounced) {
                    thumbnailRefreshRunId += 1;
                    return scheduleSupersedingDebounce(thumbnailDebounce, run);
                }

                await run();
            },

            refreshSmartCounts: async (input = {}) => {
                const collectionsSnapshot = Array.isArray(input) ? input : undefined;
                const options: RefreshSmartCountsOptions = Array.isArray(input) ? { includePromptSearch: true } : input;
                const isAuthoritative = options.consistency === 'authoritative';
                const refreshGeneration = initializationGeneration;
                const includeThumbnails = options.includeThumbnails !== false;
                const shouldManagePending = includeThumbnails && options.markPending;
                let runId = 0;
                let smartCols: Collection[] = [];
                if (!collectionsSnapshot) recordOnDemandSmartIds(get().collections, options);

                try {
                    if (refreshGeneration !== initializationGeneration) {
                        if (isAuthoritative) throw new Error(COLLECTION_SUMMARIES_SUPERSEDED_ERROR);
                        return;
                    }
                    if (useLibraryStore.getState().isImporting) {
                        console.log('[CollectionStore] Skipping smart counts refresh - Import already in progress');
                        smartCountRunsByCollection.clear();
                        set({ smartSummaryPendingIds: {} });
                        if (isAuthoritative) {
                            throw new Error('Smart collection summaries cannot refresh while an import is active.');
                        }
                        return;
                    }

                    // A repair after the gallery opened holds background smart counts too; the
                    // repair's own authoritative refresh still runs. Held requests run when it ends.
                    if (
                        !isAuthoritative &&
                        !collectionsSnapshot &&
                        get().hasOpenedGallery &&
                        !get().ordinaryCountsReady &&
                        !isBrowserMockMode()
                    ) {
                        pendingSmartRefresh = mergeSmartRefreshes(pendingSmartRefresh, options);
                        heldSmartRefreshes.add(pendingSmartRefresh);
                        return;
                    }

                    const currentCols = collectionsSnapshot ?? get().collections;
                    const allowedIds = options.collectionIds ? new Set(options.collectionIds) : null;
                    // A snapshot names its collections, archived or not.
                    const countOptions = collectionsSnapshot ? { ...options, includeArchived: true } : options;
                    const eligibleSmartCols = currentCols.filter((c) => requestsSmartCount(c, countOptions, allowedIds));

                    if (eligibleSmartCols.length === 0) return;

                    runId = ++smartCountRunId;
                    const thumbnailEpoch = thumbnailPrivacyEpoch;
                    const includesPromptSearch = !!options.includePromptSearch;
                    smartCols = eligibleSmartCols.filter((collection) => {
                        const activeRun = smartCountRunsByCollection.get(collection.id);
                        if (activeRun?.includesPromptSearch && !includesPromptSearch) return false;

                        smartCountRunsByCollection.set(collection.id, { runId, includesPromptSearch });
                        return true;
                    });

                    if (smartCols.length === 0) return;

                    if (shouldManagePending) {
                        set((state) => {
                            const pending = { ...state.smartSummaryPendingIds };
                            smartCols.forEach((collection) => {
                                delete pending[collection.id];
                                if (!collection.thumbnail && !collection.customThumbnail) {
                                    pending[collection.id] = true;
                                }
                            });
                            return { smartSummaryPendingIds: pending };
                        });
                    } else {
                        set((state) => {
                            const pending = { ...state.smartSummaryPendingIds };
                            smartCols.forEach((collection) => delete pending[collection.id]);
                            return { smartSummaryPendingIds: pending };
                        });
                    }

                    if (options.delayMs && options.delayMs > 0) {
                        await delay(options.delayMs);
                    }
                    if (refreshGeneration !== initializationGeneration) {
                        if (isAuthoritative) throw new Error(COLLECTION_SUMMARIES_SUPERSEDED_ERROR);
                        return;
                    }

                    let wasSuperseded = false;
                    const isRunCurrent = (collectionId: string) =>
                        refreshGeneration === initializationGeneration && smartCountRunsByCollection.get(collectionId)?.runId === runId;

                    // One pass over the library answers every collection (#565). The loop below
                    // still applies each result on its own, with the same supersede checks.
                    throwIfInvokeAborted(options.signal);
                    const dueCols = smartCols.filter((collection) => isRunCurrent(collection.id));
                    const privacy = readCountPrivacy();
                    // The cache holds the unfiltered count, so a hide-mode count is never written to it.
                    const cacheCounts = !countsHidePrivateImages(privacy);
                    const summaries =
                        dueCols.length > 0
                            ? await getSmartCollectionSummaries(dueCols, {
                                  includeThumbnails,
                                  signal: options.signal,
                                  isCurrent: isRunCurrent,
                                  privacy,
                              })
                            : {};

                    for (const smartCol of smartCols) {
                        throwIfInvokeAborted(options.signal);
                        if (!isRunCurrent(smartCol.id)) {
                            wasSuperseded = true;
                            continue;
                        }
                        const summary = summaries[smartCol.id];

                        if (summary) {
                            const countUpdatedAt = smartCol.updatedAt ?? smartCol.createdAt;
                            if (cacheCounts && options.signal) {
                                await cacheSmartCollectionCount(smartCol.id, summary.count, countUpdatedAt, options.signal);
                            } else if (cacheCounts) {
                                await cacheSmartCollectionCount(smartCol.id, summary.count, countUpdatedAt);
                            }
                            throwIfInvokeAborted(options.signal);
                            if (
                                refreshGeneration !== initializationGeneration ||
                                smartCountRunsByCollection.get(smartCol.id)?.runId !== runId
                            ) {
                                wasSuperseded = true;
                                continue;
                            }

                            set((state) => ({
                                collections: state.collections.map((c) =>
                                    c.id === smartCol.id && c.filters
                                        ? c.customThumbnail || !includeThumbnails || thumbnailEpoch !== thumbnailPrivacyEpoch
                                            ? {
                                                  ...c,
                                                  count: summary.count,
                                              }
                                            : {
                                                  ...c,
                                                  count: summary.count,
                                                  thumbnail: summary.thumbnail,
                                                  safeThumbnail: summary.safeThumbnail,
                                                  thumbnailIsSensitive: summary.thumbnailIsSensitive,
                                                  thumbnailSourceKind: summary.thumbnailSourceKind,
                                              }
                                        : c
                                ),
                            }));
                            if (shouldManagePending) {
                                set((state) => {
                                    const remaining = { ...state.smartSummaryPendingIds };
                                    delete remaining[smartCol.id];
                                    return { smartSummaryPendingIds: remaining };
                                });
                            }
                        } else if (shouldManagePending) {
                            set((state) => {
                                const remaining = { ...state.smartSummaryPendingIds };
                                delete remaining[smartCol.id];
                                return { smartSummaryPendingIds: remaining };
                            });
                        }

                        if (smartCountRunsByCollection.get(smartCol.id)?.runId === runId) {
                            smartCountRunsByCollection.delete(smartCol.id);
                        }

                        await delay(SMART_COUNT_YIELD_MS);
                    }
                    if (wasSuperseded) {
                        if (isAuthoritative) {
                            if (refreshGeneration !== initializationGeneration) {
                                throw new Error(COLLECTION_SUMMARIES_SUPERSEDED_ERROR);
                            }
                            await get().refreshSmartCounts({ ...options, delayMs: undefined });
                            return;
                        }
                        if (isAuthoritative) {
                            throw new Error('Smart collection summary refresh was superseded before it completed.');
                        }
                    }
                } catch (e) {
                    if (runId > 0) {
                        const ownedIds = smartCols
                            .filter((collection) => smartCountRunsByCollection.get(collection.id)?.runId === runId)
                            .map((collection) => collection.id);
                        if (ownedIds.length > 0) {
                            set((state) => {
                                const remaining = { ...state.smartSummaryPendingIds };
                                ownedIds.forEach((id) => delete remaining[id]);
                                return { smartSummaryPendingIds: remaining };
                            });
                            ownedIds.forEach((id) => smartCountRunsByCollection.delete(id));
                        }
                    }
                    if (options.signal?.aborted) throw e;
                    console.error('[CollectionStore] Failed to refresh smart counts', e);
                    if (isAuthoritative) throw e;
                }
            },

            setCollections: (cols) => {
                set((state) => {
                    const nextCollections = typeof cols === 'function' ? cols(state.collections) : cols;

                    if (nextCollections !== state.collections) {
                        invalidateCollectionRefreshes();
                        if (nextCollections.some((collection) => collection.countState === 'pending')) {
                            pendingOrdinaryCounts = { generation: initializationGeneration, revision: collectionRefreshRunId };
                        }
                    }

                    return { collections: nextCollections };
                });
                void get().refreshPendingOrdinaryCounts();
            },

            prepareInitialization: async () => {
                if (preparationPromise) return preparationPromise;

                preparationPromise = prepareCollectionStorage();
                try {
                    await preparationPromise;
                } catch (error) {
                    preparationPromise = null;
                    throw error;
                }
            },

            invalidateInitialization: () => {
                invalidateCollectionRefreshes();
                pendingOrdinaryCounts = null;
                pendingSmartRefresh = null;
                thumbnailRefreshRunId += 1;
                smartCountRunId += 1;
                smartCountRunsByCollection.clear();
                onDemandSmartIds.clear();
                initializationGeneration += 1;
                set({
                    initializationError: false,
                    thumbnailHydrationPendingIds: {},
                    smartSummaryPendingIds: {},
                });
                return initializationGeneration;
            },

            getInitializationGeneration: () => initializationGeneration,

            finishInitializationHydration: (generation, authoritativeSummaries = false) => {
                if (generation !== initializationGeneration || !get().isLoaded || initialHydrationCompleted) return;

                if (authoritativeSummaries) {
                    pendingInitialHydrationGeneration = null;
                    initialHydrationCompleted = true;
                    return;
                }
                if (pendingInitialHydrationGeneration === generation) return;

                pendingInitialHydrationGeneration = generation;
                const thumbnailHydration = Promise.resolve(get().refreshCollectionThumbnails());
                const smartHydration = Promise.resolve(
                    get().refreshSmartCounts({
                        includeArchived: false,
                        delayMs: STARTUP_SMART_COUNT_DELAY_MS,
                        includeThumbnails: false,
                    })
                ).then(() => {
                    if (generation !== initializationGeneration || pendingInitialHydrationGeneration !== generation) return;
                    return get().refreshSmartCounts({
                        includeArchived: false,
                        delayMs: 500,
                        markPending: true,
                    });
                });

                void Promise.all([thumbnailHydration, smartHydration])
                    .then(() => {
                        if (generation === initializationGeneration && pendingInitialHydrationGeneration === generation) {
                            pendingInitialHydrationGeneration = null;
                            initialHydrationCompleted = true;
                        }
                    })
                    .catch((error) => {
                        if (pendingInitialHydrationGeneration === generation) {
                            pendingInitialHydrationGeneration = null;
                        }
                        console.error('[CollectionStore] Failed to finish initial hydration', error);
                    });
            },

            initialize: async (options = {}) => {
                const generation = options.generation ?? initializationGeneration;
                if (generation !== initializationGeneration) return false;
                if (get().isLoaded) {
                    if (!options.deferHydration) get().finishInitializationHydration(generation);
                    return true;
                }
                if (initPromise && initPromiseGeneration === generation) return initPromise;

                const initialization = (async (): Promise<boolean> => {
                    const startedAt = performance.now();
                    const finishDiagnostics = startupDiagnostics.start('collections');
                    try {
                        await get().prepareInitialization();
                        if (generation !== initializationGeneration) {
                            finishDiagnostics('cancelled');
                            return false;
                        }

                        const loadStartedAt = performance.now();
                        await get().refreshCollections(false, {
                            includeThumbnails: false,
                            scheduleSmartRefresh: false,
                            consistency: 'authoritative',
                        });
                        console.info(`[Startup] collection load completed in ${Math.round(performance.now() - loadStartedAt)}ms`);
                        if (generation !== initializationGeneration) {
                            finishDiagnostics('cancelled');
                            return false;
                        }

                        set({ isLoaded: true, initializationError: false });
                        finishDiagnostics();
                        console.info(`[Startup] Collection initialization completed in ${Math.round(performance.now() - startedAt)}ms`);
                        if (!options.deferHydration) get().finishInitializationHydration(generation);
                        return true;
                    } catch (error) {
                        if (generation !== initializationGeneration) {
                            finishDiagnostics('cancelled');
                            return false;
                        }

                        finishDiagnostics('failed');
                        console.error('[CollectionStore] Failed to initialize', error);
                        set({ initializationError: true });
                        throw error;
                    }
                })();
                initPromise = initialization;
                initPromiseGeneration = generation;
                try {
                    return await initialization;
                } finally {
                    if (initPromise === initialization) {
                        initPromise = null;
                        initPromiseGeneration = null;
                    }
                }
            },
        }),
        { name: 'CollectionStore' }
    )
);

// Turning hide mode on or off changes which images the counts include, so they are read again.
// Going back to blur brings the cached smart counts back with the refreshed rows. Settings that
// are not loaded yet decide nothing; the load itself is a change and is handled here.
const hidesPrivateImages = (state: ReturnType<typeof useSettingsStore.getState>) =>
    countsHidePrivateImages({ privacyEnabled: state.privacyEnabled, maskingMode: state.settings.maskingMode });

useSettingsStore.subscribe((state, previous) => {
    if (!state.isLoaded || hidesPrivateImages(state) === hidesPrivateImages(previous)) return;
    const collections = useCollectionStore.getState();
    collections.invalidatePrivacyScopedCounts(hidesPrivateImages(previous));
    if (collections.isLoaded) void collections.refreshCollections();
});
