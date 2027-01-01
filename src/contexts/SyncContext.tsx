import * as React from 'react';
import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useRef, useState, ReactNode } from 'react';
import { useSettings } from './SettingsContext';
import { useToast } from '../hooks/useToast';
import { getLiveWatchSummaryMessage, useLibraryStore, type SyncProgress } from '../stores/libraryStore';
import { useCollectionStore } from '../stores/collectionStore';
import { useSearchStore } from '../stores/searchStore';
import { useQueryClient } from '@tanstack/react-query';
import { useSettingsStore } from '../stores/settingsStore';
import { AppSettings, FacetType, InvokeDbSnapshotState, InvokeOwnerDiscovery, InvokeOwnerSelection, MetadataRefreshScope } from '../types';
import {
    getInvokeDbSnapshotForScope,
    INVOKE_BOARD_OWNER_SCHEMA_VERSION,
    isInvokeBoardOwnerSnapshotCurrent,
    isInvokeDbSnapshotCurrent,
    isInvokeDbSnapshotScopeCurrent,
    isInvokeImportSchemaCurrent,
    isInvokeSourceFingerprintCurrent,
    readInvokeDbSnapshotState,
    upsertInvokeDbSnapshot,
} from '../services/invoke/dbSnapshot';
import { isSameInvokePath } from '../services/invoke/pathIdentity';
import {
    debugLiveWatchPerf,
    elapsedMs,
    infoLiveWatchPerf,
    InvokeLiveWatchPerfContext,
    liveWatchNow,
    TargetedLiveSyncPerfContext,
} from '../utils/liveWatchPerf';
import { classifyImportFailure, logLiveWatchRepairStopped, type LiveImportFailureKind } from '../utils/liveWatchFailureLog';
import { isBrowserMockMode } from '../services/runtime';
import { createLiveFacetRefreshQueue } from '../utils/liveFacetRefreshQueue';
import { TouchedFacetResources } from '../utils/touchedFacetTypes';
import { refreshStartupFacetCache } from '../utils/startupFacetRefresh';
import {
    rebuildFacetCache,
    rebuildFacetCacheIncrementalBatchStrict,
    rebuildFacetCacheStrict,
    refreshFacetCacheForResourcesStrict,
} from '../services/db/imageRepo';
import { processTargetedFiles } from '../services/importService';
import { scanForOrphans } from '../services/invoke/orphanScanner';
import { appRepository } from '../services/repository';
import { watcherService } from '../services/WatcherService';
import { DEFAULT_APP_SETTINGS } from '../constants/defaultSettings';
import { settingsPersistenceCoordinator } from '../utils/settingsPersistenceCoordinator';
import { invalidateInvokeReferenceQueries } from '../services/db/invokeReferenceRepo';
import {
    discoverInvokeOwners,
    inspectInvokeConnection,
    invalidateInvokeSourceDatabase,
    readInvokeSourceFingerprint,
    resolveInvokePaths,
} from '../services/invoke/connection';
import {
    getInvokeConnectionDraft,
    isSameInvokeConnectionDraft,
    isSameInvokeConnectionSource,
    isSameInvokeOwnerSelection,
    type InvokeConnectionDraft,
} from '../services/invoke/connectionDraft';
import { ensureAssetPathAccessible, revokeLibraryGrant } from '../services/assetScope';
import { measureStartupPhase, startupDiagnostics } from '../utils/startupDiagnostics';
import { applyInvokeOwnerScope, refreshInvokeOwnerVisibility } from '../services/invoke/ownerScope';
import { throwIfInvokeAborted } from '../services/invoke/abort';
import { describeInvokeRepairDecision } from '../services/invoke/repairDecision';
import { clearCollectionOwnerScopeCaches } from '../services/db/collectionRepo';
import { getMaintenanceCounts } from '../services/db/maintenanceRepo';
import { clearLibraryStatsCache } from '../services/db/searchRepo';
import { isInvokeSyncScopeSelectionCurrent, resolveInvokeSyncScope, type InvokeSyncScope } from '../services/invoke/syncScope';
import { isSameInvokeSyncScope, readTrustedInvokeOwnerScope } from '../services/invoke/trustedOwnerScope';
import { useInvokeOwnerScopeStore, type InvokeOwnerScopeState, type InvokeOperationState } from '../stores/invokeOwnerScopeStore';
import { commands } from '../bindings';
import type { InvokeScopeCacheBuildClaim, InvokeScopeCacheRepairPlan } from '../bindings';
import { unwrap } from '../utils/spectaUtils';
import { invokeSyncTrace } from '../utils/invokeSyncTrace';

export type { InvokeOwnerScopeState } from '../stores/invokeOwnerScopeStore';

const updateInvokeOperation = (id: symbol, patch: Partial<InvokeOperationState>): void => {
    useInvokeOwnerScopeStore.getState().setOperation((previous) => (previous?.id === id ? { ...previous, ...patch } : previous));
};

type OwnerCacheRepairKind = 'startup' | 'idle' | 'catch-up' | 'switch';

// Imports and syncs must be quiet this long before the owner cache is repaired in the background.
const OWNER_CACHE_IDLE_REPAIR_DELAY_MS = 30_000;

const FULL_INVOKE_SCOPE_CACHE_REPAIR: InvokeScopeCacheRepairPlan = {
    action: 'full',
    resources: {
        checkpoints: [],
        loras: [],
        embeddings: [],
        hypernetworks: [],
        controlNets: [],
        ipAdapters: [],
        tools: [],
    },
    facetTypes: [],
    collectionsDirty: true,
};

const resolveInvokeScopeCacheRepair = (repair: InvokeScopeCacheRepairPlan | undefined): InvokeScopeCacheRepairPlan =>
    repair ?? FULL_INVOKE_SCOPE_CACHE_REPAIR;

const abortInvokeScopeCacheClaim = async (claim: InvokeScopeCacheBuildClaim, context: string): Promise<void> => {
    if (claim.cacheRepair.action === 'restored') return;
    try {
        await unwrap(
            commands.abortActiveInvokeScopeCacheBuild({
                scopeKey: claim.scopeKey,
                generation: claim.generation,
            })
        );
    } catch (abortError) {
        console.warn(`[InvokeAI] Failed to release an abandoned cache build claim (${context}).`, abortError);
    }
};

interface StartInvokeSyncOptions {
    syncFavorites?: boolean;
    syncBoards?: boolean;
    starredAs?: 'favorite' | 'pin' | 'both' | 'none';
    mode?: 'manual' | 'startup' | 'live';
    afterTimestamp?: number | null;
    importIntermediates?: boolean;
    importOrphans?: boolean;
    perfContext?: InvokeLiveWatchPerfContext;
}

interface RunInvokeSyncOptions extends StartInvokeSyncOptions {
    ownerTransitionToken?: symbol;
    skipStartupSnapshot?: boolean;
    controller?: AbortController;
}

export type InvokeSyncOutcome =
    | { status: 'completed' }
    | { status: 'queued' }
    | { status: 'blocked' | 'busy' | 'source_unavailable' | 'aborted' | 'failed'; message?: string };

export type InvokeConnectionApplyOutcome = InvokeSyncOutcome & { viewCommitted: boolean };
export interface ApplyInvokeConnectionOptions {
    onAccepted?: () => void;
}

interface ActiveInvokeSyncRun {
    scope: InvokeSyncScope;
    mode: NonNullable<StartInvokeSyncOptions['mode']>;
    promise: Promise<InvokeSyncOutcome>;
}

interface InvokeOwnerTransition {
    rootPath: string;
    token: symbol;
    appliesConfiguration?: boolean;
    // Settles when the switch has finished, whatever its outcome.
    done: Promise<void>;
}

const mergePendingInvokePerfContext = (
    current: InvokeLiveWatchPerfContext | null,
    incoming?: InvokeLiveWatchPerfContext
): InvokeLiveWatchPerfContext | null => {
    if (!incoming) {
        return current;
    }

    if (!current) {
        return {
            ...incoming,
            mergedCycleCount: incoming.mergedCycleCount ?? 1,
        };
    }

    return {
        ...incoming,
        cycleId: current.cycleId,
        firstEventAt: Math.min(current.firstEventAt, incoming.firstEventAt),
        lastEventAt: Math.max(current.lastEventAt, incoming.lastEventAt),
        eventCount: current.eventCount + incoming.eventCount,
        pathCount: current.pathCount + incoming.pathCount,
        mergedCycleCount: current.mergedCycleCount! + (incoming.mergedCycleCount ?? 1),
    };
};

const mergePendingTargetedPerfContext = (
    current: TargetedLiveSyncPerfContext | null,
    incoming?: TargetedLiveSyncPerfContext
): TargetedLiveSyncPerfContext | null => {
    if (!incoming) {
        return current;
    }

    if (!current) {
        return {
            ...incoming,
            mergedCycleCount: incoming.mergedCycleCount ?? 1,
        };
    }

    return {
        ...incoming,
        cycleId: current.cycleId,
        source: current.source,
        firstEventAt: Math.min(current.firstEventAt, incoming.firstEventAt),
        lastEventAt: Math.max(current.lastEventAt, incoming.lastEventAt),
        eventCount: current.eventCount + incoming.eventCount,
        pathCount: current.pathCount + incoming.pathCount,
        mergedCycleCount: current.mergedCycleCount! + (incoming.mergedCycleCount ?? 1),
    };
};

interface InvokeOwnerAdmission {
    rootPath: string;
    allowed: boolean;
    scope?: InvokeSyncScope;
    reason?: string;
    sourceFactsReconciled?: boolean;
    boardOwnersReconciled?: boolean;
    // Content changes already applied during preparation, consumed by the next successful sync.
    hasPreparationChanges?: boolean;
    boardScopeWarning?: string;
    cacheRepair?: InvokeScopeCacheRepairPlan;
    offline?: boolean;
    // A user switch showed the target's restored cache before repairing it (#530); the repair
    // starts once the switch's catch-up has finished.
    cacheRepairDeferred?: boolean;
}

interface SyncContextType {
    applyInvokeConnection: (draft: InvokeConnectionDraft, options?: ApplyInvokeConnectionOptions) => Promise<InvokeConnectionApplyOutcome>;
    startInvokeSync: (options?: StartInvokeSyncOptions) => Promise<InvokeSyncOutcome>;
    startTargetedLiveSync: (paths: string[], perfContext?: TargetedLiveSyncPerfContext) => Promise<TargetedLiveSyncResult>;
    cancelSync: () => void;
    syncStatus: 'idle' | 'syncing' | 'complete' | 'error';
    syncState: {
        status: 'idle' | 'syncing' | 'complete' | 'error';
        progress: { current: number; total: number; message?: string };
    };
    isLiveSyncing: boolean;
    isInvokeSyncActive: boolean;
    setIsLiveSyncing: (val: boolean) => void;
    cleanLibrary: () => Promise<void>;
    invokeOwnerScopeState: InvokeOwnerScopeState;
    selectInvokeOwnerScope: (selection: InvokeOwnerSelection) => Promise<boolean>;
    retryInvokeOwnerScope: () => Promise<boolean>;
    /** Resolves once no background startup cache repair is running; never rejects. */
    waitForOwnerCacheRepair: () => Promise<void>;
    /** Repairs and commits the owner cache after an import; false when the scope is not ready or it failed. */
    repairOwnerCacheAfterImport: () => Promise<boolean>;
}

const SyncContext = createContext<SyncContextType | undefined>(undefined);

export interface TargetedLiveSyncResult {
    handledPaths: string[];
    failedPaths: string[];
    importedCount: number;
    /** Why the first path in `failedPaths` failed, as a fixed kind (never the error text). */
    failureKind?: LiveImportFailureKind;
}

export const SyncProvider: React.FC<{
    children: ReactNode;
    onSyncComplete?: (scope: MetadataRefreshScope) => void | Promise<void>;
    onInvokeContentChanged?: () => void | Promise<void>;
}> = ({ children, onSyncComplete, onInvokeContentChanged }) => {
    const { settings, settingsRef, setSettings, isLoaded: settingsLoaded } = useSettings();
    const { addToast } = useToast();
    const queryClient = useQueryClient();
    const refreshCollections = useCollectionStore((s) => s.refreshCollections);
    const refreshCollectionThumbnails = useCollectionStore((s) => s.refreshCollectionThumbnails);
    const refreshSmartCounts = useCollectionStore((s) => s.refreshSmartCounts);

    useEffect(() => {
        if (!invokeSyncTrace.enabled) return;
        invokeSyncTrace.observeOperation(useInvokeOwnerScopeStore.getState().operation);
        const unsubscribe = useInvokeOwnerScopeStore.subscribe((state, previous) => {
            if (state.operation !== previous.operation) invokeSyncTrace.observeOperation(state.operation);
        });
        return () => {
            unsubscribe();
            invokeSyncTrace.dispose();
        };
    }, []);

    // Zustand State
    const syncStatus = useLibraryStore((s) => s.syncStatus);
    const setSyncStatus = useLibraryStore((s) => s.setSyncStatus);
    // syncProgress is used internally in startInvokeSync but not exposed in Context
    const syncProgress = useLibraryStore((s) => s.syncProgress);
    const setSyncProgress = useLibraryStore((s) => s.setSyncProgress);
    const setInvokeSyncActivityKind = useLibraryStore((s) => s.setInvokeSyncActivityKind);
    const isLiveSyncing = useLibraryStore((s) => s.isLiveSyncing);
    const setIsLiveSyncing = useLibraryStore((s) => s.setIsLiveSyncing);
    const setSyncAbortController = useLibraryStore((s) => s.setSyncAbortController);
    const cancelSyncAction = useLibraryStore((s) => s.cancelSync);
    const startLiveWatchSession = useLibraryStore((s) => s.startLiveWatchSession);
    const updateLiveWatchSession = useLibraryStore((s) => s.updateLiveWatchSession);
    const reportLiveImagesReceived = useLibraryStore((s) => s.reportLiveImagesReceived);

    const isLiveSyncingRef = useRef(false);
    const pendingInvokeLiveSyncRef = useRef(false);
    const pendingInvokeLivePerfRef = useRef<InvokeLiveWatchPerfContext | null>(null);
    const pendingTargetedPathsRef = useRef<Set<string>>(new Set());
    const pendingTargetedPerfRef = useRef<TargetedLiveSyncPerfContext | null>(null);
    const targetedLiveDrainPromiseRef = useRef<Promise<TargetedLiveSyncResult> | null>(null);
    const invokeOwnerScopeState = useInvokeOwnerScopeStore((state) => state.ownerScopeState);
    const setInvokeOwnerScopeState = useInvokeOwnerScopeStore((state) => state.setOwnerScopeState);
    const [isInvokeSyncActive, setIsInvokeSyncActive] = useState(false);
    const ownerScopePromiseRef = useRef<{
        rootPath: string;
        promise: Promise<InvokeOwnerAdmission>;
    } | null>(null);
    const ownerTransitionRef = useRef<InvokeOwnerTransition | null>(null);
    const ownerScopeAdmissionRef = useRef<InvokeOwnerAdmission | null>(null);
    // Admissions whose preparation changes a sync has already reported. The same admission object
    // is cached in ownerScopeAdmissionRef and may be captured as previousAdmission for a restore,
    // so "consumed" must stay per object; a WeakSet records it without mutating the admission.
    const consumedPreparationAdmissionsRef = useRef(new WeakSet<InvokeOwnerAdmission>());
    const sourceConnectionRootRef = useRef<string | undefined>(undefined);
    const activeInvokeSyncScopeRef = useRef<InvokeSyncScope | null>(null);
    const pendingInvokeViewReadyAnnouncementRootRef = useRef<string | null>(null);
    const runInvokeSyncRef = useRef<(options?: RunInvokeSyncOptions) => Promise<InvokeSyncOutcome>>(async () => ({
        status: 'failed',
        message: 'InvokeAI synchronization is not ready.',
    }));
    const applyInvokeConnectionRef = useRef<SyncContextType['applyInvokeConnection']>(async () => ({
        status: 'busy',
        viewCommitted: false,
    }));
    const activeInvokeSyncRunRef = useRef<ActiveInvokeSyncRun | null>(null);
    // A startup cache repair that runs after the library is shown (#430). Work that claims the
    // cache or writes images waits for it; an owner-scope change aborts it first.
    // `idle` repairs follow imports and give way to them; `startup` repairs follow the startup
    // preparation and `catch-up` repairs an InvokeAI catch-up of the same scope, and both give way
    // to Live Watch; `switch` repairs build a newly switched scope's cache, so imports wait for them.
    // `scope` and `draft` identify the cache it builds, so a switch to that same cache can reuse it (#533).
    // `stoppableByLiveImport` is false when this repair, or one it chains after, is a switch repair.
    const backgroundOwnerCacheRepairRef = useRef<{
        promise: Promise<void>;
        controller: AbortController;
        kind: OwnerCacheRepairKind;
        stoppableByLiveImport: boolean;
        scope?: InvokeSyncScope;
        draft: InvokeConnectionDraft;
    } | null>(null);
    const ownerCacheIdleRepairTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // Set while an owner-cache repair has failed this session. Its dirty items are still in the
    // claim plan, so a sync that refreshes only its own changes must not commit over them.
    const ownerCacheRepairFailedRef = useRef(false);
    // Thumbnail writes dirty the cache a repair is building and get its commit rejected, so
    // thumbnail healing pauses while any repair after the library is shown runs. Counted because
    // repairs can overlap; always released in `finally`, and reset on unmount.
    const ownerCacheRepairCountRef = useRef(0);
    // Holds the filter counts and thumbnail healing from a deferred switch's publish until its
    // repair takes its own hold (#530).
    const deferredOwnerRepairHoldRef = useRef<(() => void) | null>(null);
    // Returns the release, which is safe to call more than once.
    const holdThumbnailsForRepair = useCallback((): (() => void) => {
        ownerCacheRepairCountRef.current += 1;
        useLibraryStore.getState().setOwnerCacheRepairing(true);
        // The sidebar's statistics and count scans are held until the repair ends. Cancelling any
        // already in flight keeps their last values and stops a failure from being cached as an error.
        void queryClient.cancelQueries({ queryKey: ['libraryStats'] });
        let released = false;
        return () => {
            if (released) return;
            released = true;
            ownerCacheRepairCountRef.current = Math.max(0, ownerCacheRepairCountRef.current - 1);
            if (ownerCacheRepairCountRef.current === 0) {
                useLibraryStore.getState().setOwnerCacheRepairing(false);
            }
        };
    }, [queryClient]);
    const withThumbnailsPausedForRepair = useCallback(
        async <T,>(repair: () => Promise<T>): Promise<T> => {
            const release = holdThumbnailsForRepair();
            try {
                return await repair();
            } finally {
                release();
            }
        },
        [holdThumbnailsForRepair]
    );
    useEffect(
        () => () => {
            if (ownerCacheIdleRepairTimerRef.current) clearTimeout(ownerCacheIdleRepairTimerRef.current);
            ownerCacheIdleRepairTimerRef.current = null;
            backgroundOwnerCacheRepairRef.current?.controller.abort();
            ownerCacheRepairCountRef.current = 0;
            useLibraryStore.getState().setOwnerCacheRepairing(false);
        },
        []
    );
    const waitForBackgroundOwnerCacheRepair = useCallback(async () => {
        while (backgroundOwnerCacheRepairRef.current) {
            await backgroundOwnerCacheRepairRef.current.promise;
        }
    }, []);
    // Imports and syncs write images, which would reject an idle repair's commit; they stop it
    // instead of waiting out the recount. Other imports wait for a startup repair; Live Watch stops
    // it too (`stopOwnerCacheRepairForLiveImport`).
    const abortIdleOwnerCacheRepair = useCallback(() => {
        const running = backgroundOwnerCacheRepairRef.current;
        if (running?.kind === 'idle') running.controller.abort();
    }, []);
    // Live Watch also stops startup and catch-up repairs of the current scope: waiting them out
    // held new files for minutes. The idle repair after the import redoes them. Returns whether a
    // repair was stopped.
    const stopOwnerCacheRepairForLiveImport = useCallback((): boolean => {
        const running = backgroundOwnerCacheRepairRef.current;
        if (!running?.stoppableByLiveImport || running.kind === 'switch' || running.controller.signal.aborted) return false;
        logLiveWatchRepairStopped(running.kind);
        running.controller.abort();
        return true;
    }, []);
    const startPendingInvokeLiveRerun = useCallback(() => {
        if (
            !pendingInvokeLiveSyncRef.current ||
            useInvokeOwnerScopeStore.getState().ownerScopeState.status === 'error' ||
            ownerScopePromiseRef.current ||
            ownerTransitionRef.current ||
            activeInvokeSyncRunRef.current ||
            backgroundOwnerCacheRepairRef.current
        ) {
            return;
        }

        const pendingPerfContext = pendingInvokeLivePerfRef.current;
        pendingInvokeLiveSyncRef.current = false;
        pendingInvokeLivePerfRef.current = null;
        debugLiveWatchPerf('Invoke live rerun starting', {
            cycleId: pendingPerfContext?.cycleId,
            eventCount: pendingPerfContext?.eventCount,
            pathCount: pendingPerfContext?.pathCount,
            mergedCycleCount: pendingPerfContext?.mergedCycleCount ?? 1,
        });
        void runInvokeSyncRef.current({ mode: 'live', perfContext: pendingPerfContext || undefined });
    }, []);
    const incrementFacetCacheVersion = useCallback(() => {
        useLibraryStore.getState().incrementFacetCacheVersion();
    }, []);
    const liveFacetRefreshQueueRef = useRef(
        createLiveFacetRefreshQueue({
            runIncremental: async (facetTypes: FacetType[]) => {
                return await rebuildFacetCacheIncrementalBatchStrict(facetTypes);
            },
            runResourceIncremental: async (resources: TouchedFacetResources) => {
                return await refreshFacetCacheForResourcesStrict(resources);
            },
            runFullFallback: async () => {
                return await rebuildFacetCacheStrict();
            },
            onRefreshApplied: incrementFacetCacheVersion,
        })
    );

    const queueLiveFacetRefresh = useCallback(
        (
            facetTypes: FacetType[],
            meta: {
                source: 'generic' | 'invoke';
                cycleId?: string;
                changedImageCount?: number;
            },
            resources?: TouchedFacetResources
        ) => {
            return liveFacetRefreshQueueRef.current.queue(facetTypes, meta, resources);
        },
        []
    );

    // Shows the owner scope's current cache: gallery and reference queries, collections and
    // maintenance counts. The facet and collection caches are repaired separately.
    const publishOwnerScopeView = useCallback(
        async (generation: number, assertCurrentCollections: () => void, traceOperationId?: symbol, retainThumbnails = false) => {
            incrementFacetCacheVersion();
            const [, , , , , maintenanceCounts] = await Promise.all([
                invokeSyncTrace.measure(traceOperationId, 'gallery', () => queryClient.invalidateQueries({ queryKey: ['images'] })),
                queryClient.invalidateQueries({ queryKey: ['libraryStats'] }),
                queryClient.invalidateQueries({ queryKey: ['parameterRanges'] }),
                invokeSyncTrace.measure(traceOperationId, 'references', () => invalidateInvokeReferenceQueries(queryClient)),
                invokeSyncTrace.measure(traceOperationId, 'collections', () =>
                    measureStartupPhase('collections', async () => {
                        if (!useCollectionStore.getState().isLoaded) {
                            const published = await useCollectionStore.getState().initialize({
                                generation,
                                deferHydration: true,
                            });
                            if (!published) throw new Error('Collection initialization was superseded.');
                        } else {
                            await refreshCollections(false, {
                                includeThumbnails: false,
                                retainThumbnails,
                                scheduleSmartRefresh: false,
                                consistency: 'authoritative',
                            });
                        }
                    })
                ),
                measureStartupPhase('maintenance-counts', getMaintenanceCounts),
            ]);
            assertCurrentCollections();
            useLibraryStore.getState().setMaintenanceCounts(maintenanceCounts);
        },
        [incrementFacetCacheVersion, queryClient, refreshCollections]
    );

    const refreshAfterOwnerScopeChange = useCallback(
        async (
            maxAttempts: 1 | 2 = 2,
            signal?: AbortSignal,
            isBackgroundRepair = false,
            // Called once the claim is known to need a build, for a repair that did not hold the
            // library back while it only looked.
            onBuildStart?: () => void
        ): Promise<InvokeScopeCacheRepairPlan> => {
            if (!isBackgroundRepair && backgroundOwnerCacheRepairRef.current) {
                // A background repair holds the cache claim; stop it so this refresh can claim.
                backgroundOwnerCacheRepairRef.current.controller.abort();
                await waitForBackgroundOwnerCacheRepair();
            }
            const traceOperationId = useInvokeOwnerScopeStore.getState().operation?.id;
            const generation = useCollectionStore.getState().getInitializationGeneration();
            const assertCurrentCollections = () => {
                throwIfInvokeAborted(signal);
                if (generation !== useCollectionStore.getState().getInitializationGeneration()) {
                    throw new Error('Collection initialization was superseded.');
                }
            };
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                assertCurrentCollections();
                const refreshStartedAt = performance.now();
                const claim = await invokeSyncTrace.measure(traceOperationId, 'cache-claim', () =>
                    unwrap(commands.beginActiveInvokeScopeCacheBuild())
                );
                const cacheRepair = claim.cacheRepair;
                const finishCache = startupDiagnostics.start('owner-cache', cacheRepair.action, attempt + 1);
                const requiresCacheBuild = cacheRepair.action !== 'restored';
                if (isBackgroundRepair && !requiresCacheBuild) {
                    // Another writer already committed this cache: nothing is dirty, so the view
                    // published before this repair started is current.
                    finishCache();
                    ownerCacheRepairFailedRef.current = false;
                    return cacheRepair;
                }
                onBuildStart?.();
                try {
                    assertCurrentCollections();
                    clearLibraryStatsCache();
                    const resourceCount = Object.values(cacheRepair.resources).reduce((total, names) => total + names.length, 0);
                    const resourceFacetTypes = Object.entries(cacheRepair.resources)
                        .filter(([, names]) => names.length > 0)
                        .map(([facetType]) => facetType);
                    const facetTypes = Array.from(new Set([...cacheRepair.facetTypes, ...(resourceCount > 64 ? resourceFacetTypes : [])]));
                    if (requiresCacheBuild) {
                        if (cacheRepair.action === 'full') {
                            await clearCollectionOwnerScopeCaches();
                            assertCurrentCollections();
                            await invokeSyncTrace.measure(traceOperationId, 'facet-cache', () =>
                                measureStartupPhase('facets', () => rebuildFacetCacheStrict({ signal }), null, signal)
                            );
                        } else {
                            if (resourceCount > 0 && resourceCount <= 64) {
                                await invokeSyncTrace.measure(traceOperationId, 'facet-cache', () =>
                                    measureStartupPhase(
                                        'facets',
                                        () => refreshFacetCacheForResourcesStrict(cacheRepair.resources, { signal }),
                                        null,
                                        signal
                                    )
                                );
                                assertCurrentCollections();
                            }
                            if (facetTypes.length > 0) {
                                await invokeSyncTrace.measure(traceOperationId, 'facet-cache', () =>
                                    measureStartupPhase(
                                        'facets',
                                        () => rebuildFacetCacheIncrementalBatchStrict(facetTypes, { signal }),
                                        null,
                                        signal
                                    )
                                );
                                assertCurrentCollections();
                            }
                            // A background repair keeps the saved counts showing while it recounts: its
                            // live collection rows were restored from this scope's own snapshot, and the
                            // recount below overwrites every smart count before the commit.
                            if (cacheRepair.collectionsDirty && !isBackgroundRepair) {
                                await clearCollectionOwnerScopeCaches();
                            }
                        }
                    }
                    assertCurrentCollections();
                    // Only a background repair keeps the last thumbnails: nobody's visibility changed.
                    await publishOwnerScopeView(generation, assertCurrentCollections, traceOperationId, isBackgroundRepair);
                    // The filter lists are current now, so the panel can read them while the collections
                    // are recounted. Another repair still holding them refreshes them again first.
                    if (isBackgroundRepair && ownerCacheRepairCountRef.current === 1) {
                        useLibraryStore.getState().releaseFacetsDuringRepair();
                    }
                    if (cacheRepair.action === 'full' || cacheRepair.collectionsDirty) {
                        await invokeSyncTrace.measure(traceOperationId, 'previews', () =>
                            measureStartupPhase(
                                'collections',
                                async () => {
                                    // Both loops must have stopped before this settles: a loop still inside a
                                    // query when the other rejects would otherwise write after the caller has
                                    // moved on to another scope.
                                    const results = await Promise.allSettled([
                                        refreshSmartCounts({
                                            includeArchived: true,
                                            includePromptSearch: true,
                                            consistency: 'authoritative',
                                            signal,
                                        }),
                                        refreshCollectionThumbnails(false, true, {
                                            consistency: 'authoritative',
                                            signal,
                                        }),
                                    ]);
                                    for (const result of results) {
                                        if (result.status === 'rejected') throw result.reason;
                                    }
                                },
                                null,
                                signal
                            )
                        );
                    }
                    assertCurrentCollections();
                    if (requiresCacheBuild) {
                        await invokeSyncTrace.measure(traceOperationId, 'cache-commit', () =>
                            unwrap(
                                commands.commitActiveInvokeScopeCache({
                                    scopeKey: claim.scopeKey,
                                    generation: claim.generation,
                                })
                            )
                        );
                    }
                    assertCurrentCollections();
                    useCollectionStore
                        .getState()
                        .finishInitializationHydration(generation, cacheRepair.action === 'full' || cacheRepair.collectionsDirty);
                    console.info('[InvokeAI] Library cache refresh completed.', {
                        action: cacheRepair.action,
                        resourceCount,
                        facetTypes,
                        collectionsDirty: cacheRepair.collectionsDirty,
                        elapsedMs: Math.round(performance.now() - refreshStartedAt),
                    });
                    finishCache();
                    ownerCacheRepairFailedRef.current = false;
                    return cacheRepair;
                } catch (error) {
                    finishCache(signal?.aborted ? 'cancelled' : 'failed', error);
                    if (requiresCacheBuild) {
                        ownerCacheRepairFailedRef.current = true;
                        await abortInvokeScopeCacheClaim(claim, 'owner-scope refresh');
                    }
                    const message = error instanceof Error ? error.message : String(error);
                    if (attempt + 1 < maxAttempts && message.includes('changed while it was being prepared')) {
                        continue;
                    }
                    throw error;
                }
            }
            throw new Error('Invoke owner cache changed repeatedly while it was being prepared.');
        },
        [publishOwnerScopeView, refreshCollectionThumbnails, refreshSmartCounts, waitForBackgroundOwnerCacheRepair]
    );

    // Shows the library on its current caches and repairs them afterwards (#430). The caller
    // decides this only when the live caches hold the shown scope's own values, so only derived
    // counts can lag. A user switch keeps no covers: the store still holds the previous scope's.
    const publishOwnerScopeWithBackgroundRepair = useCallback(
        async (signal?: AbortSignal, retainThumbnails = true) => {
            const traceOperationId = useInvokeOwnerScopeStore.getState().operation?.id;
            const generation = useCollectionStore.getState().getInitializationGeneration();
            const assertCurrentCollections = () => {
                throwIfInvokeAborted(signal);
                if (generation !== useCollectionStore.getState().getInitializationGeneration()) {
                    throw new Error('Collection initialization was superseded.');
                }
            };
            clearLibraryStatsCache();
            await publishOwnerScopeView(generation, assertCurrentCollections, traceOperationId, retainThumbnails);
            useCollectionStore.getState().finishInitializationHydration(generation, false);
        },
        [publishOwnerScopeView]
    );

    const startBackgroundOwnerCacheRepair = useCallback(
        (repair?: (signal: AbortSignal) => Promise<unknown>, kind: OwnerCacheRepairKind = 'startup') => {
            const controller = new AbortController();
            // An idle repair starts by checking whether anything is dirty and holds the library back
            // only once it has a build to do (it takes its own hold); startup repairs hold from the start.
            const hold = kind === 'idle' ? async <T,>(run: () => Promise<T>) => run() : withThumbnailsPausedForRepair;
            // Run after a repair already in progress rather than competing with it for the claim;
            // the newer one then sees whether that repair failed.
            const previous = backgroundOwnerCacheRepairRef.current;
            // The ref holds only the newest repair, so stopping it must stop the repairs it waits on.
            if (previous) controller.signal.addEventListener('abort', () => previous.controller.abort(), { once: true });
            const promise = hold(async () => {
                try {
                    await previous?.promise;
                    throwIfInvokeAborted(controller.signal);
                    await (repair ? repair(controller.signal) : refreshAfterOwnerScopeChange(2, controller.signal, true));
                } catch (error) {
                    // The cache stays dirty in the database, so the next start repairs it again.
                    ownerCacheRepairFailedRef.current = true;
                    if (controller.signal.aborted) {
                        console.info('[InvokeAI] Background library cache repair was stopped.', { kind });
                    } else {
                        console.warn('[InvokeAI] Background library cache repair did not finish.', error);
                    }
                } finally {
                    if (backgroundOwnerCacheRepairRef.current?.controller === controller) {
                        backgroundOwnerCacheRepairRef.current = null;
                    }
                    startPendingInvokeLiveRerun();
                }
            });
            backgroundOwnerCacheRepairRef.current = {
                promise,
                controller,
                kind,
                // Stopping a repair also stops the ones it chains after.
                stoppableByLiveImport: kind !== 'switch' && (previous?.stoppableByLiveImport ?? true),
                scope: useInvokeOwnerScopeStore.getState().ownerScopeState.scope,
                draft: getInvokeConnectionDraft(settingsRef.current),
            };
        },
        [refreshAfterOwnerScopeChange, settingsRef, startPendingInvokeLiveRerun, withThumbnailsPausedForRepair]
    );

    // Imports and syncs dirty the owner cache. One repair runs once they have been quiet for a
    // while, so a Live Watch burst gives one repair and the next start restores the cache instead
    // of repairing it (#539). A busy app waits another full period; a repair that fails or loses its
    // commit to a newer write is not retried here, because that write schedules its own.
    const scheduleOwnerCacheIdleRepairRef = useRef<() => void>(() => undefined);
    const scheduleOwnerCacheIdleRepair = useCallback(() => {
        if (isBrowserMockMode()) return;
        if (ownerCacheIdleRepairTimerRef.current) clearTimeout(ownerCacheIdleRepairTimerRef.current);
        ownerCacheIdleRepairTimerRef.current = setTimeout(() => {
            ownerCacheIdleRepairTimerRef.current = null;
            const ownerStore = useInvokeOwnerScopeStore.getState();
            // Without a ready InvokeAI view there is no owner cache to repair, and a switch or
            // first preparation repairs the cache itself.
            if (ownerStore.ownerScopeState.status !== 'ready') return;
            const library = useLibraryStore.getState();
            const busy =
                !!ownerScopePromiseRef.current ||
                !!ownerTransitionRef.current ||
                ownerStore.retainedOwnerScope !== null ||
                !!activeInvokeSyncRunRef.current ||
                pendingInvokeLiveSyncRef.current ||
                !!backgroundOwnerCacheRepairRef.current ||
                !!targetedLiveDrainPromiseRef.current ||
                pendingTargetedPathsRef.current.size > 0 ||
                library.isImporting ||
                library.isStartupCatchupPending ||
                // New images still waiting for thumbnails: each thumbnail write dirties the cache again,
                // so a repair now would be undone right after it commits.
                library.isBackgroundHealingActive ||
                library.backgroundHealingPaused;
            if (busy) {
                scheduleOwnerCacheIdleRepairRef.current();
                return;
            }
            // One attempt: a commit rejected by a newer write is followed by that write's own schedule.
            startBackgroundOwnerCacheRepair(async (signal) => {
                let release: (() => void) | undefined;
                try {
                    await refreshAfterOwnerScopeChange(1, signal, true, () => {
                        release ??= holdThumbnailsForRepair();
                    });
                } finally {
                    release?.();
                }
            }, 'idle');
        }, OWNER_CACHE_IDLE_REPAIR_DELAY_MS);
    }, [holdThumbnailsForRepair, refreshAfterOwnerScopeChange, startBackgroundOwnerCacheRepair]);
    useLayoutEffect(() => {
        scheduleOwnerCacheIdleRepairRef.current = scheduleOwnerCacheIdleRepair;
    }, [scheduleOwnerCacheIdleRepair]);
    useEffect(() => {
        if (isBrowserMockMode()) return;
        return useLibraryStore.subscribe((state, previous) => {
            if (!previous.isImporting && state.isImporting) abortIdleOwnerCacheRepair();
            else if (previous.isImporting && !state.isImporting) scheduleOwnerCacheIdleRepair();
        });
    }, [abortIdleOwnerCacheRepair, scheduleOwnerCacheIdleRepair]);

    // For startup catch-ups: owner preparation and its background repair both claim the cache that
    // an import would invalidate. Never call this from inside owner preparation.
    const waitForOwnerCacheRepair = useCallback(async () => {
        while (ownerScopePromiseRef.current || ownerTransitionRef.current || backgroundOwnerCacheRepairRef.current) {
            try {
                await ownerScopePromiseRef.current?.promise;
            } catch {
                // A failed preparation reports itself; the catch-up only needs it settled.
            }
            // A user switch from Settings builds the new user's cache; an import now would get its commit rejected.
            await ownerTransitionRef.current?.done;
            await waitForBackgroundOwnerCacheRepair();
        }
    }, [waitForBackgroundOwnerCacheRepair]);

    // The startup folder catch-up writes images, which dirties the owner cache. Repairing and
    // committing it here keeps the next start from repairing it again (#430).
    const repairOwnerCacheAfterImport = useCallback(async (): Promise<boolean> => {
        if (
            useInvokeOwnerScopeStore.getState().ownerScopeState.status !== 'ready' ||
            ownerScopePromiseRef.current ||
            ownerTransitionRef.current ||
            activeInvokeSyncRunRef.current
        ) {
            return false;
        }
        try {
            await withThumbnailsPausedForRepair(() => refreshAfterOwnerScopeChange(2));
            return true;
        } catch (error) {
            console.warn('[InvokeAI] Library cache repair after the startup import failed.', error);
            return false;
        }
    }, [refreshAfterOwnerScopeChange, withThumbnailsPausedForRepair]);

    const persistOwnerSelection = useCallback(
        async (
            selection: InvokeOwnerSelection | undefined,
            expectedRootPath: string,
            scope: InvokeSyncScope | null,
            repairedSnapshot?: AppSettings['invokeDbSnapshot']
        ) => {
            await settingsPersistenceCoordinator.run(async (permit) => {
                const current = useSettingsStore.getState().settings;
                if (current.invokeAiPath?.trim() !== expectedRootPath) {
                    throw new Error('InvokeAI path changed before owner selection could be saved.');
                }
                let invokeDbSnapshots = current.invokeDbSnapshots;
                if (current.invokeDbSnapshot) {
                    invokeDbSnapshots = upsertInvokeDbSnapshot(invokeDbSnapshots, current.invokeDbSnapshot);
                }
                if (repairedSnapshot) {
                    invokeDbSnapshots = upsertInvokeDbSnapshot(invokeDbSnapshots, repairedSnapshot);
                }
                const targetSnapshot =
                    repairedSnapshot ??
                    getInvokeDbSnapshotForScope(
                        {
                            invokeDbSnapshot: current.invokeDbSnapshot,
                            invokeDbSnapshots,
                        },
                        scope
                    );
                const nextSettings: AppSettings = {
                    ...current,
                    invokeOwnerSelection: selection,
                    lastSyncedAt: targetSnapshot?.lastSyncedAt ?? null,
                    invokeDbSnapshot: targetSnapshot,
                    invokeDbSnapshots,
                };
                await useSettingsStore.getState().flushSettings(nextSettings);
                const latest = useSettingsStore.getState().settings;
                if (
                    latest.invokeAiPath?.trim() !== expectedRootPath ||
                    !isSameInvokeOwnerSelection(latest.invokeOwnerSelection, current.invokeOwnerSelection)
                ) {
                    await useSettingsStore.getState().flushSettings(latest);
                    throw new Error('InvokeAI path or owner changed while owner selection was being saved.');
                }
                const committed = useSettingsStore.getState().rollbackSettings(permit, {
                    invokeOwnerSelection: selection,
                    lastSyncedAt: targetSnapshot?.lastSyncedAt ?? null,
                    invokeDbSnapshot: targetSnapshot,
                    invokeDbSnapshots,
                });
                if (!committed) {
                    throw new Error('Owner selection persistence permit expired before commit.');
                }
                // Selection handlers can immediately start catch-up in the same React event.
                // Keep the admission ref in lockstep with the committed Zustand state so that
                // the follow-up sync cannot re-discover against a render-stale selection.
                settingsRef.current = useSettingsStore.getState().settings;
            });
        },
        [settingsRef]
    );

    const applyDiscoveredOwnerScope = useCallback(
        async (
            discovery: InvokeOwnerDiscovery,
            requestedSelection?: InvokeOwnerSelection,
            persistSelection: boolean = false,
            rootPath: string = discovery.imagesRoot,
            forceRefresh: boolean = false,
            deferReady: boolean = false,
            signal?: AbortSignal,
            repairAfterCatchUp: boolean = false
        ): Promise<InvokeOwnerAdmission> => {
            const expectedSelection = settingsRef.current.invokeOwnerSelection;
            const isPreparationCurrent = () => {
                const current = useSettingsStore.getState().settings;
                return (
                    current.invokeAiPath?.trim() === rootPath && isSameInvokeOwnerSelection(current.invokeOwnerSelection, expectedSelection)
                );
            };
            const selection =
                requestedSelection && isSameInvokePath(requestedSelection.dbPath, discovery.dbPath) ? requestedSelection : undefined;
            const discoveryWithStaleOwner =
                selection?.mode === 'owner' && !discovery.owners.some((owner) => owner.ownerId === selection.ownerId)
                    ? {
                          ...discovery,
                          owners: [...discovery.owners, { ownerId: selection.ownerId, imageCount: 0, isStale: true }],
                      }
                    : discovery;

            throwIfInvokeAborted(signal);
            ownerScopeAdmissionRef.current = null;
            const scope = resolveInvokeSyncScope(discovery, selection);
            const targetSnapshot = getInvokeDbSnapshotForScope(settingsRef.current, scope);
            const sourceFingerprint =
                scope === null
                    ? undefined
                    : await measureStartupPhase('owner-fingerprint', () => readInvokeSourceFingerprint(rootPath, scope));
            throwIfInvokeAborted(signal);
            // All users has no cross-owner visibility boundary: a current saved view
            // can catch up ordinary source changes incrementally after admission.
            // Keep its old fingerprint until catch-up succeeds, and retain full
            // reconciliation for owner views, upgrades, unknown state and repair.
            const canCatchUpAllUsers =
                scope?.mode === 'all' &&
                !forceRefresh &&
                isInvokeDbSnapshotScopeCurrent(targetSnapshot, scope) &&
                targetSnapshot?.sourceFingerprint?.schemaVersion === 1 &&
                sourceFingerprint?.schemaVersion === 1 &&
                sourceFingerprint.imageCount >= targetSnapshot.sourceFingerprint.imageCount &&
                (targetSnapshot.sourceFingerprint.imageUpdatedAt === null ||
                    (sourceFingerprint.imageUpdatedAt !== null &&
                        sourceFingerprint.imageUpdatedAt >= targetSnapshot.sourceFingerprint.imageUpdatedAt));
            const reconcileSourceFacts =
                scope !== null &&
                (!isInvokeDbSnapshotScopeCurrent(targetSnapshot, scope) ||
                    (scope.mode === 'all' && forceRefresh) ||
                    !sourceFingerprint ||
                    (!canCatchUpAllUsers && !isInvokeSourceFingerprintCurrent(targetSnapshot?.sourceFingerprint, sourceFingerprint)));
            const reconcileBoardOwners = scope !== null && settingsRef.current.invokeSyncBoards !== false;
            startupDiagnostics.repairDecision(
                describeInvokeRepairDecision({
                    scope: scope?.mode ?? 'none',
                    forcedRefresh: forceRefresh,
                    snapshotPresent: !!targetSnapshot,
                    snapshotCompatible: isInvokeDbSnapshotScopeCurrent(targetSnapshot, scope),
                    savedFingerprint: targetSnapshot?.sourceFingerprint,
                    currentFingerprint: sourceFingerprint,
                    fingerprintCurrent:
                        !!sourceFingerprint && isInvokeSourceFingerprintCurrent(targetSnapshot?.sourceFingerprint, sourceFingerprint),
                    reconcileSourceFacts,
                    canCatchUpAllUsers,
                })
            );
            const reportProgress = (current: number, total: number, message?: string) => {
                const operation = useInvokeOwnerScopeStore.getState().operation;
                if (operation && operation.rootPath === rootPath) {
                    invokeSyncTrace.coordinatorProgress(operation.id, current, total, message);
                    updateInvokeOperation(operation.id, { progress: { current, total, message } });
                }
                setInvokeOwnerScopeState({
                    status: 'applying',
                    operationPhase: 'preparing',
                    rootPath,
                    scope: scope ?? undefined,
                    discovery: discoveryWithStaleOwner,
                    progress: { current, total, message },
                });
            };
            reportProgress(0, 0, reconcileSourceFacts ? 'Preparing InvokeAI library upgrade...' : 'Checking your saved InvokeAI view...');
            const previousSelection =
                settingsRef.current.invokeOwnerSelection &&
                isSameInvokePath(settingsRef.current.invokeOwnerSelection.dbPath, discovery.dbPath)
                    ? settingsRef.current.invokeOwnerSelection
                    : undefined;
            const runningRepair = backgroundOwnerCacheRepairRef.current;
            if (
                runningRepair &&
                !forceRefresh &&
                // A source that changed is reconciled and its cache rebuilt anyway, so waiting would only add the repair's time.
                !reconcileSourceFacts &&
                isSameInvokeSyncScope(runningRepair.scope, scope) &&
                isSameInvokeConnectionDraft(runningRepair.draft, getInvokeConnectionDraft(settingsRef.current))
            ) {
                // The repair is building this same cache: let it commit and reuse it, so the claim
                // below finds it restored (#533). A Cancel stops the repair instead of waiting it out.
                const stopRepair = () => runningRepair.controller.abort();
                signal?.addEventListener('abort', stopRepair, { once: true });
                try {
                    await waitForBackgroundOwnerCacheRepair();
                } finally {
                    signal?.removeEventListener('abort', stopRepair);
                }
                throwIfInvokeAborted(signal);
            }
            useCollectionStore.getState().invalidateInitialization();
            // A repair for the previous scope must stop before this scope is applied: its smart
            // count writes would otherwise land after the new scope's snapshot was restored.
            if (backgroundOwnerCacheRepairRef.current) {
                backgroundOwnerCacheRepairRef.current.controller.abort();
                await waitForBackgroundOwnerCacheRepair();
                throwIfInvokeAborted(signal);
            }
            const traceOperationId = useInvokeOwnerScopeStore.getState().operation?.id;
            const result = await invokeSyncTrace.measure(traceOperationId, 'scope-apply', () =>
                applyInvokeOwnerScope({
                    discovery,
                    selection,
                    reconcileSourceFacts,
                    reconcileBoardOwners,
                    forceVisibilityRefresh: forceRefresh,
                    onProgress: reportProgress,
                    signal,
                    traceOperationId,
                })
            );
            throwIfInvokeAborted(signal);
            let cacheRepair = resolveInvokeScopeCacheRepair(result.cacheRepair);
            if (!isPreparationCurrent()) {
                useCollectionStore.getState().invalidateInitialization();
                await refreshInvokeOwnerVisibility(discovery, previousSelection);
                await refreshAfterOwnerScopeChange();
                throw new Error('InvokeAI path changed while owner scope was loading.');
            }
            const repairedSnapshot =
                targetSnapshot && (reconcileSourceFacts || (reconcileBoardOwners && !result.boardScopeWarning))
                    ? {
                          ...targetSnapshot,
                          ...(reconcileSourceFacts && sourceFingerprint ? { sourceFingerprint } : {}),
                          ...(reconcileBoardOwners && !result.boardScopeWarning
                              ? {
                                    // Ownership preparation does not synchronize source membership. Keep
                                    // the last completed setting evidence until board catch-up succeeds.
                                    boardOwnerSchemaVersion: INVOKE_BOARD_OWNER_SCHEMA_VERSION,
                                }
                              : {}),
                      }
                    : undefined;
            const needsCachePreparation = scope !== null;
            // Nobody's visibility changed, so the last built filters and collections are safe to show
            // while they catch up in the background. All users has no owner boundary. An owner scope
            // qualifies only on a selective plan: the plan was just restored from this owner's own
            // snapshot, and any write that moves or deletes an image marks the plan full. A full
            // plan restores nothing, so the live tables could still hold another owner's rows.
            const repairInBackground =
                cacheRepair.action !== 'restored' &&
                // Like the repair plan, an unreported cache status means nothing was built yet.
                (result.cacheStatus?.builtGeneration ?? null) !== null &&
                (scope?.mode === 'all' || scope?.mode === 'legacy' || (scope?.mode === 'owner' && cacheRepair.action === 'selective')) &&
                !result.changed &&
                !reconcileSourceFacts &&
                !forceRefresh &&
                !persistSelection &&
                !deferReady;
            // A user switch changes the active scope, but a selective plan was restored from the
            // target's own snapshot in the transaction that read the plan, so its live rows hold
            // only that scope's values (#530). Its catch-up runs next, and the repair after it.
            const deferRepairToCatchUp =
                repairAfterCatchUp &&
                persistSelection &&
                deferReady &&
                cacheRepair.action === 'selective' &&
                (result.cacheStatus?.builtGeneration ?? null) !== null &&
                result.boardCollectionsUpdated === 0 &&
                !reconcileSourceFacts &&
                !forceRefresh;
            try {
                if (repairInBackground || deferRepairToCatchUp) {
                    if (deferRepairToCatchUp) {
                        deferredOwnerRepairHoldRef.current?.();
                        deferredOwnerRepairHoldRef.current = holdThumbnailsForRepair();
                        // The plan holds items the catch-up's targeted refresh does not cover, so the
                        // catch-up must repair the whole plan or not commit.
                        ownerCacheRepairFailedRef.current = true;
                    }
                    reportProgress(0, 0, 'Opening your library...');
                    await invokeSyncTrace.measure(traceOperationId, 'scope-cache', () =>
                        publishOwnerScopeWithBackgroundRepair(signal, !deferRepairToCatchUp)
                    );
                } else if (
                    (scope !== null || useCollectionStore.getState().isLoaded) &&
                    (result.changed || result.boardCollectionsUpdated > 0 || forceRefresh || reconcileSourceFacts || needsCachePreparation)
                ) {
                    const repairMessage =
                        cacheRepair.action === 'restored'
                            ? 'Restoring cached InvokeAI view...'
                            : cacheRepair.action === 'selective'
                              ? 'Updating changed InvokeAI filters and collections...'
                              : 'Rebuilding InvokeAI filters and collections...';
                    reportProgress(0, 0, repairMessage);
                    cacheRepair = await invokeSyncTrace.measure(traceOperationId, 'scope-cache', () =>
                        refreshAfterOwnerScopeChange(2, signal)
                    );
                }
                if (persistSelection || repairedSnapshot) {
                    throwIfInvokeAborted(signal);
                    if (!isPreparationCurrent()) {
                        throw new Error('InvokeAI path or owner changed while the view was being prepared.');
                    }
                    await invokeSyncTrace.measure(traceOperationId, 'checkpoint', () =>
                        persistOwnerSelection(selection, rootPath, scope, repairedSnapshot)
                    );
                    throwIfInvokeAborted(signal);
                }
            } catch (preparationError) {
                try {
                    useCollectionStore.getState().invalidateInitialization();
                    await refreshInvokeOwnerVisibility(discovery, previousSelection);
                    await refreshAfterOwnerScopeChange();
                } catch (rollbackError) {
                    throw new AggregateError(
                        [preparationError, rollbackError],
                        'Owner scope preparation failed and the previous view could not be restored.',
                        { cause: rollbackError }
                    );
                }
                throw preparationError;
            }

            if (settingsRef.current.invokeAiPath?.trim() !== rootPath) {
                return { rootPath, allowed: false, reason: 'InvokeAI path changed while owner scope was loading.' };
            }

            const allowed = scope !== null;
            const reason = result.mode === 'unselected' ? 'Choose an InvokeAI owner or All users before syncing.' : undefined;
            setInvokeOwnerScopeState({
                status: result.mode === 'unselected' ? 'selection_required' : deferReady ? 'applying' : 'ready',
                rootPath,
                scope: scope ?? undefined,
                discovery: discoveryWithStaleOwner,
                progress: deferReady ? { current: 0, total: 0, message: 'Catching up this InvokeAI view...' } : undefined,
                warning: result.boardScopeWarning,
            });
            const admission = {
                rootPath,
                allowed,
                scope: scope ?? undefined,
                reason,
                sourceFactsReconciled: reconcileSourceFacts,
                boardOwnersReconciled: reconcileBoardOwners && !result.boardScopeWarning,
                hasPreparationChanges: result.sourceFactsUpdated > 0 || result.boardCollectionsUpdated > 0,
                boardScopeWarning: result.boardScopeWarning,
                cacheRepair,
                ...(deferRepairToCatchUp ? { cacheRepairDeferred: true } : {}),
            };
            ownerScopeAdmissionRef.current = admission;
            if (repairInBackground) startBackgroundOwnerCacheRepair();
            return admission;
        },
        [
            holdThumbnailsForRepair,
            persistOwnerSelection,
            publishOwnerScopeWithBackgroundRepair,
            refreshAfterOwnerScopeChange,
            settingsRef,
            setInvokeOwnerScopeState,
            startBackgroundOwnerCacheRepair,
            waitForBackgroundOwnerCacheRepair,
        ]
    );

    const ensureInvokeOwnerScope = useCallback(
        async (force = false): Promise<InvokeOwnerAdmission> => {
            if (!useCollectionStore.getState().isLoaded) {
                await useCollectionStore.getState().prepareInitialization();
            }
            const rootPath = settingsRef.current.invokeAiPath?.trim();
            if (!rootPath) {
                startupDiagnostics.repairDecision(
                    describeInvokeRepairDecision({
                        scope: 'none',
                        forcedRefresh: force,
                        snapshotPresent: false,
                        snapshotCompatible: false,
                        fingerprintCurrent: false,
                        reconcileSourceFacts: false,
                        canCatchUpAllUsers: false,
                    })
                );
                setInvokeOwnerScopeState({ status: 'idle' });
                ownerScopeAdmissionRef.current = null;
                if (!useCollectionStore.getState().isLoaded) {
                    await useCollectionStore.getState().initialize();
                }
                return { rootPath: '', allowed: false, reason: 'Configure an InvokeAI path before syncing.' };
            }
            const cachedAdmission = ownerScopeAdmissionRef.current;
            if (!force && cachedAdmission?.rootPath === rootPath) {
                if (
                    cachedAdmission.scope
                        ? cachedAdmission.scope.mode === 'legacy'
                            ? !settingsRef.current.invokeOwnerSelection
                            : isInvokeSyncScopeSelectionCurrent(cachedAdmission.scope, settingsRef.current.invokeOwnerSelection)
                        : !settingsRef.current.invokeOwnerSelection
                ) {
                    return cachedAdmission;
                }
                ownerScopeAdmissionRef.current = null;
            }
            const cachedOfflineScope =
                cachedAdmission?.rootPath === rootPath && cachedAdmission.offline ? cachedAdmission.scope : undefined;
            const trustedOfflineScope =
                cachedOfflineScope &&
                (cachedOfflineScope.mode === 'legacy'
                    ? !settingsRef.current.invokeOwnerSelection
                    : isInvokeSyncScopeSelectionCurrent(cachedOfflineScope, settingsRef.current.invokeOwnerSelection))
                    ? cachedOfflineScope
                    : undefined;
            const runningScope = ownerScopePromiseRef.current;
            if (runningScope?.rootPath === rootPath) return runningScope.promise;
            const precedingScope = runningScope?.promise;

            const promise = (async () => {
                if (precedingScope) {
                    try {
                        await precedingScope;
                    } catch {
                        // A newer root still needs its own discovery after an older scope fails.
                    }
                }
                if (settingsRef.current.invokeAiPath?.trim() !== rootPath) {
                    return { rootPath, allowed: false, reason: 'InvokeAI path changed while owner scope was loading.' };
                }
                if (trustedOfflineScope) {
                    setInvokeOwnerScopeState((previous) => ({
                        ...previous,
                        status: 'offline_ready',
                        rootPath,
                        scope: trustedOfflineScope,
                        isRetrying: true,
                    }));
                } else {
                    setInvokeOwnerScopeState({
                        status: 'discovering',
                        rootPath,
                        progress: { current: 0, total: 0, message: 'Checking InvokeAI owner information...' },
                    });
                }

                let discovery: InvokeOwnerDiscovery;
                try {
                    discovery = await measureStartupPhase('owner-discovery', () => discoverInvokeOwners(rootPath));
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    let offlineScope = trustedOfflineScope ?? null;
                    if (!offlineScope) {
                        try {
                            offlineScope = await readTrustedInvokeOwnerScope(rootPath, settingsRef.current);
                        } catch (verificationError) {
                            console.error('[InvokeAI Owner Scope] Trusted local scope verification failed.', verificationError);
                        }
                    }
                    if (settingsRef.current.invokeAiPath?.trim() !== rootPath) {
                        return { rootPath, allowed: false, reason: 'InvokeAI path changed while owner scope was loading.' };
                    }
                    if (offlineScope) {
                        const generation = useCollectionStore.getState().getInitializationGeneration();
                        const published = await useCollectionStore.getState().initialize({ generation });
                        if (!published || settingsRef.current.invokeAiPath?.trim() !== rootPath) {
                            return { rootPath, allowed: false, reason: 'Collection initialization was superseded.' };
                        }
                        const admission: InvokeOwnerAdmission = {
                            rootPath,
                            allowed: false,
                            scope: offlineScope,
                            reason: 'InvokeAI is unavailable while Ambit is using the last verified local view.',
                            offline: true,
                        };
                        ownerScopeAdmissionRef.current = admission;
                        setInvokeOwnerScopeState({
                            status: 'offline_ready',
                            rootPath,
                            scope: offlineScope,
                            error: message,
                            failure: { kind: 'source_unavailable', details: message },
                            isRetrying: false,
                        });
                        return admission;
                    }

                    setInvokeOwnerScopeState({
                        status: 'error',
                        rootPath,
                        error: message,
                        failure: { kind: 'source_unavailable', details: message },
                    });
                    const admission = { rootPath, allowed: false, reason: message };
                    ownerScopeAdmissionRef.current = admission;
                    return admission;
                }

                if (settingsRef.current.invokeAiPath?.trim() !== rootPath) {
                    return { rootPath, allowed: false, reason: 'InvokeAI path changed while owner scope was loading.' };
                }

                try {
                    const saved = settingsRef.current.invokeOwnerSelection;
                    let selection = saved && isSameInvokePath(saved.dbPath, discovery.dbPath) ? saved : undefined;
                    let shouldPersistSelection = !!saved && !selection;

                    if (discovery.schemaMode === 'legacy') {
                        shouldPersistSelection = shouldPersistSelection || !!selection;
                        selection = undefined;
                    } else if (
                        !selection &&
                        discovery.owners.length === 1 &&
                        discovery.unassignedImageCount === 0 &&
                        (discovery.unassignedBoardCount ?? 0) === 0
                    ) {
                        selection = {
                            dbPath: discovery.dbPath,
                            mode: 'owner',
                            ownerId: discovery.owners[0].ownerId,
                        };
                        shouldPersistSelection = true;
                    }

                    const resolvedScope = resolveInvokeSyncScope(discovery, selection);
                    const resolvedSnapshot = getInvokeDbSnapshotForScope(settingsRef.current, resolvedScope);
                    const hasPersistedSyncState =
                        settingsRef.current.lastSyncedAt != null ||
                        settingsRef.current.invokeDbSnapshot !== undefined ||
                        (settingsRef.current.invokeDbSnapshots?.length ?? 0) > 0;
                    if (hasPersistedSyncState && !isInvokeDbSnapshotScopeCurrent(resolvedSnapshot, resolvedScope)) {
                        shouldPersistSelection = true;
                    }

                    if (
                        trustedOfflineScope &&
                        !shouldPersistSelection &&
                        isSameInvokeSyncScope(trustedOfflineScope, resolvedScope) &&
                        isInvokeDbSnapshotScopeCurrent(resolvedSnapshot, resolvedScope)
                    ) {
                        startupDiagnostics.repairDecision(
                            describeInvokeRepairDecision({
                                scope: trustedOfflineScope.mode,
                                forcedRefresh: force,
                                snapshotPresent: !!resolvedSnapshot,
                                snapshotCompatible: true,
                                savedFingerprint: resolvedSnapshot?.sourceFingerprint,
                                fingerprintCurrent: false,
                                reconcileSourceFacts: false,
                                canCatchUpAllUsers: false,
                            })
                        );
                        const admission: InvokeOwnerAdmission = {
                            rootPath,
                            allowed: true,
                            scope: trustedOfflineScope,
                            sourceFactsReconciled: false,
                        };
                        ownerScopeAdmissionRef.current = admission;
                        setInvokeOwnerScopeState({
                            status: 'ready',
                            rootPath,
                            scope: trustedOfflineScope,
                            discovery,
                        });
                        return admission;
                    }

                    const admission = await measureStartupPhase('owner-preparation', () =>
                        applyDiscoveredOwnerScope(discovery, selection, shouldPersistSelection, rootPath, force)
                    );
                    if (hasPersistedSyncState && admission.sourceFactsReconciled && admission.allowed) {
                        pendingInvokeViewReadyAnnouncementRootRef.current = rootPath;
                    }
                    if (settingsRef.current.invokeAiPath?.trim() !== rootPath) {
                        if (ownerScopeAdmissionRef.current?.rootPath === rootPath) {
                            ownerScopeAdmissionRef.current = null;
                        }
                        return { rootPath, allowed: false, reason: 'InvokeAI path changed while owner scope was loading.' };
                    }
                    return admission;
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    setInvokeOwnerScopeState({
                        status: 'error',
                        rootPath,
                        discovery,
                        error: message,
                        failure: { kind: 'preparation_failed', details: message },
                    });
                    ownerScopeAdmissionRef.current = { rootPath, allowed: false, reason: message };
                    return { rootPath, allowed: false, reason: message };
                }
            })();
            ownerScopePromiseRef.current = { rootPath, promise };
            try {
                return await promise;
            } finally {
                if (ownerScopePromiseRef.current?.promise === promise) {
                    ownerScopePromiseRef.current = null;
                    startPendingInvokeLiveRerun();
                }
            }
        },
        [applyDiscoveredOwnerScope, settingsRef, startPendingInvokeLiveRerun, setInvokeOwnerScopeState]
    );

    const selectInvokeOwnerScope = useCallback(
        async (selection: InvokeOwnerSelection): Promise<boolean> => {
            const draft = getInvokeConnectionDraft(settingsRef.current);
            if (!draft.invokeAiPath) return false;
            const outcome = await applyInvokeConnectionRef.current({ ...draft, invokeOwnerSelection: selection });
            return outcome.viewCommitted;
        },
        [settingsRef]
    );

    const applyInvokeConnection = useCallback(
        async (input: InvokeConnectionDraft, applicationOptions?: ApplyInvokeConnectionOptions): Promise<InvokeConnectionApplyOutcome> => {
            if (isBrowserMockMode()) return { status: 'blocked', viewCommitted: false, message: 'Unavailable in browser mock mode.' };
            if (
                ownerTransitionRef.current ||
                ownerScopePromiseRef.current ||
                activeInvokeSyncRunRef.current ||
                activeInvokeSyncScopeRef.current ||
                useLibraryStore.getState().syncStatus === 'syncing'
            ) {
                return { status: 'busy', viewCommitted: false, message: 'Wait for the current InvokeAI operation to finish.' };
            }

            const draft = {
                ...input,
                invokeAiPath: input.invokeAiPath.trim(),
                invokeOwnerSelection: input.invokeOwnerSelection ? { ...input.invokeOwnerSelection } : undefined,
            };
            const previousSettings = useSettingsStore.getState().settings;
            const previousDraft = getInvokeConnectionDraft(previousSettings);
            const previousState = useInvokeOwnerScopeStore.getState().ownerScopeState;
            const previousAdmission = ownerScopeAdmissionRef.current;
            const previousRoot = previousSettings.invokeAiPath?.trim();
            const token = Symbol('invoke-connection-application');
            const controller = new AbortController();
            let finishTransition = () => undefined as void;
            const done = new Promise<void>((resolve) => {
                finishTransition = resolve;
            });
            ownerTransitionRef.current = { rootPath: draft.invokeAiPath, token, appliesConfiguration: true, done };
            setIsInvokeSyncActive(true);
            setSyncAbortController(controller);
            useInvokeOwnerScopeStore.getState().setOperation({
                id: token,
                origin: 'user',
                rootPath: draft.invokeAiPath,
                targetLabel: draft.invokeOwnerSelection?.mode === 'owner' ? draft.invokeOwnerSelection.ownerId : 'All users',
                phase: 'validating',
                viewCommitted: false,
                progress: { current: 0, total: 0, message: 'Checking connection...' },
                cancel: () => {
                    if (ownerTransitionRef.current?.token === token) controller.abort();
                },
            });
            controller.signal.addEventListener(
                'abort',
                () => {
                    updateInvokeOperation(token, { phase: 'cancelling', cancel: undefined });
                    useLibraryStore.getState().markInvokeSyncCancelled();
                },
                { once: true }
            );
            let published = false;
            let viewCommitted = false;
            // The admitted view was shown before its repair (#530); recovery then repairs it behind the view too.
            let cacheRepairDeferred = false;
            let discovery: InvokeOwnerDiscovery | undefined;
            let outcome: InvokeSyncOutcome = { status: 'failed' };
            let targetSnapshot: InvokeDbSnapshotState | undefined;
            let targetCursor: number | null | undefined;
            const assertSubmittedConnection = () => {
                throwIfInvokeAborted(controller.signal);
                const current = getInvokeConnectionDraft(useSettingsStore.getState().settings);
                if (
                    !isSameInvokeConnectionSource(current.invokeAiPath, draft.invokeAiPath) ||
                    !isSameInvokeOwnerSelection(current.invokeOwnerSelection, draft.invokeOwnerSelection)
                ) {
                    throw new Error('InvokeAI path or owner changed while the view was being prepared.');
                }
            };

            const publish = async (patch: Partial<AppSettings>) => {
                await settingsPersistenceCoordinator.run(async (permit) => {
                    const committed = useSettingsStore.getState().rollbackSettings(permit, patch);
                    if (!committed) throw new Error('Connection settings could not be applied.');
                    settingsRef.current = committed;
                    await useSettingsStore.getState().flushSettings(committed);
                });
            };
            const retry = () => {
                // Before admission rollback restores the old connection; Retry still belongs to the submitted target.
                // After admission retry the applied connection, retaining its completed writes and current checkpoint.
                void applyInvokeConnectionRef.current(
                    viewCommitted ? getInvokeConnectionDraft(useSettingsStore.getState().settings) : draft
                );
            };

            try {
                discovery = await inspectInvokeConnection(draft.invokeAiPath);
                throwIfInvokeAborted(controller.signal);
                if (draft.invokeOwnerSelection && !isSameInvokePath(draft.invokeOwnerSelection.dbPath, discovery.dbPath)) {
                    throw new Error('The selected owner belongs to a different InvokeAI database. Check the connection again.');
                }
                if (discovery.schemaMode === 'legacy') draft.invokeOwnerSelection = undefined;
                const scope = resolveInvokeSyncScope(discovery, draft.invokeOwnerSelection);
                if (!scope || (scope.mode === 'owner' && !discovery.owners.some((owner) => owner.ownerId === scope.ownerId))) {
                    if (isSameInvokeConnectionSource(previousDraft.invokeAiPath, draft.invokeAiPath) && previousState.status !== 'ready') {
                        ownerScopeAdmissionRef.current = null;
                        setInvokeOwnerScopeState({ status: 'selection_required', rootPath: draft.invokeAiPath, discovery });
                    }
                    throw new Error('Choose an owner currently represented in this InvokeAI database, or All users.');
                }
                if (getInvokeConnectionDraft(useSettingsStore.getState().settings).invokeAiPath !== previousDraft.invokeAiPath) {
                    throw new Error('The active InvokeAI connection changed. Review the connection again.');
                }
                await ensureAssetPathAccessible(discovery.imagesRoot, { assumeDirectory: true });
                throwIfInvokeAborted(controller.signal);
                updateInvokeOperation(token, {
                    targetLabel:
                        scope.mode === 'owner'
                            ? discovery.owners.find((owner) => owner.ownerId === scope.ownerId)?.displayName || scope.ownerId
                            : scope.mode === 'legacy'
                              ? 'InvokeAI'
                              : 'All users',
                });

                const sameSource = isSameInvokeConnectionSource(previousDraft.invokeAiPath, draft.invokeAiPath);
                const sameOwner = sameSource && isSameInvokeOwnerSelection(previousDraft.invokeOwnerSelection, draft.invokeOwnerSelection);
                const boardOptionsChanged = draft.invokeSyncBoards !== previousDraft.invokeSyncBoards;
                const optionsChanged =
                    boardOptionsChanged ||
                    draft.invokeSyncFavorites !== previousDraft.invokeSyncFavorites ||
                    draft.starredAs !== previousDraft.starredAs ||
                    draft.importIntermediates !== previousDraft.importIntermediates;
                let snapshots = useSettingsStore.getState().settings.invokeDbSnapshots;
                if (previousSettings.invokeDbSnapshot) snapshots = upsertInvokeDbSnapshot(snapshots, previousSettings.invokeDbSnapshot);
                targetSnapshot = getInvokeDbSnapshotForScope({ invokeDbSnapshots: snapshots }, scope);
                const ownsCurrentCursor =
                    sameOwner &&
                    previousAdmission?.allowed &&
                    previousAdmission.scope &&
                    isSameInvokeSyncScope(previousAdmission.scope, scope) &&
                    (previousState.status === 'ready' || previousState.status === 'offline_ready');
                targetCursor =
                    ownsCurrentCursor && previousSettings.lastSyncedAt !== undefined
                        ? previousSettings.lastSyncedAt
                        : (targetSnapshot?.lastSyncedAt ?? null);
                const requiresHistoricalImport = draft.importIntermediates && targetSnapshot?.importIntermediates !== true;
                let reuseView = false;
                if (
                    sameOwner &&
                    previousState.status === 'ready' &&
                    previousAdmission?.allowed &&
                    previousAdmission.scope &&
                    isSameInvokeSyncScope(previousAdmission.scope, scope) &&
                    !boardOptionsChanged &&
                    targetSnapshot &&
                    isInvokeDbSnapshotScopeCurrent(targetSnapshot, scope)
                ) {
                    try {
                        // File signatures prove the prepared source is unchanged. Counts alone cannot do so.
                        const current = await readInvokeDbSnapshotState(draft.invokeAiPath, {
                            ...targetSnapshot,
                            scopeMode: scope.mode,
                            scopeOwnerId: scope.mode === 'owner' ? scope.ownerId : null,
                            syncBoardsToCollections: draft.invokeSyncBoards,
                        });
                        reuseView = isInvokeDbSnapshotCurrent(targetSnapshot, current);
                    } catch {
                        /* Unknown source freshness requires normal preparation. */
                    }
                }
                throwIfInvokeAborted(controller.signal);
                const currentDraft = getInvokeConnectionDraft(useSettingsStore.getState().settings);
                if (
                    (currentDraft.invokeAiPath.trim() !== previousDraft.invokeAiPath.trim() &&
                        !isSameInvokeConnectionSource(currentDraft.invokeAiPath, previousDraft.invokeAiPath)) ||
                    !isSameInvokeOwnerSelection(currentDraft.invokeOwnerSelection, previousDraft.invokeOwnerSelection)
                ) {
                    throw new Error('The active InvokeAI connection changed. Review the connection again.');
                }
                if (!reuseView) {
                    // A user switch between owners of an admitted root keeps the shown owner's identity (#527).
                    const previousScope = previousState.scope;
                    if (
                        sameSource &&
                        !sameOwner &&
                        previousScope &&
                        (previousState.status === 'ready' || previousState.status === 'offline_ready')
                    ) {
                        const labelFor = (target: InvokeSyncScope, owners: InvokeOwnerDiscovery['owners'] | undefined): string =>
                            target.mode === 'owner'
                                ? owners?.find((owner) => owner.ownerId === target.ownerId)?.displayName || target.ownerId
                                : target.mode === 'legacy'
                                  ? 'InvokeAI'
                                  : 'All users';
                        useInvokeOwnerScopeStore.getState().retainOwnerScope({
                            operationId: token,
                            rootPath: draft.invokeAiPath,
                            scope: previousScope,
                            label: labelFor(previousScope, previousState.discovery?.owners ?? discovery.owners),
                            targetLabel: labelFor(scope, discovery.owners),
                        });
                    }
                    setInvokeOwnerScopeState({
                        status: 'applying',
                        operationPhase: 'preparing',
                        rootPath: draft.invokeAiPath,
                        scope,
                        discovery,
                        progress: { current: 0, total: 0, message: 'Preparing view...' },
                    });
                    ownerScopeAdmissionRef.current = null;
                }
                updateInvokeOperation(token, { phase: reuseView ? 'syncing' : 'preparing' });
                applicationOptions?.onAccepted?.();
                sourceConnectionRootRef.current = draft.invokeAiPath;
                published = true;
                await publish({ ...draft, lastSyncedAt: targetCursor, invokeDbSnapshot: targetSnapshot, invokeDbSnapshots: snapshots });
                assertSubmittedConnection();
                const submittedDiscovery = discovery;
                const admission = reuseView
                    ? previousAdmission!
                    : await invokeSyncTrace.measure(token, 'preparation', () =>
                          applyDiscoveredOwnerScope(
                              submittedDiscovery,
                              draft.invokeOwnerSelection,
                              true,
                              draft.invokeAiPath,
                              false,
                              true,
                              controller.signal,
                              sameSource && !sameOwner
                          )
                      );
                assertSubmittedConnection();
                if (!admission.allowed) throw new Error(admission.reason ?? 'The selected InvokeAI view is unavailable.');
                cacheRepairDeferred = admission.cacheRepairDeferred === true;
                // Live Watch can advance this admitted scope beyond its last foreground snapshot.
                if (settingsRef.current.lastSyncedAt !== targetCursor) await publish({ lastSyncedAt: targetCursor });
                assertSubmittedConnection();
                ownerScopeAdmissionRef.current = { ...admission, rootPath: draft.invokeAiPath };
                // The copy is a new object; keep it marked if this admission's preparation changes were already reported.
                if (consumedPreparationAdmissionsRef.current.has(admission)) {
                    consumedPreparationAdmissionsRef.current.add(ownerScopeAdmissionRef.current);
                }
                pendingInvokeViewReadyAnnouncementRootRef.current = null;
                // Visibility, caches and settings are coherent. Import failure no longer undoes this choice.
                setInvokeOwnerScopeState({
                    status: 'ready',
                    rootPath: draft.invokeAiPath,
                    scope,
                    discovery,
                    warning: admission.boardScopeWarning,
                });
                viewCommitted = true;
                updateInvokeOperation(token, { phase: 'syncing', viewCommitted: true });
                if (previousRoot && !isSameInvokeConnectionSource(previousRoot, draft.invokeAiPath)) {
                    // The new root is applied and saved. Only now drop the old root's grant:
                    // a root picked or tested but never applied must leave it granted (#392).
                    // Rust keeps it when the new root is the same folder under another name.
                    void revokeLibraryGrant(
                        resolveInvokePaths(previousRoot).imagesRoot,
                        'invokeAiRoot',
                        resolveInvokePaths(draft.invokeAiPath).imagesRoot
                    ).catch((error) => console.error('[SyncContext] Failed to revoke the previous InvokeAI root grant:', error));
                }
                outcome = await runInvokeSyncRef.current({
                    mode: sameSource && !sameOwner ? 'startup' : 'manual',
                    ownerTransitionToken: token,
                    controller,
                    skipStartupSnapshot: optionsChanged || requiresHistoricalImport,
                    ...(requiresHistoricalImport ? { afterTimestamp: 0 } : {}),
                    syncFavorites: draft.invokeSyncFavorites,
                    syncBoards: draft.invokeSyncBoards,
                    starredAs: draft.starredAs,
                    importIntermediates: draft.importIntermediates,
                    importOrphans: sameSource && !sameOwner ? false : draft.importOrphans,
                });
                if (outcome.status !== 'completed')
                    throw new Error(('message' in outcome && outcome.message) || 'Synchronization did not complete.');
                // Chains after any repair the catch-up started; one that already committed finds the cache restored.
                if (cacheRepairDeferred) startBackgroundOwnerCacheRepair(undefined, 'switch');
                updateInvokeOperation(token, { phase: 'completed', cancel: undefined, message: 'Synchronization complete.' });
                return { ...outcome, viewCommitted };
            } catch (error) {
                const cancellationError = error instanceof Error && error.message === 'Aborted';
                const aborted = controller.signal.aborted || cancellationError || outcome.status === 'aborted';
                const errorMessage = error instanceof Error ? error.message : String(error);
                const preparationMessage = cancellationError ? 'Preparation cancelled.' : errorMessage;
                const preparationResult: Pick<InvokeOwnerScopeState, 'error' | 'failure'> = {
                    error: cancellationError ? undefined : errorMessage,
                    failure: { kind: cancellationError ? 'preparation_cancelled' : 'preparation_failed', details: preparationMessage },
                };
                const retryingUnpreparedView =
                    previousState.status === 'error' &&
                    isSameInvokeConnectionSource(previousDraft.invokeAiPath, draft.invokeAiPath) &&
                    isSameInvokeOwnerSelection(previousDraft.invokeOwnerSelection, draft.invokeOwnerSelection);
                let message = aborted ? (viewCommitted ? 'Synchronization cancelled.' : 'Preparation cancelled.') : errorMessage;
                outcome = { status: aborted ? 'aborted' : 'failed', message };
                updateInvokeOperation(token, { phase: aborted ? 'cancelling' : 'settling', cancel: undefined });
                const currentDraft = getInvokeConnectionDraft(useSettingsStore.getState().settings);
                const configurationDrifted =
                    published &&
                    (!isSameInvokeConnectionSource(currentDraft.invokeAiPath, draft.invokeAiPath) ||
                        !isSameInvokeOwnerSelection(currentDraft.invokeOwnerSelection, draft.invokeOwnerSelection));
                if (configurationDrifted) {
                    ownerScopeAdmissionRef.current = null;
                    message += ' The configuration changed during this operation. Verify the selected view before continuing.';
                    setInvokeOwnerScopeState({
                        status: 'error',
                        rootPath: currentDraft.invokeAiPath,
                        error: message,
                        failure: { kind: 'preparation_failed', details: message },
                    });
                } else if (!published && retryingUnpreparedView && useInvokeOwnerScopeStore.getState().ownerScopeState === previousState) {
                    // Failed validation on Retry must replace the old result without changing an admitted view or draft target.
                    message = preparationMessage;
                    setInvokeOwnerScopeState({ ...previousState, ...preparationResult });
                } else if (published && !viewCommitted && previousRoot) {
                    try {
                        let snapshots = useSettingsStore.getState().settings.invokeDbSnapshots;
                        if (previousSettings.invokeDbSnapshot)
                            snapshots = upsertInvokeDbSnapshot(snapshots, previousSettings.invokeDbSnapshot);
                        sourceConnectionRootRef.current = previousRoot;
                        ownerScopeAdmissionRef.current = null;
                        await publish({
                            ...previousDraft,
                            lastSyncedAt: previousSettings.lastSyncedAt,
                            invokeDbSnapshot: previousSettings.invokeDbSnapshot,
                            invokeDbSnapshots: snapshots,
                        });
                        const previousScope = previousState.scope ?? previousAdmission?.scope;
                        const previousDiscovery =
                            previousState.discovery ??
                            (previousScope
                                ? {
                                      schemaMode: previousScope.mode === 'legacy' ? ('legacy' as const) : ('multi_user' as const),
                                      dbPath: previousScope.dbPath,
                                      imagesRoot: previousScope.imagesRoot,
                                      owners: [],
                                      unassignedImageCount: 0,
                                  }
                                : undefined);
                        if (previousDiscovery) {
                            await refreshInvokeOwnerVisibility(previousDiscovery, previousDraft.invokeOwnerSelection, true);
                            await refreshAfterOwnerScopeChange();
                        }
                        ownerScopeAdmissionRef.current = previousAdmission;
                        if (retryingUnpreparedView) {
                            message = preparationMessage;
                            setInvokeOwnerScopeState({ ...previousState, ...preparationResult });
                        } else {
                            setInvokeOwnerScopeState(previousState);
                        }
                        // A user switch kept the previous owner on screen, so say so in its own words (#527).
                        const ownerSwitch = useInvokeOwnerScopeStore.getState().retainedOwnerScope;
                        if (ownerSwitch?.operationId === token && !retryingUnpreparedView) {
                            message = aborted
                                ? `Switch cancelled. Still showing ${ownerSwitch.label}.`
                                : `Could not switch to ${ownerSwitch.targetLabel} (${errorMessage}). Still showing ${ownerSwitch.label}.`;
                        } else if (previousAdmission?.allowed) message += ' The previous view was restored.';
                    } catch (rollbackError) {
                        message += ` The previous view could not be restored: ${String(rollbackError)}`;
                        setInvokeOwnerScopeState({
                            status: 'error',
                            rootPath: previousRoot,
                            discovery: previousState.discovery,
                            error: message,
                            failure: { kind: 'preparation_failed', details: message },
                        });
                    }
                } else if (published && !viewCommitted) {
                    ownerScopeAdmissionRef.current = null;
                    // Only a settled abort is a neutral cancellation; native/recovery errors still need attention.
                    message = preparationMessage;
                    setInvokeOwnerScopeState({ status: 'error', rootPath: draft.invokeAiPath, discovery, ...preparationResult });
                } else if (viewCommitted) {
                    try {
                        // The engine may have committed part of a batch before failure. Never advance its checkpoint.
                        let snapshots = useSettingsStore.getState().settings.invokeDbSnapshots;
                        const scope = ownerScopeAdmissionRef.current?.scope;
                        if (scope)
                            snapshots = snapshots?.filter(
                                (snapshot) =>
                                    !(
                                        isSameInvokePath(snapshot.dbPath, scope.dbPath) &&
                                        snapshot.scopeMode === scope.mode &&
                                        (snapshot.scopeOwnerId ?? null) === (scope.mode === 'owner' ? scope.ownerId : null)
                                    )
                            );
                        if (targetSnapshot) snapshots = upsertInvokeDbSnapshot(snapshots, targetSnapshot);
                        await publish({ lastSyncedAt: targetCursor, invokeDbSnapshot: targetSnapshot, invokeDbSnapshots: snapshots });
                        // A deferred view is the target's own restored cache: repair it behind the view,
                        // where a later switch can stop it, instead of recounting it in the foreground.
                        if (cacheRepairDeferred) startBackgroundOwnerCacheRepair(undefined, 'switch');
                        else await refreshAfterOwnerScopeChange();
                    } catch (recoveryError) {
                        message += ` Recovery needs attention: ${String(recoveryError)}`;
                        ownerScopeAdmissionRef.current = null;
                        setInvokeOwnerScopeState({
                            status: 'error',
                            rootPath: draft.invokeAiPath,
                            discovery,
                            error: message,
                            failure: { kind: 'preparation_failed', details: message },
                        });
                    }
                }
                updateInvokeOperation(token, { phase: aborted ? 'cancelled' : 'failed', message, retry, cancel: undefined });
                addToast(message, aborted ? 'info' : 'error');
                return { ...outcome, message, viewCommitted };
            } finally {
                if (controller.signal.aborted || outcome.status === 'aborted') {
                    pendingInvokeLiveSyncRef.current = false;
                    pendingInvokeLivePerfRef.current = null;
                    useLibraryStore.getState().markInvokeSyncCancelled();
                }
                // A started repair holds on its own by now; a failed catch-up left its repair to recovery.
                deferredOwnerRepairHoldRef.current?.();
                deferredOwnerRepairHoldRef.current = null;
                if (ownerTransitionRef.current?.token === token) ownerTransitionRef.current = null;
                finishTransition();
                // Once the target is admitted, the presentation releases the retained owner at its swap
                // (useOwnerScopeTransitionPresentation). Otherwise the switch rolled back or failed closed.
                if (!viewCommitted) useInvokeOwnerScopeStore.getState().releaseRetainedOwnerScope(token);
                if (useLibraryStore.getState().syncAbortController === controller) setSyncAbortController(null);
                setIsInvokeSyncActive(false);
                startPendingInvokeLiveRerun();
            }
        },
        [
            addToast,
            applyDiscoveredOwnerScope,
            refreshAfterOwnerScopeChange,
            setInvokeOwnerScopeState,
            setSyncAbortController,
            settingsRef,
            startBackgroundOwnerCacheRepair,
            startPendingInvokeLiveRerun,
        ]
    );
    // Callbacks declared above call through this ref; it is synced before any of them can run.
    useLayoutEffect(() => {
        applyInvokeConnectionRef.current = applyInvokeConnection;
    }, [applyInvokeConnection]);

    const retryInvokeOwnerScope = useCallback(async (): Promise<boolean> => {
        if (
            ownerTransitionRef.current ||
            ownerScopePromiseRef.current ||
            activeInvokeSyncRunRef.current ||
            activeInvokeSyncScopeRef.current ||
            useLibraryStore.getState().syncStatus === 'syncing'
        )
            return false;
        const rootPath = settingsRef.current.invokeAiPath?.trim();
        if (rootPath) invalidateInvokeSourceDatabase(rootPath);
        const draft = getInvokeConnectionDraft(settingsRef.current);
        if (
            rootPath &&
            draft.invokeOwnerSelection &&
            !isSameInvokePath(draft.invokeOwnerSelection.dbPath, resolveInvokePaths(rootPath).dbPath)
        ) {
            draft.invokeOwnerSelection = undefined;
        }
        const outcome = await applyInvokeConnectionRef.current(draft);
        return outcome.viewCommitted;
    }, [settingsRef]);

    useEffect(() => {
        if (!settingsLoaded) return;
        // Explicit application owns preparation until its committed scope or rollback is ready.
        if (ownerTransitionRef.current?.appliesConfiguration) return;
        const configuredRootPath = settings.invokeAiPath?.trim();
        const previousRootPath = sourceConnectionRootRef.current;
        if (
            previousRootPath !== configuredRootPath &&
            (!previousRootPath ||
                !configuredRootPath ||
                !isSameInvokePath(resolveInvokePaths(previousRootPath).dbPath, resolveInvokePaths(configuredRootPath).dbPath))
        ) {
            useCollectionStore.getState().invalidateInitialization();
        }
        if (
            previousRootPath &&
            (!configuredRootPath ||
                !isSameInvokePath(resolveInvokePaths(previousRootPath).dbPath, resolveInvokePaths(configuredRootPath).dbPath))
        ) {
            invalidateInvokeSourceDatabase(previousRootPath);
            if (configuredRootPath) invalidateInvokeSourceDatabase(configuredRootPath);
        }
        sourceConnectionRootRef.current = configuredRootPath;
        if (pendingInvokeViewReadyAnnouncementRootRef.current !== configuredRootPath) {
            pendingInvokeViewReadyAnnouncementRootRef.current = null;
        }
        ownerScopeAdmissionRef.current = null;
        if (activeInvokeSyncScopeRef.current) return;
        void ensureInvokeOwnerScope().catch(() => {
            // Owner preparation reports through its retryable gate. A hard storage/count
            // failure outside that flow must not leave an unexplained startup splash.
            if (!useCollectionStore.getState().isLoaded) {
                window.__AMBIT_STARTUP_BOOTSTRAP__?.showFailure();
                startupDiagnostics.fail('startup-failure', 'other');
            }
        });
    }, [ensureInvokeOwnerScope, settings.invokeAiPath, settings.invokeOwnerSelection, settings.invokeSyncBoards, settingsLoaded]);

    const runInvokeSync = useCallback(
        async (optionsInput?: RunInvokeSyncOptions): Promise<InvokeSyncOutcome> => {
            if (isBrowserMockMode()) {
                addToast('Unavailable in browser mock mode.', 'info');
                return { status: 'blocked', message: 'Unavailable in browser mock mode.' };
            }

            const options = {
                syncFavorites: settingsRef.current.invokeSyncFavorites !== false,
                syncBoards: settingsRef.current.invokeSyncBoards !== false,
                starredAs: settingsRef.current.starredAs || 'favorite',
                ...optionsInput,
                mode: optionsInput?.mode ?? 'manual',
            };
            const queueLiveRerun = () => {
                pendingInvokeLiveSyncRef.current = true;
                pendingInvokeLivePerfRef.current = mergePendingInvokePerfContext(pendingInvokeLivePerfRef.current, options.perfContext);
                debugLiveWatchPerf('Invoke live rerun queued', {
                    cycleId: pendingInvokeLivePerfRef.current?.cycleId ?? options.perfContext?.cycleId,
                    eventCount: pendingInvokeLivePerfRef.current?.eventCount,
                    pathCount: pendingInvokeLivePerfRef.current?.pathCount,
                    mergedCycleCount: pendingInvokeLivePerfRef.current?.mergedCycleCount ?? 1,
                });
            };
            const gateOwnerTransition = (expectedRootPath?: string): InvokeSyncOutcome | null => {
                const activeTransition = ownerTransitionRef.current;
                const ownsTransition =
                    !!options.ownerTransitionToken &&
                    activeTransition?.token === options.ownerTransitionToken &&
                    (!expectedRootPath || activeTransition.rootPath === expectedRootPath);
                if (options.ownerTransitionToken && !ownsTransition) {
                    return { status: 'blocked', message: 'InvokeAI owner transition is no longer current.' };
                }
                if (!activeTransition || ownsTransition) return null;
                if (options.mode === 'live') {
                    queueLiveRerun();
                    return { status: 'queued' };
                }
                if (options.mode === 'startup') {
                    console.info('[InvokeAI Sync] Startup request was coalesced into the active owner transition.');
                    return { status: 'queued' };
                }
                return { status: 'busy', message: 'InvokeAI owner scope is changing.' };
            };

            const transitionOutcomeBeforeAdmission = gateOwnerTransition();
            if (transitionOutcomeBeforeAdmission) return transitionOutcomeBeforeAdmission;
            if (options.mode === 'live' && useInvokeOwnerScopeStore.getState().ownerScopeState.status === 'error') {
                queueLiveRerun();
                return { status: 'blocked', message: 'Retry the InvokeAI connection before Live Watch can resume.' };
            }
            const ownerAdmission = await ensureInvokeOwnerScope();
            if (!ownerAdmission.allowed || !ownerAdmission.scope) {
                if (options.mode === 'manual') {
                    addToast(ownerAdmission.reason || 'InvokeAI sync is blocked by owner scope.', 'warning');
                } else {
                    console.info('[InvokeAI Sync] Skipped by owner scope.', { reason: ownerAdmission.reason });
                }
                return { status: 'blocked', message: ownerAdmission.reason };
            }
            if (backgroundOwnerCacheRepairRef.current) {
                abortIdleOwnerCacheRepair();
                // Sync claims the same cache; live changes rerun when the repair settles.
                if (options.mode === 'live') {
                    queueLiveRerun();
                    return { status: 'queued' };
                }
                await waitForBackgroundOwnerCacheRepair();
            }
            const capturedScope = ownerAdmission.scope;
            const capturedRootPath = ownerAdmission.rootPath;
            const isCapturedScopeCurrent = (): boolean => {
                const current = useSettingsStore.getState().settings;
                if (current.invokeAiPath?.trim() !== capturedRootPath) return false;
                return isInvokeSyncScopeSelectionCurrent(capturedScope, current.invokeOwnerSelection);
            };
            const transitionOutcomeAfterAdmission = gateOwnerTransition(capturedRootPath);
            if (transitionOutcomeAfterAdmission) return transitionOutcomeAfterAdmission;
            if (!isCapturedScopeCurrent()) {
                return { status: 'busy', message: 'InvokeAI owner scope changed before synchronization could start.' };
            }
            const isStartupMode = options.mode === 'startup';
            const announcePreparedInvokeView = (outcome: 'catchup' | 'current' | 'unavailable') => {
                if (!isStartupMode || pendingInvokeViewReadyAnnouncementRootRef.current !== capturedRootPath) return;
                pendingInvokeViewReadyAnnouncementRootRef.current = null;
                // Successful synchronization is presented once by the Activity Dock.
                if (outcome === 'unavailable')
                    addToast(
                        'Your saved InvokeAI view is available, but catch-up could not start because the InvokeAI database file is unavailable.',
                        'warning'
                    );
            };
            let startupSyncVisible = false;
            const setVisibleStartupProgress = (progress: NonNullable<typeof syncProgress>) => {
                if (!startupSyncVisible) {
                    startupSyncVisible = true;
                    setSyncStatus('syncing');
                }
                setSyncProgress(progress);
                if (useInvokeOwnerScopeStore.getState().ownerScopeState.status === 'applying') {
                    setInvokeOwnerScopeState((previous) => ({
                        ...previous,
                        progress,
                    }));
                }
            };
            const setFinalizationProgress = (message: string) => {
                const progress = { current: 0, total: 0, message };
                updateInvokeOperation(operationId, { progress });
                if (isStartupMode) setVisibleStartupProgress(progress);
                else setSyncProgress(progress);
            };
            const syncStartedAt = liveWatchNow();
            const livePerfContext = options.mode === 'live' ? options.perfContext : undefined;
            let liveTotalProcessed = 0;
            const preparationHadChanges =
                ownerAdmission.hasPreparationChanges === true && !consumedPreparationAdmissionsRef.current.has(ownerAdmission);
            let liveHadChanges = preparationHadChanges;
            let liveOutcome: 'completed' | 'errored' | 'aborted' = 'completed';
            const effectiveTimestamp = options.afterTimestamp !== undefined ? options.afterTimestamp : settingsRef.current.lastSyncedAt;
            const effectiveImportIntermediates =
                options.importIntermediates !== undefined ? options.importIntermediates : settingsRef.current.importIntermediates;
            const requestedImportOrphans =
                options.importOrphans !== undefined
                    ? options.importOrphans === true
                    : options.mode === 'manual' && settingsRef.current.importOrphans === true;
            const shouldImportOrphans = capturedScope.mode === 'owner' ? false : requestedImportOrphans;
            const savedScopeSnapshot = getInvokeDbSnapshotForScope(settingsRef.current, capturedScope);
            const boardOwnerSchemaVersion =
                ownerAdmission.boardOwnersReconciled || isInvokeBoardOwnerSnapshotCurrent(savedScopeSnapshot)
                    ? INVOKE_BOARD_OWNER_SCHEMA_VERSION
                    : 0;
            const effectiveSnapshotConfig = {
                lastSyncedAt: effectiveTimestamp,
                importIntermediates: effectiveImportIntermediates,
                importOrphans: shouldImportOrphans,
                syncBoardsToCollections: settingsRef.current.invokeSyncBoards !== false,
                scopeMode: capturedScope.mode,
                scopeOwnerId: capturedScope.mode === 'owner' ? capturedScope.ownerId : null,
                boardOwnerSchemaVersion,
            };
            const shouldUseStartupSnapshot =
                options.mode === 'startup' &&
                !options.skipStartupSnapshot &&
                !!settingsRef.current.invokeAiPath &&
                shouldImportOrphans === false;
            const shouldReconcileSourceFacts =
                options.mode !== 'live' && !isInvokeImportSchemaCurrent(savedScopeSnapshot) && !ownerAdmission.sourceFactsReconciled;

            if (
                options.mode === 'live' &&
                (ownerScopePromiseRef.current ||
                    ownerTransitionRef.current ||
                    activeInvokeSyncRunRef.current ||
                    syncStatus === 'syncing' ||
                    isLiveSyncingRef.current)
            ) {
                queueLiveRerun();
                return { status: 'queued' };
            }

            const activeRun = activeInvokeSyncRunRef.current;
            if (activeRun) {
                if (options.mode === 'startup' && activeRun.mode === 'startup' && isSameInvokeSyncScope(activeRun.scope, capturedScope)) {
                    console.info('[InvokeAI Sync] Joined active startup sync for the selected owner scope.');
                    return activeRun.promise;
                }
                return { status: 'busy', message: 'Another InvokeAI synchronization is active.' };
            }
            if (activeInvokeSyncScopeRef.current || syncStatus === 'syncing') {
                return { status: 'busy', message: 'Another library synchronization is active.' };
            }

            let resolveActiveRun!: (outcome: InvokeSyncOutcome) => void;
            const activeRunPromise = new Promise<InvokeSyncOutcome>((resolve) => {
                resolveActiveRun = resolve;
            });
            activeInvokeSyncRunRef.current = {
                scope: capturedScope,
                mode: options.mode,
                promise: activeRunPromise,
            };
            let syncOutcome: InvokeSyncOutcome = {
                status: 'failed',
                message: 'InvokeAI synchronization ended without a result.',
            };
            let activeRunFinished = false;
            // Does not reassign syncOutcome: the early returns that call it never reach the finally that reads it.
            const finishActiveRun = (outcome: InvokeSyncOutcome) => {
                if (activeRunFinished) return;
                activeRunFinished = true;
                resolveActiveRun(outcome);
                if (activeInvokeSyncRunRef.current?.promise === activeRunPromise) {
                    activeInvokeSyncRunRef.current = null;
                }
                startPendingInvokeLiveRerun();
            };
            activeInvokeSyncScopeRef.current = capturedScope;
            setIsInvokeSyncActive(true);

            const ctrl = options.controller ?? new AbortController();
            setSyncAbortController(ctrl);
            const operationId = options.ownerTransitionToken ?? Symbol('invoke-sync');
            const ownsOperation = !options.ownerTransitionToken && options.mode !== 'live';
            if (ownsOperation) {
                const owner = useInvokeOwnerScopeStore
                    .getState()
                    .ownerScopeState.discovery?.owners.find(
                        (owner) => capturedScope.mode === 'owner' && owner.ownerId === capturedScope.ownerId
                    );
                useInvokeOwnerScopeStore.getState().setOperation({
                    id: operationId,
                    origin: isStartupMode ? 'startup' : 'user',
                    rootPath: capturedRootPath,
                    viewCommitted: true,
                    targetLabel: capturedScope.mode === 'owner' ? owner?.displayName || capturedScope.ownerId : 'All users',
                    phase: 'syncing',
                    progress: { current: 0, total: 0, message: 'Checking for updates...' },
                    cancel: () => {
                        if (activeInvokeSyncRunRef.current?.promise === activeRunPromise) ctrl.abort();
                    },
                });
                ctrl.signal.addEventListener(
                    'abort',
                    () => {
                        updateInvokeOperation(operationId, { phase: 'cancelling', cancel: undefined });
                        useLibraryStore.getState().markInvokeSyncCancelled();
                    },
                    { once: true }
                );
            }

            const persistCheckpoint = async (
                patch: Partial<Pick<AppSettings, 'lastSyncedAt' | 'invokeDbSnapshot' | 'invokeDbSnapshots'>>
            ) => {
                await settingsPersistenceCoordinator.run(async (permit) => {
                    throwIfInvokeAborted(ctrl.signal);
                    if (!isCapturedScopeCurrent()) {
                        throw new Error('InvokeAI owner scope changed before the sync snapshot could be saved.');
                    }
                    const nextSettings = { ...useSettingsStore.getState().settings, ...patch };
                    updateInvokeOperation(operationId, { phase: 'settling', cancel: undefined });
                    await useSettingsStore.getState().flushSettings(nextSettings);
                    if (!isCapturedScopeCurrent() || ctrl.signal.aborted) {
                        // The async write must not leave an old owner's checkpoint on newer settings.
                        await useSettingsStore.getState().flushSettings(useSettingsStore.getState().settings);
                        throwIfInvokeAborted(ctrl.signal);
                        throw new Error('InvokeAI owner scope changed while the sync checkpoint was being saved.');
                    }
                    const committed = useSettingsStore.getState().rollbackSettings(permit, patch);
                    if (!committed) throw new Error('Sync checkpoint persistence permit expired.');
                    settingsRef.current = committed;
                });
            };
            const persistSnapshotState = async (snapshot: InvokeDbSnapshotState) =>
                persistCheckpoint({
                    lastSyncedAt: snapshot.lastSyncedAt,
                    invokeDbSnapshot: snapshot,
                    invokeDbSnapshots: upsertInvokeDbSnapshot(useSettingsStore.getState().settings.invokeDbSnapshots, snapshot),
                });

            if (shouldUseStartupSnapshot) {
                const snapshotStartedAt = liveWatchNow();
                try {
                    const currentSnapshot = await readInvokeDbSnapshotState(capturedRootPath, effectiveSnapshotConfig);
                    throwIfInvokeAborted(ctrl.signal);
                    const dbSnapshotFile = currentSnapshot.files.find((file) => file.path === currentSnapshot.dbPath);

                    if (dbSnapshotFile && !dbSnapshotFile.exists) {
                        announcePreparedInvokeView('unavailable');
                        console.warn('[Startup Catch-up] Invoke DB file is missing; skipped SQLite sync.', {
                            dbPath: currentSnapshot.dbPath,
                            checkMs: elapsedMs(snapshotStartedAt),
                        });
                        if (activeInvokeSyncScopeRef.current === capturedScope) activeInvokeSyncScopeRef.current = null;
                        if (!options.controller) setIsInvokeSyncActive(false);
                        const outcome: InvokeSyncOutcome = {
                            status: 'source_unavailable',
                            message: 'The InvokeAI database file is unavailable.',
                        };
                        if (ownsOperation)
                            updateInvokeOperation(operationId, {
                                phase: 'failed',
                                cancel: undefined,
                                message: outcome.message,
                                retry: () => {
                                    void applyInvokeConnectionRef.current(getInvokeConnectionDraft(useSettingsStore.getState().settings));
                                },
                            });
                        if (!options.controller && useLibraryStore.getState().syncAbortController === ctrl) setSyncAbortController(null);
                        finishActiveRun(outcome);
                        return outcome;
                    }

                    if (effectiveTimestamp != null && isInvokeDbSnapshotCurrent(savedScopeSnapshot, currentSnapshot)) {
                        announcePreparedInvokeView('current');
                        console.info('[Startup Catch-up] Invoke DB snapshot unchanged; skipped SQLite sync.', {
                            dbPath: currentSnapshot.dbPath,
                            checkMs: elapsedMs(snapshotStartedAt),
                        });
                        if (activeInvokeSyncScopeRef.current === capturedScope) activeInvokeSyncScopeRef.current = null;
                        if (!options.controller) setIsInvokeSyncActive(false);
                        updateInvokeOperation(operationId, {
                            hasChanges: preparationHadChanges,
                            ...(ownsOperation
                                ? {
                                      phase: 'completed',
                                      cancel: undefined,
                                      message: preparationHadChanges ? 'Synchronization complete.' : 'Already up to date.',
                                  }
                                : {}),
                        });
                        consumedPreparationAdmissionsRef.current.add(ownerAdmission);
                        if (!options.controller && useLibraryStore.getState().syncAbortController === ctrl) setSyncAbortController(null);
                        const outcome: InvokeSyncOutcome = { status: 'completed' };
                        finishActiveRun(outcome);
                        return outcome;
                    }

                    console.info('[Startup Catch-up] Invoke DB snapshot changed; running SQLite sync.', {
                        dbPath: currentSnapshot.dbPath,
                        checkMs: elapsedMs(snapshotStartedAt),
                    });
                } catch (snapshotError) {
                    if (!ctrl.signal.aborted)
                        console.warn('[Startup Catch-up] Invoke DB snapshot check failed; falling back to SQLite sync.', snapshotError);
                }
            }

            if (options.mode === 'live') {
                pendingInvokeLiveSyncRef.current = false;
                isLiveSyncingRef.current = true;
                setIsLiveSyncing(true);
                setSyncProgress({ current: 0, total: 0, message: undefined });
                startLiveWatchSession('invoke', {
                    phase: 'syncing',
                    message: 'Syncing completed InvokeAI images...',
                    progress: { current: 0, total: 0, message: undefined },
                });
                debugLiveWatchPerf('Invoke sync started', {
                    cycleId: livePerfContext?.cycleId,
                    eventCount: livePerfContext?.eventCount,
                    pathCount: livePerfContext?.pathCount,
                    debounceFireDelayMs: livePerfContext?.debounceFireDelayMs,
                    watcherToSyncStartMs: livePerfContext ? elapsedMs(livePerfContext.firstEventAt) : undefined,
                });
            } else {
                setInvokeSyncActivityKind(isStartupMode ? 'startup' : 'manual');
                if (!isStartupMode) {
                    setSyncStatus('syncing');
                    setSyncProgress({ current: 0, total: 0, message: 'Preparing...' });
                }
            }

            const persistInvokeSnapshot = async (lastSyncedAt: number | null | undefined) => {
                throwIfInvokeAborted(ctrl.signal);
                if (!isCapturedScopeCurrent()) throw new Error('InvokeAI owner scope changed before the sync checkpoint could be saved.');
                if (options.mode === 'live') return;
                if (shouldImportOrphans && !shouldReconcileSourceFacts && !ownerAdmission.sourceFactsReconciled) {
                    // Orphan scanning alone does not prove a new source snapshot, but completed DB work has a cursor.
                    await persistCheckpoint({ lastSyncedAt });
                    return;
                }

                let snapshot: InvokeDbSnapshotState;
                try {
                    snapshot = await readInvokeDbSnapshotState(capturedRootPath, {
                        ...effectiveSnapshotConfig,
                        lastSyncedAt,
                        // Orphan recovery is manual-only and does not change whether the Invoke DB was synced.
                        importOrphans: false,
                        sourceFingerprint: await readInvokeSourceFingerprint(capturedRootPath, capturedScope),
                    });
                } catch (snapshotError) {
                    throwIfInvokeAborted(ctrl.signal);
                    // Every batch is committed, so keep the cursor and let the next sync stay incremental.
                    // Only the unchanged-source shortcut is lost: the older saved snapshot cannot match a changed source.
                    console.warn('[Startup Catch-up] Failed to read Invoke DB snapshot; saved the sync cursor without it.', snapshotError);
                    await persistCheckpoint({ lastSyncedAt });
                    return;
                }
                try {
                    throwIfInvokeAborted(ctrl.signal);
                    updateInvokeOperation(operationId, { phase: 'settling', cancel: undefined });
                    await persistSnapshotState(snapshot);
                } catch (snapshotError) {
                    console.warn('[Startup Catch-up] Failed to persist Invoke DB snapshot.', snapshotError);
                    throw snapshotError;
                }
            };

            let syncCacheClaim: InvokeScopeCacheBuildClaim | null = null;
            let lastBatchRefresh = -Infinity;
            let lastRefreshedChanges = 0;
            let batchRefresh: Promise<void> | undefined;
            let pathCheckStartedAt: number | undefined;
            const refreshCommittedImages = (changedCount: number) => {
                if (
                    changedCount <= lastRefreshedChanges ||
                    batchRefresh ||
                    !isCapturedScopeCurrent() ||
                    ctrl.signal.aborted ||
                    performance.now() - lastBatchRefresh < 1000
                )
                    return;
                lastBatchRefresh = performance.now();
                lastRefreshedChanges = changedCount;
                batchRefresh = invokeSyncTrace
                    .measure(operationId, 'batch-gallery', () => queryClient.invalidateQueries({ queryKey: ['images'] }))
                    .catch((error) => {
                        lastRefreshedChanges = 0;
                        console.error('[Sync] Failed to refresh committed images', error);
                    })
                    .finally(() => {
                        batchRefresh = undefined;
                    });
            };
            try {
                throwIfInvokeAborted(ctrl.signal);
                const { syncImages } = await import('../services/invoke/syncService');
                throwIfInvokeAborted(ctrl.signal);
                const syncResultPromise = invokeSyncTrace.measure(operationId, 'image-sync', () =>
                    syncImages(
                        capturedRootPath,
                        (c, t, msg) => {
                            invokeSyncTrace.coordinatorProgress(operationId, c, t, msg);
                            if (options.mode !== 'live')
                                updateInvokeOperation(operationId, { progress: { current: c, total: t, message: msg } });
                            if (isStartupMode) {
                                announcePreparedInvokeView('catchup');
                            }
                            if (options.mode === 'live') {
                                // Keep message undefined to prevent ActivityDock from exploding on screen
                                setSyncProgress({ current: c, total: t, message: undefined });
                                updateLiveWatchSession({
                                    source: 'invoke',
                                    phase: 'syncing',
                                    message: msg || 'Syncing completed InvokeAI images...',
                                    progress: { current: c, total: t, message: undefined },
                                });
                            } else {
                                if (isStartupMode) {
                                    if (t > 0) {
                                        setVisibleStartupProgress({ current: c, total: t, message: msg });
                                    }
                                } else {
                                    setSyncProgress({ current: c, total: t, message: msg });
                                }
                            }
                        },
                        ctrl.signal,
                        {
                            scope: capturedScope,
                            traceOperationId: options.mode === 'live' ? undefined : operationId,
                            syncFavorites: options.syncFavorites,
                            syncBoards: options.syncBoards,
                            afterTimestamp: effectiveTimestamp,
                            importIntermediates: effectiveImportIntermediates,
                            starredAs: options.starredAs,
                            perfContext: livePerfContext,
                            mode: options.mode,
                            reconcileSourceFacts: shouldReconcileSourceFacts,
                            onPathCheckProgress:
                                options.mode === 'live'
                                    ? undefined
                                    : (pathCheck) => {
                                          pathCheckStartedAt ??= Date.now();
                                          const progress: SyncProgress = {
                                              current: pathCheck.current,
                                              total: pathCheck.total,
                                              phase: pathCheck.phase,
                                              message:
                                                  pathCheck.phase === 'repairing'
                                                      ? 'Updating image references…'
                                                      : 'Checking image locations…',
                                              mode: pathCheck.total > 0 ? 'determinate' : 'indeterminate',
                                              startedAt: pathCheckStartedAt,
                                          };
                                          const operation = useInvokeOwnerScopeStore.getState().operation;
                                          if (operation?.id === operationId)
                                              updateInvokeOperation(operationId, {
                                                  progress,
                                                  pathsRepaired: pathCheck.repaired,
                                                  updated:
                                                      (operation.updated ?? 0) +
                                                      Math.max(0, pathCheck.repaired - (operation.pathsRepaired ?? 0)),
                                              });
                                          setSyncProgress(progress);
                                          if (pathCheck.repaired > 0) refreshCommittedImages(pathCheck.repaired);
                                      },
                            onBatchCommitted:
                                options.mode === 'live'
                                    ? undefined
                                    : (batch) => {
                                          invokeSyncTrace.committedBatch(operationId, batch.processed, batch.imported, batch.updated);
                                          updateInvokeOperation(operationId, { imported: batch.imported, updated: batch.updated });
                                          refreshCommittedImages(batch.imported + batch.updated);
                                      },
                        }
                    )
                );
                const {
                    imported,
                    updated,
                    pathsRepaired = 0,
                    maxTimestamp: newTs,
                    boardMapping,
                    boardsChanged,
                    syncedIds,
                    touchedFacetTypes,
                    touchedFacetResources,
                } = await syncResultPromise;
                throwIfInvokeAborted(ctrl.signal);
                if (options.mode !== 'live')
                    updateInvokeOperation(operationId, {
                        imported,
                        updated,
                        pathsRepaired,
                        progress: { current: 0, total: 0, message: 'Updating gallery...' },
                    });
                if (!isCapturedScopeCurrent()) {
                    throw new Error('InvokeAI path or owner scope changed while synchronization was running.');
                }
                try {
                    await invokeSyncTrace.measure(operationId, 'references', () => invalidateInvokeReferenceQueries(queryClient));
                } catch (error) {
                    console.error('[Sync] Failed to refresh InvokeAI reference links', error);
                }
                throwIfInvokeAborted(ctrl.signal);
                if (!isCapturedScopeCurrent()) throw new Error('InvokeAI owner scope changed while synchronization was running.');
                const snapshotCursor = typeof newTs === 'number' ? newTs : (effectiveTimestamp ?? null);

                // Effective names and membership come from the existing authoritative
                // completion/recovery refresh; source names must never replace local edits.
                const hasBoardMapping = !!boardMapping && boardMapping.size > 0;
                const shouldRefreshBoardCollections =
                    settingsRef.current.invokeSyncBoards !== false &&
                    options.syncBoards !== false &&
                    (isStartupMode || hasBoardMapping || boardsChanged);

                // Orphan scanning
                let orphansImported = 0;

                if (options.mode !== 'live' && shouldImportOrphans) {
                    orphansImported = await invokeSyncTrace.measure(operationId, 'orphan-recovery', () =>
                        scanForOrphans(
                            capturedRootPath,
                            syncedIds,
                            (phase, current, total) => {
                                setSyncProgress({ current, total, message: phase });
                                updateInvokeOperation(operationId, {
                                    progress: { current, total, message: phase },
                                    imported: imported + current,
                                });
                                if (current > 0) refreshCommittedImages(imported + updated + current);
                            },
                            { importIntermediates: settingsRef.current.importIntermediates, signal: ctrl.signal }
                        )
                    );
                }
                throwIfInvokeAborted(ctrl.signal);
                if (options.mode !== 'live') updateInvokeOperation(operationId, { imported: imported + orphansImported, updated });
                const totalProcessed = (imported || 0) + (updated || 0) + orphansImported;
                liveTotalProcessed = totalProcessed;
                // Conditional Facet Rebuild
                const hasChanges = (imported || 0) > 0 || (updated || 0) > 0 || orphansImported > 0 || boardsChanged;
                liveHadChanges = hasChanges || preparationHadChanges;

                if (hasChanges) {
                    try {
                        await onInvokeContentChanged?.();
                    } catch (error) {
                        console.error('[Sync] Failed to refresh hidden-content availability after Invoke sync', error);
                    }
                    throwIfInvokeAborted(ctrl.signal);
                    if (!isCapturedScopeCurrent()) throw new Error('InvokeAI owner scope changed while synchronization was running.');
                    if (options.mode === 'live') {
                        // SILENT, LENIENT ADDITION (Matches native OS logic)
                        // Advance the Live Watch Session Idle Timer and gently refresh grid
                        const reportStartedAt = liveWatchNow();
                        if (totalProcessed > 0) {
                            reportLiveImagesReceived(totalProcessed, { source: 'invoke' });
                        }
                        debugLiveWatchPerf('Live images reported to session', {
                            cycleId: livePerfContext?.cycleId,
                            totalProcessed,
                            reportMs: elapsedMs(reportStartedAt),
                        });

                        const invalidateStartedAt = liveWatchNow();
                        // Exclude pre-update count responses even when no facets changed.
                        useLibraryStore.getState().incrementScopeCountsVersion();
                        useLibraryStore.getState().incrementLibraryContentVersion();
                        const invalidatePromise = queryClient.invalidateQueries({ queryKey: ['images'] });
                        debugLiveWatchPerf('Live image refresh invalidation triggered', {
                            cycleId: livePerfContext?.cycleId,
                            totalProcessed,
                            triggerMs: elapsedMs(invalidateStartedAt),
                        });
                        void invalidatePromise
                            .then(() => {
                                debugLiveWatchPerf('Live image refresh invalidation settled', {
                                    cycleId: livePerfContext?.cycleId,
                                    totalProcessed,
                                    settleMs: elapsedMs(invalidateStartedAt),
                                });
                            })
                            .catch((invalidateError) => {
                                console.error('[Sync] Live image refresh invalidation failed', invalidateError);
                            });

                        const liveCacheClaim = await unwrap(commands.beginActiveInvokeScopeCacheBuild());
                        const facetRefreshPromise = queueLiveFacetRefresh(
                            touchedFacetTypes,
                            {
                                source: 'invoke',
                                cycleId: livePerfContext?.cycleId,
                                changedImageCount: totalProcessed,
                            },
                            touchedFacetResources
                        );

                        const collectionRefreshPromise = shouldRefreshBoardCollections
                            ? refreshCollections(false, {
                                  scheduleSmartRefresh: false,
                                  consistency: 'authoritative',
                              }).then(() =>
                                  hasBoardMapping || boardsChanged
                                      ? Promise.all([
                                            refreshCollectionThumbnails(true),
                                            refreshSmartCounts({ includeArchived: false, markPending: false }),
                                        ])
                                      : undefined
                              )
                            : Promise.resolve();
                        try {
                            await Promise.all([facetRefreshPromise, collectionRefreshPromise]);
                            if (ownerCacheRepairFailedRef.current) {
                                // An earlier repair failed and its items are still in this claim's
                                // plan; committing would save them as current. The next start repairs.
                                await abortInvokeScopeCacheClaim(liveCacheClaim, 'live sync after a failed repair');
                            } else if (isCapturedScopeCurrent()) {
                                if (liveCacheClaim.cacheRepair.action !== 'restored') {
                                    await unwrap(
                                        commands.commitActiveInvokeScopeCache({
                                            scopeKey: liveCacheClaim.scopeKey,
                                            generation: liveCacheClaim.generation,
                                        })
                                    );
                                }
                            } else {
                                await abortInvokeScopeCacheClaim(liveCacheClaim, 'live sync scope drift');
                            }
                        } catch (error) {
                            await abortInvokeScopeCacheClaim(liveCacheClaim, 'live sync refresh');
                            const message = error instanceof Error ? error.message : String(error);
                            if (message.includes('changed while it was being prepared')) {
                                try {
                                    await refreshAfterOwnerScopeChange(1);
                                } catch (retryError) {
                                    console.error('[Sync] Active Invoke scope cache was superseded twice after live sync', retryError);
                                }
                            } else {
                                console.error('[Sync] Failed to preserve the active Invoke scope cache after live sync', error);
                            }
                        }
                        // The live sync may have left the claim uncommitted or smart counts unrecounted.
                        scheduleOwnerCacheIdleRepair();
                    } else if (options.mode === 'startup') {
                        // Startup catch-up: the import's dock entry ends once the gallery and
                        // collections are current. The filter counts are repaired quietly afterwards
                        // (#426); a failed repair is logged and leaves the cache dirty for the next start.
                        setFinalizationProgress('Updating gallery...');
                        useLibraryStore.getState().incrementLibraryContentVersion();
                        await invokeSyncTrace.measure(operationId, 'gallery', () =>
                            queryClient.invalidateQueries({ queryKey: ['images'] })
                        );
                        throwIfInvokeAborted(ctrl.signal);
                        if (shouldRefreshBoardCollections) {
                            setFinalizationProgress('Updating collections and library details...');
                            await invokeSyncTrace.measure(operationId, 'collections', () =>
                                refreshCollections(false, {
                                    consistency: 'authoritative',
                                })
                            );
                            throwIfInvokeAborted(ctrl.signal);
                        }
                        if (hasBoardMapping || boardsChanged) {
                            setFinalizationProgress('Updating collection previews...');
                            await invokeSyncTrace.measure(operationId, 'previews', () => refreshCollectionThumbnails(true));
                            throwIfInvokeAborted(ctrl.signal);
                        }
                        await invokeSyncTrace.measure(operationId, 'checkpoint', () => persistInvokeSnapshot(snapshotCursor));
                        // A switch's catch-up builds the new owner's cache; any other catch-up repairs
                        // the current scope, which Live Watch may stop and the idle repair redoes.
                        const repairKind = options.ownerTransitionToken ? 'switch' : 'catch-up';
                        startBackgroundOwnerCacheRepair(async (signal) => {
                            if (ownerCacheRepairFailedRef.current) {
                                // The claim plan still holds what the failed repair left dirty, so
                                // refreshing only this catch-up's changes would commit stale counts.
                                return refreshAfterOwnerScopeChange(2, signal, true);
                            }
                            const claim = await unwrap(commands.beginActiveInvokeScopeCacheBuild());
                            try {
                                throwIfInvokeAborted(signal);
                                await refreshStartupFacetCache({
                                    source: 'invoke',
                                    totalProcessed,
                                    touchedFacetTypes,
                                    touchedFacetResources,
                                    orphanScanEnabled: shouldImportOrphans,
                                    signal,
                                    onRefreshApplied: incrementFacetCacheVersion,
                                });
                                throwIfInvokeAborted(signal);
                                if (claim.cacheRepair.action !== 'restored') {
                                    await unwrap(
                                        commands.commitActiveInvokeScopeCache({
                                            scopeKey: claim.scopeKey,
                                            generation: claim.generation,
                                        })
                                    );
                                }
                            } catch (error) {
                                await abortInvokeScopeCacheClaim(claim, 'startup filter refresh');
                                throw error;
                            }
                        }, repairKind);
                        syncOutcome = { status: 'completed' };
                        return syncOutcome;
                    } else {
                        // MANUAL HEAVY REBUILD
                        setFinalizationProgress('Updating gallery...');

                        // IMMEDIATE UI REFRESH (Block here until data hits RAM)
                        useLibraryStore.getState().incrementLibraryContentVersion();
                        await invokeSyncTrace.measure(operationId, 'gallery', () =>
                            queryClient.invalidateQueries({ queryKey: ['images'] })
                        );

                        throwIfInvokeAborted(ctrl.signal);

                        setFinalizationProgress('Rebuilding filter cache...');

                        try {
                            syncCacheClaim = await invokeSyncTrace.measure(operationId, 'cache-claim', () =>
                                unwrap(commands.beginActiveInvokeScopeCacheBuild())
                            );
                            throwIfInvokeAborted(ctrl.signal);
                            await invokeSyncTrace.measure(operationId, 'facet-cache', () => rebuildFacetCache());
                            useLibraryStore.getState().incrementFacetCacheVersion();
                            throwIfInvokeAborted(ctrl.signal);
                        } catch (e) {
                            if (syncCacheClaim) {
                                await abortInvokeScopeCacheClaim(syncCacheClaim, 'sync facet refresh');
                                syncCacheClaim = null;
                            }
                            console.error('[Sync] Failed to rebuild facet cache after sync', e);
                            throw e;
                        }

                        setFinalizationProgress('Updating collections and library details...');

                        // Trigger complete routines
                        await invokeSyncTrace.measure(operationId, 'collections', async () => onSyncComplete?.('full'));

                        throwIfInvokeAborted(ctrl.signal);

                        if (hasBoardMapping || boardsChanged) {
                            setFinalizationProgress('Updating collection previews...');
                            await invokeSyncTrace.measure(operationId, 'previews', () => refreshCollectionThumbnails(true));
                            throwIfInvokeAborted(ctrl.signal);
                        }

                        if (syncCacheClaim && syncCacheClaim.cacheRepair.action !== 'restored') {
                            try {
                                const completedClaim = syncCacheClaim;
                                await invokeSyncTrace.measure(operationId, 'cache-commit', () =>
                                    unwrap(
                                        commands.commitActiveInvokeScopeCache({
                                            scopeKey: completedClaim.scopeKey,
                                            generation: completedClaim.generation,
                                        })
                                    )
                                );
                            } catch (error) {
                                const message = error instanceof Error ? error.message : String(error);
                                if (!message.includes('changed while it was being prepared')) throw error;
                                await refreshAfterOwnerScopeChange(1);
                            }
                        }
                        syncCacheClaim = null;

                        await invokeSyncTrace.measure(operationId, 'checkpoint', () => persistInvokeSnapshot(snapshotCursor));
                        syncOutcome = { status: 'completed' };
                        return syncOutcome;
                    }
                } else {
                    console.log('[Sync] No changes detected, skipping facet cache rebuild.');
                    if (options.mode === 'live') {
                        const receivedCount = useLibraryStore.getState().liveWatchSession.receivedCount;
                        updateLiveWatchSession({
                            source: 'invoke',
                            phase: 'summary',
                            message: getLiveWatchSummaryMessage(receivedCount),
                            progress: null,
                        });
                    } else {
                        if (options.mode === 'startup') {
                            await invokeSyncTrace.measure(operationId, 'facet-cache', () =>
                                refreshStartupFacetCache({
                                    source: 'invoke',
                                    totalProcessed,
                                    touchedFacetTypes,
                                    touchedFacetResources,
                                    orphanScanEnabled: shouldImportOrphans,
                                    onRefreshApplied: incrementFacetCacheVersion,
                                })
                            );
                        }
                        debugLiveWatchPerf('Invoke sync no-op skipped metadata refresh', {
                            mode: options.mode,
                            totalProcessed,
                            syncMs: elapsedMs(syncStartedAt),
                        });
                    }
                    if (shouldRefreshBoardCollections) {
                        await invokeSyncTrace.measure(operationId, 'collections', () =>
                            refreshCollections(false, {
                                consistency: 'authoritative',
                            })
                        );
                        if (hasBoardMapping || boardsChanged) {
                            await invokeSyncTrace.measure(operationId, 'previews', () =>
                                Promise.all([
                                    refreshCollectionThumbnails(true),
                                    refreshSmartCounts({ includeArchived: false, markPending: false }),
                                ])
                            );
                        }
                    }
                }

                // Fallback for NO CHANGES scenario (hasChanges === false)
                throwIfInvokeAborted(ctrl.signal);
                if (options.mode === 'live' && typeof newTs === 'number') {
                    if (!isCapturedScopeCurrent()) throw new Error('InvokeAI owner scope changed before the sync cursor could be saved.');
                    setSettings((prev) => ({ ...prev, lastSyncedAt: newTs }));
                }
                await invokeSyncTrace.measure(operationId, 'checkpoint', () => persistInvokeSnapshot(snapshotCursor));

                syncOutcome = { status: 'completed' };
            } catch (e: unknown) {
                const message = e instanceof Error ? e.message : String(e);
                if (ctrl.signal.aborted || message === 'Aborted') {
                    liveOutcome = 'aborted';
                    syncOutcome = { status: 'aborted', message };
                    setSyncStatus('idle');
                } else {
                    liveOutcome = 'errored';
                    syncOutcome = { status: 'failed', message };
                    console.error('Sync failed', e);
                    setSyncStatus('error');
                    const isOwnerTransitionStartup = options.mode === 'startup' && !!options.ownerTransitionToken;
                    if (options.mode === 'manual' || (options.mode === 'startup' && !isOwnerTransitionStartup)) {
                        addToast('Sync failed: ' + message, 'error');
                    }
                }
            } finally {
                await batchRefresh;
                if (syncCacheClaim) {
                    await abortInvokeScopeCacheClaim(syncCacheClaim, 'sync completion');
                    // eslint-disable-next-line no-useless-assignment -- clears the released claim, like the other abort sites
                    syncCacheClaim = null;
                }
                if (
                    !options.controller &&
                    (syncOutcome.status === 'failed' || syncOutcome.status === 'aborted') &&
                    isCapturedScopeCurrent()
                ) {
                    try {
                        await invokeSyncTrace.measure(operationId, 'partial-recovery', () => refreshAfterOwnerScopeChange());
                        // The sync can have saved images before it stopped.
                        useLibraryStore.getState().incrementLibraryContentVersion();
                    } catch (recoveryError) {
                        ownerScopeAdmissionRef.current = null;
                        setInvokeOwnerScopeState({
                            status: 'error',
                            rootPath: capturedRootPath,
                            error: String(recoveryError),
                            failure: { kind: 'preparation_failed', details: String(recoveryError) },
                        });
                    }
                }
                if (activeInvokeSyncScopeRef.current === capturedScope) {
                    activeInvokeSyncScopeRef.current = null;
                }
                if (!options.controller) setIsInvokeSyncActive(false);
                setInvokeSyncActivityKind(null);
                if (!options.controller && useLibraryStore.getState().syncAbortController === ctrl) setSyncAbortController(null);
                if (syncOutcome.status === 'completed' && (!isStartupMode || startupSyncVisible)) setSyncStatus('complete');
                if (isStartupMode && !startupSyncVisible) {
                    setSyncStatus('idle');
                    setSyncProgress({ current: 0, total: 0, message: undefined });
                }
                if (options.mode === 'live') {
                    infoLiveWatchPerf('Invoke live cycle complete', {
                        cycleId: livePerfContext?.cycleId,
                        outcome: liveOutcome,
                        totalProcessed: liveTotalProcessed,
                        hasChanges: liveHadChanges,
                        cycleMs: elapsedMs(syncStartedAt),
                        watcherToFinishMs: livePerfContext ? elapsedMs(livePerfContext.firstEventAt) : undefined,
                        queuedRerun: pendingInvokeLiveSyncRef.current,
                    });
                    isLiveSyncingRef.current = false;
                    setIsLiveSyncing(false);
                }
                if (!isCapturedScopeCurrent()) {
                    ownerScopeAdmissionRef.current = null;
                    setInvokeOwnerScopeState({
                        status: 'error',
                        rootPath: settingsRef.current.invokeAiPath,
                        error: 'InvokeAI ownership changed during synchronization. Verify the selected view before continuing.',
                        failure: { kind: 'preparation_failed', details: 'Owner scope changed during synchronization.' },
                    });
                }
                if (ctrl.signal.aborted || syncOutcome.status === 'aborted') {
                    pendingInvokeLiveSyncRef.current = false;
                    pendingInvokeLivePerfRef.current = null;
                    if (!options.controller) useLibraryStore.getState().markInvokeSyncCancelled();
                }
                if (syncOutcome.status === 'completed') {
                    consumedPreparationAdmissionsRef.current.add(ownerAdmission);
                    if (options.mode !== 'live') updateInvokeOperation(operationId, { hasChanges: liveHadChanges });
                }
                if (ownsOperation) {
                    const phase =
                        syncOutcome.status === 'completed' ? 'completed' : syncOutcome.status === 'aborted' ? 'cancelled' : 'failed';
                    updateInvokeOperation(operationId, {
                        phase,
                        cancel: undefined,
                        message:
                            phase === 'completed'
                                ? liveHadChanges
                                    ? 'Synchronization complete.'
                                    : 'Already up to date.'
                                : phase === 'cancelled'
                                  ? 'Synchronization cancelled.'
                                  : 'message' in syncOutcome
                                    ? syncOutcome.message
                                    : 'Synchronization failed.',
                        retry:
                            phase === 'completed'
                                ? undefined
                                : () => {
                                      void applyInvokeConnectionRef.current(getInvokeConnectionDraft(useSettingsStore.getState().settings));
                                  },
                    });
                }
                finishActiveRun(syncOutcome);
            }
            return syncOutcome;
        },
        [
            syncStatus,
            addToast,
            ensureInvokeOwnerScope,
            onSyncComplete,
            onInvokeContentChanged,
            queryClient,
            queueLiveFacetRefresh,
            incrementFacetCacheVersion,
            refreshAfterOwnerScopeChange,
            setSettings,
            refreshCollections,
            refreshCollectionThumbnails,
            refreshSmartCounts,
            setSyncStatus,
            setSyncProgress,
            setInvokeOwnerScopeState,
            setInvokeSyncActivityKind,
            setIsLiveSyncing,
            startLiveWatchSession,
            startBackgroundOwnerCacheRepair,
            startPendingInvokeLiveRerun,
            updateLiveWatchSession,
            reportLiveImagesReceived,
            setSyncAbortController,
            settingsRef,
            waitForBackgroundOwnerCacheRepair,
            abortIdleOwnerCacheRepair,
            scheduleOwnerCacheIdleRepair,
        ]
    );

    useLayoutEffect(() => {
        runInvokeSyncRef.current = runInvokeSync;
    }, [runInvokeSync]);

    const startInvokeSync = useCallback(
        async (options?: StartInvokeSyncOptions): Promise<InvokeSyncOutcome> => {
            return runInvokeSync(options);
        },
        [runInvokeSync]
    );

    const startTargetedLiveSync = useCallback(
        async (paths: string[], perfContext?: TargetedLiveSyncPerfContext) => {
            if (isBrowserMockMode()) {
                return { handledPaths: [], failedPaths: [], importedCount: 0 };
            }

            if (!paths || paths.length === 0) {
                return { handledPaths: [], failedPaths: [], importedCount: 0 };
            }

            paths.map((path) => path.replace(/\\/g, '/')).forEach((path) => pendingTargetedPathsRef.current.add(path));
            pendingTargetedPerfRef.current = mergePendingTargetedPerfContext(pendingTargetedPerfRef.current, perfContext);

            if (targetedLiveDrainPromiseRef.current) {
                debugLiveWatchPerf('Targeted live paths merged into active queue', {
                    cycleId: pendingTargetedPerfRef.current?.cycleId,
                    pendingPathCount: pendingTargetedPathsRef.current.size,
                    eventCount: pendingTargetedPerfRef.current?.eventCount,
                    mergedCycleCount: pendingTargetedPerfRef.current?.mergedCycleCount ?? 1,
                });
                return targetedLiveDrainPromiseRef.current;
            }

            const drainPromise = (async (): Promise<TargetedLiveSyncResult> => {
                const handledPaths = new Set<string>();
                const failedPaths = new Set<string>();
                let importedCount = 0;
                let failureKind: LiveImportFailureKind | undefined;
                let stoppedRepair = false;

                while (pendingTargetedPathsRef.current.size > 0) {
                    // Imports would invalidate a running cache repair; new paths keep queueing meanwhile.
                    // A repair of the current scope is stopped and only waited for until it settles,
                    // including one that starts during the wait; a switch repair is waited out.
                    for (let running = backgroundOwnerCacheRepairRef.current; running; running = backgroundOwnerCacheRepairRef.current) {
                        if (stopOwnerCacheRepairForLiveImport()) stoppedRepair = true;
                        await running.promise;
                    }
                    const cyclePerfContext = pendingTargetedPerfRef.current;
                    const nextBatch = Array.from(pendingTargetedPathsRef.current);
                    pendingTargetedPathsRef.current.clear();
                    pendingTargetedPerfRef.current = null;
                    const targetedSyncStartedAt = liveWatchNow();
                    startLiveWatchSession('generic', {
                        phase: 'importing',
                        message: 'Importing new items...',
                        progress: { current: 0, total: nextBatch.length, message: undefined },
                    });

                    debugLiveWatchPerf('Targeted live sync started', {
                        cycleId: cyclePerfContext?.cycleId,
                        source: cyclePerfContext?.source,
                        batchPathCount: nextBatch.length,
                        eventCount: cyclePerfContext?.eventCount,
                        mergedCycleCount: cyclePerfContext?.mergedCycleCount ?? 1,
                        watcherToImportStartMs: cyclePerfContext ? elapsedMs(cyclePerfContext.firstEventAt) : undefined,
                    });

                    try {
                        const result = await processTargetedFiles(nextBatch, {
                            forceRescan: true,
                            waitForStableFiles: true,
                            onProgress: (current, total, message) => {
                                updateLiveWatchSession({
                                    source: 'generic',
                                    phase: 'importing',
                                    message: message || 'Importing new items...',
                                    progress: { current, total, message: undefined },
                                });
                            },
                            perfContext: cyclePerfContext ? { ...cyclePerfContext, queueDepthAtStart: nextBatch.length } : undefined,
                        });

                        result.handledPaths.forEach((path) => {
                            handledPaths.add(path);
                            failedPaths.delete(path);
                        });
                        result.failedPaths.forEach((path) => {
                            if (!handledPaths.has(path)) {
                                failedPaths.add(path);
                            }
                        });
                        importedCount += result.stats.imported;
                        if (result.failedPaths.length > 0) failureKind ??= result.failureKind;
                        // Nothing else starts the healer after a live import, so an overwritten image
                        // would show its old thumbnail until the next start (#627).
                        if (result.needsThumbnailRepair) useLibraryStore.getState().requestThumbnailOptimizationRun();

                        if (result.stats.imported > 0) {
                            reportLiveImagesReceived(result.stats.imported, { source: 'generic' });
                        } else {
                            const receivedCount = useLibraryStore.getState().liveWatchSession.receivedCount;
                            updateLiveWatchSession({
                                source: 'generic',
                                phase: 'summary',
                                message: getLiveWatchSummaryMessage(receivedCount),
                                progress: null,
                            });
                        }

                        // Targeted watcher events do not prove the whole folder has been swept, so they
                        // never move the monitored-folder cursor: the startup/catch-up scanner owns it (#594).
                        if (result.handledPaths.length > 0) {
                            const invalidateStartedAt = liveWatchNow();
                            // Exclude pre-update count responses even when no facets changed.
                            useLibraryStore.getState().incrementScopeCountsVersion();
                            useLibraryStore.getState().incrementLibraryContentVersion();
                            const invalidatePromise = queryClient.invalidateQueries({ queryKey: ['images'] });
                            debugLiveWatchPerf('Generic live image refresh invalidation triggered', {
                                cycleId: cyclePerfContext?.cycleId,
                                handledPathCount: result.handledPaths.length,
                                importedCount: result.stats.imported,
                                triggerMs: elapsedMs(invalidateStartedAt),
                            });
                            void invalidatePromise
                                .then(() => {
                                    debugLiveWatchPerf('Generic live image refresh invalidation settled', {
                                        cycleId: cyclePerfContext?.cycleId,
                                        handledPathCount: result.handledPaths.length,
                                        importedCount: result.stats.imported,
                                        settleMs: elapsedMs(invalidateStartedAt),
                                    });
                                })
                                .catch((invalidateError) => {
                                    console.error('[LiveSync] Generic live image refresh invalidation failed', invalidateError);
                                });

                            void queueLiveFacetRefresh(
                                result.touchedFacetTypes,
                                {
                                    source: 'generic',
                                    cycleId: cyclePerfContext?.cycleId,
                                    changedImageCount: result.stats.imported,
                                },
                                result.touchedFacetResources
                            );
                        }

                        infoLiveWatchPerf('Targeted live cycle complete', {
                            cycleId: cyclePerfContext?.cycleId,
                            source: cyclePerfContext?.source,
                            batchPathCount: nextBatch.length,
                            handledPathCount: result.handledPaths.length,
                            failedPathCount: result.failedPaths.length,
                            importedCount: result.stats.imported,
                            cycleMs: elapsedMs(targetedSyncStartedAt),
                            watcherToFinishMs: cyclePerfContext ? elapsedMs(cyclePerfContext.firstEventAt) : undefined,
                        });
                    } catch (e) {
                        console.error('[LiveSync] Targeted sync failed', e);
                        nextBatch.forEach((path) => failedPaths.add(path));
                        failureKind ??= classifyImportFailure(e, 'other');
                        infoLiveWatchPerf('Targeted live cycle complete', {
                            cycleId: cyclePerfContext?.cycleId,
                            source: cyclePerfContext?.source,
                            batchPathCount: nextBatch.length,
                            handledPathCount: 0,
                            failedPathCount: nextBatch.length,
                            importedCount: 0,
                            cycleMs: elapsedMs(targetedSyncStartedAt),
                            watcherToFinishMs: cyclePerfContext ? elapsedMs(cyclePerfContext.firstEventAt) : undefined,
                        });
                    }
                }

                // A stopped repair left the cache dirty, so it is redone once things are quiet even
                // when this import wrote nothing.
                if (handledPaths.size > 0 || stoppedRepair) scheduleOwnerCacheIdleRepair();
                return {
                    handledPaths: Array.from(handledPaths),
                    failedPaths: Array.from(failedPaths),
                    importedCount,
                    ...(failedPaths.size > 0 && failureKind ? { failureKind } : {}),
                };
            })();

            targetedLiveDrainPromiseRef.current = drainPromise.finally(() => {
                targetedLiveDrainPromiseRef.current = null;
            });

            return targetedLiveDrainPromiseRef.current;
        },
        [
            queryClient,
            queueLiveFacetRefresh,
            reportLiveImagesReceived,
            startLiveWatchSession,
            updateLiveWatchSession,
            stopOwnerCacheRepairForLiveImport,
            scheduleOwnerCacheIdleRepair,
        ]
    );

    const cancelSync = useCallback(() => {
        cancelSyncAction();
    }, [cancelSyncAction]);

    const cleanLibrary = useCallback(async () => {
        if (isBrowserMockMode()) {
            addToast('Unavailable in browser mock mode.', 'info');
            return;
        }

        useSettingsStore.getState().cancelPendingSave();
        try {
            await settingsPersistenceCoordinator.runExclusive(async () => {
                console.log('[Purge] Starting library purge...');
                console.log('[Purge] Stopping background services...');

                const resumeWatcher = await watcherService.pauseWatching();
                const libraryState = useLibraryStore.getState();
                const healingWasPaused = libraryState.backgroundHealingPaused;
                cancelSyncAction();
                libraryState.cancelThumbnailRegeneration();
                libraryState.cancelImport();
                libraryState.setBackgroundHealingPaused(true);

                try {
                    console.log('[Purge] Committing crash-recoverable factory reset...');
                    const scheduled = await appRepository.schedulePurge((legacyState) => {
                        const cleanSettings: AppSettings = {
                            ...legacyState.settings,
                            lastSyncedAt: null,
                            monitoredFolders: [],
                            invokeAiPath: undefined,
                            invokeDbSnapshot: undefined,
                            invokeDbSnapshots: undefined,
                            invokeOwnerSelection: undefined,
                            a1111Path: undefined,
                            comfyUiPath: undefined,
                            resourceFolders: [],
                            importIntermediates: false,
                            enableAutoThumbnailHealing: true,
                            thumbnailOptimizationProfile: 'balanced',
                            promptMaskingEnabled: DEFAULT_APP_SETTINGS.promptMaskingEnabled,
                            maskedKeywords: [...DEFAULT_APP_SETTINGS.maskedKeywords],
                            maskingMode: DEFAULT_APP_SETTINGS.maskingMode,
                            hasCompletedOnboarding: false,
                        };
                        return {
                            ...legacyState,
                            images: [],
                            collections: [],
                            smartCollections: [],
                            recentSearches: [],
                            settings: cleanSettings,
                        };
                    });

                    useSettingsStore.setState({ settings: scheduled.state.settings });
                    try {
                        console.log('[Purge] Clearing React Query cache and store...');
                        await queryClient.resetQueries();
                        useSearchStore.getState().clearAllFilters();
                        useSearchStore.getState().setImages([]);
                    } catch (cleanupError) {
                        console.error('[Purge] Post-schedule UI cleanup failed; restart is still required:', cleanupError);
                    }

                    addToast(scheduled.message, 'success');
                    console.log('[Purge] Factory reset committed; startup recovery will materialize library.json.');
                } catch (error) {
                    libraryState.setBackgroundHealingPaused(healingWasPaused);
                    try {
                        await resumeWatcher();
                    } catch (resumeError) {
                        console.error('[Purge] Failed to resume watcher after scheduling failure:', resumeError);
                    }
                    throw error;
                }
            });
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            console.error('[Purge] Purge failed:', e);
            addToast('Purge failed: ' + message, 'error');
        }
    }, [addToast, cancelSyncAction, queryClient]);

    return (
        <SyncContext.Provider
            value={{
                applyInvokeConnection,
                startInvokeSync,
                startTargetedLiveSync,
                cancelSync,
                syncStatus,
                syncState: { status: syncStatus, progress: syncProgress },
                isLiveSyncing,
                isInvokeSyncActive,
                setIsLiveSyncing,
                cleanLibrary,
                invokeOwnerScopeState,
                selectInvokeOwnerScope,
                retryInvokeOwnerScope,
                waitForOwnerCacheRepair,
                repairOwnerCacheAfterImport,
            }}
        >
            {children}
        </SyncContext.Provider>
    );
};

export const useSync = () => {
    const context = useContext(SyncContext);
    if (!context) throw new Error('useSync must be used within SyncProvider');
    return context;
};
