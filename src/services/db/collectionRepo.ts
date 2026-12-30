import { convertFileSrc } from '@tauri-apps/api/core';
import {
    commands,
    type CollectionMembershipMutationResult,
    type InvokeBoardSnapshotInput,
    type InvokeBoardSnapshotResult,
} from '../../bindings';
import { getDb } from './connection';
import { selectReadonly } from './readonlySelect';
import { isSameInvokePath } from '../invoke/pathIdentity';
import { throwIfInvokeAborted } from '../invoke/abort';
import { normalizePath } from '../../utils/pathUtils';
import { Collection, FilterState } from '../../types';
import { createDefaultFilters } from '../../utils/filterState';
import { dbMutex } from './connection';
import { isBrowserMockMode } from '../runtime';
import { timeDbCall } from '../../utils/dbTiming';
import { measureStartupPhase } from '../../utils/startupDiagnostics';
import {
    buildPromptSearch,
    buildSqlWhereClause,
    countsHidePrivateImages,
    joinPrompts,
    privacyHiddenPredicate,
    type CollectionCountPrivacy,
    type PromptSearch,
} from '../../utils/sqlHelpers';
import { unwrap } from '../../utils/spectaUtils';
import { assertMutationMatched } from './mutationGuard';
import {
    addBrowserMockImagesToCollection,
    countBrowserMockImagesLeavingCollection,
    deleteBrowserMockCollection,
    getBrowserMockCollections,
    getBrowserMockImages,
    getBrowserMockInvokeMembershipSnapshot,
    setBrowserMockInvokeMembershipSnapshot,
    removeBrowserMockImagesFromCollection,
    upsertBrowserMockCollection,
} from '../browserMockData';

export interface DbCollection {
    id: string;
    name: string;
    color?: string;
    is_archived: number;
    is_pinned: number;
    created_at: number;
    filter_state?: string;
    manual_exclusions?: string;
    custom_thumbnail?: string;
    source: 'ambit' | 'invoke';
    invoke_owner_id?: string | null;
    invoke_source_id?: string | null;
    invoke_source_name?: string | null;
    invoke_name_overridden?: number;
    invoke_source_present?: number;
    invoke_suppressed?: number;
    updated_at?: number;
    dynamic_thumbnail_path?: string | null;
    dynamic_safe_thumbnail_path?: string | null;
    dynamic_thumbnail_is_sensitive?: number | null;
    dynamic_thumbnail_cached_at?: number | null;
    dynamic_count?: number | null;
}

export const migrateLegacyCollections = async (collections: Array<Partial<Collection> & { id: string; name: string }>): Promise<void> => {
    if (isBrowserMockMode()) {
        collections.forEach((collection) => {
            const existing = getBrowserMockCollections().find((item) => item.id === collection.id);
            upsertBrowserMockCollection({
                ...existing,
                ...collection,
                imageIds: [...new Set([...(existing?.imageIds ?? []), ...(collection.imageIds ?? [])])],
                source: existing?.source ?? 'ambit',
                invokeOwnerId: existing?.invokeOwnerId,
                invokeSourceId: existing?.invokeSourceId,
            });
        });
        return;
    }

    await unwrap(
        commands.migrateLegacyCollections({
            importKey: 'library-json-collections-v1',
            collections: collections.map((collection) => ({
                id: collection.id,
                name: collection.name,
                color: collection.color ?? null,
                isArchived: collection.isArchived ?? false,
                isPinned: collection.isPinned ?? false,
                createdAt: collection.createdAt ?? Date.now(),
                updatedAt: collection.updatedAt ?? null,
                filterState: collection.filters ? JSON.stringify(createDefaultFilters(collection.filters)) : null,
                manualExclusions: collection.manualExclusions ? JSON.stringify(collection.manualExclusions) : null,
                customThumbnail: collection.customThumbnail ?? null,
                imageIds: collection.imageIds?.map(normalizePath) ?? [],
            })),
        })
    );
};

interface CollectionThumbnailRow {
    collection_id: string;
    dynamic_thumb?: string | null;
    dynamic_privacy?: number | null;
    safe_thumb?: string | null;
}

interface ImageThumbnailLookupRow {
    id: string;
    path: string;
    thumb?: string | null;
    privacy_hidden?: number | null;
    invoke_scope_hidden?: number | null;
    media_type?: string | null;
}

interface CustomThumbnailMatch {
    thumb?: string | null;
    privacyHidden?: number | null;
    ownerHidden?: boolean;
    isVideo?: boolean;
}

export interface SmartCollectionSummary {
    count: number;
    thumbnail?: string;
    safeThumbnail?: string;
    thumbnailIsSensitive?: boolean;
    thumbnailSourceKind?: 'dynamic';
}

export interface CollectionThumbnailSummary {
    thumbnail?: string;
    safeThumbnail?: string;
    thumbnailIsSensitive?: boolean;
    thumbnailSourceKind?: Collection['thumbnailSourceKind'];
}

interface CollectionThumbnailBuildResult {
    summaries: Record<string, CollectionThumbnailSummary>;
    cacheUpdates: DynamicThumbnailCacheUpdate[];
}

interface DynamicThumbnailCacheUpdate {
    collectionId: string;
    thumbnailPath?: string | null;
    safeThumbnailPath?: string | null;
    thumbnailIsSensitive?: boolean | null;
}

interface DynamicCountCacheUpdate {
    collectionId: string;
    count: number;
    collectionUpdatedAt: number;
}

const dynamicCountCacheWriteTails = new Map<string, Promise<void>>();

/** Counts every image, hidden or not: what the smart count cache holds. */
const UNFILTERED_COUNT_PRIVACY: CollectionCountPrivacy = { privacyEnabled: false, maskingMode: 'blur' };

interface CollectionStatsOptions {
    includeThumbnails?: boolean;
    includeCounts?: boolean;
    readCounts?: () => Promise<Map<string, number>>;
    /**
     * The scope the counts must follow. When it hides private images, the cached smart count (an unfiltered
     * count) is not returned; the smart summary read supplies the count instead.
     */
    privacy?: CollectionCountPrivacy;
}

export interface ScopedCollectionRow {
    id: string;
    name: string;
}

interface SmartCollectionSummaryOptions {
    includeThumbnails?: boolean;
    signal?: AbortSignal;
    /**
     * Whether a collection's result is still wanted. A newer run may take a collection over
     * while the one pass is reading; its cover is then not written to the cache.
     */
    isCurrent?: (collectionId: string) => boolean;
    /** The scope the counts follow. Covers are chosen as before, from every match. */
    privacy?: CollectionCountPrivacy;
}

/** One smart collection's WHERE condition with its parameters, and the prompt search inside it, if any. */
interface SmartSummaryQuery {
    id: string;
    where: string;
    params: Array<string | number>;
    promptSearch: PromptSearch | null;
}

/** Collections per one-pass query; the statement grows by 3 selects and 1 flag column each. */
const SMART_SUMMARY_CHUNK_COLLECTIONS = 32;
const SQLITE_MAX_VARIABLES = 32_766;
/** Under SQLite's variable limit: manual exclusions bind one parameter per image. */
const SMART_SUMMARY_CHUNK_PARAMS = 30_000;

const chunkSmartSummaryQueries = (queries: SmartSummaryQuery[]): SmartSummaryQuery[][] => {
    const chunks: SmartSummaryQuery[][] = [];
    let current: SmartSummaryQuery[] = [];
    let currentParams = 0;
    for (const query of queries) {
        const wouldOverflow =
            current.length >= SMART_SUMMARY_CHUNK_COLLECTIONS || currentParams + query.params.length > SMART_SUMMARY_CHUNK_PARAMS;
        if (current.length > 0 && wouldOverflow) {
            chunks.push(current);
            current = [];
            currentParams = 0;
        }
        current.push(query);
        currentParams += query.params.length;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
};

interface SmartSummaryRow {
    k: number;
    kind: 'count' | 'cover' | 'safe';
    n: number | null;
    thumbnail_path: string | null;
    privacy_hidden: number | null;
}

/**
 * One scan of `scoped_images` for a chunk of smart collections. Each collection's WHERE becomes
 * a 0/1 flag, computed once per row. The rows that match any collection are kept in a
 * materialized CTE; counts and covers then read that small set. Reading the late columns of an
 * image row walks its overflow pages, so a scan per collection and per question cost minutes on
 * a large library (#565). Covers keep the order and predicates of the per-collection queries.
 *
 * Prompts come from the joined `image_prompts`, because a subquery in a flag would read all of
 * them for each collection. When every collection searches prompts, the pass starts from the
 * prompts that match any of them and reads no other image row.
 */
const buildSmartSummaryChunkQuery = (
    chunk: SmartSummaryQuery[],
    includeThumbnails: boolean,
    privacy: CollectionCountPrivacy
): { sql: string; params: Array<string | number> } => {
    const countPrivacy = privacyHiddenPredicate(privacy.privacyEnabled, privacy.maskingMode);
    const countCondition = countPrivacy ? ` AND ${countPrivacy}` : '';
    const flags = chunk
        .map((query, k) => `CASE WHEN (${joinPrompts(query.where).replace(/^\s*WHERE\s+/i, '')}) THEN 1 ELSE 0 END AS c${k}`)
        .join(',\n    ');
    const anyMatch = chunk.map((_, k) => `c${k} = 1`).join(' OR ');
    // The ID settles equal dates: the two starts below read the images in different orders.
    const order = 'ORDER BY is_pinned DESC, timestamp DESC, id DESC';
    const reads = chunk
        .map((_, k) => {
            const selects = [
                `SELECT ${k} AS k, 'count' AS kind, COUNT(*) AS n, NULL AS thumbnail_path, NULL AS privacy_hidden FROM hits WHERE c${k} = 1${countCondition}`,
            ];
            if (includeThumbnails) {
                selects.push(
                    `SELECT * FROM (SELECT ${k}, 'cover', NULL, thumbnail_path, privacy_hidden FROM hits WHERE c${k} = 1 AND thumbnail_path IS NOT NULL AND thumbnail_path != '' ${order} LIMIT 1)`,
                    `SELECT * FROM (SELECT ${k}, 'safe', NULL, thumbnail_path, NULL FROM hits WHERE c${k} = 1 AND privacy_hidden = 0 AND thumbnail_path IS NOT NULL AND thumbnail_path != '' ${order} LIMIT 1)`
                );
            }
            return selects.join('\nUNION ALL\n');
        })
        .join('\nUNION ALL\n');
    const params = chunk.flatMap((query) => query.params);
    const promptSearches = chunk.flatMap((query) => query.promptSearch ?? []);
    // Starting from the prompts binds their words a second time.
    const startParams = promptSearches.flatMap((search) => search.params);
    const startFromPrompts = promptSearches.length === chunk.length && params.length + startParams.length <= SQLITE_MAX_VARIABLES;
    if (startFromPrompts) params.push(...startParams);
    const from = startFromPrompts
        ? `(SELECT * FROM image_prompts WHERE ${promptSearches.map((search) => `(${search.sql})`).join(' OR ')}) AS image_prompts
    CROSS JOIN scoped_images AS images ON images.id = image_prompts.image_id`
        : `scoped_images AS images
    LEFT JOIN image_prompts ON image_prompts.image_id = images.id`;
    const sql = `WITH hits AS MATERIALIZED (
  SELECT * FROM (
    SELECT id, is_pinned, timestamp, thumbnail_path, privacy_hidden,
    ${flags}
    FROM ${from}
  ) WHERE ${anyMatch}
)
${reads}`;
    return { sql, params };
};

interface CollectionThumbnailInput {
    id: string;
    custom_thumbnail?: string | null;
}

interface CollectionMembershipRow {
    collection_id: string;
}

interface CollectionSchemaColumn {
    name: string;
}

const toDisplayUrl = (rawPath?: string | null): string | undefined => {
    if (!rawPath) return undefined;
    if (rawPath.startsWith('http') || rawPath.startsWith('data:') || rawPath.startsWith('blob:') || rawPath.startsWith('asset:')) {
        return rawPath;
    }
    return convertFileSrc(normalizePath(rawPath));
};

const nowMs = () => performance.now();

const logStartupDuration = (label: string, startedAt: number) => {
    const elapsed = Math.round(nowMs() - startedAt);
    console.info(`[Startup] ${label} completed in ${elapsed}ms`);
};

const chunk = <T>(items: T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
};

const loadImageThumbnailLookup = async (column: 'id' | 'path', values: string[]): Promise<Map<string, CustomThumbnailMatch>> => {
    const matches = new Map<string, CustomThumbnailMatch>();
    const uniqueValues = [...new Set(values.filter(Boolean))];
    const batches = chunk(uniqueValues, 900);

    for (const batch of batches) {
        const placeholders = batch.map(() => '?').join(',');
        const rows = await selectReadonly<ImageThumbnailLookupRow[]>(
            `SELECT images.id, images.path,
                    CASE
                        WHEN images.media_type = 'video' THEN NULLIF(images.thumbnail_path, '')
                        ELSE COALESCE(NULLIF(images.thumbnail_path, ''), images.path)
                    END as thumb,
                    images.privacy_hidden,
                    CASE WHEN EXISTS (
                        SELECT 1 FROM scoped_images AS visible_images
                        WHERE visible_images.id = images.id
                    ) THEN 0 ELSE 1 END AS invoke_scope_hidden,
                    images.media_type
             FROM images AS images
             WHERE ${column} IN (${placeholders})`,
            batch
        );

        rows.forEach((row) => {
            const key = column === 'id' ? row.id : row.path;
            matches.set(key, {
                thumb: row.thumb,
                privacyHidden: row.privacy_hidden,
                ownerHidden: row.invoke_scope_hidden === 1,
                isVideo: row.media_type === 'video',
            });
        });
    }

    return matches;
};

const getCachedDynamicThumbnailSummary = (collection: DbCollection): CollectionThumbnailSummary | undefined => {
    if (collection.custom_thumbnail || !collection.dynamic_thumbnail_path) return undefined;

    return {
        thumbnail: toDisplayUrl(collection.dynamic_thumbnail_path),
        safeThumbnail: toDisplayUrl(collection.dynamic_safe_thumbnail_path),
        thumbnailIsSensitive: collection.dynamic_thumbnail_is_sensitive === 1,
        thumbnailSourceKind: 'dynamic',
    };
};

// An aborted refresh belongs to a scope that may already have been replaced, so each write
// re-checks the signal right before it runs, however late the query behind it finished.
const writeDynamicThumbnailCache = async (
    db: Awaited<ReturnType<typeof getDb>>,
    updates: DynamicThumbnailCacheUpdate[],
    signal?: AbortSignal,
    { onlyWhileSmart = false }: { onlyWhileSmart?: boolean } = {}
) => {
    if (updates.length === 0) return;

    // A cover found by the rules is wrong once the rules are removed, which can happen while they are still read.
    const smartGuard = onlyWhileSmart ? 'AND filter_state IS NOT NULL' : '';
    const cachedAt = Date.now();
    for (const update of updates) {
        throwIfInvokeAborted(signal);
        const hasThumbnail = !!update.thumbnailPath;
        await db.execute(
            `UPDATE collections
             SET dynamic_thumbnail_path = ?,
                 dynamic_safe_thumbnail_path = ?,
                 dynamic_thumbnail_is_sensitive = ?,
                 dynamic_thumbnail_cached_at = ?
             WHERE id = ?
               AND (custom_thumbnail IS NULL OR custom_thumbnail = '') ${smartGuard}`,
            [
                hasThumbnail ? update.thumbnailPath : null,
                hasThumbnail ? update.safeThumbnailPath || null : null,
                hasThumbnail ? (update.thumbnailIsSensitive ? 1 : 0) : null,
                hasThumbnail ? cachedAt : null,
                update.collectionId,
            ]
        );
    }
};

export const cacheSmartCollectionCount = async (
    collectionId: string,
    count: number,
    collectionUpdatedAt: number,
    signal?: AbortSignal
): Promise<void> => {
    if (isBrowserMockMode()) return;

    const previousWrite = dynamicCountCacheWriteTails.get(collectionId) ?? Promise.resolve();
    const update: DynamicCountCacheUpdate = { collectionId, count, collectionUpdatedAt };
    const write = previousWrite.then(async () => {
        try {
            const db = await getDb();
            // Skipped rather than thrown: a rejected write would reject the writers queued behind it.
            if (signal?.aborted) return;
            await db.execute(
                `UPDATE collections
                 SET dynamic_count = ?
                 WHERE id = ?
                   AND filter_state IS NOT NULL
                   AND updated_at = ?`,
                [update.count, update.collectionId, update.collectionUpdatedAt]
            );
        } catch (error) {
            console.error(`[DB] Failed to cache smart collection count ${update.collectionId}`, error);
        }
    });

    dynamicCountCacheWriteTails.set(collectionId, write);
    try {
        await write;
    } finally {
        if (dynamicCountCacheWriteTails.get(collectionId) === write) {
            dynamicCountCacheWriteTails.delete(collectionId);
        }
    }
};

const clearDynamicThumbnailCacheForCollections = async (db: Awaited<ReturnType<typeof getDb>>, collectionIds: string[]) => {
    const uniqueIds = [...new Set(collectionIds.filter(Boolean))];
    if (uniqueIds.length === 0) return;

    for (const idBatch of chunk(uniqueIds, 900)) {
        const placeholders = idBatch.map(() => '?').join(',');
        await db.execute(
            `UPDATE collections
             SET dynamic_thumbnail_path = NULL,
                 dynamic_safe_thumbnail_path = NULL,
                 dynamic_thumbnail_is_sensitive = NULL,
                 dynamic_thumbnail_cached_at = NULL
             WHERE id IN (${placeholders})
               AND (custom_thumbnail IS NULL OR custom_thumbnail = '')`,
            idBatch
        );
    }
};

export const clearCollectionThumbnailCacheForCollections = async (collectionIds: string[]) => {
    if (isBrowserMockMode() || collectionIds.length === 0) return;

    const db = await getDb();
    await clearDynamicThumbnailCacheForCollections(db, collectionIds);
};

export const clearCollectionThumbnailCacheForImages = async (imageIds: string[]) => {
    if (isBrowserMockMode() || imageIds.length === 0) return;

    const db = await getDb();
    const normalizedIds = [...new Set(imageIds.map(normalizePath).filter(Boolean))];
    const collectionIds: string[] = [];
    for (const idBatch of chunk(normalizedIds, 900)) {
        const placeholders = idBatch.map(() => '?').join(',');
        const rows = await db.select<CollectionMembershipRow[]>(
            `SELECT DISTINCT collection_id
             FROM collection_images
             WHERE image_id IN (${placeholders})`,
            idBatch
        );
        collectionIds.push(...(rows ?? []).map((row) => row.collection_id));
    }

    await clearDynamicThumbnailCacheForCollections(db, collectionIds);
};

export const clearInvokeBoardThumbnailCaches = async () => {
    if (isBrowserMockMode()) return;

    const db = await getDb();
    await db.execute(
        `UPDATE collections
         SET dynamic_thumbnail_path = NULL,
             dynamic_safe_thumbnail_path = NULL,
             dynamic_thumbnail_is_sensitive = NULL,
             dynamic_thumbnail_cached_at = NULL
         WHERE source = 'invoke'
           AND filter_state IS NULL
           AND (custom_thumbnail IS NULL OR custom_thumbnail = '')`
    );
};

export const clearAllCollectionThumbnailCaches = async () => {
    if (isBrowserMockMode()) return;

    const db = await getDb();
    await db.execute(
        `UPDATE collections
         SET dynamic_thumbnail_path = NULL,
             dynamic_safe_thumbnail_path = NULL,
             dynamic_thumbnail_is_sensitive = NULL,
             dynamic_thumbnail_cached_at = NULL
         WHERE custom_thumbnail IS NULL OR custom_thumbnail = ''`
    );
};

export const clearCollectionOwnerScopeCaches = async () => {
    if (isBrowserMockMode()) return;

    const db = await getDb();
    await db.execute(
        `UPDATE collections
         SET dynamic_thumbnail_path = CASE WHEN custom_thumbnail IS NULL OR custom_thumbnail = '' THEN NULL ELSE dynamic_thumbnail_path END,
             dynamic_safe_thumbnail_path = CASE WHEN custom_thumbnail IS NULL OR custom_thumbnail = '' THEN NULL ELSE dynamic_safe_thumbnail_path END,
             dynamic_thumbnail_is_sensitive = CASE WHEN custom_thumbnail IS NULL OR custom_thumbnail = '' THEN NULL ELSE dynamic_thumbnail_is_sensitive END,
             dynamic_thumbnail_cached_at = CASE WHEN custom_thumbnail IS NULL OR custom_thumbnail = '' THEN NULL ELSE dynamic_thumbnail_cached_at END,
             dynamic_count = CASE WHEN filter_state IS NOT NULL THEN NULL ELSE dynamic_count END`
    );
};

const buildCollectionThumbnailSummaries = async (collections: CollectionThumbnailInput[]): Promise<CollectionThumbnailBuildResult> => {
    if (collections.length === 0) return { summaries: {}, cacheUpdates: [] };

    const ids = [
        ...new Set(
            collections
                .filter((collection) => !collection.custom_thumbnail)
                .map((collection) => collection.id)
                .filter(Boolean)
        ),
    ];
    const thumbnailRows: CollectionThumbnailRow[] = [];

    for (const idBatch of chunk(ids, 900)) {
        const placeholders = idBatch.map(() => '?').join(',');
        const rows = await selectReadonly<CollectionThumbnailRow[]>(
            `
            WITH ranked_thumbnails AS (
                SELECT
                    ci.collection_id,
                    i.thumbnail_path,
                    i.privacy_hidden,
                    ROW_NUMBER() OVER (
                        PARTITION BY ci.collection_id
                        ORDER BY i.is_pinned DESC, i.timestamp DESC
                    ) as dynamic_rank,
                    ROW_NUMBER() OVER (
                        PARTITION BY ci.collection_id, i.privacy_hidden
                        ORDER BY i.is_pinned DESC, i.timestamp DESC
                    ) as privacy_rank
                FROM collection_images ci
                INNER JOIN scoped_images i ON ci.image_id = i.id
                WHERE ci.collection_id IN (${placeholders})
                    AND i.invoke_scope_hidden = 0
                    AND i.is_deleted = 0
                    AND i.thumbnail_path IS NOT NULL
                    AND i.thumbnail_path != ''
            )
            SELECT
                collection_id,
                MAX(CASE WHEN dynamic_rank = 1 THEN thumbnail_path END) as dynamic_thumb,
                MAX(CASE WHEN dynamic_rank = 1 THEN privacy_hidden END) as dynamic_privacy,
                MAX(CASE WHEN privacy_hidden = 0 AND privacy_rank = 1 THEN thumbnail_path END) as safe_thumb
            FROM ranked_thumbnails
            GROUP BY collection_id
        `,
            idBatch
        );

        thumbnailRows.push(...rows);
    }

    const thumbMap = new Map(thumbnailRows.map((row) => [row.collection_id, row]));
    const customThumbValues = collections.map((collection) => collection.custom_thumbnail).filter((value): value is string => !!value);
    const customById = await loadImageThumbnailLookup('id', customThumbValues);
    const unresolvedCustomValues = customThumbValues.filter((value) => !customById.has(value));
    const customByPath = await loadImageThumbnailLookup('path', unresolvedCustomValues);

    const cacheUpdates: DynamicThumbnailCacheUpdate[] = [];
    const summaries = Object.fromEntries(
        collections.map((collection) => {
            const thumbRow = thumbMap.get(collection.id);
            const customThumb = collection.custom_thumbnail
                ? (customById.get(collection.custom_thumbnail) ?? customByPath.get(collection.custom_thumbnail))
                : undefined;
            let rawThumb = thumbRow?.dynamic_thumb;
            let safeThumb = thumbRow?.safe_thumb;
            let thumbnailIsSensitive = thumbRow?.dynamic_privacy === 1;
            let thumbnailSourceKind: Collection['thumbnailSourceKind'] = 'dynamic';

            if (collection.custom_thumbnail) {
                if (customThumb?.ownerHidden) {
                    rawThumb = undefined;
                    safeThumb = undefined;
                    thumbnailIsSensitive = false;
                    thumbnailSourceKind = 'customImage';
                } else if (customThumb) {
                    rawThumb = customThumb.thumb || (customThumb.isVideo ? undefined : collection.custom_thumbnail);
                    safeThumb = undefined;
                    thumbnailIsSensitive = customThumb.privacyHidden === 1;
                    thumbnailSourceKind = 'customImage';
                } else {
                    rawThumb = /\.(mp4|webm|mov|m4v|mkv)(?:$|[?#])/i.test(collection.custom_thumbnail)
                        ? undefined
                        : collection.custom_thumbnail;
                    safeThumb = undefined;
                    thumbnailIsSensitive = false;
                    thumbnailSourceKind = 'customPath';
                }
            }

            if (!collection.custom_thumbnail) {
                cacheUpdates.push({
                    collectionId: collection.id,
                    thumbnailPath: rawThumb || null,
                    safeThumbnailPath: rawThumb ? safeThumb || null : null,
                    thumbnailIsSensitive: rawThumb ? thumbnailIsSensitive : null,
                });
            }

            return [
                collection.id,
                {
                    thumbnail: toDisplayUrl(rawThumb),
                    safeThumbnail: collection.custom_thumbnail ? undefined : toDisplayUrl(safeThumb),
                    thumbnailIsSensitive,
                    thumbnailSourceKind,
                },
            ];
        })
    );

    return { summaries, cacheUpdates };
};

export const parsePersistedCollectionFilters = (filterState?: string | null): FilterState | undefined => {
    if (!filterState) return undefined;

    try {
        const parsed = JSON.parse(filterState) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return undefined;
        }

        return createDefaultFilters(parsed);
    } catch (error) {
        console.warn('[DB] Failed to parse collection filter state', error);
        return undefined;
    }
};

export const ensureCollectionSchema = async () => {
    if (isBrowserMockMode()) return;

    return dbMutex.dispatch(async () => {
        const db = await getDb();
        try {
            const columns = await db.select<CollectionSchemaColumn[]>('PRAGMA table_info(collections)');
            const existingColumns = new Set(columns.map((c) => c.name));

            const addColumnIfMissing = async (columnName: string, alterSql: string, afterAdd?: () => Promise<unknown>) => {
                if (existingColumns.has(columnName)) return;

                console.log(`[DB] Migrating collections table: adding ${columnName} column`);
                try {
                    await db.execute(alterSql);
                    existingColumns.add(columnName);
                    await afterAdd?.();
                } catch (e: unknown) {
                    // Ignore duplicate column error if it raced despite mutex (unlikely but safe)
                    const message = e instanceof Error ? e.message : String(e);
                    if (message.includes('duplicate column')) {
                        console.warn(`[DB] Migration raced, ${columnName} column already exists (handled)`);
                        existingColumns.add(columnName);
                    } else {
                        throw e;
                    }
                }
            };

            await addColumnIfMissing('updated_at', 'ALTER TABLE collections ADD COLUMN updated_at INTEGER', () =>
                db.execute('UPDATE collections SET updated_at = created_at WHERE updated_at IS NULL')
            );
            await addColumnIfMissing('dynamic_thumbnail_path', 'ALTER TABLE collections ADD COLUMN dynamic_thumbnail_path TEXT');
            await addColumnIfMissing('dynamic_safe_thumbnail_path', 'ALTER TABLE collections ADD COLUMN dynamic_safe_thumbnail_path TEXT');
            await addColumnIfMissing(
                'dynamic_thumbnail_is_sensitive',
                'ALTER TABLE collections ADD COLUMN dynamic_thumbnail_is_sensitive INTEGER'
            );
            await addColumnIfMissing(
                'dynamic_thumbnail_cached_at',
                'ALTER TABLE collections ADD COLUMN dynamic_thumbnail_cached_at INTEGER'
            );
            await addColumnIfMissing('dynamic_count', 'ALTER TABLE collections ADD COLUMN dynamic_count INTEGER');
            await addColumnIfMissing('invoke_owner_id', 'ALTER TABLE collections ADD COLUMN invoke_owner_id TEXT');
        } catch (e) {
            console.error('[DB] Failed to ensure collection schema', e);
        }
    });
};

export const upsertCollection = async (collection: Partial<Collection> & { id: string; name: string }) => {
    if (isBrowserMockMode()) {
        const existing = getBrowserMockCollections().find((item) => item.id === collection.id);
        upsertBrowserMockCollection(
            existing?.source === 'invoke'
                ? { ...collection, name: existing.name, invokeNameOverridden: existing.invokeNameOverridden ?? false }
                : collection
        );
        return;
    }

    return dbMutex.dispatch(async () => {
        const db = await getDb();
        const now = Date.now();
        const filterState = collection.filters ? JSON.stringify(createDefaultFilters(collection.filters)) : null;
        // Without its rules the collection no longer holds the images they matched, so the next load picks a new cover.
        const clearCoverWithRules = [
            'dynamic_thumbnail_path',
            'dynamic_safe_thumbnail_path',
            'dynamic_thumbnail_is_sensitive',
            'dynamic_thumbnail_cached_at',
        ]
            .map(
                (column) =>
                    `${column} = CASE WHEN collections.filter_state IS NOT NULL AND excluded.filter_state IS NULL THEN NULL ELSE collections.${column} END,`
            )
            .join('\n                ');

        try {
            const result = await db.execute(
                `INSERT INTO collections (id, name, color, is_archived, is_pinned, created_at, filter_state, manual_exclusions, custom_thumbnail, source, invoke_owner_id, invoke_source_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                name = CASE WHEN collections.source = 'invoke' THEN collections.name ELSE excluded.name END,
                color = excluded.color,
                is_archived = excluded.is_archived,
                is_pinned = excluded.is_pinned,
                created_at = excluded.created_at,
                dynamic_count = CASE
                    WHEN collections.filter_state IS excluded.filter_state
                     AND collections.manual_exclusions IS excluded.manual_exclusions
                    THEN collections.dynamic_count
                    ELSE NULL
                END,
                ${clearCoverWithRules}
                filter_state = excluded.filter_state,
                manual_exclusions = excluded.manual_exclusions,
                custom_thumbnail = excluded.custom_thumbnail,
                updated_at = CASE
                    WHEN collections.filter_state IS excluded.filter_state
                     AND collections.manual_exclusions IS excluded.manual_exclusions
                    THEN excluded.updated_at
                    ELSE MAX(COALESCE(collections.updated_at, 0) + 1, ?)
                END
             WHERE collections.id IN (SELECT id FROM scoped_collections)`,
                [
                    collection.id,
                    collection.name,
                    collection.color || null,
                    collection.isArchived ? 1 : 0,
                    collection.isPinned ? 1 : 0,
                    collection.createdAt || now,
                    filterState,
                    collection.manualExclusions ? JSON.stringify(collection.manualExclusions) : null,
                    collection.customThumbnail || null,
                    collection.source || 'ambit',
                    collection.invokeOwnerId || null,
                    collection.invokeSourceId || null,
                    collection.updatedAt || now,
                    now,
                ]
            );
            assertMutationMatched(result, collection.id, 'Saving collection', 'collection');
        } catch (e) {
            console.error(`[DB] Failed to upsert collection ${collection.id}`, e);
            throw e;
        }
    });
};

export const renameCollectionInDb = async (id: string, newName: string): Promise<void> => {
    if (isBrowserMockMode()) {
        const collection = getBrowserMockCollections().find((item) => item.id === id);
        if (!collection) throw new Error(`Renaming collection failed: collection was not found (${id})`);
        upsertBrowserMockCollection({
            ...collection,
            name: newName,
            invokeNameOverridden: collection.source === 'invoke' ? true : collection.invokeNameOverridden,
        });
        return;
    }

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        const result = await db.execute(
            `UPDATE collections
             SET name = ?,
                 invoke_name_overridden = CASE WHEN source = 'invoke' THEN 1 ELSE invoke_name_overridden END,
                 updated_at = MAX(COALESCE(updated_at, 0) + 1, ?)
             WHERE id = ? AND id IN (SELECT id FROM scoped_collections)`,
            [newName, Date.now(), id]
        );
        assertMutationMatched(result, id, 'Renaming collection', 'collection');
    });
};

export const hasInvokeBoardCollectionsForSource = async (dbPath: string): Promise<boolean> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections().some(
            (collection) =>
                collection.source === 'invoke' && !!collection.invokeSourceId && isSameInvokePath(collection.invokeSourceId, dbPath)
        );
    }
    const db = await getDb();
    const rows = await db.select<Array<{ invoke_source_id: string }>>(
        "SELECT DISTINCT invoke_source_id FROM collections WHERE source = 'invoke' AND invoke_source_id IS NOT NULL"
    );
    return rows.some((row) => isSameInvokePath(row.invoke_source_id, dbPath));
};

export interface AmbitCollectionScopeTarget {
    mode: 'all' | 'owner';
    dbPath: string;
    ownerId?: string;
}

export const updateAmbitCollectionScope = async (collectionId: string, target: AmbitCollectionScopeTarget): Promise<void> => {
    if (isBrowserMockMode()) {
        const collection = getBrowserMockCollections().find((item) => item.id === collectionId);
        if (!collection || collection.source === 'invoke') return;
        upsertBrowserMockCollection({
            ...collection,
            invokeSourceId: target.dbPath,
            invokeOwnerId: target.mode === 'owner' ? target.ownerId : undefined,
        });
        return;
    }

    await unwrap(
        commands.updateAmbitCollectionScope({
            collectionId,
            mode: target.mode,
            dbPath: target.dbPath,
            ownerId: target.mode === 'owner' ? (target.ownerId ?? null) : null,
        })
    );
};

export interface InvokeBoardCollectionInput {
    id: string;
    name: string;
    createdAt: number;
    invokeOwnerId?: string;
    invokeSourceId: string;
}

export interface SuppressedInvokeCollection {
    id: string;
    name: string;
    invokeSourceName?: string;
    invokeSourcePresent: boolean;
    invokeOwnerId?: string;
}

export const upsertInvokeBoardCollection = async (board: InvokeBoardCollectionInput) => {
    if (isBrowserMockMode()) {
        const existing = getBrowserMockCollections().find((collection) => collection.id === board.id);
        const nameOverridden =
            !!existing &&
            (existing.invokeNameOverridden === true ||
                existing.source !== 'invoke' ||
                existing.invokeSourceId == null ||
                existing.invokeSourceName == null ||
                existing.name !== existing.invokeSourceName);
        upsertBrowserMockCollection({
            ...existing,
            ...board,
            name: existing && nameOverridden ? existing.name : board.name,
            invokeNameOverridden: nameOverridden,
            imageIds: existing?.imageIds ?? [],
            source: 'invoke',
            invokeSourceName: board.name,
            invokeSourcePresent: true,
        });
        return;
    }

    return dbMutex.dispatch(async () => {
        const db = await getDb();
        const now = Date.now();
        await db.execute(
            `INSERT INTO collections (
                id, name, is_archived, is_pinned, created_at, source, invoke_owner_id,
                invoke_source_id, invoke_source_name, invoke_source_present, invoke_name_overridden, updated_at
             ) VALUES (?, ?, 0, 0, ?, 'invoke', ?, ?, ?, 1, 0, ?)
             ON CONFLICT(id) DO UPDATE SET
                name = CASE
                    WHEN collections.invoke_name_overridden = 0
                     AND collections.source = 'invoke'
                     AND collections.invoke_source_id IS NOT NULL
                     AND collections.invoke_source_name IS NOT NULL
                     AND collections.name = collections.invoke_source_name
                    THEN excluded.name
                    ELSE collections.name
                END,
                invoke_name_overridden = CASE
                    WHEN collections.invoke_name_overridden = 1
                      OR collections.source IS NOT 'invoke'
                      OR collections.invoke_source_id IS NULL
                      OR collections.invoke_source_name IS NULL
                      OR collections.name IS NOT collections.invoke_source_name
                    THEN 1 ELSE 0
                END,
                source = 'invoke',
                invoke_owner_id = excluded.invoke_owner_id,
                invoke_source_id = excluded.invoke_source_id,
                invoke_source_name = excluded.invoke_source_name,
                invoke_source_present = 1,
                updated_at = CASE
                    WHEN collections.invoke_source_name IS NULL
                     AND collections.source IS 'invoke'
                     AND collections.invoke_owner_id IS excluded.invoke_owner_id
                     AND collections.invoke_source_id IS excluded.invoke_source_id
                     AND collections.invoke_source_present = 1
                    THEN collections.updated_at
                    WHEN collections.invoke_source_name IS excluded.invoke_source_name
                     AND collections.source IS 'invoke'
                     AND collections.invoke_owner_id IS excluded.invoke_owner_id
                     AND collections.invoke_source_id IS excluded.invoke_source_id
                     AND collections.invoke_source_present = 1
                    THEN collections.updated_at
                    ELSE MAX(COALESCE(collections.updated_at, 0) + 1, ?)
                END`,
            [board.id, board.name, board.createdAt, board.invokeOwnerId || null, board.invokeSourceId, board.name, now, now]
        );
    });
};

export const upsertInvokeBoardCollections = async (boards: InvokeBoardCollectionInput[]): Promise<number> => {
    if (boards.length === 0) return 0;
    if (isBrowserMockMode()) {
        boards.forEach((board) => {
            const existing = getBrowserMockCollections().find((collection) => collection.id === board.id);
            const nameOverridden =
                !!existing &&
                (existing.invokeNameOverridden === true ||
                    existing.source !== 'invoke' ||
                    existing.invokeSourceId == null ||
                    existing.invokeSourceName == null ||
                    existing.name !== existing.invokeSourceName);
            upsertBrowserMockCollection({
                ...existing,
                ...board,
                name: existing && nameOverridden ? existing.name : board.name,
                invokeNameOverridden: nameOverridden,
                imageIds: existing?.imageIds ?? [],
                source: 'invoke',
                invokeSourceName: board.name,
                invokeSourcePresent: true,
            });
        });
        return boards.length;
    }

    return dbMutex.dispatch(async () => {
        const db = await getDb();
        const now = Date.now();
        let updated = 0;

        for (let offset = 0; offset < boards.length; offset += 100) {
            const batch = boards.slice(offset, offset + 100);
            const values = batch.map(() => "(?, ?, 0, 0, ?, 'invoke', ?, ?, ?, 1, 0, ?)").join(', ');
            const params = batch.flatMap((board) => [
                board.id,
                board.name,
                board.createdAt,
                board.invokeOwnerId || null,
                board.invokeSourceId,
                board.name,
                now,
            ]);
            const result = await db.execute(
                `INSERT INTO collections (
                    id, name, is_archived, is_pinned, created_at, source, invoke_owner_id,
                    invoke_source_id, invoke_source_name, invoke_source_present, invoke_name_overridden, updated_at
                 ) VALUES ${values}
                 ON CONFLICT(id) DO UPDATE SET
                    name = CASE
                        WHEN collections.invoke_name_overridden = 0
                         AND collections.source = 'invoke'
                         AND collections.invoke_source_id IS NOT NULL
                         AND collections.invoke_source_name IS NOT NULL
                         AND collections.name = collections.invoke_source_name
                        THEN excluded.name
                        ELSE collections.name
                    END,
                    invoke_name_overridden = CASE
                        WHEN collections.invoke_name_overridden = 1
                          OR collections.source IS NOT 'invoke'
                          OR collections.invoke_source_id IS NULL
                          OR collections.invoke_source_name IS NULL
                          OR collections.name IS NOT collections.invoke_source_name
                        THEN 1 ELSE 0
                    END,
                    source = 'invoke',
                    invoke_owner_id = excluded.invoke_owner_id,
                    invoke_source_id = excluded.invoke_source_id,
                    invoke_source_name = excluded.invoke_source_name,
                    invoke_source_present = 1,
                    updated_at = CASE
                        WHEN collections.invoke_source_name IS NULL
                         AND collections.source IS 'invoke'
                         AND collections.invoke_owner_id IS excluded.invoke_owner_id
                         AND collections.invoke_source_id IS excluded.invoke_source_id
                         AND collections.invoke_source_present = 1
                        THEN collections.updated_at
                        ELSE MAX(COALESCE(collections.updated_at, 0) + 1, excluded.updated_at)
                    END
                 WHERE collections.source IS NOT 'invoke'
                    OR (collections.invoke_name_overridden = 0 AND (
                        collections.invoke_source_id IS NULL
                        OR collections.invoke_source_name IS NULL
                        OR collections.name IS NOT collections.invoke_source_name
                    ))
                    OR collections.invoke_owner_id IS NOT excluded.invoke_owner_id
                    OR collections.invoke_source_id IS NOT excluded.invoke_source_id
                    OR collections.invoke_source_name IS NOT excluded.invoke_source_name
                    OR collections.invoke_source_present != 1`,
                params
            );
            updated += result.rowsAffected;
        }

        return updated;
    });
};

export const reconcileInvokeBoardSnapshot = async (input: InvokeBoardSnapshotInput): Promise<InvokeBoardSnapshotResult> => {
    if (isBrowserMockMode()) {
        if (input.ownershipOnly) {
            if (!input.dbPath.trim()) throw new Error('InvokeAI database path is required');
            if (input.reconcileMemberships || input.deleteMissingCollections || input.memberships.length > 0) {
                throw new Error('Ownership-only board reconciliation cannot change memberships or delete collections');
            }
            if (input.mode !== 'all' && input.mode !== 'legacy') {
                throw new Error('Ownership-only board reconciliation requires an all-owner catalog');
            }
            const boards = new Map<string, (typeof input.boards)[number]>();
            for (const board of input.boards) {
                const id = board.id.trim();
                if (!id) throw new Error('InvokeAI board IDs cannot be empty');
                if (boards.has(id)) throw new Error('InvokeAI board IDs must be unique');
                boards.set(id, board);
            }
            let collectionsUpdated = 0;
            for (const existing of getBrowserMockCollections()) {
                if (existing.source !== 'invoke' || !existing.invokeSourceId || !isSameInvokePath(existing.invokeSourceId, input.dbPath))
                    continue;
                const board = boards.get(existing.id);
                const invokeOwnerId = board ? board.ownerId?.trim() || undefined : existing.invokeOwnerId;
                const invokeSourcePresent = !!board;
                if (existing.invokeOwnerId === invokeOwnerId && (existing.invokeSourcePresent !== false) === invokeSourcePresent) continue;
                upsertBrowserMockCollection({ ...existing, invokeOwnerId, invokeSourcePresent });
                collectionsUpdated += 1;
            }
            return { collectionsUpdated, collectionsDeleted: 0, imagesUpdated: 0, membershipsDeleted: 0, membershipsInserted: 0 };
        }
        const images = getBrowserMockImages();
        let collectionsUpdated = 0;
        for (const board of input.boards) {
            await upsertInvokeBoardCollection({
                id: board.id,
                name: board.name,
                createdAt: board.createdAt,
                invokeOwnerId: board.ownerId ?? undefined,
                invokeSourceId: input.dbPath,
            });
            if (input.reconcileMemberships) {
                const sourceIds = new Set(input.memberships.filter((item) => item.boardId === board.id).map((item) => item.imageName));
                const imageIds = images
                    .filter((image) => !!image.invokeImageName && sourceIds.has(image.invokeImageName))
                    .map((image) => image.id);
                setBrowserMockInvokeMembershipSnapshot(board.id, imageIds);
            }
            collectionsUpdated += 1;
        }
        return {
            collectionsUpdated,
            collectionsDeleted: 0,
            imagesUpdated: 0,
            membershipsDeleted: 0,
            membershipsInserted: 0,
        };
    }

    return unwrap(commands.reconcileInvokeBoardSnapshot({ ...input, ownershipOnly: input.ownershipOnly ?? false }));
};

export const setCollectionCustomThumbnail = async (collectionId: string, imageId: string | null) => {
    if (isBrowserMockMode()) {
        const collection = getBrowserMockCollections().find((item) => item.id === collectionId);
        if (!collection) throw new Error(`Collection not found: ${collectionId}`);
        upsertBrowserMockCollection({ ...collection, customThumbnail: imageId || undefined });
        return;
    }

    return dbMutex.dispatch(async () => {
        await unwrap(commands.setCollectionCustomThumbnail(collectionId, imageId));
    });
};

export const deleteCollectionFromDb = async (id: string) => {
    if (isBrowserMockMode()) {
        const collection = getBrowserMockCollections().find((item) => item.id === id);
        if (collection?.source === 'invoke') {
            upsertBrowserMockCollection({ ...collection, invokeSuppressed: true });
        } else {
            deleteBrowserMockCollection(id);
        }
        return;
    }

    const db = await getDb();
    const [collection] = await db.select<Array<{ source: 'ambit' | 'invoke' }>>('SELECT source FROM scoped_collections WHERE id = ?', [id]);
    if (!collection) {
        throw new Error(`Deleting collection failed: collection was not found (${id})`);
    }
    if (collection.source === 'invoke') {
        await unwrap(commands.updateInvokeCollectionOwnership(id, 'suppress'));
        return;
    }
    const result = await db.execute('DELETE FROM collections WHERE id = ? AND id IN (SELECT id FROM scoped_collections)', [id]);
    assertMutationMatched(result, id, 'Deleting collection', 'collection');
};

export const resetInvokeCollection = async (id: string): Promise<void> => {
    if (isBrowserMockMode()) {
        const collection = getBrowserMockCollections().find((item) => item.id === id);
        if (collection?.source === 'invoke' && collection.invokeSourcePresent !== false && collection.invokeSourceName) {
            upsertBrowserMockCollection({
                ...collection,
                name: collection.invokeSourceName,
                invokeNameOverridden: false,
                imageIds: getBrowserMockInvokeMembershipSnapshot(id),
            });
        }
        return;
    }
    await unwrap(commands.updateInvokeCollectionOwnership(id, 'reset'));
};

export const restoreInvokeCollection = async (id: string): Promise<void> => {
    if (isBrowserMockMode()) {
        const collection = getBrowserMockCollections().find((item) => item.id === id);
        if (collection?.source === 'invoke') {
            upsertBrowserMockCollection({ ...collection, invokeSuppressed: false });
        }
        return;
    }
    await unwrap(commands.updateInvokeCollectionOwnership(id, 'restore'));
};

export const getSuppressedInvokeCollections = async (): Promise<SuppressedInvokeCollection[]> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections()
            .filter((collection) => collection.source === 'invoke' && collection.invokeSuppressed)
            .map((collection) => ({
                id: collection.id,
                name: collection.name,
                invokeSourceName: collection.invokeSourceName,
                invokeSourcePresent: collection.invokeSourcePresent !== false,
                invokeOwnerId: collection.invokeOwnerId,
            }));
    }

    const db = await getDb();
    const rows = await db.select<
        Array<{
            id: string;
            name: string;
            invoke_source_name?: string | null;
            invoke_source_present: number;
            invoke_owner_id?: string | null;
        }>
    >(
        `SELECT c.id, c.name, c.invoke_source_name, c.invoke_source_present, c.invoke_owner_id
         FROM collections c
         JOIN invoke_owner_scope_state s ON s.state_key = 'current'
         WHERE COALESCE(c.source, 'ambit') = 'invoke'
           AND c.invoke_suppressed = 1
           AND c.invoke_source_id = s.db_path
           AND (
                s.scope_mode IN ('legacy', 'all')
                OR (
                    s.scope_mode = 'owner'
                    AND c.invoke_owner_id IS NOT NULL
                    AND c.invoke_owner_id = s.owner_id
                    AND s.boards_verified = 1
                    AND c.invoke_board_verified = 1
                )
           )
         ORDER BY LOWER(c.name), c.id`
    );
    return rows.map((row) => ({
        id: row.id,
        name: row.name,
        invokeSourceName: row.invoke_source_name || undefined,
        invokeSourcePresent: row.invoke_source_present !== 0,
        invokeOwnerId: row.invoke_owner_id || undefined,
    }));
};

const browserMembershipResult = (
    imageIds: string[],
    sourceCollectionId: string | null,
    targetCollectionId: string | null
): CollectionMembershipMutationResult => ({
    affectedIds: [...new Set(imageIds.map(normalizePath))],
    sourceCollectionId,
    targetCollectionId,
});

export const addImagesToCollection = async (collectionId: string, imageIds: string[]): Promise<CollectionMembershipMutationResult> => {
    if (isBrowserMockMode()) {
        addBrowserMockImagesToCollection(collectionId, imageIds);
        return browserMembershipResult(imageIds, null, collectionId);
    }

    return unwrap(
        commands.mutateCollectionMembership({
            operation: 'add',
            imageIds: imageIds.map(normalizePath),
            sourceCollectionId: null,
            targetCollectionId: collectionId,
        })
    );
};

export const removeImagesFromCollection = async (collectionId: string, imageIds: string[]): Promise<CollectionMembershipMutationResult> => {
    if (isBrowserMockMode()) {
        removeBrowserMockImagesFromCollection(collectionId, imageIds);
        return browserMembershipResult(imageIds, collectionId, null);
    }

    return unwrap(
        commands.mutateCollectionMembership({
            operation: 'remove',
            imageIds: imageIds.map(normalizePath),
            sourceCollectionId: collectionId,
            targetCollectionId: null,
        })
    );
};

export const moveImagesBetweenCollections = async (
    sourceCollectionId: string,
    targetCollectionId: string,
    imageIds: string[]
): Promise<CollectionMembershipMutationResult> => {
    if (isBrowserMockMode()) {
        removeBrowserMockImagesFromCollection(sourceCollectionId, imageIds);
        addBrowserMockImagesToCollection(targetCollectionId, imageIds);
        return browserMembershipResult(imageIds, sourceCollectionId, targetCollectionId);
    }

    return unwrap(
        commands.mutateCollectionMembership({
            operation: 'move',
            imageIds: imageIds.map(normalizePath),
            sourceCollectionId,
            targetCollectionId,
        })
    );
};

// The Rust migration tests read both count queries straight from this file
// (production_collection_stats_query and production_hidden_collection_stats_query) to pin
// their index plans, so each stays one plain template with no interpolation, the
// unfiltered one first.
const ORDINARY_COLLECTION_COUNTS_SQL = `SELECT ci.collection_id, COUNT(*) as count
         FROM scoped_collections c
         JOIN collection_images ci ON ci.collection_id = c.id
         JOIN scoped_images i ON i.id = ci.image_id
         WHERE i.invoke_scope_hidden = 0
         GROUP BY ci.collection_id`;

/** The same count in privacy hide mode: the unfiltered query with the rows' privacy predicate added (#573). */
const ORDINARY_COLLECTION_COUNTS_HIDDEN_SQL = `SELECT ci.collection_id, COUNT(*) as count
         FROM scoped_collections c
         JOIN collection_images ci ON ci.collection_id = c.id
         JOIN scoped_images i ON i.id = ci.image_id
         WHERE i.invoke_scope_hidden = 0 AND i.privacy_hidden = 0
         GROUP BY ci.collection_id`;

export const getOrdinaryCollectionCounts = async (privacy: CollectionCountPrivacy): Promise<Map<string, number>> => {
    const startedAt = nowMs();
    const sql = countsHidePrivateImages(privacy) ? ORDINARY_COLLECTION_COUNTS_HIDDEN_SQL : ORDINARY_COLLECTION_COUNTS_SQL;
    const counts = await measureStartupPhase('collection-counts', () => selectReadonly<{ collection_id: string; count: number }[]>(sql));
    logStartupDuration('ordinary collection counts', startedAt);
    return new Map(counts.map((c) => [c.collection_id, c.count]));
};

export const getAllCollectionsWithStats = async (options: CollectionStatsOptions = {}): Promise<Collection[]> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections();
    }

    const includeThumbnails = options.includeThumbnails !== false;
    const startedAt = nowMs();
    const db = await getDb();
    const collections = await readScopedCollectionRows(db);
    const privacy = options.privacy ?? UNFILTERED_COUNT_PRIVACY;
    // The cached smart count includes hidden images, so hide mode never shows it (#573).
    const showCachedSmartCounts = !countsHidePrivateImages(privacy);
    const countMap =
        options.includeCounts === false
            ? undefined
            : await (options.readCounts ? options.readCounts() : getOrdinaryCollectionCounts(privacy));

    let mappedCollections: Collection[] = collections.map((c) => {
        const filters = parsePersistedCollectionFilters(c.filter_state);
        const collection: Collection = {
            id: c.id,
            name: c.name,
            color: c.color,
            isArchived: !!c.is_archived,
            isPinned: !!c.is_pinned,
            createdAt: c.created_at,
            updatedAt: c.updated_at || c.created_at, // Fallback to created_at if updated_at is null
            count: filters
                ? showCachedSmartCounts
                    ? (c.dynamic_count ?? undefined)
                    : undefined
                : countMap
                  ? (countMap.get(c.id) ?? 0)
                  : undefined,
            ...(!filters ? { countState: countMap ? ('ready' as const) : ('pending' as const) } : {}),
            imageIds: [],
            customThumbnail: c.custom_thumbnail,
            filters,
            manualExclusions: c.manual_exclusions ? (JSON.parse(c.manual_exclusions) as string[]) : undefined,
            source: c.source,
            invokeOwnerId: c.invoke_owner_id || undefined,
            invokeSourceId: c.invoke_source_id || undefined,
            invokeSourceName: c.invoke_source_name || undefined,
            invokeNameOverridden: c.invoke_name_overridden === 1,
            invokeSourcePresent: c.invoke_source_present !== 0,
            invokeSuppressed: c.invoke_suppressed === 1,
        };
        const cachedThumbnail = getCachedDynamicThumbnailSummary(c);
        return cachedThumbnail ? { ...collection, ...cachedThumbnail } : collection;
    });

    if (includeThumbnails) {
        const thumbnailStartedAt = nowMs();
        const thumbnailInputs = mappedCollections
            .filter((collection) => {
                if (collection.customThumbnail) return true;
                if (collection.filters || collection.thumbnail) return false;

                return collection.countState === 'pending' || collection.count! > 0;
            })
            .map((collection) => ({
                id: collection.id,
                custom_thumbnail: collection.customThumbnail ?? null,
            }));
        const { summaries, cacheUpdates } = await buildCollectionThumbnailSummaries(thumbnailInputs);
        await writeDynamicThumbnailCache(db, cacheUpdates);
        mappedCollections = mappedCollections.map((collection) => ({
            ...collection,
            ...summaries[collection.id],
        }));
        logStartupDuration('collection thumbnail hydration', thumbnailStartedAt);
    }

    logStartupDuration('collection load', startedAt);
    return mappedCollections;
};

const readScopedCollectionRows = async (db: Awaited<ReturnType<typeof getDb>>): Promise<DbCollection[]> =>
    measureStartupPhase('collection-rows', () => db.select<DbCollection[]>('SELECT * FROM scoped_collections'));

export const getScopedCollectionRows = async (): Promise<ScopedCollectionRow[]> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections().map(({ id, name }) => ({ id, name }));
    }

    const db = await getDb();
    return readScopedCollectionRows(db);
};

export const getCollectionThumbnailSummaries = async (
    collections: Collection[],
    options: { signal?: AbortSignal } = {}
): Promise<Record<string, CollectionThumbnailSummary>> => {
    if (isBrowserMockMode()) {
        const mockCollections = new Map(getBrowserMockCollections().map((collection) => [collection.id, collection]));
        return Object.fromEntries(
            collections.map((collection) => {
                const match = mockCollections.get(collection.id) ?? collection;
                return [
                    collection.id,
                    {
                        thumbnail: match.thumbnail,
                        safeThumbnail: match.safeThumbnail,
                        thumbnailIsSensitive: match.thumbnailIsSensitive,
                        thumbnailSourceKind: match.thumbnailSourceKind,
                    },
                ];
            })
        );
    }

    if (collections.length === 0) return {};

    const db = await getDb();
    return timeDbCall('collectionThumbnails', `${collections.length} collections`, async () => {
        const { summaries, cacheUpdates } = await buildCollectionThumbnailSummaries(
            collections.map((collection) => ({
                id: collection.id,
                custom_thumbnail: collection.customThumbnail ?? null,
            }))
        );
        await writeDynamicThumbnailCache(db, cacheUpdates, options.signal);
        return summaries;
    });
};

/**
 * Lazily calculate smart collection counts without blocking the main collection load.
 * Returns a map of collectionId -> count for smart collections only.
 */
export const getSmartCollectionSummaries = async (
    smartCollections: Collection[],
    options: SmartCollectionSummaryOptions = {}
): Promise<Record<string, SmartCollectionSummary>> => {
    const includeThumbnails = options.includeThumbnails !== false;

    if (isBrowserMockMode()) {
        const collections = getBrowserMockCollections();
        return Object.fromEntries(
            smartCollections.map((collection) => {
                const match = collections.find((item) => item.id === collection.id);
                return [
                    collection.id,
                    {
                        count: match?.count ?? 0,
                        ...(includeThumbnails
                            ? {
                                  thumbnail: match?.thumbnail,
                                  safeThumbnail: match?.safeThumbnail,
                                  thumbnailIsSensitive: match?.thumbnailIsSensitive,
                              }
                            : {}),
                        thumbnailSourceKind: 'dynamic' as const,
                    },
                ];
            })
        );
    }

    if (smartCollections.length === 0) return {};

    const db = await getDb();
    const summaries: Record<string, SmartCollectionSummary> = {};
    const customThumbnailById = new Map(smartCollections.map((collection) => [collection.id, collection.customThumbnail]));
    const cacheUpdates: DynamicThumbnailCacheUpdate[] = [];

    try {
        const queries = smartCollections.map((c) => {
            const statsFilters: FilterState = {
                mediaType: 'all',
                collectionId: c.id,
                dateRange: 'all',
                favoritesOnly: false,
                pinnedOnly: false,
                models: [],
                tools: [],
                loras: [],
                embeddings: [],
                hypernetworks: [],
                controlNets: [],
                ipAdapters: [],
                samplers: [],
                generationTypes: [],
                searchQuery: '',
            };
            const { where, params } = buildSqlWhereClause(statsFilters, false, 'blur', [], [c]);
            return { id: c.id, where, params, promptSearch: buildPromptSearch(c.filters?.searchQuery ?? '') };
        });

        // Nothing is recorded until a chunk's read has succeeded, so a chunk that fails leaves no
        // partial result behind.
        const readChunk = async (chunk: SmartSummaryQuery[]) => {
            const { sql, params } = buildSmartSummaryChunkQuery(chunk, includeThumbnails, options.privacy ?? UNFILTERED_COUNT_PRIVACY);
            const rows = await timeDbCall('smartCollectionSummaries.onePass', `${chunk.length} collections`, () =>
                selectReadonly<SmartSummaryRow[]>(sql, params)
            );
            // A pass that ran past an abort or a supersede reports nothing.
            throwIfInvokeAborted(options.signal);

            const countByIndex = new Map<number, number>();
            const normalByIndex = new Map<number, SmartSummaryRow>();
            const safeByIndex = new Map<number, SmartSummaryRow>();
            for (const row of rows) {
                if (row.kind === 'count') countByIndex.set(row.k, row.n ?? 0);
                else if (row.kind === 'cover') normalByIndex.set(row.k, row);
                else safeByIndex.set(row.k, row);
            }

            chunk.forEach((query, k) => {
                summaries[query.id] = { count: countByIndex.get(k) ?? 0, thumbnailSourceKind: 'dynamic' };
                if (!includeThumbnails) return;

                const normal = normalByIndex.get(k);
                const safe = safeByIndex.get(k);
                const thumbnailPath = normal?.thumbnail_path || null;
                summaries[query.id] = {
                    ...summaries[query.id],
                    thumbnail: toDisplayUrl(thumbnailPath),
                    safeThumbnail: toDisplayUrl(safe?.thumbnail_path),
                    thumbnailIsSensitive: normal?.privacy_hidden === 1,
                    thumbnailSourceKind: 'dynamic',
                };

                if (!customThumbnailById.get(query.id)) {
                    cacheUpdates.push({
                        collectionId: query.id,
                        thumbnailPath,
                        safeThumbnailPath: thumbnailPath ? safe?.thumbnail_path || null : null,
                        thumbnailIsSensitive: thumbnailPath ? normal?.privacy_hidden === 1 : null,
                    });
                }
            });
        };

        for (const chunk of chunkSmartSummaryQueries(queries)) {
            throwIfInvokeAborted(options.signal);
            try {
                await readChunk(chunk);
            } catch (e) {
                if (options.signal?.aborted) throw e;
                console.error('[DB] Failed smart collection summaries', e);
                // One collection's failure (a filter that cannot run) must not blank the others:
                // read the chunk's collections one by one, as before the one-pass read.
                if (chunk.length === 1) continue;
                for (const single of chunk) {
                    throwIfInvokeAborted(options.signal);
                    try {
                        await readChunk([single]);
                    } catch (singleError) {
                        if (options.signal?.aborted) throw singleError;
                        console.error('[DB] Failed smart collection summary', single.id, singleError);
                    }
                }
            }
        }

        if (!includeThumbnails) return summaries;

        await writeDynamicThumbnailCache(
            db,
            options.isCurrent ? cacheUpdates.filter((update) => options.isCurrent?.(update.collectionId)) : cacheUpdates,
            options.signal,
            { onlyWhileSmart: true }
        );
    } catch (e) {
        if (options.signal?.aborted) throw e;
        console.error('[DB] Failed smart collection summaries', e);
    }

    return summaries;
};

export const getSmartCollectionCounts = async (smartCollections: Collection[]): Promise<Record<string, number>> => {
    const summaries = await getSmartCollectionSummaries(smartCollections);
    return Object.fromEntries(Object.entries(summaries).map(([id, summary]) => [id, summary.count]));
};

/**
 * Counts the images a collection shows now but would no longer show with these rules (undefined: only the images
 * added by hand). A smart collection shows only what its rules match, so either change can take images out.
 */
export const countImagesLeavingCollection = async (
    collection: Collection,
    nextRules: FilterState | undefined,
    privacy: CollectionCountPrivacy
): Promise<number> => {
    if (isBrowserMockMode()) return countBrowserMockImagesLeavingCollection(collection.id, nextRules);

    // Counted like the number beside the collection: only a normal collection's number includes these kinds.
    const isNormal = !collection.filters;
    const view = createDefaultFilters({
        collectionId: collection.id,
        showGrids: isNormal,
        showIntermediates: isNormal,
        showInvokeImageAssets: isNormal,
    });
    const shownWith = (filters: FilterState | undefined) => {
        const { where, params } = buildSqlWhereClause(view, privacy.privacyEnabled, privacy.maskingMode, [], [{ ...collection, filters }]);
        if (filters) return { where, params };
        return {
            where: `${where} AND id IN (SELECT image_id FROM collection_images WHERE collection_id = ?)`,
            params: [...params, collection.id],
        };
    };
    const now = shownWith(collection.filters);
    const next = shownWith(nextRules);
    const rows = await selectReadonly<{ count: number }[]>(
        `SELECT COUNT(*) AS count FROM scoped_images ${now.where} AND id NOT IN (SELECT id FROM scoped_images ${next.where})`,
        [...now.params, ...next.params]
    );
    return rows[0].count;
};

export const getCollectionThumbnail = async (imageIds: string[]): Promise<string | undefined> => {
    if (isBrowserMockMode()) {
        const imageIdSet = new Set(imageIds);
        return getBrowserMockImages().find((image) => imageIdSet.has(image.id))?.thumbnailUrl;
    }

    if (!imageIds || imageIds.length === 0) return undefined;
    const db = await getDb();

    try {
        const BATCH_SIZE = 900;
        const normalizedIds = imageIds.map(normalizePath);

        const candidates: Array<{ path: string | null; timestamp: number; is_pinned: number }> = [];

        for (let i = 0; i < normalizedIds.length; i += BATCH_SIZE) {
            const batch = normalizedIds.slice(i, i + BATCH_SIZE);
            const placeholders = batch.map(() => '?').join(',');

            const query = `
                SELECT thumbnail_path as path, timestamp, is_pinned
                FROM scoped_images AS images
                WHERE (id IN (${placeholders}) OR path IN (${placeholders}))
                AND invoke_scope_hidden = 0
                AND is_deleted = 0 
                ORDER BY is_pinned DESC, timestamp DESC 
                LIMIT 1
            `;

            const res = await db.select<Array<{ path: string | null; timestamp: number | null; is_pinned: number | null }>>(query, [
                ...batch,
                ...batch,
            ]);
            if (res && res.length > 0) {
                candidates.push({
                    path: res[0].path,
                    timestamp: res[0].timestamp || 0,
                    is_pinned: res[0].is_pinned ? 1 : 0,
                });
            }
        }

        if (candidates.length === 0) return undefined;

        candidates.sort((a, b) => {
            if (a.is_pinned !== b.is_pinned) return b.is_pinned - a.is_pinned;
            return b.timestamp - a.timestamp;
        });

        const rawPath = candidates[0].path;
        if (!rawPath) return undefined;
        return rawPath.startsWith('http') || rawPath.startsWith('data:') || rawPath.startsWith('blob:')
            ? rawPath
            : convertFileSrc(normalizePath(rawPath));
    } catch (e) {
        console.error('[DB] Fail collection thumb', e);
        return undefined;
    }
};

export const getSmartCollectionThumbnail = async (whereClause: string, params: unknown[]): Promise<string | undefined> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections().find((collection) => collection.filters)?.thumbnail;
    }

    const db = await getDb();
    try {
        const query = `
            SELECT images.thumbnail_path, images.timestamp, images.is_pinned
            FROM scoped_images AS images
            LEFT JOIN models m ON json_extract(images.metadata_json, '$.modelHash') = m.hash
            ${whereClause.replace(/WHERE /i, 'WHERE images.')}
            ORDER BY images.is_pinned DESC, images.timestamp DESC
            LIMIT 1
        `;
        const res = await db.select<Array<{ thumbnail_path: string | null; timestamp: number | null; is_pinned: number | null }>>(
            query,
            params
        );
        if (res && res.length > 0) {
            const rawPath = res[0].thumbnail_path;
            if (!rawPath) return undefined;
            return rawPath.startsWith('http') || rawPath.startsWith('data:') || rawPath.startsWith('blob:')
                ? rawPath
                : convertFileSrc(normalizePath(rawPath));
        }
        return undefined;
    } catch (e) {
        console.error('[DB] Fail smart thumb', e);
        return undefined;
    }
};

/**
 * Targeted fetch for collection memberships of a single image.
 * Used for Metadata Sidebar to avoid loading thousands of IDs.
 */
export const getCollectionsForImage = async (imageId: string): Promise<string[]> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections()
            .filter((collection) => collection.imageIds.includes(imageId))
            .map((collection) => collection.id);
    }

    const db = await getDb();
    const res = await db.select<{ collection_id: string }[]>('SELECT collection_id FROM collection_images WHERE image_id = ?', [imageId]);
    return res.map((r) => r.collection_id);
};

/**
 * Get all image IDs for a specific collection.
 * Used for Export and other batch operations.
 */
export const getCollectionImageIds = async (collectionId: string): Promise<string[]> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections().find((collection) => collection.id === collectionId)?.imageIds ?? [];
    }

    const db = await getDb();
    try {
        const res = await db.select<{ image_id: string }[]>('SELECT image_id FROM collection_images WHERE collection_id = ?', [
            collectionId,
        ]);
        return res.map((r) => r.image_id);
    } catch (e) {
        console.error('[DB] Failed to get collection image IDs', e);
        return [];
    }
};

export const getCollectionImageIdsStrict = async (collectionId: string): Promise<string[]> => {
    if (isBrowserMockMode()) {
        return getBrowserMockCollections().find((collection) => collection.id === collectionId)?.imageIds ?? [];
    }

    const db = await getDb();
    const res = await db.select<{ image_id: string }[]>('SELECT image_id FROM collection_images WHERE collection_id = ?', [collectionId]);
    return res.map((row) => row.image_id);
};

// Legacy shim to satisfy existing imports
export const hydrateCollections = async () => {
    const collections = await getAllCollectionsWithStats();
    const map: Record<string, { count: number; thumbnail: string }> = {};
    collections.forEach((c) => {
        map[c.id] = { count: c.count || 0, thumbnail: c.thumbnail || '' };
    });
    return map;
};

export const purgeInvokeCollections = async () => {
    if (isBrowserMockMode()) return;

    await dbMutex.dispatch(async () => {
        const db = await getDb();
        console.log('[DB] Purging InvokeAI collections...');
        await db.execute("DELETE FROM collections WHERE source = 'invoke'");
        console.log('[DB] InvokeAI collections purged.');
    });
};
