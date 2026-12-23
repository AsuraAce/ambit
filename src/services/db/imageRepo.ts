import { invoke } from '@tauri-apps/api/core';
import { commands, type DeleteRemovedImagesResult, type ImageRecord, type RemovedLifecycleMutationResult } from '../../bindings';
import { unwrap } from '../../utils/spectaUtils';
import {
    AIImage,
    FacetType,
    GeneratorTool,
    ImageMetadata,
    getDetectedSourceKind,
    type PhotoMetadata,
    type SourceKind,
    type VideoMetadataField,
} from '../../types';
import { getDb, dbMutex } from './connection';
import { selectReadonly } from './readonlySelect';
import { mapRowToImage, getImageFieldsLight, getImageFieldsFull, REMOVED_IMAGE_FIELDS, type ImageRow } from './repoUtils';
import { normalizePath, urlToPath } from '../../utils/pathUtils';
import { orderFacetTypes, TouchedFacetResources } from '../../utils/touchedFacetTypes';
import { debugLiveWatchPerf, elapsedMs, infoLiveWatchPerf, liveWatchNow } from '../../utils/liveWatchPerf';
import { isBrowserMockMode } from '../runtime';
import { deleteBrowserMockImages, getBrowserMockImages, updateBrowserMockImage } from '../browserMockData';
import { clearLibraryStatsCache } from './searchRepo';
import { assertMutationMatched } from './mutationGuard';
import { throwIfInvokeAborted } from '../invoke/abort';
import {
    clearAllCollectionThumbnailCaches,
    clearCollectionThumbnailCacheForCollections,
    clearCollectionThumbnailCacheForImages,
    clearInvokeBoardThumbnailCaches,
} from './collectionRepo';
import { scanImageNative } from '../metadataParser';
import { isSameInvokePath } from '../invoke/pathIdentity';
import { isKnownInvokeImageAsset } from '../../utils/invokeImageSource';

type PersistableImageRecord = ImageRecord;

const CURRENT_THUMBNAIL_VERSION = 2;

interface CountRow {
    count: number;
}

interface OriginalParsedMetadataRow {
    original_parsed_json: string | null;
}

interface MetadataJsonRow {
    metadata_json: string | null;
}

const SQLITE_PARAM_CHUNK_SIZE = 900;

export const setImageSourceKind = async (imageIds: string[], sourceKindOverride: SourceKind | null): Promise<number> => {
    if (imageIds.length === 0) return 0;

    if (isBrowserMockMode()) {
        const idSet = new Set(imageIds);
        getBrowserMockImages().forEach((image) => {
            if (!idSet.has(image.id)) return;
            const effectiveKind = sourceKindOverride ?? getDetectedSourceKind(image);
            updateBrowserMockImage(image.id, {
                sourceKindOverride: sourceKindOverride ?? undefined,
                sourceKind: effectiveKind,
                displayTimestamp: effectiveKind === 'photograph' ? (image.captureWallTimeMs ?? image.timestamp) : image.timestamp,
            });
        });
        clearLibraryStatsCache();
        return imageIds.length;
    }

    const updated = await unwrap(commands.setImageSourceKind(imageIds, sourceKindOverride));
    clearLibraryStatsCache();
    await clearCollectionThumbnailCacheForImages(imageIds);
    return updated;
};

const chunkItems = <T>(items: T[], chunkSize = SQLITE_PARAM_CHUNK_SIZE): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += chunkSize) {
        chunks.push(items.slice(i, i + chunkSize));
    }
    return chunks;
};

const buildPersistableImageRecord = (image: AIImage): PersistableImageRecord => ({
    id: normalizePath(image.id),
    path: normalizePath(image.id),
    width: image.width,
    height: image.height,
    fileSize: image.fileSize || 0,
    fileHash: image.fileHash || null,
    timestamp: image.timestamp,
    metadataJson: image.mediaType === 'video' || getDetectedSourceKind(image) === 'generated' ? JSON.stringify(image.metadata) : '{}',
    thumbnailPath: urlToPath(image.thumbnailUrl),
    microThumbnail: image.microThumbnail || null,
    thumbnailSource: image.thumbnailSource || null,
    thumbnailVersion: image.thumbnailVersion ?? CURRENT_THUMBNAIL_VERSION,
    detectedSourceKind: getDetectedSourceKind(image),
    sourceKindOverride: image.sourceKindOverride ?? null,
    photoMetadata: image.photoMetadata ?? null,
    photoMetadataError: image.photoMetadataError ?? null,
    captureWallTimeMs: image.captureWallTimeMs ?? null,
    isFavorite: !!image.isFavorite,
    isPinned: !!image.isPinned,
    isDeleted: !!image.isDeleted,
    isMissing: !!image.isMissing,
    userMasked: image.userMasked === true ? true : image.userMasked === false ? false : null,
    groupId: image.groupId || null,
    boardId: image.boardId || null,
    notes: image.notes || null,
    originalMetadataJson: image.originalChunks
        ? Object.keys(image.originalChunks).length > 0
            ? JSON.stringify(image.originalChunks)
            : null
        : image.originalMetadata
          ? JSON.stringify(image.originalMetadata)
          : null,
    originalStateJson: image.originalState ? JSON.stringify(image.originalState) : null,
    isCorrupt: !!image.isCorrupt,
    // InvokeAI rows always have a name. Native upsert uses it to distinguish an
    // authoritative nullable source snapshot from omitted generic-scan fields.
    invokeImageName: image.invokeImageName || null,
    invokeImageCategory: image.invokeImageCategory || null,
    invokeImageOrigin: image.invokeImageOrigin || null,
    invokeOwnerId: image.invokeOwnerId || null,
});

const persistImageRecords = async (records: PersistableImageRecord[], db: Awaited<ReturnType<typeof getDb>>) => {
    const CHUNK_SIZE = 5000;
    console.log(
        `[RepoDebug] Saving batch. First record originalMetadataJson:`,
        records[0].originalMetadataJson ? records[0].originalMetadataJson.substring(0, 100) : 'NULL'
    );

    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
        const chunk = records.slice(i, i + CHUNK_SIZE);
        try {
            const chunkStartedAt = liveWatchNow();
            await unwrap(commands.saveImagesBatch(chunk));
            debugLiveWatchPerf('DB image batch persisted', {
                batchIndex: Math.floor(i / CHUNK_SIZE) + 1,
                chunkSize: chunk.length,
                chunkMs: elapsedMs(chunkStartedAt),
            });
        } catch (e) {
            console.error('[DB] Rust batch insert failed', e);
            throw e;
        }
    }

    const defaultVisibleIds = records.filter((record) => record.userMasked === false).map((record) => record.id);

    const cleanupStartedAt = liveWatchNow();
    for (const chunk of chunkItems(defaultVisibleIds)) {
        const placeholders = chunk.map(() => '?').join(',');
        await db.execute(`UPDATE images SET user_masked = NULL WHERE user_masked = 0 AND id IN (${placeholders})`, chunk);
    }
    debugLiveWatchPerf('DB user_masked cleanup complete', {
        imageCount: records.length,
        cleanupCandidates: defaultVisibleIds.length,
        cleanupMs: elapsedMs(cleanupStartedAt),
    });
    await clearCollectionThumbnailCacheForImages(records.map((record) => record.id));
};

const clearFacetRelatedStatsCache = async () => {
    clearLibraryStatsCache();
};

const normalizeFacetType = (type: string): FacetType | null => {
    switch (type) {
        case 'checkpoints':
        case 'loras':
        case 'embeddings':
        case 'hypernetworks':
        case 'controlNets':
        case 'ipAdapters':
        case 'tools':
            return type;
        case 'control_nets':
            return 'controlNets';
        case 'ip_adapters':
            return 'ipAdapters';
        default:
            return null;
    }
};

export interface FacetBuildOptions {
    /** Aborting stops the native build at its next database step (#533); the call then rejects with `Aborted`. */
    signal?: AbortSignal;
}

// Runs one native facet build. With a signal the build gets an id, and an abort while the
// build is still pending asks Rust to stop it. Nothing is sent once the call has settled.
const runStoppableFacetBuild = async (
    options: FacetBuildOptions | undefined,
    run: (buildId: string | null) => Promise<number>
): Promise<number> => {
    const signal = options?.signal;
    if (!signal) return run(null);
    throwIfInvokeAborted(signal);
    const buildId = crypto.randomUUID();
    const stop = () => {
        void commands.stopFacetBuild(buildId).catch((error: unknown) => {
            console.warn('[DB] Failed to stop a facet build.', error);
        });
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
        return await run(buildId);
    } catch (error) {
        // A stopped build reports its interruption; callers handle a cancellation as `Aborted`.
        throwIfInvokeAborted(signal);
        throw error;
    } finally {
        signal.removeEventListener('abort', stop);
    }
};

const runRebuildFacetCache = async (options?: FacetBuildOptions): Promise<number> => {
    const count = await runStoppableFacetBuild(options, (buildId) => unwrap(commands.rebuildFacetCache(buildId)));
    await clearFacetRelatedStatsCache();
    return count;
};

const runRebuildFacetCacheIncrementalBatch = async (types: string[], options?: FacetBuildOptions): Promise<number> => {
    const facetTypes = orderFacetTypes(types.map(normalizeFacetType).filter((type): type is FacetType => type !== null));
    if (facetTypes.length === 0) {
        return 0;
    }

    const count = await runStoppableFacetBuild(options, (buildId) =>
        invoke<number>('rebuild_facet_cache_incremental_batch', { facetTypes, buildId })
    );
    await clearFacetRelatedStatsCache();
    return count;
};

const runRefreshFacetCacheForResources = async (resources: TouchedFacetResources, options?: FacetBuildOptions): Promise<number> => {
    const count = await runStoppableFacetBuild(options, (buildId) =>
        invoke<number>('refresh_facet_cache_for_resources', { touches: resources, buildId })
    );
    await clearFacetRelatedStatsCache();
    return count;
};

export const insertImage = async (image: AIImage) => {
    if (isBrowserMockMode()) return;

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        const record = buildPersistableImageRecord(image);
        await persistImageRecords([record], db);

        // Junction Table Sync
        if (image.boardId) {
            await db.execute('INSERT OR IGNORE INTO collection_images (collection_id, image_id) VALUES (?, ?)', [image.boardId, record.id]);
            await clearCollectionThumbnailCacheForCollections([image.boardId]);
        }
    });
};

export const insertImagesBatch = async (images: AIImage[]) => {
    if (isBrowserMockMode()) return;

    if (images.length === 0) return;
    const insertStartedAt = liveWatchNow();

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        const records = images.map(buildPersistableImageRecord);
        await persistImageRecords(records, db);
    });

    infoLiveWatchPerf('insertImagesBatch complete', {
        imageCount: images.length,
        totalMs: elapsedMs(insertStartedAt),
    });

    // rebuildFacetCache() is no longer called automatically per batch to avoid O(N^2) behavior during syncs.
    // It should be called once at the end of the sync/import process.
};

export interface ImagePathIdentityMove {
    oldId: string;
    newId: string;
    thumbnailPath?: string | null;
    thumbnailSource?: string | null;
}

export interface ImagePathIdentityMoveResult {
    moved: number;
    skippedTargetExists: number;
    skippedSourceMissing: number;
}

export const moveImagePathIdentities = async (moves: ImagePathIdentityMove[]): Promise<ImagePathIdentityMoveResult> => {
    if (moves.length === 0) {
        return { moved: 0, skippedTargetExists: 0, skippedSourceMissing: 0 };
    }

    if (isBrowserMockMode()) {
        let moved = 0;
        let skippedTargetExists = 0;
        let skippedSourceMissing = 0;

        for (const move of moves) {
            const oldImage = getBrowserMockImages().find((image) => image.id === move.oldId);
            if (!oldImage) {
                skippedSourceMissing++;
                continue;
            }

            if (getBrowserMockImages().some((image) => image.id === move.newId)) {
                skippedTargetExists++;
                continue;
            }

            updateBrowserMockImage(move.oldId, {
                id: move.newId,
                url: move.newId,
                thumbnailUrl: move.thumbnailPath || move.newId,
                thumbnailSource: move.thumbnailSource || undefined,
                isMissing: false,
            });
            moved++;
        }

        return { moved, skippedTargetExists, skippedSourceMissing };
    }

    const normalizedMoves = moves
        .map((move) => ({
            oldId: normalizePath(move.oldId),
            newId: normalizePath(move.newId),
            thumbnailPath: move.thumbnailPath ? normalizePath(move.thumbnailPath) : null,
            thumbnailSource: move.thumbnailSource || null,
        }))
        .filter((move) => move.oldId !== move.newId);

    if (normalizedMoves.length === 0) {
        return { moved: 0, skippedTargetExists: 0, skippedSourceMissing: 0 };
    }

    return unwrap(commands.moveImagePathIdentities(normalizedMoves));
};

export const moveImagePathIdentity = async (
    oldId: string,
    newId: string,
    thumbnailPath?: string | null,
    thumbnailSource?: string | null
): Promise<boolean> => {
    const result = await moveImagePathIdentities([
        {
            oldId,
            newId,
            thumbnailPath,
            thumbnailSource,
        },
    ]);
    return result.moved === 1;
};

export const markImagePathIdentitiesMissing = async (ids: string[]): Promise<number> => {
    if (ids.length === 0) return 0;

    const normalizedIds = Array.from(new Set(ids.map(normalizePath)));
    if (isBrowserMockMode()) {
        let marked = 0;
        normalizedIds.forEach((id) => {
            const existing = getBrowserMockImages().find((image) => image.id === id);
            if (!existing || existing.isMissing) return;
            updateBrowserMockImage(id, { isMissing: true });
            marked++;
        });
        return marked;
    }

    return unwrap(commands.markImagePathIdentitiesMissing(normalizedIds));
};

/**
 * Rebuilds the facet_cache table with pre-computed counts for all resources.
 * This runs the expensive queries once per import, so getFacets becomes instant.
 */
export const rebuildFacetCache = async (): Promise<number> => {
    if (isBrowserMockMode()) return 0;

    try {
        const count = await runRebuildFacetCache();
        console.log(`[DB] Rebuilt facet cache with ${count} entries`);
        return count;
    } catch (e) {
        console.error('[DB] Failed to rebuild facet cache', e);
        return 0;
    }
};

export const rebuildFacetCacheStrict = async (options?: FacetBuildOptions): Promise<number> => {
    const count = await runRebuildFacetCache(options);
    console.log(`[DB] Rebuilt facet cache with ${count} entries`);
    return count;
};

/**
 * Rebuilds a specific facet type in the cache.
 * Much faster than a full rebuild for metadata edits.
 * @param type 'checkpoints' | 'tools' | 'loras' | 'embeddings' | 'hypernetworks' | 'controlNets' | 'ipAdapters'
 */
export const rebuildFacetCacheIncremental = async (type: string): Promise<number> => {
    if (isBrowserMockMode()) return 0;

    try {
        const count = await runRebuildFacetCacheIncrementalBatch([type]);
        console.log(`[DB] Rebuilt incremental facet cache for ${type}: ${count} entries`);
        return count;
    } catch (e) {
        console.error(`[DB] Failed to rebuild incremental facet cache for ${type}`, e);
        return 0;
    }
};

export const rebuildFacetCacheIncrementalBatch = async (types: string[]): Promise<number> => {
    try {
        const count = await runRebuildFacetCacheIncrementalBatch(types);
        console.log(`[DB] Rebuilt incremental facet cache for ${types.join(', ')}: ${count} entries`);
        return count;
    } catch (e) {
        console.error(`[DB] Failed to rebuild incremental facet cache batch for ${types.join(', ')}`, e);
        return 0;
    }
};

export const rebuildFacetCacheIncrementalBatchStrict = async (types: string[], options?: FacetBuildOptions): Promise<number> => {
    const count = await runRebuildFacetCacheIncrementalBatch(types, options);
    console.log(`[DB] Rebuilt incremental facet cache for ${types.join(', ')}: ${count} entries`);
    return count;
};

export const refreshFacetCacheForResourcesStrict = async (
    resources: TouchedFacetResources,
    options?: FacetBuildOptions
): Promise<number> => {
    if (isBrowserMockMode()) return 0;

    const count = await runRefreshFacetCacheForResources(resources, options);
    console.log('[DB] Refreshed live facet cache resources:', count);
    return count;
};

const THUMBNAIL_FACET_TYPES = ['checkpoints', 'loras', 'embeddings', 'hypernetworks', 'controlNets', 'ipAdapters'];

// One shared thumbnail facet rebuild and the callers waiting on it. It is stopped only when
// every caller passed a signal and all of those aborted: a mask or Maintenance caller, which
// passes none, always gets its rebuild (#578).
interface ThumbnailFacetRebuild {
    promise: Promise<void>;
    controller: AbortController;
    signals: AbortSignal[];
    unstoppable: boolean;
}

let runningThumbnailFacetRebuild: ThumbnailFacetRebuild | null = null;
let queuedThumbnailFacetRebuild: ThumbnailFacetRebuild | null = null;

const runThumbnailFacetRebuild = async (signal: AbortSignal): Promise<void> => {
    try {
        const count = await runRebuildFacetCacheIncrementalBatch(THUMBNAIL_FACET_TYPES, { signal });
        console.log(`[DB] Rebuilt incremental facet cache for ${THUMBNAIL_FACET_TYPES.join(', ')}: ${count} entries`);
    } catch (e) {
        // Only a stop reaches the callers; any other failure is logged, as before.
        if (signal.aborted) throw e;
        console.error(`[DB] Failed to rebuild incremental facet cache batch for ${THUMBNAIL_FACET_TYPES.join(', ')}`, e);
    }
};

const createThumbnailFacetRebuild = (start: (rebuild: ThumbnailFacetRebuild) => Promise<void>): ThumbnailFacetRebuild => {
    const rebuild: ThumbnailFacetRebuild = {
        promise: Promise.resolve(),
        controller: new AbortController(),
        signals: [],
        unstoppable: false,
    };
    rebuild.promise = start(rebuild).finally(() => {
        if (runningThumbnailFacetRebuild === rebuild) runningThumbnailFacetRebuild = null;
    });
    return rebuild;
};

const joinThumbnailFacetRebuild = (rebuild: ThumbnailFacetRebuild, signal: AbortSignal | undefined): Promise<void> => {
    if (!signal) {
        rebuild.unstoppable = true;
        return rebuild.promise;
    }
    rebuild.signals.push(signal);
    const stopIfNobodyNeedsIt = () => {
        if (!rebuild.unstoppable && rebuild.signals.every((waiter) => waiter.aborted)) rebuild.controller.abort();
    };
    signal.addEventListener('abort', stopIfNobodyNeedsIt, { once: true });
    return rebuild.promise;
};

/**
 * Rebuilds the facet types whose thumbnails a mask or thumbnail change can affect. Each
 * rebuild takes 30-40 s on a large library, and back-to-back masks used to queue one each
 * (#464). A call during a rebuild waits for one more rebuild that starts after it, so it
 * still sees its own change; any further calls in that time share that rebuild. A rebuild
 * whose every caller aborted its signal is stopped and rejects with `Aborted`.
 */
export const rebuildThumbnailFacetCache = (options?: FacetBuildOptions): Promise<void> => {
    const signal = options?.signal;
    if (signal?.aborted) return Promise.resolve().then(() => throwIfInvokeAborted(signal));
    // A queued rebuild whose every caller aborted never runs; a new caller queues its own.
    const queuedRebuild = queuedThumbnailFacetRebuild;
    if (queuedRebuild && !queuedRebuild.controller.signal.aborted) return joinThumbnailFacetRebuild(queuedRebuild, signal);
    const running = runningThumbnailFacetRebuild;
    if (!running) {
        const rebuild = createThumbnailFacetRebuild((self) => runThumbnailFacetRebuild(self.controller.signal));
        runningThumbnailFacetRebuild = rebuild;
        return joinThumbnailFacetRebuild(rebuild, signal);
    }
    const queued = createThumbnailFacetRebuild((self) =>
        running.promise
            .catch(() => undefined)
            .then(() => {
                if (queuedThumbnailFacetRebuild === self) queuedThumbnailFacetRebuild = null;
                if (!self.controller.signal.aborted) runningThumbnailFacetRebuild = self;
                return runThumbnailFacetRebuild(self.controller.signal);
            })
    );
    queuedThumbnailFacetRebuild = queued;
    return joinThumbnailFacetRebuild(queued, signal);
};

/**
 * High-performance bulk sync of the collection_images junction table.
 * Links images to their InvokeAI boards.
 * @param ids Optional array of image IDs to sync. If omitted, syncs all images with board_ids.
 */
export const syncCollectionImages = async (ids?: string[]) => {
    if (isBrowserMockMode()) return;

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        console.log(`[DB] Performing bulk collection sync${ids ? ` for ${ids.length} images` : ''}...`);

        let requestedImages = `
            SELECT *
            FROM scoped_images AS images
            WHERE invoke_scope_hidden = 0
        `;

        const params: unknown[] = [];
        if (ids && ids.length > 0) {
            // SQLite has a limit on parameters, so we chunk if necessary,
            // but for typical batch sizes (500) it's fine.
            const placeholders = ids.map(() => '?').join(',');
            requestedImages += ` AND id IN (${placeholders})`;
            params.push(...ids);
        }

        const query = `
            WITH requested_images AS (${requestedImages})
            INSERT OR IGNORE INTO collection_images (collection_id, image_id)
            SELECT snapshot.collection_id, images.id
            FROM requested_images images
            JOIN invoke_board_membership_snapshot snapshot
              ON snapshot.invoke_image_name = images.invoke_image_name
            JOIN scoped_collections collection
              ON collection.id = snapshot.collection_id
             AND collection.invoke_source_id IS images.invoke_source_id
            LEFT JOIN invoke_board_membership_exclusions exclusion
              ON exclusion.collection_id = snapshot.collection_id
             AND exclusion.invoke_image_name = snapshot.invoke_image_name
            WHERE exclusion.collection_id IS NULL
            UNION
            SELECT addition.collection_id, images.id
            FROM requested_images images
            JOIN invoke_board_membership_additions addition
              ON addition.image_id = images.id
            JOIN scoped_collections collection
              ON collection.id = addition.collection_id
        `;

        await db.execute(query, params);
        if (ids && ids.length > 0) {
            await clearCollectionThumbnailCacheForImages(ids);
        } else {
            await clearInvokeBoardThumbnailCaches();
        }
        console.log('[DB] Bulk collection sync complete.');
    });
};

/**
 * Safely updates individual fields within the metadata_json blob without overwriting the entire object.
 * CRITICAL: Prevents data loss when editing from "light" grid view imagery.
 */
export const updateImageMetadataFields = async (id: string, updates: Record<string, unknown>) => {
    if (isBrowserMockMode()) {
        const image = getBrowserMockImages().find((item) => item.id === id);
        if (image) {
            const fieldSources =
                image.mediaType === 'video'
                    ? Object.keys(updates).reduce(
                          (sources, key) => {
                              if (
                                  [
                                      'tool',
                                      'positivePrompt',
                                      'negativePrompt',
                                      'model',
                                      'overrideModel',
                                      'generationType',
                                      'generationMode',
                                  ].includes(key)
                              ) {
                                  sources[key as VideoMetadataField] = 'user_override';
                                  if (key === 'overrideModel') sources.model = 'user_override';
                              }
                              return sources;
                          },
                          { ...image.metadata.fieldSources }
                      )
                    : image.metadata.fieldSources;
            updateBrowserMockImage(id, { metadata: { ...image.metadata, ...updates, fieldSources } });
        }
        return;
    }

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        const normalizedId = normalizePath(id);

        let query = 'UPDATE images SET metadata_json = ';
        let jsonSetExpr = 'metadata_json';
        const params: unknown[] = [];
        // The video CASE below repeats the expression, so its placeholders are numbered to reuse one value. All of
        // them must be: the plugin counts a plain `?` separately from the numbered ones.
        const bind = (value: unknown) => `$${params.push(value)}`;

        Object.entries(updates).forEach(([key, value]) => {
            // CRITICAL: If value is an array or object, it must be serialized and passed via JSON function
            // Otherwise SQLite might store it as a literal string "[object Object]" or similar corruption.
            const previousExpr = jsonSetExpr;
            if (value !== null && typeof value === 'object') {
                jsonSetExpr = `json_set(${previousExpr}, '$.${key}', json(${bind(JSON.stringify(value))}))`;
            } else {
                jsonSetExpr = `json_set(${previousExpr}, '$.${key}', ${bind(value)})`;
            }
            if (['tool', 'positivePrompt', 'negativePrompt', 'model', 'overrideModel', 'generationType', 'generationMode'].includes(key)) {
                let videoExpr = `json_set(${jsonSetExpr}, '$.fieldSources.${key}', 'user_override')`;
                if (key === 'overrideModel') {
                    videoExpr = `json_set(${videoExpr}, '$.fieldSources.model', 'user_override')`;
                }
                jsonSetExpr = `CASE WHEN media_type = 'video' THEN ${videoExpr} ELSE ${jsonSetExpr} END`;
            }
        });

        query += jsonSetExpr;

        // SPECIAL CASE: 'tool' is a real column, so we must update it too if it's in the updates
        if ('tool' in updates) {
            query += `, tool = ${bind(updates.tool)}`;
        }

        if ('positivePrompt' in updates || 'positive_prompt' in updates) {
            query += `, positive_prompt = ${bind((updates.positivePrompt ?? updates.positive_prompt) || null)}`;
        }

        if ('negativePrompt' in updates || 'negative_prompt' in updates) {
            query += `, negative_prompt = ${bind((updates.negativePrompt ?? updates.negative_prompt) || null)}`;
        }

        if ('seed' in updates) {
            query += `, seed = ${bind(updates.seed ?? null)}`;
        }

        if ('generationMode' in updates || 'generationType' in updates) {
            query += `, generation_type = ${bind(updates.generationMode ?? updates.generationType ?? null)}`;
        }

        // SPECIAL CASE: Model name is also denormalized for filtering
        if ('overrideModel' in updates) {
            query += `, resolved_model_name = ${bind(updates.overrideModel)}`;
        } else if ('model' in updates) {
            query += `, resolved_model_name = ${bind(updates.model)}`;
        }

        query += ` WHERE id = ${bind(normalizedId)} AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)`;

        const result = await db.execute(query, params);
        assertMutationMatched(result, normalizedId, 'Updating metadata');
    });
};

/**
 * Reverts the entire metadata_json for an image to its original state (if stored)
 * or effectively clears all user-applied overrides by setting metadata_json to null.
 * Also resets denormalized columns like 'tool'.
 */
export const revertImageMetadata = async (id: string) => {
    if (isBrowserMockMode()) return;

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        const normalizedId = normalizePath(id);

        // 1. Fetch the original parsed metadata (already parsed, no re-parsing needed!)
        const rows = await db.select<OriginalParsedMetadataRow[]>('SELECT original_parsed_json FROM scoped_images WHERE id = ?', [
            normalizedId,
        ]);
        if (rows.length === 0) {
            throw new Error(`Reverting metadata failed because the asset was not found: ${normalizedId}`);
        }
        const img = rows[0];

        if (!img.original_parsed_json) {
            // If no original parsed metadata, just clear overrides
            const result = await db.execute(
                `
                UPDATE images 
                SET metadata_json = NULL,
                    tool = NULL,
                    model_hash = NULL,
                    model_name = NULL,
                    resolved_model_name = NULL,
                    seed = NULL,
                    generation_type = NULL,
                    positive_prompt = NULL,
                    negative_prompt = NULL
                WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)
            `,
                [normalizedId]
            );
            assertMutationMatched(result, normalizedId, 'Reverting metadata');
            return;
        }

        let originalMetadata: Partial<ImageMetadata> & {
            positive_prompt?: string;
            negative_prompt?: string;
        };
        try {
            originalMetadata = JSON.parse(img.original_parsed_json) as typeof originalMetadata;
        } catch (error) {
            console.error('[DB] Failed to parse original metadata:', error);
            const result = await db.execute(
                'UPDATE images SET metadata_json = NULL, seed = NULL, generation_type = NULL, positive_prompt = NULL, negative_prompt = NULL WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
                [normalizedId]
            );
            assertMutationMatched(result, normalizedId, 'Reverting metadata');
            return;
        }

        // SAFEGUARD: Ensure the image doesn't disappear from the UI after revert.
        originalMetadata.isIntermediate = false;

        // 2. Update metadata_json and denormalized columns with the baseline
        // CRITICAL: Set metadata_json = original_parsed_json to ensure they match exactly
        const result = await db.execute(
            `
                UPDATE images 
                SET metadata_json = ?,
                    model_hash = ?,
                    model_name = ?,
                    tool = ?,
                    resolved_model_name = ?,
                    seed = ?,
                    positive_prompt = ?,
                    negative_prompt = ?,
                    generation_type = ?
                WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)
            `,
            [
                img.original_parsed_json, // Use the exact same JSON string!
                originalMetadata.modelHash || null,
                originalMetadata.model || null,
                originalMetadata.tool || GeneratorTool.UNKNOWN,
                originalMetadata.model || null, // resolved_model_name matches model_name on revert
                originalMetadata.seed ?? null,
                originalMetadata.positivePrompt ?? originalMetadata.positive_prompt ?? null,
                originalMetadata.negativePrompt ?? originalMetadata.negative_prompt ?? null,
                originalMetadata.generationMode ?? originalMetadata.generationType ?? null,
                normalizedId,
            ]
        );
        assertMutationMatched(result, normalizedId, 'Reverting metadata');
    });
};

/**
 * Atomic update for the notes column.
 */
export const updateImageNotesCol = async (id: string, notes: string | null) => {
    if (isBrowserMockMode()) {
        updateBrowserMockImage(id, { notes: notes ?? undefined });
        return;
    }

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        const normalizedId = normalizePath(id);
        const result = await db.execute(
            'UPDATE images SET notes = ? WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
            [notes, normalizedId]
        );
        assertMutationMatched(result, normalizedId, 'Updating notes');
    });
};

export const isImageNew = async (id: string): Promise<boolean> => {
    if (isBrowserMockMode()) {
        return !getBrowserMockImages().some((image) => image.id === id);
    }

    const db = await getDb();
    const result = await db.select<CountRow[]>(`SELECT count(*) as count FROM images WHERE id = ?`, [id]);
    return (result[0]?.count || 0) === 0;
};

export const getAllImages = async (
    limit?: number,
    offset: number = 0,
    prioritizePinned: boolean = false,
    showIntermediates: boolean = false,
    showGrids: boolean = false,
    showInvokeImageAssets: boolean = false
): Promise<AIImage[]> => {
    if (isBrowserMockMode()) {
        const images = getBrowserMockImages()
            .filter((image) => !image.isDeleted)
            .filter((image) => showIntermediates || !(image.isIntermediate || image.metadata.isIntermediate))
            .filter((image) => showGrids || !image.metadata.isGrid)
            .filter((image) => showInvokeImageAssets || !isKnownInvokeImageAsset(image.invokeImageCategory))
            .sort((a, b) => (prioritizePinned && a.isPinned !== b.isPinned ? (a.isPinned ? -1 : 1) : b.timestamp - a.timestamp));
        return limit ? images.slice(offset, offset + limit) : images;
    }

    const db = await getDb();
    const orderBy = prioritizePinned ? 'ORDER BY is_pinned DESC, timestamp DESC' : 'ORDER BY timestamp DESC';

    // Optimize: Use STORED generated columns instead of LIKE scan
    let filterClauses = 'WHERE invoke_scope_hidden = 0 AND is_deleted = 0';
    if (!showIntermediates) {
        filterClauses += ' AND IFNULL(is_intermediate_gen, 0) = 0';
    }
    if (!showGrids) {
        filterClauses += ' AND IFNULL(is_grid_gen, 0) = 0';
    }
    if (!showInvokeImageAssets) {
        filterClauses += ' AND IFNULL(is_invoke_asset_gen, 0) = 0';
    }

    const query = limit
        ? `SELECT ${getImageFieldsLight()} FROM scoped_images AS images ${filterClauses} ${orderBy} LIMIT ${limit} OFFSET ${offset}`
        : `SELECT ${getImageFieldsLight()} FROM scoped_images AS images ${filterClauses} ${orderBy}`;

    const rows = await db.select<ImageRow[]>(query);
    return rows.map(mapRowToImage);
};

export const getImagesByIds = async (ids: string[], options: { includeOwnerHidden?: boolean } = {}): Promise<AIImage[]> => {
    if (ids.length === 0) return [];
    if (isBrowserMockMode()) {
        const idSet = new Set(ids);
        return getBrowserMockImages().filter((image) => idSet.has(image.id));
    }

    const db = await getDb();

    const CHUNK_SIZE = 900;
    let allImages: AIImage[] = [];

    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        const chunk = ids.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const source = options.includeOwnerHidden ? 'images' : 'scoped_images';
        const ownerScope = options.includeOwnerHidden ? '' : ' AND invoke_scope_hidden = 0';
        const query = `SELECT ${getImageFieldsFull()} FROM ${source} AS images WHERE images.id IN (${placeholders})${ownerScope}`;
        const rows = await db.select<ImageRow[]>(query, chunk);
        allImages = [...allImages, ...rows.map(mapRowToImage)];
    }

    return allImages;
};

export const getFlatInvokeImageIdsForRoot = async (invokeRoot: string): Promise<string[]> => {
    const normalizedRoot = normalizePath(invokeRoot).replace(/\/$/, '');
    const imagesPrefix = `${normalizedRoot}/outputs/images/`;

    if (isBrowserMockMode()) {
        return getBrowserMockImages()
            .map((image) => normalizePath(image.id))
            .filter((id) => id.startsWith(imagesPrefix) && !id.slice(imagesPrefix.length).includes('/'));
    }

    const db = await getDb();
    const rows = await db.select<Array<{ id: string }>>(
        `SELECT id
         FROM scoped_images AS images
         WHERE id LIKE ?
           AND instr(substr(id, ?), '/') = 0`,
        [`${imagesPrefix}%`, imagesPrefix.length + 1]
    );

    return rows.map((row) => normalizePath(row.id));
};

export const getRemovedImagesByIds = async (ids: string[]): Promise<AIImage[]> => {
    if (ids.length === 0) return [];
    if (isBrowserMockMode()) {
        const normalizedIds = new Set(ids.map(normalizePath));
        return getBrowserMockImages().filter((image) => image.isDeleted && normalizedIds.has(normalizePath(image.id)));
    }
    const db = await getDb();

    const CHUNK_SIZE = 900;
    let allImages: AIImage[] = [];

    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        const chunk = ids.slice(i, i + CHUNK_SIZE).map(normalizePath);
        const placeholders = chunk.map(() => '?').join(',');
        const query = `SELECT ${REMOVED_IMAGE_FIELDS} FROM scoped_removed_images AS removed_images WHERE id IN (${placeholders}) AND invoke_scope_hidden = 0`;
        const rows = await db.select<ImageRow[]>(query, chunk);
        allImages = [...allImages, ...rows.map(mapRowToImage)];
    }

    return allImages;
};

export const getRemovedInvokeImageNames = async (invokeSourceId: string, invokeImageNames: string[]): Promise<string[]> => {
    if (invokeImageNames.length === 0) return [];
    const db = await getDb();

    const CHUNK_SIZE = 899;
    const removedNames: string[] = [];
    for (let i = 0; i < invokeImageNames.length; i += CHUNK_SIZE) {
        const chunk = invokeImageNames.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = await db.select<
            Array<{
                invoke_source_id: string;
                scope_db_path: string;
                invoke_image_name: string;
            }>
        >(
            `SELECT DISTINCT removed_images.invoke_source_id,
                             scope.db_path AS scope_db_path,
                             removed_images.invoke_image_name
             FROM removed_images AS removed_images
             JOIN invoke_owner_scope_state AS scope ON scope.state_key = 'current'
             WHERE removed_images.invoke_source_id IS NOT NULL
               AND removed_images.invoke_image_name IN (${placeholders})
               AND removed_images.invoke_scope_hidden = 0
               AND (
                   scope.scope_mode IN ('legacy', 'all')
                   OR (
                       scope.scope_mode = 'owner'
                       AND (
                           removed_images.invoke_owner_id IS NULL
                           OR removed_images.invoke_owner_id = scope.owner_id
                       )
                   )
               )`,
            chunk
        );
        removedNames.push(
            ...rows
                .filter(
                    (row) => isSameInvokePath(row.scope_db_path, invokeSourceId) && isSameInvokePath(row.invoke_source_id, invokeSourceId)
                )
                .map((row) => row.invoke_image_name)
        );
    }

    return removedNames;
};

export const getImageWithFullMetadata = async (id: string): Promise<AIImage | null> => {
    if (isBrowserMockMode()) {
        return getBrowserMockImages().find((image) => image.id === id) ?? null;
    }

    const db = await getDb();
    const normalizedId = normalizePath(id);
    const rows = await db.select<ImageRow[]>('SELECT * FROM scoped_images WHERE id = ? AND invoke_scope_hidden = 0', [normalizedId]);
    if (rows.length === 0) return null;

    const image = mapRowToImage(rows[0]);

    // --- ON-DEMAND METADATA RECOVERY ---
    // If this is an A1111 image but it's "Low Fidelity" (no rawParameters),
    // we proactively fetch the true metadata from the file.
    // This fixes "Legacy" images in the context of the Image Viewer.
    if (image.metadata.tool === GeneratorTool.AUTOMATIC1111 && !image.metadata.rawParameters) {
        try {
            const deepScan = await scanImageNative(id, '', true, true);
            if (deepScan && deepScan.metadata.rawParameters) {
                image.metadata = {
                    ...image.metadata,
                    ...deepScan.metadata,
                    rawParameters: deepScan.metadata.rawParameters,
                };
                // We DON'T persist back to DB here to avoid "magic" DB writes
                // on simple reads, but we return the high-fidelity version to the UI.
                // The user's next 'Save' or 'Copy' will use this data.
            }
        } catch (e) {
            console.error('Failed deep scan for', id, e);
        }
    }

    return image;
};

// Favorites and pins failed with "database is locked" (#457). `id IN (SELECT id FROM scoped_images)`
// read the whole library while the write held the lock (20 s cold on a 296k-image library), and the
// next write waited behind it. The correlated EXISTS reads only the target row.
const PIN_SQL =
    'UPDATE images SET is_pinned = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)';
const FAVORITE_SQL =
    'UPDATE images SET is_favorite = $1 WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)';

// The SQL plugin's pool gives every connection but one SQLite's 5 s busy wait (connection.ts sets
// the 60 s timeout on one pooled connection), so a flag write can still meet another write. These
// idempotent writes retry busy errors, and the pool's acquire timeout counts as busy too. The budget
// runs from the click, queue wait included: a write that fails late rolls the gallery back to the
// snapshot taken at its click, so it must give up while that snapshot is still recent.
const FLAG_WRITE_BUSY_BUDGET_MS = 15_000;
const FLAG_WRITE_RETRY_DELAY_MS = 250;
/** One deadline for every write a click makes, so a bulk toggle also gives up about 15 s after the click. */
export const flagWriteDeadline = () => Date.now() + FLAG_WRITE_BUSY_BUDGET_MS;
const isDatabaseBusy = (error: unknown) =>
    /database is locked|pool timed out/i.test(error instanceof Error ? error.message : String(error));

const retryWhileDatabaseBusy = async (write: () => Promise<void>, deadline: number) => {
    let lastError: unknown = new Error('database is locked: an earlier write to this image used up the retry budget');
    // No attempt starts after the deadline; one already running may still take the pool's own timeouts.
    while (Date.now() < deadline) {
        try {
            await write();
            return;
        } catch (error) {
            if (!isDatabaseBusy(error)) throw error;
            lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, FLAG_WRITE_RETRY_DELAY_MS));
    }
    throw lastError;
};

// Writes to one image's flag run in order, so a retrying older toggle never lands after a newer one.
const pendingFlagWrites = new Map<string, Promise<void>>();

const writeImageFlag = (
    flag: 'favorite' | 'pin',
    normalizedId: string,
    write: () => Promise<void>,
    deadline = flagWriteDeadline()
): Promise<void> => {
    const key = `${flag}:${normalizedId}`;
    const previous = pendingFlagWrites.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => retryWhileDatabaseBusy(write, deadline));
    pendingFlagWrites.set(key, current);
    const forget = () => {
        if (pendingFlagWrites.get(key) === current) pendingFlagWrites.delete(key);
    };
    void current.then(forget, forget);
    return current;
};

const writePinned = (id: string, isPinned: boolean, deadline?: number) => {
    const normalizedId = normalizePath(id);
    return writeImageFlag(
        'pin',
        normalizedId,
        async () => {
            const db = await getDb();
            const result = await db.execute(PIN_SQL, [isPinned ? 1 : 0, normalizedId]);
            assertMutationMatched(result, normalizedId, 'Updating pin');
            await clearCollectionThumbnailCacheForImages([normalizedId]);
        },
        deadline
    );
};

const writeFavorite = (id: string, isFavorite: boolean, deadline?: number) => {
    const normalizedId = normalizePath(id);
    return writeImageFlag(
        'favorite',
        normalizedId,
        async () => {
            const db = await getDb();
            const result = await db.execute(FAVORITE_SQL, [isFavorite ? 1 : 0, normalizedId]);
            assertMutationMatched(result, normalizedId, 'Updating favorite');
        },
        deadline
    );
};

/** `deadline` (from `flagWriteDeadline`) lets every write of a bulk toggle share one retry window from its click. */
export const toggleImagePin = async (id: string, isPinned: boolean, deadline?: number) => {
    if (isBrowserMockMode()) {
        updateBrowserMockImage(id, { isPinned });
        return;
    }

    await writePinned(id, isPinned, deadline);
    // Note: Asset thumbnails update via facet cache rebuild, not on individual pins.
};

/** `deadline` works as for `toggleImagePin`. */
export const toggleImageFavorite = async (id: string, isFavorite: boolean, deadline?: number) => {
    if (isBrowserMockMode()) {
        updateBrowserMockImage(id, { isFavorite });
        return;
    }

    await writeFavorite(id, isFavorite, deadline);
};

/**
 * Sets the manual content mask of every given image in one statement (`null` returns an image to
 * automatic masking). A bulk mask once ran one write per image, all at once, and most of them
 * failed with "database is locked" (#463). Throws when an image is outside the library scope.
 */
export const setImageMasks = async (updates: { id: string; userMasked: boolean | null }[]) => {
    if (updates.length === 0) return;
    if (isBrowserMockMode()) {
        updates.forEach(({ id, userMasked }) => updateBrowserMockImage(id, { userMasked: userMasked ?? undefined }));
        return;
    }

    const masks = new Map(updates.map(({ id, userMasked }) => [normalizePath(id), userMasked === null ? null : userMasked ? 1 : 0]));
    const db = await getDb();
    // json_each keeps any selection size in one statement and one bound value.
    const result = await db.execute(
        `UPDATE images SET user_masked = target.value
         FROM json_each($1) AS target
         WHERE images.id = target.key AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)`,
        [JSON.stringify(Object.fromEntries(masks))]
    );
    await clearCollectionThumbnailCacheForImages([...masks.keys()]);
    if (result.rowsAffected !== masks.size) {
        throw new Error(`Updating content mask failed because ${masks.size - result.rowsAffected} of ${masks.size} assets were not found`);
    }
};

export const toggleImageIntermediate = async (id: string, isIntermediate: boolean) => {
    if (isBrowserMockMode()) {
        const image = getBrowserMockImages().find((item) => item.id === id);
        if (image) {
            updateBrowserMockImage(id, {
                isIntermediate,
                metadata: { ...image.metadata, isIntermediate },
            });
        }
        return;
    }

    const db = await getDb();
    const normalizedId = normalizePath(id);

    const result = await db.execute(
        "UPDATE images SET metadata_json = json_set(metadata_json, '$.isIntermediate', $1) WHERE id = $2 AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)",
        [isIntermediate ? 1 : 0, normalizedId]
    );
    assertMutationMatched(result, normalizedId, 'Updating intermediate status');
};

export const updateVideoPlaybackStatus = async (id: string, status: 'unknown' | 'playable' | 'external_required') => {
    if (isBrowserMockMode()) return;
    const db = await getDb();
    const result = await db.execute(
        // Runs on every video play, often right before a pin, so its scope check reads one row (#457).
        "UPDATE images SET playback_status = ? WHERE id = ? AND media_type = 'video' AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)",
        [status, normalizePath(id)]
    );
    assertMutationMatched(result, normalizePath(id), 'Updating video playback status');
};

const emptyRemovedLifecycleResult = (): RemovedLifecycleMutationResult => ({
    affectedIds: [],
    notFoundIds: [],
    membershipWarningIds: [],
    touchedResources: {
        checkpoints: [],
        loras: [],
        embeddings: [],
        hypernetworks: [],
        controlNets: [],
        ipAdapters: [],
        tools: [],
    },
});

export const removeImagesFromLibrary = async (ids: string[]) => {
    const normalizedIds = Array.from(new Set(ids.map(normalizePath).filter(Boolean)));
    if (normalizedIds.length === 0) return emptyRemovedLifecycleResult();
    if (isBrowserMockMode()) {
        const activeIds = new Set(
            getBrowserMockImages()
                .filter((image) => !image.isDeleted)
                .map((image) => image.id)
        );
        const affectedIds = normalizedIds.filter((id) => activeIds.has(id));
        affectedIds.forEach((id) => updateBrowserMockImage(id, { isDeleted: true }));
        return {
            ...emptyRemovedLifecycleResult(),
            affectedIds,
            notFoundIds: normalizedIds.filter((id) => !activeIds.has(id)),
        };
    }
    return unwrap(commands.removeImagesFromLibrary(normalizedIds));
};

export const restoreRemovedImages = async (ids: string[]) => {
    const normalizedIds = Array.from(new Set(ids.map(normalizePath).filter(Boolean)));
    if (normalizedIds.length === 0) return emptyRemovedLifecycleResult();
    if (isBrowserMockMode()) {
        const removedIds = new Set(
            getBrowserMockImages()
                .filter((image) => image.isDeleted)
                .map((image) => image.id)
        );
        const affectedIds = normalizedIds.filter((id) => removedIds.has(id));
        affectedIds.forEach((id) => updateBrowserMockImage(id, { isDeleted: false }));
        return {
            ...emptyRemovedLifecycleResult(),
            affectedIds,
            notFoundIds: normalizedIds.filter((id) => !removedIds.has(id)),
        };
    }
    return unwrap(commands.restoreRemovedImages(normalizedIds));
};

export const deleteRemovedImageFromDisk = async (id: string): Promise<DeleteRemovedImagesResult> => {
    return deleteRemovedImagesFromDisk([id]);
};

export const deleteRemovedImagesFromDisk = async (ids: string[]): Promise<DeleteRemovedImagesResult> => {
    const normalizedIds = Array.from(new Set(ids.map(normalizePath)));
    if (normalizedIds.length === 0) {
        return {
            clearedIds: [],
            trashedIds: [],
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: [],
        };
    }

    if (isBrowserMockMode()) {
        const removedIds = new Set(
            getBrowserMockImages()
                .filter((image) => image.isDeleted)
                .map((image) => image.id)
        );
        const clearedIds = normalizedIds.filter((id) => removedIds.has(id));
        deleteBrowserMockImages(clearedIds);
        return {
            clearedIds,
            trashedIds: clearedIds,
            alreadyMissingIds: [],
            failedIds: [],
            cleanupPendingIds: [],
            thumbnailWarningIds: [],
            notFoundIds: normalizedIds.filter((id) => !removedIds.has(id)),
        };
    }

    return unwrap(commands.deleteRemovedImagesFromDisk(normalizedIds));
};

export const updateImageWorkflow = async (id: string, workflowJson: string): Promise<void> => {
    if (isBrowserMockMode()) {
        const image = getBrowserMockImages().find((item) => item.id === id);
        if (image) {
            updateBrowserMockImage(id, {
                metadata: { ...image.metadata, workflowJson, hasWorkflowHint: true },
            });
        }
        return;
    }

    const db = await getDb();
    const normalizedId = normalizePath(id);
    const rows = await db.select<MetadataJsonRow[]>('SELECT metadata_json FROM scoped_images WHERE id = ?', [normalizedId]);
    if (rows.length === 0) {
        throw new Error(`Updating workflow failed because the asset was not found: ${normalizedId}`);
    }

    let metadata: Partial<ImageMetadata>;
    try {
        metadata = JSON.parse(rows[0].metadata_json || '{}') as Partial<ImageMetadata>;
    } catch (error) {
        console.error('[DB] Failed to parse workflow metadata for image', normalizedId, error);
        return;
    }
    metadata.workflowJson = workflowJson;
    metadata.hasWorkflowHint = true;

    const result = await db.execute(
        'UPDATE images SET metadata_json = ? WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
        [JSON.stringify(metadata), normalizedId]
    );
    assertMutationMatched(result, normalizedId, 'Updating workflow');
};

export const updateImageWorkflowHint = async (id: string, hasWorkflow: boolean): Promise<void> => {
    if (isBrowserMockMode()) {
        const image = getBrowserMockImages().find((item) => item.id === id);
        if (image) {
            updateBrowserMockImage(id, {
                metadata: { ...image.metadata, hasWorkflowHint: hasWorkflow },
            });
        }
        return;
    }

    const db = await getDb();
    const normalizedId = normalizePath(id);
    const rows = await db.select<MetadataJsonRow[]>('SELECT metadata_json FROM scoped_images WHERE id = ?', [normalizedId]);
    if (rows.length === 0) {
        throw new Error(`Updating workflow hint failed because the asset was not found: ${normalizedId}`);
    }

    let metadata: Partial<ImageMetadata>;
    try {
        metadata = JSON.parse(rows[0].metadata_json || '{}') as Partial<ImageMetadata>;
    } catch (error) {
        console.error('[DB] Failed to parse workflow hint metadata for image', normalizedId, error);
        return;
    }
    metadata.hasWorkflowHint = hasWorkflow;

    const result = await db.execute(
        'UPDATE images SET metadata_json = ? WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)',
        [JSON.stringify(metadata), normalizedId]
    );
    assertMutationMatched(result, normalizedId, 'Updating workflow hint');
};

export const updateFavorite = async (id: string, isFavorite: boolean) => {
    if (isBrowserMockMode()) {
        updateBrowserMockImage(id, { isFavorite });
        return;
    }

    await writeFavorite(id, isFavorite);
};

export const updatePinned = async (id: string, isPinned: boolean) => {
    if (isBrowserMockMode()) {
        updateBrowserMockImage(id, { isPinned });
        return;
    }

    await writePinned(id, isPinned);
};

export const checkHiddenContentAvailability = async (): Promise<{
    hasIntermediates: boolean;
    hasGrids: boolean;
    hasInvokeImageAssets: boolean;
}> => {
    if (isBrowserMockMode()) {
        const images = getBrowserMockImages();
        return {
            hasIntermediates: images.some((image) => image.isIntermediate || image.metadata.isIntermediate),
            hasGrids: images.some((image) => image.metadata.isGrid === true),
            hasInvokeImageAssets: images.some((image) => isKnownInvokeImageAsset(image.invokeImageCategory)),
        };
    }

    // Use indexed STORED generated columns for instant lookup
    const [intermediateCheck, gridCheck, invokeAssetCheck] = await Promise.all([
        selectReadonly<Array<Record<string, number>>>(
            'SELECT 1 FROM scoped_images WHERE invoke_scope_hidden = 0 AND IFNULL(is_intermediate_gen, 0) = 1 LIMIT 1'
        ),
        selectReadonly<Array<Record<string, number>>>(
            'SELECT 1 FROM scoped_images WHERE invoke_scope_hidden = 0 AND IFNULL(is_grid_gen, 0) = 1 LIMIT 1'
        ),
        selectReadonly<Array<Record<string, number>>>(
            'SELECT 1 FROM scoped_images WHERE invoke_scope_hidden = 0 AND is_invoke_asset_gen = 1 LIMIT 1'
        ),
    ]);

    return {
        hasIntermediates: intermediateCheck.length > 0,
        hasGrids: gridCheck.length > 0,
        hasInvokeImageAssets: invokeAssetCheck.length > 0,
    };
};

/**
 * Emergency fix: Clear all thumbnail_path entries to force fallback to source images.
 * Use when thumbnails are broken/missing.
 */
export const clearAllThumbnailPaths = async (): Promise<number> => {
    if (isBrowserMockMode()) return 0;

    return await dbMutex.dispatch(async () => {
        const db = await getDb();
        let retries = 3;
        while (true) {
            try {
                const result = await db.execute(
                    'UPDATE images SET thumbnail_path = NULL, micro_thumbnail = NULL, thumbnail_source = NULL, thumbnail_version = 0, thumbnail_failure_count = 0, thumbnail_last_error = NULL, thumbnail_last_attempt_at = NULL WHERE id IN (SELECT id FROM scoped_images) AND thumbnail_path IS NOT NULL AND thumbnail_path != ""'
                );
                console.log('[DB] Cleared thumbnail paths:', result.rowsAffected);
                if (result.rowsAffected > 0) {
                    await clearAllCollectionThumbnailCaches();
                }
                return result.rowsAffected;
            } catch (e: unknown) {
                const errorMsg = e instanceof Error ? e.message : String(e);
                if (errorMsg.includes('database is locked') && retries > 1) {
                    console.log(`[DB] Locked during clear, retrying... (${retries})`);
                    await new Promise((r) => setTimeout(r, 200));
                    retries--;
                } else {
                    console.error('[DB] Failed to clear thumbnails', e);
                    throw e;
                }
            }
        }
    });
};

/**
 * Update the thumbnail_path for a single image.
 * Used by lazy thumbnail generation to persist generated thumbnails.
 */
export const updateThumbnailPath = async (id: string, thumbnailPath: string): Promise<void> => {
    if (isBrowserMockMode()) {
        updateBrowserMockImage(id, { thumbnailUrl: thumbnailPath });
        return;
    }

    const db = await getDb();
    const normalizedId = normalizePath(id);
    const normalizedThumb = normalizePath(thumbnailPath);
    const result = await db.execute(
        `UPDATE images SET thumbnail_path = ?, thumbnail_source = ?, thumbnail_version = ${CURRENT_THUMBNAIL_VERSION}, thumbnail_failure_count = 0, thumbnail_last_error = NULL, thumbnail_last_attempt_at = NULL WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)`,
        [normalizedThumb, 'ambit', normalizedId]
    );
    assertMutationMatched(result, normalizedId, 'Thumbnail update');
    await clearCollectionThumbnailCacheForImages([normalizedId]);
};

/**
 * Batch update thumbnail data for multiple images.
 * Includes path, micro-thumbnail (base64), and source for complete regeneration.
 * Uses individual updates with retry to avoid database lock issues.
 */
export const updateThumbnailPathsBatch = async (
    updates: {
        id: string;
        thumbnailPath: string;
        microThumbnail?: string | null;
        thumbnailSource?: string | null;
    }[]
): Promise<void> => {
    if (updates.length === 0) return;
    if (isBrowserMockMode()) {
        updates.forEach((update) =>
            updateBrowserMockImage(update.id, {
                thumbnailUrl: update.thumbnailPath,
                microThumbnail: update.microThumbnail ?? undefined,
                thumbnailSource: update.thumbnailSource ?? undefined,
            })
        );
        return;
    }

    const db = await getDb();
    let failCount = 0;

    // Individual updates with retry - avoids holding a transaction lock
    for (const { id, thumbnailPath, microThumbnail, thumbnailSource } of updates) {
        const normalizedId = normalizePath(id);
        const normalizedThumb = normalizePath(thumbnailPath);
        const normalizedSource = thumbnailSource || null;

        let retries = 3;
        while (retries > 0) {
            try {
                await db.execute(
                    `UPDATE images
                     SET thumbnail_path = ?,
                         micro_thumbnail = COALESCE(?, micro_thumbnail),
                         thumbnail_source = COALESCE(?, thumbnail_source),
                         thumbnail_version = CASE WHEN COALESCE(?, thumbnail_source) = 'ambit' THEN ${CURRENT_THUMBNAIL_VERSION} ELSE thumbnail_version END,
                         thumbnail_failure_count = CASE WHEN COALESCE(?, thumbnail_source) = 'ambit' THEN 0 ELSE thumbnail_failure_count END,
                         thumbnail_last_error = CASE WHEN COALESCE(?, thumbnail_source) = 'ambit' THEN NULL ELSE thumbnail_last_error END,
                         thumbnail_last_attempt_at = CASE WHEN COALESCE(?, thumbnail_source) = 'ambit' THEN NULL ELSE thumbnail_last_attempt_at END
                     WHERE id = ? AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)`,
                    [
                        normalizedThumb,
                        microThumbnail || null,
                        normalizedSource,
                        normalizedSource,
                        normalizedSource,
                        normalizedSource,
                        normalizedSource,
                        normalizedId,
                    ]
                );
                break;
            } catch (e: unknown) {
                const errorMsg = e instanceof Error ? e.message : String(e);
                if (errorMsg.includes('database is locked') && retries > 1) {
                    retries--;
                    await new Promise((r) => setTimeout(r, 50));
                } else {
                    failCount++;
                    if (failCount <= 3) {
                        console.warn(`[DB] Thumbnail update failed for ${normalizedId.slice(-40)}:`, errorMsg);
                    }
                    break;
                }
            }
        }
    }

    if (failCount > 0) {
        console.warn(`[DB] ${failCount} thumbnail updates failed`);
    }
    await clearCollectionThumbnailCacheForImages(updates.map((update) => update.id));
};

export interface ExistingMetadata {
    timestamp: number;
    fileSize: number;
    metadataJson: string;
    isFavorite: boolean;
    isPinned: boolean;
    boardId?: string;
    groupId?: string;
    notes?: string;
    detectedSourceKind: SourceKind;
    sourceKindOverride?: SourceKind;
    photoMetadata?: PhotoMetadata;
    captureWallTimeMs?: number;
}

export const getExistingMetadata = async (ids: string[]): Promise<Map<string, ExistingMetadata>> => {
    if (ids.length === 0) return new Map();
    if (isBrowserMockMode()) {
        const idSet = new Set(ids);
        const map = new Map<string, ExistingMetadata>();
        getBrowserMockImages()
            .filter((image) => idSet.has(image.id))
            .forEach((image) =>
                map.set(image.id, {
                    timestamp: image.timestamp,
                    fileSize: image.fileSize ?? 0,
                    metadataJson: JSON.stringify(image.metadata),
                    isFavorite: image.isFavorite,
                    isPinned: image.isPinned ?? false,
                    boardId: image.boardId,
                    groupId: image.groupId,
                    notes: image.notes,
                    detectedSourceKind: getDetectedSourceKind(image),
                    sourceKindOverride: image.sourceKindOverride,
                    photoMetadata: image.photoMetadata,
                    captureWallTimeMs: image.captureWallTimeMs,
                })
            );
        return map;
    }

    const db = await getDb();
    const map = new Map<string, ExistingMetadata>();
    const CHUNK_SIZE = 900;

    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        const chunk = ids.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');

        try {
            const rows = await db.select<
                {
                    id: string;
                    timestamp: number;
                    file_size: number;
                    metadata_json: string;
                    is_favorite: number;
                    is_pinned: number;
                    board_id?: string | null;
                    group_id?: string | null;
                    notes?: string | null;
                    detected_source_kind: SourceKind;
                    source_kind_override?: SourceKind | null;
                    photo_metadata_json?: string | null;
                    capture_wall_time_ms?: number | null;
                }[]
            >(
                `SELECT id, timestamp, file_size, metadata_json, is_favorite, is_pinned, board_id, group_id, notes,
                        detected_source_kind, source_kind_override, photo_metadata_json, capture_wall_time_ms
                 FROM images WHERE id IN (${placeholders})`,
                chunk
            );

            rows.forEach((r) => {
                map.set(r.id, {
                    timestamp: r.timestamp,
                    fileSize: r.file_size,
                    metadataJson: r.metadata_json,
                    isFavorite: !!r.is_favorite,
                    isPinned: !!r.is_pinned,
                    boardId: r.board_id ?? undefined,
                    groupId: r.group_id ?? undefined,
                    notes: r.notes ?? undefined,
                    detectedSourceKind: r.detected_source_kind,
                    sourceKindOverride: r.source_kind_override ?? undefined,
                    photoMetadata: r.photo_metadata_json ? (JSON.parse(r.photo_metadata_json) as PhotoMetadata) : undefined,
                    captureWallTimeMs: r.capture_wall_time_ms ?? undefined,
                });
            });
        } catch (e) {
            console.error('[DB] Failed to fetch existing metadata', e);
        }
    }

    return map;
};
