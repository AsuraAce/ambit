import { AIImage, FacetType, GeneratorTool, ImageMetadata } from '../types';
import { parseImageFile, scanImagesBulk } from './metadataParser';
import { getExistingMetadata, insertImagesBatch, rebuildFacetCache } from './db/imageRepo';
import { convertFileSrc } from '@tauri-apps/api/core';
import { commands, type ThumbnailScanResult } from '../bindings';
import { unwrap } from '../utils/spectaUtils';
import { isFilesystemRoot, normalizePath } from '../utils/pathUtils';
import { ensureFolderAccessible, filterAccessibleFolders, libraryPathsExist } from './assetScope';
import { useLibraryStore } from '../stores/libraryStore';
import { getDb } from './db/connection';
import {
    collectTouchedFacetResourcesFromMetadataDiff,
    collectTouchedFacetTypesFromMetadataDiff,
    createEmptyTouchedFacetResources,
    mergeTouchedFacetResources,
    orderFacetTypes,
    TouchedFacetResources,
} from '../utils/touchedFacetTypes';
import {
    createLiveWatchPerfId,
    debugLiveWatchPerf,
    elapsedMs,
    infoLiveWatchPerf,
    liveWatchNow,
    TargetedLiveSyncPerfContext,
} from '../utils/liveWatchPerf';
import { classifyImportFailure, type LiveImportFailureKind } from '../utils/liveWatchFailureLog';
import { listenWithCleanup } from '../utils/tauriListener';
import { cancelVideoImport, importVideoPaths, type VideoImportSummary } from './videoService';
import { getThumbnailDir } from './thumbnailService';

/**
 * Queries the database for paths that already exist.
 * Used to skip already-imported files during rescan.
 */
/**
 * Queries the database for paths that already exist.
 * Used to skip already-imported files during rescan.
 */
const getExistingPaths = async (paths: string[]): Promise<Set<string>> => {
    const db = await getDb();
    const CHUNK_SIZE = 900; // SQLite parameter limit
    const existingSet = new Set<string>();

    for (let i = 0; i < paths.length; i += CHUNK_SIZE) {
        const chunk = paths.slice(i, i + CHUNK_SIZE).map(normalizePath);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = await db.select<{ id: string }[]>(
            `SELECT id FROM images WHERE id IN (${placeholders})
             UNION
             SELECT id FROM removed_images WHERE id IN (${placeholders})`,
            [...chunk, ...chunk]
        );
        rows.forEach((r) => existingSet.add(r.id));
    }

    return existingSet;
};

export interface ImportStats {
    processed: number;
    imported: number;
    skipped: number;
    errors: number;
}

export interface ImportResult {
    images: AIImage[];
    stats: ImportStats;
    handledPaths: string[];
    failedPaths: string[];
    touchedFacetTypes: FacetType[];
    touchedFacetResources: TouchedFacetResources;
    wasCancelled: boolean;
    completedSourcePaths: string[];
    cancelledSourcePaths: string[];
    videoSummary?: VideoImportSummary;
    /** An overwritten image still shows its old thumbnail, so the healer has to make a new one. */
    needsThumbnailRepair?: boolean;
    /** Why the first path in `failedPaths` failed, as a fixed kind (never the error text). */
    failureKind?: LiveImportFailureKind;
    /** Folders skipped because they are a filesystem root such as `D:\`. */
    unscannableRootPaths?: string[];
}

export interface ImportProgressMeta {
    phase?: 'scanning' | 'importing' | 'finalizing';
    sourceIndex?: number;
    sourceCount?: number;
    sourcePath?: string;
    rawMessage?: string;
    /** The batch insert has waited past IMPORT_DATABASE_WAIT_NOTICE_MS for the library database; false clears it. */
    waitingForDatabase?: boolean;
}

/** How long a batch insert may take before the dock says the import is waiting for the library database. */
export const IMPORT_DATABASE_WAIT_NOTICE_MS = 3000;

/** Runs a batch insert; if it takes longer than the notice delay, reports the wait, then reports it cleared on every exit. */
export async function runWithDatabaseWaitNotice<T>(
    onProgress: ImportProgressCallback | undefined,
    current: number,
    total: number,
    insert: () => Promise<T>
): Promise<T> {
    if (!onProgress) return insert();
    let noticeShown = false;
    const timer = setTimeout(() => {
        noticeShown = true;
        onProgress(current, total, 'Waiting for the library database...', { waitingForDatabase: true });
    }, IMPORT_DATABASE_WAIT_NOTICE_MS);
    try {
        return await insert();
    } finally {
        clearTimeout(timer);
        if (noticeShown) onProgress(current, total, 'Importing images...', { waitingForDatabase: false });
    }
}

export type ImportProgressCallback = (current: number, total: number, message?: string, meta?: ImportProgressMeta) => void;

/** Re-reports progress with new counts, passing meta on only when the source had some. */
const forwardProgress = (
    onProgress: ImportProgressCallback | undefined,
    current: number,
    total: number,
    message: string | undefined,
    meta: ImportProgressMeta | undefined
): void => {
    if (meta) onProgress?.(current, total, message, meta);
    else onProgress?.(current, total, message);
};

export interface ImportOptions {
    onProgress?: ImportProgressCallback;
    abortSignal?: AbortSignal;
    isStartup?: boolean;
    forceRescan?: boolean;
    skipThumbnail?: boolean;
    /** Folder for thumbnails made during the scan; without it the scan makes none. */
    thumbnailDir?: string;
    waitForStableFiles?: boolean;
    deferFacetCacheRefresh?: boolean;
    preserveSourceBoundaries?: boolean;
    perfContext?: TargetedLiveSyncPerfContext;
}

interface FileEntry {
    path: string;
    modified: number;
    size: number;
    mediaType?: 'image' | 'video';
}

interface NativeImportProgressPayload {
    current: number;
    total: number;
    message: string;
    progressRunId?: string;
}

const pushUniquePath = (paths: string[], path: string) => {
    const normalized = normalizePath(path);
    if (!paths.includes(normalized)) {
        paths.push(normalized);
    }
};

const pushUniquePaths = (paths: string[], nextPaths: string[]) => {
    nextPaths.forEach((path) => pushUniquePath(paths, path));
};

let nativeProgressRunCounter = 0;

const createNativeProgressRunId = (): string => {
    nativeProgressRunCounter += 1;
    return `native-import-${Date.now()}-${nativeProgressRunCounter}`;
};

const FILE_STABILITY_POLL_MS = 500;
const FILE_STABILITY_MAX_POLLS = 12;
const FILE_STABILITY_REQUIRED_POLLS = 2;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForStableFileSizes(paths: string[], onProgress?: ImportProgressCallback, abortSignal?: AbortSignal): Promise<boolean> {
    const states = new Map<string, { size: number; stablePolls: number }>();
    let pendingPaths = [...paths];

    for (let poll = 0; poll < FILE_STABILITY_MAX_POLLS && pendingPaths.length > 0; poll++) {
        onProgress?.(0, paths.length, `Waiting for ${pendingPaths.length} file(s) to finish writing...`);

        let sizes: number[] = [];
        try {
            sizes = await unwrap(commands.getFileSizesBulk(pendingPaths));
            if (abortSignal?.aborted) return false;
        } catch (error) {
            console.warn('[Import] File stability probe failed; retrying before import.', error);
            await delay(FILE_STABILITY_POLL_MS);
            continue;
        }

        pendingPaths = pendingPaths.filter((path, index) => {
            const size = sizes[index] ?? 0;
            const previous = states.get(path);
            const stablePolls = size > 0 && previous?.size === size ? previous.stablePolls + 1 : 0;

            states.set(path, { size, stablePolls });
            return stablePolls < FILE_STABILITY_REQUIRED_POLLS;
        });

        if (pendingPaths.length > 0) {
            await delay(FILE_STABILITY_POLL_MS);
        }
    }

    if (pendingPaths.length > 0) {
        console.warn(`[Import] ${pendingPaths.length} file(s) did not stabilize before import; continuing.`);
    }

    return !abortSignal?.aborted;
}

const mapMetadata = (meta: Partial<ImageMetadata>): ImageMetadata => ({
    ...meta,
    tool: meta.tool || GeneratorTool.UNKNOWN,
    model: meta.model || 'Unknown',
    seed: meta.seed,
    steps: meta.steps || 0,
    cfg: meta.cfg || 0,
    sampler: meta.sampler || 'Unknown',
    positivePrompt: meta.positivePrompt || '',
    negativePrompt: meta.negativePrompt || '',
    generationType: meta.generationType || 'unknown',
});

// --- Core Helper: Process a list of FileEntries in batches ---
async function processImageFileEntries(
    entries: FileEntry[],
    stats: ImportStats,
    options: ImportOptions,
    defaultTool?: GeneratorTool
): Promise<{
    images: AIImage[];
    handledPaths: string[];
    failedPaths: string[];
    failureKind?: LiveImportFailureKind;
    touchedFacetTypes: FacetType[];
    touchedFacetResources: TouchedFacetResources;
    wasCancelled: boolean;
    needsThumbnailRepair?: boolean;
}> {
    const { onProgress, abortSignal, forceRescan, skipThumbnail = true, thumbnailDir, waitForStableFiles, perfContext } = options;
    const makeThumbnails = !skipThumbnail && !!thumbnailDir;
    let needsThumbnailRepair = false;
    const newImages: AIImage[] = [];
    const handledPaths: string[] = [];
    const failedPaths: string[] = [];
    let failureKind: LiveImportFailureKind | undefined;
    const importStartedAt = liveWatchNow();
    const cycleId = perfContext?.cycleId ?? createLiveWatchPerfId('import');
    const touchedFacetTypes = new Set<FacetType>();
    let touchedFacetResources = createEmptyTouchedFacetResources();
    let wasCancelled = false;

    // Sort by Modified Date (Newest First)
    entries.sort((a, b) => b.modified - a.modified);

    const allPaths = entries.map((e) => e.path);
    if (abortSignal?.aborted) {
        wasCancelled = true;
    }

    // Filter duplicates
    let pathsToProcess = allPaths;
    if (!wasCancelled && !forceRescan) {
        if (onProgress) onProgress(0, allPaths.length, 'Checking for duplicates...');

        const existingLookupStartedAt = liveWatchNow();
        const existingPaths = await getExistingPaths(allPaths);
        if (abortSignal?.aborted) {
            wasCancelled = true;
        }
        pathsToProcess = allPaths.filter((p) => !existingPaths.has(normalizePath(p)));
        stats.skipped += allPaths.length - pathsToProcess.length;
        debugLiveWatchPerf('Import duplicate check complete', {
            cycleId,
            candidatePathCount: allPaths.length,
            existingPathCount: existingPaths.size,
            skippedPathCount: allPaths.length - pathsToProcess.length,
            duplicateCheckMs: elapsedMs(existingLookupStartedAt),
        });
    }

    if (wasCancelled || pathsToProcess.length === 0) {
        infoLiveWatchPerf('Import processing complete', {
            cycleId,
            source: perfContext?.source,
            candidatePathCount: allPaths.length,
            processedPathCount: stats.processed,
            importedCount: stats.imported,
            skippedCount: stats.skipped,
            errorCount: stats.errors,
            handledPathCount: handledPaths.length,
            failedPathCount: failedPaths.length,
            totalMs: elapsedMs(importStartedAt),
        });
        return {
            images: [],
            handledPaths,
            failedPaths,
            touchedFacetTypes: [],
            touchedFacetResources: createEmptyTouchedFacetResources(),
            wasCancelled,
        };
    }

    if (waitForStableFiles) {
        const stable = await waitForStableFileSizes(pathsToProcess, onProgress, abortSignal);
        if (!stable) {
            wasCancelled = true;
        }
    }

    const BATCH_SIZE = 300;
    const totalToProcess = pathsToProcess.length;

    for (let i = 0; i < totalToProcess && !wasCancelled; i += BATCH_SIZE) {
        if (abortSignal?.aborted) {
            console.log('Import cancelled by user');
            wasCancelled = true;
            break;
        }

        const chunk = pathsToProcess.slice(i, i + BATCH_SIZE);
        // console.log(`[Import] Processing batch ${i / BATCH_SIZE + 1} (${chunk.length} files)`);

        let unlisten: (() => void) | null = null;
        try {
            const batchStartedAt = liveWatchNow();
            const nativeProgressRunId = createNativeProgressRunId();
            // Setup listener for native progress stream for silky smooth UI loading bars
            const progressListener = listenWithCleanup<NativeImportProgressPayload>(
                'import_progress',
                (e) => {
                    if (e.payload.progressRunId !== nativeProgressRunId) {
                        return;
                    }

                    if (onProgress) {
                        const absCurrent = Math.min(i + e.payload.current, totalToProcess);
                        onProgress(absCurrent, totalToProcess, e.payload.message);
                    }
                },
                'Native import progress'
            );
            unlisten = progressListener.cleanup;
            await progressListener.ready;

            // true for extractWorkflow (always want full metadata)
            const scanStartedAt = liveWatchNow();
            const results = await scanImagesBulk(
                chunk,
                makeThumbnails ? thumbnailDir : '',
                !makeThumbnails,
                true,
                defaultTool,
                nativeProgressRunId
            );
            const scanMs = elapsedMs(scanStartedAt);
            if (abortSignal?.aborted) {
                wasCancelled = true;
                break;
            }

            const batchImages: AIImage[] = [];

            for (let j = 0; j < results.length; j++) {
                const info = results[j];
                const path = chunk[j];

                if (info.errorReason) {
                    stats.errors++;
                    console.warn(`Scan error for ${path}:`, info.errorReason);
                    failedPaths.push(normalizePath(path));
                    failureKind ??= classifyImportFailure(info.errorReason, 'scan_error');
                    continue; // Skip valid object creation if hard error
                }
                if (info.thumbnailError) {
                    // The row still imports without a thumbnail; the healer makes it later.
                    console.warn('[Import] Thumbnail not made during import; leaving it to the healer:', info.thumbnailError);
                }

                const mappedMetadata = mapMetadata(info.metadata);

                // Create AIImage object
                const img: AIImage = {
                    id: normalizePath(path),
                    ...mappedMetadata,
                    filename: path.split(/[\\/]/).pop() as string,
                    timestamp: info.timestamp ?? Date.now(),
                    width: info.width || 0,
                    height: info.height || 0,
                    fileSize: info.fileSize,
                    // No thumbnail yet: use the original, as database rows do. An empty src never loads.
                    thumbnailUrl: convertFileSrc(info.thumbnail || path),
                    isFavorite: false,
                    isPinned: false,
                    isDeleted: false,
                    isIntermediate: info.isIntermediate || false,
                    metadata: mappedMetadata,
                    url: convertFileSrc(path),
                    thumbnailSource: info.thumbnailSource,
                    thumbnailVersion: info.thumbnailVersion,
                    microThumbnail: info.microThumbnail,
                    originalChunks: info.originalChunks,
                    detectedSourceKind: info.detectedSourceKind,
                    sourceKind: info.detectedSourceKind,
                    photoMetadata: info.photoMetadata,
                    photoMetadataError: info.photoMetadataError,
                    captureWallTimeMs: info.captureWallTimeMs,
                    displayTimestamp:
                        info.detectedSourceKind === 'photograph'
                            ? (info.captureWallTimeMs ?? info.timestamp ?? Date.now())
                            : (info.timestamp ?? Date.now()),
                };
                if (j === 0) {
                    console.log(
                        `[ImportDebug] Img ${path} - OrigChunks keys:`,
                        info.originalChunks ? Object.keys(info.originalChunks) : 'undefined'
                    );
                }
                batchImages.push(img);
            }

            if (batchImages.length > 0) {
                // DB Insert/Update
                // console.time(`insertBatch-${i}`);
                const ids = batchImages.map((img) => img.id);
                const existingMetaStartedAt = liveWatchNow();
                if (abortSignal?.aborted) {
                    wasCancelled = true;
                    break;
                }
                const existingMeta = await getExistingMetadata(ids);
                const existingMetadataMs = elapsedMs(existingMetaStartedAt);
                if (abortSignal?.aborted) {
                    wasCancelled = true;
                    break;
                }

                batchImages.forEach((img) => {
                    const existing = existingMeta.get(img.id);
                    if (!existing) return;

                    img.isFavorite = existing.isFavorite;
                    img.isPinned = existing.isPinned;
                    img.boardId = existing.boardId;
                    img.groupId = existing.groupId;
                    img.notes = existing.notes;
                    img.sourceKindOverride = existing.sourceKindOverride;
                    img.sourceKind = existing.sourceKindOverride ?? img.detectedSourceKind;

                    if (img.photoMetadataError && existing.photoMetadata) {
                        img.photoMetadata = existing.photoMetadata;
                        img.captureWallTimeMs = existing.captureWallTimeMs;
                        if (img.detectedSourceKind !== 'generated') {
                            img.detectedSourceKind = existing.detectedSourceKind;
                            img.sourceKind = existing.sourceKindOverride ?? existing.detectedSourceKind;
                        }
                    }

                    img.displayTimestamp = img.sourceKind === 'photograph' ? (img.captureWallTimeMs ?? img.timestamp) : img.timestamp;
                });

                const imagesToUpdate = batchImages.filter((img) => {
                    const existing = existingMeta.get(img.id);
                    if (!existing) return true; // New

                    // The scan reports version 0 for a cached thumbnail, so this one was made just now.
                    const hasNewThumbnail = img.thumbnailSource === 'ambit' && !!img.thumbnailVersion;
                    const isOverwritten = existing.timestamp !== img.timestamp || existing.fileSize !== img.fileSize;
                    if (isOverwritten && !hasNewThumbnail) needsThumbnailRepair = true;

                    // Simple logic: if timestamp or size changed, update.
                    // For deeper metadata diff, we can enable it, but for speed we trust timestamp/size often.
                    if (img.photoMetadataError) return true;
                    if (isOverwritten || hasNewThumbnail) return true;
                    if (existing.detectedSourceKind !== img.detectedSourceKind) return true;
                    if (JSON.stringify(existing.photoMetadata) !== JSON.stringify(img.photoMetadata)) return true;

                    // For robust import, we might check canonical metadata if needed,
                    // but usually timestamp update is sufficient for FS changes.
                    // Keeping the deep check disabled for raw speed unless necessary.
                    return false;
                });

                imagesToUpdate.forEach((img) => {
                    const existing = existingMeta.get(img.id);
                    let previousMetadata: Partial<ImageMetadata> | undefined;

                    if (existing?.metadataJson) {
                        try {
                            previousMetadata = JSON.parse(existing.metadataJson) as Partial<ImageMetadata>;
                        } catch (error) {
                            console.warn('[Import] Failed to parse existing metadata during facet diff', error);
                        }
                    }

                    collectTouchedFacetTypesFromMetadataDiff(previousMetadata, img.metadata).forEach((type) => {
                        touchedFacetTypes.add(type);
                    });
                    touchedFacetResources = mergeTouchedFacetResources(
                        touchedFacetResources,
                        collectTouchedFacetResourcesFromMetadataDiff(previousMetadata, img.metadata)
                    );
                });

                let upsertMs = 0;
                if (imagesToUpdate.length > 0) {
                    if (abortSignal?.aborted) {
                        wasCancelled = true;
                        break;
                    }
                    const upsertStartedAt = liveWatchNow();
                    // Display falls back to the original, but the database must not store it as the
                    // thumbnail: the upsert would overwrite an existing generated one.
                    await runWithDatabaseWaitNotice(onProgress, Math.min(i + BATCH_SIZE, totalToProcess), totalToProcess, () =>
                        insertImagesBatch(imagesToUpdate.map((img) => (img.thumbnailUrl === img.url ? { ...img, thumbnailUrl: '' } : img)))
                    );
                    upsertMs = elapsedMs(upsertStartedAt);
                    if (abortSignal?.aborted) {
                        wasCancelled = true;
                    }
                    stats.imported += imagesToUpdate.length;
                }
                debugLiveWatchPerf('Import batch stage timings', {
                    cycleId,
                    batchIndex: Math.floor(i / BATCH_SIZE) + 1,
                    batchPathCount: chunk.length,
                    scannedPathCount: results.length,
                    batchImageCount: batchImages.length,
                    upsertCount: imagesToUpdate.length,
                    scanMs,
                    existingMetadataMs,
                    upsertMs,
                    batchMs: elapsedMs(batchStartedAt),
                });
                // console.timeEnd(`insertBatch-${i}`);
            } else {
                debugLiveWatchPerf('Import batch stage timings', {
                    cycleId,
                    batchIndex: Math.floor(i / BATCH_SIZE) + 1,
                    batchPathCount: chunk.length,
                    scannedPathCount: results.length,
                    batchImageCount: 0,
                    upsertCount: 0,
                    scanMs,
                    existingMetadataMs: 0,
                    upsertMs: 0,
                    batchMs: elapsedMs(batchStartedAt),
                });
            }

            newImages.push(...batchImages);
            handledPaths.push(...batchImages.map((img) => img.id));
            stats.processed += chunk.length;

            if (onProgress) {
                onProgress(Math.min(i + BATCH_SIZE, totalToProcess), totalToProcess, `Importing images...`);
            }
        } catch (e) {
            if (abortSignal?.aborted) {
                wasCancelled = true;
                break;
            }
            console.error('Import batch error:', e);
            stats.errors += chunk.length;
            failedPaths.push(...chunk.map((path) => normalizePath(path)));
            failureKind ??= classifyImportFailure(e, 'other');
        } finally {
            unlisten?.();
        }
    }

    infoLiveWatchPerf('Import processing complete', {
        cycleId,
        source: perfContext?.source,
        candidatePathCount: allPaths.length,
        processedPathCount: stats.processed,
        importedCount: stats.imported,
        skippedCount: stats.skipped,
        errorCount: stats.errors,
        handledPathCount: handledPaths.length,
        failedPathCount: failedPaths.length,
        totalMs: elapsedMs(importStartedAt),
    });

    return {
        images: newImages,
        handledPaths,
        failedPaths,
        failureKind,
        touchedFacetTypes: orderFacetTypes(touchedFacetTypes),
        touchedFacetResources,
        wasCancelled: wasCancelled || !!abortSignal?.aborted,
        needsThumbnailRepair,
    };
}

const candidateMediaType = (entry: FileEntry): 'image' | 'video' | null => {
    if (entry.mediaType) return entry.mediaType;
    if (/\.(mp4|webm|mov|m4v|mkv)$/i.test(entry.path)) return 'video';
    if (/\.(png|jpg|jpeg|webp)$/i.test(entry.path)) return 'image';
    return null;
};

const isVideoSidecarPath = (path: string): boolean => /\.workflow\.json$/i.test(path);

const resolveVideoSidecarPaths = async (paths: string[]): Promise<string[]> => {
    const normalizedPaths = paths.map(normalizePath);
    const directPaths = normalizedPaths.filter((path) => !isVideoSidecarPath(path));
    const sidecarPaths = normalizedPaths.filter(isVideoSidecarPath);
    if (sidecarPaths.length === 0) return directPaths;

    const db = await getDb();
    for (const sidecarPath of sidecarPaths) {
        const basePath = sidecarPath.replace(/\.workflow\.json$/i, '');
        const candidates = ['mp4', 'webm', 'mov', 'm4v', 'mkv'].map((ext) => `${basePath}.${ext}`);
        const placeholders = candidates.map(() => '?').join(',');
        const rows = await db.select<Array<{ id: string }>>(
            `SELECT id FROM images WHERE media_type = 'video' AND id COLLATE NOCASE IN (${placeholders})`,
            candidates
        );
        directPaths.push(...rows.map((row) => row.id));
    }
    return Array.from(new Set(directPaths));
};

const emptyVideoSummary = (): VideoImportSummary => ({
    imported: 0,
    duplicate: 0,
    rejected: 0,
    cancelled: 0,
    posterFailures: 0,
    assets: [],
    handledPaths: [],
    failedPaths: [],
});

const mergeVideoSummaries = (current: VideoImportSummary | undefined, next: VideoImportSummary): VideoImportSummary => {
    const merged = current ?? emptyVideoSummary();
    return {
        imported: merged.imported + next.imported,
        duplicate: merged.duplicate + next.duplicate,
        rejected: merged.rejected + next.rejected,
        cancelled: merged.cancelled + next.cancelled,
        posterFailures: merged.posterFailures + next.posterFailures,
        assets: [...merged.assets, ...next.assets],
        handledPaths: [...merged.handledPaths, ...next.handledPaths],
        failedPaths: [...merged.failedPaths, ...next.failedPaths],
    };
};

async function processVideoFileEntries(
    entries: FileEntry[],
    stats: ImportStats,
    options: ImportOptions
): Promise<{
    images: AIImage[];
    handledPaths: string[];
    failedPaths: string[];
    touchedFacetTypes: FacetType[];
    touchedFacetResources: TouchedFacetResources;
    wasCancelled: boolean;
    videoSummary: VideoImportSummary;
}> {
    const { abortSignal, forceRescan, onProgress, waitForStableFiles } = options;
    const allPaths = entries.map((entry) => normalizePath(entry.path));
    let pathsToProcess = allPaths;

    if (!forceRescan && !abortSignal?.aborted) {
        onProgress?.(0, allPaths.length, 'Checking for duplicates...');
        const existingPaths = await getExistingPaths(allPaths);
        pathsToProcess = allPaths.filter((path) => !existingPaths.has(path));
        stats.skipped += allPaths.length - pathsToProcess.length;
    }

    if (abortSignal?.aborted || pathsToProcess.length === 0) {
        return {
            images: [],
            handledPaths: [],
            failedPaths: [],
            touchedFacetTypes: [],
            touchedFacetResources: createEmptyTouchedFacetResources(),
            wasCancelled: !!abortSignal?.aborted,
            videoSummary: emptyVideoSummary(),
        };
    }

    if (waitForStableFiles) {
        const stable = await waitForStableFileSizes(pathsToProcess, onProgress, abortSignal);
        if (!stable) {
            return {
                images: [],
                handledPaths: [],
                failedPaths: [],
                touchedFacetTypes: [],
                touchedFacetResources: createEmptyTouchedFacetResources(),
                wasCancelled: true,
                videoSummary: emptyVideoSummary(),
            };
        }
    }

    let activeOperationId: string | null = null;
    const cancelActive = () => {
        if (activeOperationId) void cancelVideoImport(activeOperationId);
    };
    abortSignal?.addEventListener('abort', cancelActive);

    try {
        const previousMetadata = await getExistingMetadata(pathsToProcess);
        const summary = await importVideoPaths(
            pathsToProcess,
            (operationId) => {
                activeOperationId = operationId;
                if (abortSignal?.aborted) void cancelVideoImport(operationId);
            },
            () => !!abortSignal?.aborted,
            (current, total) => onProgress?.(current, total, 'Importing videos...')
        );
        stats.processed += summary.handledPaths.length + summary.failedPaths.length + summary.cancelled;
        stats.imported += summary.imported;
        stats.skipped += summary.duplicate;
        stats.errors += summary.failedPaths.length;
        const nextMetadata = await getExistingMetadata(summary.handledPaths);
        const touchedFacetTypes = new Set<FacetType>();
        let touchedFacetResources = createEmptyTouchedFacetResources();
        summary.handledPaths.forEach((path) => {
            const previousJson = previousMetadata.get(path)?.metadataJson;
            const nextJson = nextMetadata.get(path)?.metadataJson;
            if (previousJson === nextJson || !nextJson) return;

            let previous: Partial<ImageMetadata> | undefined;
            let next: Partial<ImageMetadata> | undefined;
            try {
                previous = previousJson ? (JSON.parse(previousJson) as Partial<ImageMetadata>) : undefined;
                next = JSON.parse(nextJson) as Partial<ImageMetadata>;
            } catch (error) {
                console.warn('[VideoImport] Failed to parse metadata during facet diff', error);
                return;
            }
            collectTouchedFacetTypesFromMetadataDiff(previous, next).forEach((type) => touchedFacetTypes.add(type));
            touchedFacetResources = mergeTouchedFacetResources(
                touchedFacetResources,
                collectTouchedFacetResourcesFromMetadataDiff(previous, next)
            );
        });
        return {
            images: summary.assets,
            handledPaths: summary.handledPaths,
            failedPaths: summary.failedPaths,
            touchedFacetTypes: orderFacetTypes(touchedFacetTypes),
            touchedFacetResources,
            wasCancelled: summary.cancelled > 0 || !!abortSignal?.aborted,
            videoSummary: summary,
        };
    } finally {
        abortSignal?.removeEventListener('abort', cancelActive);
    }
}

async function processMediaFileEntries(
    entries: FileEntry[],
    stats: ImportStats,
    options: ImportOptions,
    defaultTool?: GeneratorTool
): Promise<{
    images: AIImage[];
    handledPaths: string[];
    failedPaths: string[];
    failureKind?: LiveImportFailureKind;
    touchedFacetTypes: FacetType[];
    touchedFacetResources: TouchedFacetResources;
    wasCancelled: boolean;
    videoSummary?: VideoImportSummary;
    needsThumbnailRepair?: boolean;
}> {
    const imageEntries = entries.filter((entry) => candidateMediaType(entry) === 'image');
    const videoEntries = entries.filter((entry) => candidateMediaType(entry) === 'video');
    const total = imageEntries.length + videoEntries.length;
    const images = await processImageFileEntries(
        imageEntries,
        stats,
        {
            ...options,
            onProgress: (current, _imageTotal, message, meta) => forwardProgress(options.onProgress, current, total, message, meta),
        },
        defaultTool
    );

    if (images.wasCancelled || options.abortSignal?.aborted || videoEntries.length === 0) {
        return images;
    }

    const videos = await processVideoFileEntries(videoEntries, stats, {
        ...options,
        onProgress: (current, _videoTotal, message, meta) =>
            forwardProgress(options.onProgress, imageEntries.length + current, total, message, meta),
    });

    return {
        images: [...images.images, ...videos.images],
        handledPaths: [...images.handledPaths, ...videos.handledPaths],
        failedPaths: [...images.failedPaths, ...videos.failedPaths],
        failureKind: images.failureKind ?? (videos.failedPaths.length > 0 ? 'video_error' : undefined),
        touchedFacetTypes: orderFacetTypes([...images.touchedFacetTypes, ...videos.touchedFacetTypes]),
        touchedFacetResources: mergeTouchedFacetResources(images.touchedFacetResources, videos.touchedFacetResources),
        wasCancelled: videos.wasCancelled,
        videoSummary: videos.videoSummary,
        needsThumbnailRepair: images.needsThumbnailRepair,
    };
}

// Unified Folder Import
// Scans folders EFFICIENTLY (single IPC call per folder) then imports
export async function processFoldersUnified(
    folders: { path: string; variant?: GeneratorTool }[],
    options: ImportOptions = {}
): Promise<ImportResult> {
    const sourcePaths = folders.map((folder) => normalizePath(folder.path));
    const result: ImportResult = {
        images: [],
        stats: { processed: 0, imported: 0, skipped: 0, errors: 0 },
        handledPaths: [],
        failedPaths: [],
        touchedFacetTypes: [],
        touchedFacetResources: createEmptyTouchedFacetResources(),
        wasCancelled: false,
        completedSourcePaths: [],
        cancelledSourcePaths: [],
    };

    const { onProgress, abortSignal, deferFacetCacheRefresh = false, preserveSourceBoundaries = true } = options;

    console.log(`[ImportUnified] Starting for ${folders.length} folders/items`);

    // 1. DISCOVERY PHASE: Scan all folders first to get specific file counts
    if (onProgress) {
        onProgress(0, 0, `Analyzing ${folders.length} sources...`, {
            phase: 'scanning',
            sourceCount: folders.length,
        });
    }

    interface ImportTask {
        sourcePaths: string[];
        variant: GeneratorTool | undefined;
        files: FileEntry[];
    }
    const tasks: ImportTask[] = [];
    let grandTotalFiles = 0;

    for (let folderIndex = 0; folderIndex < folders.length; folderIndex++) {
        const folder = folders[folderIndex];
        const sourcePath = normalizePath(folder.path);
        if (abortSignal?.aborted) {
            result.wasCancelled = true;
            break;
        }

        const filesForSource: FileEntry[] = [];
        try {
            if (onProgress) {
                onProgress(0, 0, `Scanning ${sourcePath}...`, {
                    phase: 'scanning',
                    sourceIndex: folderIndex + 1,
                    sourceCount: folders.length,
                    sourcePath,
                });
            }

            // Ambit never adds a filesystem root to its scope, so the scan would refuse it.
            // It is not marked completed: a completed folder gets a scan cursor, and later
            // launches would then take the incremental scan, which fails without a warning.
            if (isFilesystemRoot(folder.path)) {
                console.warn(`[ImportUnified] Skipping ${folder.path}: a filesystem root cannot be scanned`);
                result.unscannableRootPaths = [...(result.unscannableRootPaths ?? []), sourcePath];
                continue;
            }

            // Attempt to scan as directory first.
            // Note: scanDirectoryWithStats should be recursive on backend.
            // The scan refuses folders outside the scope. A picked file is already in
            // scope through the dialog, and registration accepts only folders.
            if (!candidateMediaType({ path: folder.path, modified: 0, size: 0 })) {
                await ensureFolderAccessible(folder.path);
            }
            const files = await unwrap(commands.scanDirectoryWithStats(folder.path));
            if (abortSignal?.aborted) {
                result.wasCancelled = true;
                break;
            }

            if (files && files.length > 0) {
                filesForSource.push(...files);
                console.log(`[ImportUnified] Discovered ${files.length} files in ${folder.path}`);
            } else {
                console.log(`[ImportUnified] No files found in folder ${folder.path} (or path is file)`);

                const mediaType = candidateMediaType({ path: folder.path, modified: 0, size: 0 });
                if (mediaType) {
                    filesForSource.push({ path: folder.path, modified: Date.now(), size: 0, mediaType });
                }
            }
        } catch (e) {
            if (abortSignal?.aborted) {
                result.wasCancelled = true;
                break;
            }
            console.warn(`[ImportUnified] Failed to scan ${folder.path} as directory. Treating as file?`, e);
            const mediaType = candidateMediaType({ path: folder.path, modified: 0, size: 0 });
            if (mediaType) {
                filesForSource.push({ path: folder.path, modified: Date.now(), size: 0, mediaType });
            }
        }

        if (filesForSource.length > 0) {
            tasks.push({ sourcePaths: [sourcePath], variant: folder.variant, files: filesForSource });
            grandTotalFiles += filesForSource.length;
        } else {
            pushUniquePath(result.completedSourcePaths, sourcePath);
        }
    }

    console.log(`[ImportUnified] Discovery Complete. Total files to process: ${grandTotalFiles}`);

    if (result.wasCancelled) {
        const cancelledSourcePaths = sourcePaths.filter((sourcePath) => !result.completedSourcePaths.includes(sourcePath));
        pushUniquePaths(result.cancelledSourcePaths, cancelledSourcePaths);
        console.info('[ImportUnified] Import cancelled before processing.', {
            sourceCount: sourcePaths.length,
            completedSourceCount: result.completedSourcePaths.length,
            cancelledSourceCount: cancelledSourcePaths.length,
        });
        return result;
    }

    // If grandTotal is 0, we should probably still return, but let's notify
    if (grandTotalFiles === 0) {
        if (onProgress) {
            onProgress(0, 0, 'No supported media found.', {
                phase: 'scanning',
                sourceCount: folders.length,
            });
        }
        return result;
    }

    // 2. PROCESSING PHASE: Import files with Global Progress
    const processingTasks = preserveSourceBoundaries
        ? tasks
        : Array.from(
              tasks
                  .reduce((byVariant, task) => {
                      const existing = byVariant.get(task.variant);
                      if (existing) {
                          existing.sourcePaths.push(...task.sourcePaths);
                          existing.files.push(...task.files);
                      } else {
                          byVariant.set(task.variant, {
                              sourcePaths: [...task.sourcePaths],
                              variant: task.variant,
                              files: [...task.files],
                          });
                      }
                      return byVariant;
                  }, new Map<GeneratorTool | undefined, ImportTask>())
                  .values()
          );

    let globalProcessed = 0;

    for (let taskIndex = 0; taskIndex < processingTasks.length; taskIndex++) {
        const task = processingTasks[taskIndex];
        if (abortSignal?.aborted) {
            result.wasCancelled = true;
            pushUniquePaths(
                result.cancelledSourcePaths,
                processingTasks.slice(taskIndex).flatMap((t) => t.sourcePaths)
            );
            break;
        }

        // Adapter maps "Current Task Progress" -> "Global Progress"
        const progressAdapter = (current: number, _total: number, message?: string, meta?: ImportProgressMeta) => {
            if (onProgress) {
                // current in batch + previously processed
                const actualCurrent = globalProcessed + current;
                // Ensure we don't exceed 100% due to math oddities
                const safeCurrent = Math.min(actualCurrent, grandTotalFiles);
                onProgress(safeCurrent, grandTotalFiles, message || `Importing files...`, {
                    phase: 'importing',
                    sourceIndex: taskIndex + 1,
                    sourceCount: processingTasks.length,
                    sourcePath: task.sourcePaths[0],
                    rawMessage: message,
                    waitingForDatabase: meta?.waitingForDatabase,
                });
            }
        };

        const imported = await processMediaFileEntries(
            task.files,
            result.stats,
            {
                ...options,
                onProgress: progressAdapter,
            },
            task.variant
        );

        if (imported.wasCancelled) {
            result.wasCancelled = true;
            pushUniquePaths(
                result.cancelledSourcePaths,
                processingTasks.slice(taskIndex).flatMap((t) => t.sourcePaths)
            );
        }

        result.images.push(...imported.images);
        result.handledPaths.push(...imported.handledPaths);
        result.failedPaths.push(...imported.failedPaths);
        result.touchedFacetTypes = orderFacetTypes([...result.touchedFacetTypes, ...imported.touchedFacetTypes]);
        result.touchedFacetResources = mergeTouchedFacetResources(result.touchedFacetResources, imported.touchedFacetResources);
        if (imported.videoSummary) {
            result.videoSummary = mergeVideoSummaries(result.videoSummary, imported.videoSummary);
        }

        // precise increment
        globalProcessed += task.files.length;
        if (!imported.wasCancelled && imported.failedPaths.length === 0) {
            pushUniquePaths(result.completedSourcePaths, task.sourcePaths);
        }
        if (result.wasCancelled) break;
    }

    if (result.wasCancelled) {
        console.info('[ImportUnified] Import cancelled during processing.', {
            sourceCount: sourcePaths.length,
            completedSourceCount: result.completedSourcePaths.length,
            cancelledSourceCount: result.cancelledSourcePaths.length,
            processed: result.stats.processed,
            imported: result.stats.imported,
            failed: result.failedPaths.length,
        });
    }

    // 3. Post-Import Cleanup
    // Fire-and-forget so we do not block the UI from immediately fetching and displaying the images.
    // Startup smart scans can defer this so useFolderMonitor can run one bounded incremental refresh.
    if (!deferFacetCacheRefresh && !result.wasCancelled) {
        void rebuildFacetCache()
            .then(() => useLibraryStore.getState().incrementFacetCacheVersion())
            .catch((e) => console.error('[Import] Failed cleanup', e));
    } else if (deferFacetCacheRefresh) {
        console.info('[ImportUnified] Deferred facet cache refresh to startup catch-up coordinator.', {
            processed: result.stats.processed,
            imported: result.stats.imported,
            touchedFacetTypes: result.touchedFacetTypes,
        });
    }

    return result;
}

/** How long the browser mock mode waits for one dropped image to load before counting it as failed. */
export const WEB_IMAGE_LOAD_TIMEOUT_MS = 10_000;

// Settles when the image loads, fails, or takes too long. A load that never settles
// held the import run forever and left the Activity Dock on "Starting work…" (#493).
const loadWebImage = (img: HTMLImageElement, src: string): Promise<void> =>
    new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Image load timed out')), WEB_IMAGE_LOAD_TIMEOUT_MS);
        img.onload = () => {
            clearTimeout(timeout);
            resolve();
        };
        img.onerror = () => {
            clearTimeout(timeout);
            reject(new Error('Image could not be loaded'));
        };
        img.src = src;
    });

/** The browser mock mode's in-memory import. The desktop app imports by native path instead. */
export const processWebFiles = async (files: File[], abortSignal?: AbortSignal): Promise<ImportResult> => {
    const newImages: AIImage[] = [];
    const skipped = 0;
    let errors = 0;
    let wasCancelled = false;

    for (let i = 0; i < files.length; i++) {
        if (abortSignal?.aborted) {
            wasCancelled = true;
            break;
        }
        const file = files[i];
        if (!file.type.startsWith('image/')) continue;

        try {
            const objectUrl = URL.createObjectURL(file);
            const { metadata: meta, extra } = await parseImageFile(file);

            const img = new Image();
            await loadWebImage(img, objectUrl);

            newImages.push({
                id: `imported_${Date.now()}_${i}`,
                url: objectUrl,
                thumbnailUrl: objectUrl,
                filename: file.name,
                fileSize: file.size,
                timestamp: file.lastModified,
                width: img.width,
                height: img.height,
                isFavorite: !!extra.isFavorite,
                isDeleted: false,
                isMissing: false,
                isPinned: false, // Added missing prop
                isIntermediate: false, // Added missing prop
                metadata: mapMetadata(meta),
                thumbnailSource: 'generated',
                microThumbnail: undefined,
            });
        } catch (e) {
            console.error(`Error processing file ${file.name}:`, e);
            errors++;
        }
    }

    return {
        images: newImages,
        stats: {
            processed: files.length,
            imported: newImages.length,
            skipped,
            errors,
        },
        handledPaths: [],
        failedPaths: [],
        touchedFacetTypes: [],
        touchedFacetResources: createEmptyTouchedFacetResources(),
        wasCancelled,
        completedSourcePaths: [],
        cancelledSourcePaths: [],
    };
};

// Legacy Wrapper - maintains backward compatibility for file-list imports
export const processNativePaths = async (
    paths: string[],
    thumbDir?: string, // Ignored, handled internally
    onProgress?: ImportProgressCallback,
    defaultTool?: GeneratorTool,
    abortSignal?: AbortSignal,
    isStartup: boolean = false,
    forceRescan: boolean = false,
    waitForStableFiles: boolean = isStartup,
    deferFacetCacheRefresh: boolean = false
): Promise<ImportResult> => {
    // Convert string[] list to typed inputs for unified processor
    const foldersInput = paths.map((p) => ({
        path: p,
        variant: defaultTool,
    }));

    return processFoldersUnified(foldersInput, {
        onProgress,
        abortSignal,
        isStartup,
        forceRescan,
        waitForStableFiles,
        deferFacetCacheRefresh,
        // Folder imports and catch-ups leave thumbnails to the background healer.
        skipThumbnail: true,
        preserveSourceBoundaries: false,
    });
};

/** The largest Live Watch batch that makes thumbnails during import; larger batches leave them to the healer. */
export const LIVE_WATCH_IMPORT_THUMBNAIL_CAP = 64;

export const processTargetedFiles = async (
    paths: string[],
    options: ImportOptions = {},
    defaultTool?: GeneratorTool
): Promise<ImportResult> => {
    const result: ImportResult = {
        images: [],
        stats: { processed: 0, imported: 0, skipped: 0, errors: 0 },
        handledPaths: [],
        failedPaths: [],
        touchedFacetTypes: [],
        touchedFacetResources: createEmptyTouchedFacetResources(),
        wasCancelled: false,
        completedSourcePaths: [],
        cancelledSourcePaths: [],
    };

    if (paths.length === 0) return result;
    const normalizedPaths = paths.map(normalizePath);
    if (options.waitForStableFiles) {
        const sidecars = normalizedPaths.filter(isVideoSidecarPath);
        let existingSidecars: string[];
        try {
            const present = await libraryPathsExist(sidecars);
            // Unknown (`null`) waits too, as a failed check does.
            existingSidecars = sidecars.filter((_, index) => present[index] !== false);
        } catch (error) {
            console.warn('[Import] Could not determine sidecar availability; waiting conservatively.', error);
            existingSidecars = sidecars;
        }
        if (existingSidecars.length > 0) {
            const stable = await waitForStableFileSizes(existingSidecars, options.onProgress, options.abortSignal);
            if (!stable) {
                result.wasCancelled = true;
                pushUniquePaths(result.cancelledSourcePaths, normalizedPaths);
                return result;
            }
        }
    }
    const resolvedPaths = await resolveVideoSidecarPaths(normalizedPaths);
    if (resolvedPaths.length === 0) return result;
    const targetedImportStartedAt = liveWatchNow();

    const targetedImportTimestamp = Date.now();
    const entries: FileEntry[] = resolvedPaths.map((p) => ({
        path: p,
        modified: targetedImportTimestamp,
        size: 0, // Will be read by rust metadata extractor anyway
        mediaType: candidateMediaType({ path: p, modified: 0, size: 0 }) ?? undefined,
    }));

    // Live Watch makes thumbnails in the same row insert, so a new image shows its thumbnail at once.
    // A large burst leaves them to the background healer to keep the import fast.
    const thumbnailDir = resolvedPaths.length <= LIVE_WATCH_IMPORT_THUMBNAIL_CAP ? await getThumbnailDir() : undefined;
    const importOptions: ImportOptions = thumbnailDir
        ? { ...options, skipThumbnail: false, thumbnailDir }
        : { ...options, skipThumbnail: true };

    console.log(`[Import] Processing ${resolvedPaths.length} targeted paths...`);
    const imported = await processMediaFileEntries(entries, result.stats, importOptions, defaultTool);
    result.images = imported.images;
    result.handledPaths = imported.handledPaths;
    result.failedPaths = imported.failedPaths;
    result.failureKind = imported.failureKind;
    result.touchedFacetTypes = imported.touchedFacetTypes;
    result.touchedFacetResources = imported.touchedFacetResources;
    result.wasCancelled = imported.wasCancelled;
    result.videoSummary = imported.videoSummary;
    result.needsThumbnailRepair = imported.needsThumbnailRepair;
    if (imported.wasCancelled) {
        pushUniquePaths(result.cancelledSourcePaths, resolvedPaths);
    } else if (imported.failedPaths.length === 0) {
        pushUniquePaths(result.completedSourcePaths, resolvedPaths);
    }

    // Live Watch keeps the grid responsive here and lets SyncContext queue the
    // targeted incremental facet refresh immediately after the import settles.
    infoLiveWatchPerf('Targeted import complete', {
        cycleId: options.perfContext?.cycleId,
        source: options.perfContext?.source,
        inputPathCount: paths.length,
        handledPathCount: result.handledPaths.length,
        failedPathCount: result.failedPaths.length,
        importedCount: result.stats.imported,
        totalMs: elapsedMs(targetedImportStartedAt),
    });
    return result;
};

export const scanResourceThumbnails = async (paths: string[]): Promise<ThumbnailScanResult> => {
    try {
        // The scan refuses folders outside the scope. A folder that cannot be
        // registered is missing, and the scan skipped missing folders anyway.
        const accessiblePaths = await filterAccessibleFolders(paths);
        const result = await unwrap(commands.scanModelThumbnails(accessiblePaths));
        return result;
    } catch (e) {
        console.error('Failed to scan resource thumbnails', e);
        throw e;
    }
};
