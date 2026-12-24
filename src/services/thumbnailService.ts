import { appLocalDataDir, join } from '@tauri-apps/api/path';
import { convertFileSrc } from '@tauri-apps/api/core';
import { exists, readDir, remove } from '@tauri-apps/plugin-fs';
import { scanImageNative, scanImagesBulk } from './metadataParser';
import { AIImage } from '../types';
import { getDb } from './db/connection';
import { getUnoptimizedImagesCount, getUnoptimizedImageEntries } from './db/maintenanceRepo';
import type { UnoptimizedImageCursor } from './db/maintenanceRepo';
import { updateThumbnailPathsBatch } from './db/imageRepo';
import { isPathWithinDirectory, normalizePath } from '../utils/pathUtils';
import { libraryPathsExist } from './assetScope';
import { commands, type ThumbnailRepairBatchResult } from '../bindings';
import { unwrap } from '../utils/spectaUtils';
import { useSettingsStore } from '../stores/settingsStore';

let cachedThumbnailDir: string | null = null;
const thumbnailRepairOwnerId = `thumbnail-repair-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export const getThumbnailRepairOwnerId = (): string => thumbnailRepairOwnerId;

// Throttling: Track in-progress generation to prevent memory spikes
const generationInProgress = new Set<string>();
const MAX_CONCURRENT_SINGLE = 5;

const repairThumbnailBatch = async (
    operationId: number,
    ids: string[],
    thumbnailDir: string,
    force: boolean
): Promise<ThumbnailRepairBatchResult | null> => {
    if (ids.length === 0) return null;

    const sourceRoots = useSettingsStore
        .getState()
        .settings.monitoredFolders.filter((folder) => folder.isActive)
        .map((folder) => folder.path);
    return await unwrap(
        commands.repairThumbnailBatch({
            operationId,
            ids,
            thumbnailDir,
            sourceRoots,
            force,
            respectBackoff: false,
        })
    );
};

const withThumbnailRepairOperation = async <T>(signal: AbortSignal | undefined, work: (operationId: number) => Promise<T>): Promise<T> => {
    const operationId = await unwrap(commands.beginThumbnailRepairOperation(thumbnailRepairOwnerId));
    const requestCancellation = () => {
        void commands.cancelThumbnailOptimizationJob(operationId).catch((error) => {
            console.error('[Thumb] Failed to request thumbnail repair cancellation', error);
        });
    };
    signal?.addEventListener('abort', requestCancellation, { once: true });
    let operationError: unknown;
    try {
        return await work(operationId);
    } catch (error) {
        operationError = error;
        throw error;
    } finally {
        signal?.removeEventListener('abort', requestCancellation);
        try {
            await unwrap(commands.finishThumbnailRepairOperation(operationId));
        } catch (finishError) {
            // eslint-disable-next-line no-unsafe-finally -- when work succeeded, a failed release must surface to the caller; when work failed, the original error is kept and this one is only logged
            if (operationError === undefined) throw finishError;
            console.error('[Thumb] Failed to release thumbnail repair operation', finishError);
        }
    }
};

export const getThumbnailDir = async (): Promise<string | undefined> => {
    if (cachedThumbnailDir) return cachedThumbnailDir;
    try {
        const appData = await appLocalDataDir();
        const thumbPath = await join(appData, '.thumbnails');
        cachedThumbnailDir = thumbPath;
        return thumbPath;
    } catch (e) {
        console.error('Failed to resolve thumbnail dir', e);
        return undefined;
    }
};

/**
 * Generate a single thumbnail on-demand with throttling.
 * Used when an image fails to load its thumbnail (lazy generation).
 * Returns null if already generating or at capacity.
 */
export const generateSingleThumbnail = async (imagePath: string): Promise<string | null> => {
    // Skip if already generating this image
    if (generationInProgress.has(imagePath)) {
        return null;
    }

    // Skip if at capacity (caller will retry on next scroll/render)
    if (generationInProgress.size >= MAX_CONCURRENT_SINGLE) {
        return null;
    }

    generationInProgress.add(imagePath);

    try {
        const thumbDir = await getThumbnailDir();
        if (!thumbDir) {
            console.warn('[Thumb] No thumbnail dir resolved');
            return null;
        }

        // Force generation: skipThumbnail=false, extractWorkflow=false (speed)
        const result = await scanImageNative(imagePath, thumbDir, false, false);

        return result.thumbnail || null;
    } catch (e) {
        console.error(`[Thumb] Failed to generate for ${imagePath}:`, e);
        return null;
    } finally {
        generationInProgress.delete(imagePath);
    }
};

/**
 * Regenerate thumbnails for multiple images and persist to DB.
 */
export const regenerateThumbnailsForImages = async (
    candidates: AIImage[],
    onProgress?: (current: number, total: number) => void,
    signal?: AbortSignal
): Promise<AIImage[]> => {
    const thumbDir = await getThumbnailDir();
    if (!thumbDir || candidates.length === 0) return [];
    if (signal?.aborted) return [];

    return withThumbnailRepairOperation(signal, async (operationId) => {
        let processed = 0;
        const total = candidates.length;
        const updates: AIImage[] = [];
        const BATCH_SIZE = 100;
        const candidatesById = new Map(candidates.map((candidate) => [candidate.id, candidate]));

        // Process in batches
        for (let i = 0; i < total; i += BATCH_SIZE) {
            // Check for cancellation between batches
            if (signal?.aborted) {
                console.log('[Thumb] Regeneration cancelled by user');
                break;
            }

            const batch = candidates.slice(i, i + BATCH_SIZE);
            const ids = batch.map((img) => img.id);

            const result = await repairThumbnailBatch(operationId, ids, thumbDir, true);
            if (!result) break;
            result.updates.forEach((update) => {
                const candidate = candidatesById.get(update.id);
                if (candidate) {
                    updates.push({ ...candidate, thumbnailUrl: convertFileSrc(normalizePath(update.thumbnailPath)) });
                }
            });

            processed += result.checked;
            if (onProgress && result.checked > 0) {
                onProgress(Math.min(processed, total), total);
            }
            if (result.wasCancelled) break;
        }

        return updates;
    });
};

/**
 * Regenerate thumbnails for ALL unoptimized images in the library.
 * Uses paginated ID fetching to avoid loading all data into memory.
 * This is the "Regenerate All" action that processes everything in background.
 */
export const regenerateAllUnoptimized = async (
    onProgress?: (current: number, total: number) => void,
    signal?: AbortSignal,
    whereClause: string = '',
    params: unknown[] = [],
    includeUpgradeable: boolean = false
): Promise<number> => {
    const thumbDir = await getThumbnailDir();
    if (!thumbDir) return 0;
    if (signal?.aborted) return 0;

    return withThumbnailRepairOperation(signal, async (operationId) => {
        // Count and page while one native owner excludes Smart repairs.
        const total = await getUnoptimizedImagesCount(whereClause, params, includeUpgradeable);
        if (total === 0) return 0;

        let processed = 0;
        let generated = 0;
        const PAGE_SIZE = 500; // Fetch 500 IDs at a time from DB
        const BATCH_SIZE = 150; // Process 150 at a time for thumbnail generation

        let cursor: UnoptimizedImageCursor | null = null;

        // Keyset pagination remains stable as successful rows leave the candidate set.
        while (processed < total) {
            if (signal?.aborted) {
                console.log('[Thumb] Regeneration cancelled by user');
                break;
            }

            // Fetch next page of IDs
            const entries = await getUnoptimizedImageEntries(cursor, PAGE_SIZE, whereClause, params, includeUpgradeable);
            if (entries.length === 0) break;
            const lastEntry = entries[entries.length - 1];
            cursor = { timestamp: lastEntry.timestamp, id: lastEntry.id };

            // Process this page in batches
            for (let i = 0; i < entries.length; i += BATCH_SIZE) {
                if (signal?.aborted) break;

                const batchEntries = entries.slice(i, i + BATCH_SIZE);
                const batchIds = batchEntries.map((e) => e.id);

                const result = await repairThumbnailBatch(operationId, batchIds, thumbDir, false);
                if (!result) break;
                generated += result.optimized;
                processed += result.checked;
                if (result.checked > 0) {
                    onProgress?.(Math.min(processed, total), total);
                }
                if (result.wasCancelled) break;
            }
        }

        console.log(`[Thumb] Regeneration complete: ${generated} thumbnails generated`);
        return generated;
    });
};

/**
 * Clean up orphan thumbnail files that are no longer referenced in the database.
 * Returns the number of files cleaned up.
 */
export const cleanupOrphanThumbnails = async (): Promise<number> => {
    const thumbDir = await getThumbnailDir();
    if (!thumbDir) return 0;

    return withThumbnailRepairOperation(undefined, async () => {
        // Get all thumbnail files on disk only after native publication has settled.
        let files: { name: string }[];
        try {
            files = await readDir(thumbDir);
        } catch {
            return 0; // Directory doesn't exist yet
        }

        // Get all valid thumbnail paths from DB
        const db = await getDb();
        const rows = await db.select<{ thumbnail_path: string }[]>(
            'SELECT thumbnail_path FROM images WHERE thumbnail_path IS NOT NULL AND thumbnail_path != ""'
        );

        // Build set of valid thumbnail filenames (not full paths, just filenames for comparison)
        const validFilenames = new Set<string>();
        for (const row of rows) {
            const fullPath = normalizePath(row.thumbnail_path);
            const parts = fullPath.split(/[\\/]/);
            const filename = parts[parts.length - 1];
            if (filename) validFilenames.add(filename.toLowerCase());
        }

        // Delete orphans
        let cleaned = 0;
        for (const file of files) {
            if (!validFilenames.has(file.name.toLowerCase())) {
                try {
                    const fullPath = await join(thumbDir, file.name);
                    await remove(fullPath);
                    cleaned++;
                } catch (e) {
                    console.warn(`[Thumb] Failed to remove orphan: ${file.name}`, e);
                }
            }
        }

        if (cleaned > 0) {
            console.log(`[Thumb] Cleaned up ${cleaned} orphan thumbnails`);
        }

        return cleaned;
    });
};

/**
 * Sync existing thumbnails on disk to the database.
 * This "heals" thumbnails that were generated before the persistence fix.
 * It re-runs the thumbnail generation which is fast because Rust skips files that already exist.
 * @param onProgress Optional progress callback
 * @returns Number of thumbnails synced
 */
export const syncExistingThumbnailsToDB = async (onProgress?: (current: number, total: number) => void): Promise<number> => {
    const thumbDir = await getThumbnailDir();
    if (!thumbDir) return 0;

    // Get all images that don't have a thumbnail_path set
    const db = await getDb();
    const rows = await db.select<{ id: string }[]>(
        `SELECT id FROM scoped_images
         WHERE media_type = 'image'
           AND invoke_scope_hidden = 0
           AND (thumbnail_path IS NULL OR thumbnail_path = '')`
    );

    if (rows.length === 0) {
        console.log('[Thumb] All images already have thumbnails in DB');
        return 0;
    }

    console.log(`[Thumb] Syncing ${rows.length} images without thumbnail paths...`);

    // Build fake AIImage objects with just enough data for regeneration
    const candidates = rows.map((row) => ({
        id: row.id,
        url: convertFileSrc(normalizePath(row.id)),
        thumbnailUrl: convertFileSrc(normalizePath(row.id)), // Same as url triggers regen
    }));

    // Regenerate thumbnails - this is fast because Rust skips existing files on disk
    // and just returns the path. The regenerateThumbnailsForImages now persists to DB.
    const BATCH_SIZE = 100;
    let synced = 0;
    const updates: { id: string; thumbnailPath: string; thumbnailSource: string }[] = [];

    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const paths = batch.map((img) => img.id);

        try {
            // Fast-scan with skipThumbnail=false - Rust will skip existing files
            const results = await scanImagesBulk(paths, thumbDir, false, false);

            results.forEach((res, idx) => {
                if (res.thumbnail) {
                    updates.push({ id: batch[idx].id, thumbnailPath: res.thumbnail, thumbnailSource: 'ambit' });
                    synced++;
                }
            });
        } catch (e) {
            console.error(`[Thumb] Sync batch failed at ${i}`, e);
        }

        if (onProgress) {
            onProgress(Math.min(i + BATCH_SIZE, candidates.length), candidates.length);
        }
    }

    // Batch update the database
    if (updates.length > 0) {
        try {
            await updateThumbnailPathsBatch(updates);
            console.log(`[Thumb] Synced ${synced} thumbnails to DB`);
        } catch (e) {
            console.error('[Thumb] Failed to persist synced thumbnails to DB', e);
            return 0;
        }
    }

    return synced;
};

/**
 * Scan all images with thumbnails and check if the file actually exists.
 * If not, set the thumbnail_path to NULL so it can be regenerated.
 * Returns the number of images fixed.
 */
export const pruneBrokenThumbnails = async (): Promise<number> => {
    const thumbDir = await getThumbnailDir();
    if (!thumbDir) return 0;

    console.log('[Thumb] Pruning broken thumbnails...');

    // Get all images with thumbnails
    const db = await getDb();
    const rows = await db.select<{ id: string; thumbnail_path: string }[]>(
        'SELECT id, thumbnail_path FROM scoped_images WHERE invoke_scope_hidden = 0 AND thumbnail_path IS NOT NULL AND thumbnail_path != ""'
    );

    let brokenCount = 0;
    const brokenIds: string[] = [];

    // Check availability in parallel chunks of 50. Thumbnails Ambit made live in
    // AppLocalData, which the webview may check itself. InvokeAI's own thumbnails
    // live under the InvokeAI root, which only Rust may check (#415).
    const CHUNK_SIZE = 50;
    const appLocalData = normalizePath(await appLocalDataDir());

    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
        const chunk = rows.slice(i, i + CHUNK_SIZE);
        const checkPaths = await Promise.all(
            chunk.map(async (row) => {
                // If it's a web URL, skip check
                if (row.thumbnail_path.startsWith('http')) return null;

                // If it's a full absolute path, check it.
                // If it's a filename only (legacy), join with thumbDir
                // Newer entries store full absolute path.
                const checkPath = normalizePath(row.thumbnail_path);

                // Heuristic for old relative paths (unlikely in new versions but safe to keep)
                if (!checkPath.includes('/') && !checkPath.includes('\\')) {
                    return join(thumbDir, checkPath);
                }
                return checkPath;
            })
        );

        const libraryPaths = checkPaths.filter((path): path is string => path !== null && !isPathWithinDirectory(path, appLocalData));
        const libraryPresence = new Map<string, boolean | null>();
        try {
            const present = await libraryPathsExist(libraryPaths);
            libraryPaths.forEach((path, index) => libraryPresence.set(path, present[index] ?? null));
        } catch (e) {
            console.warn('[Thumb] Failed to check library thumbnails', e);
        }

        await Promise.all(
            chunk.map(async (row, index) => {
                const checkPath = checkPaths[index];
                if (checkPath === null) return;

                // A path Ambit may not check (`null`) counts as present, as a failed check does.
                let doesExist: boolean | null = null;
                if (!isPathWithinDirectory(checkPath, appLocalData)) {
                    doesExist = libraryPresence.get(checkPath) ?? null;
                } else {
                    try {
                        doesExist = await exists(checkPath);
                    } catch (e) {
                        console.warn(`[Thumb] Failed to check existence of ${checkPath}`, e);
                    }
                }
                if (doesExist === false) {
                    brokenIds.push(row.id);
                    brokenCount++;
                }
            })
        );
    }

    if (brokenCount > 0) {
        console.log(`[Thumb] Found ${brokenCount} broken thumbnails. Resetting to NULL...`);

        // Batch update to NULL
        const BATCH_SIZE = 500;
        for (let i = 0; i < brokenIds.length; i += BATCH_SIZE) {
            const batch = brokenIds.slice(i, i + BATCH_SIZE);
            const placeholders = batch.map(() => '?').join(',');
            await db.execute(
                `UPDATE images SET thumbnail_path = NULL, micro_thumbnail = NULL, thumbnail_source = NULL WHERE id IN (${placeholders}) AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id AND scoped.invoke_scope_hidden = 0)`,
                batch
            );
        }
    } else {
        console.log('[Thumb] No broken thumbnails found.');
    }

    return brokenCount;
};
