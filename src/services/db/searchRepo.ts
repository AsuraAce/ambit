import { AIImage, AssetScope, FacetType, type LibraryScopeCounts } from '../../types';
import { addLibraryScopeCount, createEmptyLibraryScopeCounts } from '../../utils/libraryScopeCounts';
import { getDb } from './connection';
import { selectReadonly } from './readonlySelect';
import { mapRowToImage, getImageFieldsLight, type ImageRow } from './repoUtils';
import { WORD_CLOUD_CONFIG } from '../../config/wordCloud';
import { getAssetMatchKey, resolveAssetMatchKey, uniqueAssetAliases } from '../../utils/assetIdentity';
import { describeDbQueryReason, timeDbCall } from '../../utils/dbTiming';
import { commands } from '../../bindings';
import { joinPrompts, lookUpPrompts, resourceReferenceEqualsSql, resourceReferenceSql, searchesOnlyPrompts } from '../../utils/sqlHelpers';

export interface LibraryStats {
    totalItems?: number;
    totalImages: number;
    totalVideos?: number;
    totalBytes?: number;
    totalGenerations: number;
    avgSteps: number;
    estSizeMB: string;
    modelStats: { name: string; fullName: string; count: number }[];
    keywordStats: { text: string; value: number }[];
}

export interface LibraryStatsSummary {
    totalItems?: number;
    totalImages: number;
    totalVideos?: number;
    totalBytes?: number;
    totalGenerations: number;
    avgSteps: number;
    estSizeMB: string;
    modelStats: { name: string; fullName: string; count: number }[];
}

export type ResourceThumbnailSource = 'manual' | 'sidecar' | 'library' | 'remote';

export interface FacetItem {
    name: string;
    count: number;
    lastUsedAt?: number;
    createdAt?: number;
    localModifiedAt?: number;
    thumbnailPath?: string;
    previewUrl?: string;
    hash?: string;
    isManual?: number;
    hasSidecar?: number;
    isUserOverride?: number;
    safeThumbnailPath?: string;
    thumbnailImageId?: string;
    thumbnailIsSensitive?: number;
    thumbnailSensitivityOverride?: number | null;
    thumbnailSource?: ResourceThumbnailSource;
    isLocalDisk?: boolean;
    assetMatchKey?: string;
    filterAliases?: string[];
}

export interface Facets {
    checkpoints: FacetItem[];
    loras: FacetItem[];
    embeddings: FacetItem[];
    hypernetworks: FacetItem[];
    controlNets: FacetItem[];
    ipAdapters: FacetItem[];
    tools: string[];
}

export interface ValidFacetNames {
    checkpoints: string[];
    loras: string[];
    embeddings: string[];
    hypernetworks: string[];
    tools: string[];
    controlNets: string[];
    ipAdapters: string[];
}

interface FacetCacheRow {
    facet_type: string;
    resource_name: string | null;
    resource_hash: string | null;
    count: number | null;
    thumbnail_path: string | null;
    preview_url: string | null;
    last_used_at: number | null;
    created_at: number | null;
    is_manual: number | null;
    has_sidecar: number | null;
    is_user_override: number | null;
    safe_thumbnail_path: string | null;
    thumbnail_image_id: string | null;
    thumbnail_is_sensitive: number | null;
    thumbnail_sensitivity_override: number | null;
}

interface DiskModelRow {
    resource_type: string | null;
    name: string | null;
    hash: string | null;
    local_modified_at: number | null;
    scanned_at: number | null;
}

interface FacetMergeGroup {
    item: FacetItem;
    usedAliases: Set<string>;
    displayCount: number;
}

interface CountRow {
    count: number;
}

interface AverageStepsRow {
    avg_steps: number | null;
}

interface MediaStatsRow {
    total_items: number;
    total_images: number;
    total_videos: number;
    total_bytes: number;
}

interface ModelStatsRow {
    name: string | null;
    count: number;
}

interface PromptBatchRow {
    rowid: number;
    positive_prompt: string | null;
}

export interface GetFacetsOptions {
    assetScope?: AssetScope;
    collectionId?: string;
    loraName?: string;
    scopedCountOverrides?: Partial<Record<FacetType, ScopedFacetCountInput>>;
    /** Runs the scoped counts one after another, so they do not all read the library at once. */
    countOneTypeAtATime?: boolean;
}

export interface ScopedFacetCountInput {
    whereClause: string;
    params: unknown[];
    collectionId?: string;
    loraName?: string;
}

interface ScopedImageQueryParts {
    cteSql: string;
    queryParams: unknown[];
    reason: string;
}

interface ScopedImageSourceParts {
    fromClause: string;
    scopedWhere: string;
    queryParams: unknown[];
    reason: string;
}

interface ScopedImageQueryOptions {
    defaultFromClause?: string;
    trailingPredicate?: string;
    trailingParams?: unknown[];
}

const maxOptionalNumber = (a: number | undefined, b: number | undefined): number | undefined => {
    if (a == null) return b;
    if (b == null) return a;
    return Math.max(a, b);
};

const UNIX_SECONDS_CUTOFF = 10_000_000_000;

const normalizeUnixMillis = (value: number | null | undefined): number | undefined => {
    if (value == null || value <= 0) return undefined;
    return value < UNIX_SECONDS_CUTOFF ? value * 1000 : value;
};

const minOptionalNumber = (a: number | undefined, b: number | undefined): number | undefined => {
    if (a == null) return b;
    if (b == null) return a;
    return Math.min(a, b);
};

const getThumbnailSource = (row: FacetCacheRow): ResourceThumbnailSource | undefined => {
    if (row.thumbnail_path) {
        if (row.is_user_override === 1) return 'manual';
        if (row.has_sidecar === 1 && row.is_manual === 1) return 'sidecar';
        if (row.thumbnail_image_id) return 'library';
        if (row.preview_url && row.thumbnail_path === row.preview_url) return 'remote';
        return 'library';
    }
    return row.preview_url ? 'remote' : undefined;
};

const copyFallbackFacetFields = (target: FacetItem, source: FacetItem): FacetItem => {
    const thumbnailOwner = target.thumbnailPath || target.previewUrl ? target : source;
    return {
        ...target,
        thumbnailPath: target.thumbnailPath || source.thumbnailPath,
        previewUrl: target.previewUrl || source.previewUrl,
        safeThumbnailPath: thumbnailOwner.safeThumbnailPath,
        thumbnailImageId: thumbnailOwner.thumbnailImageId,
        thumbnailIsSensitive: thumbnailOwner.thumbnailIsSensitive,
        thumbnailSource: thumbnailOwner.thumbnailSource,
        thumbnailSensitivityOverride: target.thumbnailSensitivityOverride ?? source.thumbnailSensitivityOverride,
        isManual: Math.max(target.isManual ?? 0, source.isManual ?? 0),
        hasSidecar: Math.max(target.hasSidecar ?? 0, source.hasSidecar ?? 0),
        isUserOverride: Math.max(target.isUserOverride ?? 0, source.isUserOverride ?? 0),
    };
};

const mergeFacetItem = (group: FacetMergeGroup, candidate: FacetItem): void => {
    group.usedAliases.add(candidate.name);

    const totalCount = group.item.count + candidate.count;
    const isLocalDisk = Boolean(group.item.isLocalDisk || candidate.isLocalDisk);
    const lastUsedAt = maxOptionalNumber(group.item.lastUsedAt, candidate.lastUsedAt);
    const createdAt = minOptionalNumber(group.item.createdAt, candidate.createdAt);
    const localModifiedAt = maxOptionalNumber(group.item.localModifiedAt, candidate.localModifiedAt);

    if (candidate.count > 0 && (group.displayCount === 0 || candidate.count > group.displayCount)) {
        group.item = copyFallbackFacetFields(
            {
                ...candidate,
                count: totalCount,
                isLocalDisk,
                lastUsedAt,
                createdAt,
                localModifiedAt,
                assetMatchKey: group.item.assetMatchKey,
            },
            group.item
        );
        group.displayCount = candidate.count;
        return;
    }

    group.item = copyFallbackFacetFields(
        {
            ...group.item,
            count: totalCount,
            isLocalDisk,
            lastUsedAt,
            createdAt,
            localModifiedAt,
        },
        candidate
    );
};

const sortFacetItems = (items: FacetItem[]): FacetItem[] => items.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

const normalizeFacetCountKey = (value: string | null | undefined): string => getAssetMatchKey(value) || (value || 'Unknown').toLowerCase();

const getScopedCountForGroup = (group: FacetMergeGroup, scopedCountMap: Map<string, number>): number => {
    const keys = new Set<string>();
    keys.add(group.item.assetMatchKey as string);
    keys.add(normalizeFacetCountKey(group.item.name));
    for (const alias of group.usedAliases) {
        keys.add(normalizeFacetCountKey(alias));
    }

    let count = 0;
    for (const key of keys) {
        count += scopedCountMap.get(key) ?? 0;
    }
    return count;
};

const cacheTypeToDiskResourceType = (cacheType: string): string | null => {
    if (cacheType === 'tools') return null;
    return cacheType === 'checkpoints' ? 'checkpoint' : cacheType;
};

const diskResourceTypeToCacheType = (resourceType: string | null): string | null => {
    if (!resourceType) return null;
    if (resourceType === 'checkpoint') return 'checkpoints';
    if (resourceType === 'loras') return 'loras';
    if (resourceType === 'embeddings') return 'embeddings';
    if (resourceType === 'hypernetworks') return 'hypernetworks';
    if (resourceType === 'control_nets') return 'control_nets';
    if (resourceType === 'ip_adapters') return 'ip_adapters';
    return null;
};

const addSetValue = (map: Map<string, Set<string>>, key: string, value: string | null | undefined): void => {
    if (!value) return;
    const normalized = value.toLowerCase();
    const values = map.get(key) ?? new Set<string>();
    values.add(normalized);
    map.set(key, values);
};

const addRawSetValue = (map: Map<string, Set<string>>, key: string, value: string | null | undefined): void => {
    if (!value) return;
    const values = map.get(key) ?? new Set<string>();
    values.add(value);
    map.set(key, values);
};

const addTimestampValue = (
    map: Map<string, Map<string, number>>,
    key: string,
    value: string | null | undefined,
    timestamp: number | null | undefined,
    normalize: boolean = false
): void => {
    if (!value || timestamp == null || timestamp <= 0) return;
    const lookupValue = normalize ? value.toLowerCase() : value;
    const values = map.get(key) ?? new Map<string, number>();
    values.set(lookupValue, Math.max(values.get(lookupValue) ?? 0, timestamp));
    map.set(key, values);
};

const buildDiskModelLookups = (rows: DiskModelRow[]) => {
    const namesByCacheType = new Map<string, Set<string>>();
    const hashesByCacheType = new Map<string, Set<string>>();
    const matchKeysByCacheType = new Map<string, Set<string>>();
    const modifiedByNameByCacheType = new Map<string, Map<string, number>>();
    const modifiedByHashByCacheType = new Map<string, Map<string, number>>();
    const modifiedByMatchKeyByCacheType = new Map<string, Map<string, number>>();

    for (const row of rows) {
        const cacheType = diskResourceTypeToCacheType(row.resource_type);
        if (!cacheType) continue;
        const localModifiedAt = normalizeUnixMillis(row.local_modified_at ?? row.scanned_at);

        addSetValue(namesByCacheType, cacheType, row.name);
        addRawSetValue(hashesByCacheType, cacheType, row.hash);
        addTimestampValue(modifiedByNameByCacheType, cacheType, row.name, localModifiedAt, true);
        addTimestampValue(modifiedByHashByCacheType, cacheType, row.hash, localModifiedAt);

        const name = row.name || '';
        const matchKey = getAssetMatchKey(name) || name.toLowerCase();
        addRawSetValue(matchKeysByCacheType, cacheType, matchKey);
        addTimestampValue(modifiedByMatchKeyByCacheType, cacheType, matchKey, localModifiedAt);
    }

    return {
        namesByCacheType,
        hashesByCacheType,
        matchKeysByCacheType,
        modifiedByNameByCacheType,
        modifiedByHashByCacheType,
        modifiedByMatchKeyByCacheType,
    };
};

const isDiskBackedFacetRow = (
    row: FacetCacheRow,
    assetMatchKey: string,
    diskLookups: ReturnType<typeof buildDiskModelLookups>
): boolean => {
    const cacheType = row.facet_type;
    const name = row.resource_name || '';

    return (
        Boolean(row.resource_hash && diskLookups.hashesByCacheType.get(cacheType)?.has(row.resource_hash)) ||
        Boolean(name && diskLookups.namesByCacheType.get(cacheType)?.has(name.toLowerCase())) ||
        Boolean(assetMatchKey && diskLookups.matchKeysByCacheType.get(cacheType)?.has(assetMatchKey))
    );
};

const getDiskModifiedAtForFacetRow = (
    row: FacetCacheRow,
    assetMatchKey: string,
    diskLookups: ReturnType<typeof buildDiskModelLookups>
): number | undefined => {
    const cacheType = row.facet_type;
    const name = row.resource_name || '';
    return maxOptionalNumber(
        maxOptionalNumber(
            row.resource_hash ? diskLookups.modifiedByHashByCacheType.get(cacheType)?.get(row.resource_hash) : undefined,
            name ? diskLookups.modifiedByNameByCacheType.get(cacheType)?.get(name.toLowerCase()) : undefined
        ),
        diskLookups.modifiedByMatchKeyByCacheType.get(cacheType)?.get(assetMatchKey)
    );
};

const BASE_VISIBLE_WHERE =
    'WHERE invoke_scope_hidden = 0 AND is_deleted = 0 AND IFNULL(is_intermediate_gen, 0) = 0 AND IFNULL(is_grid_gen, 0) = 0';
const DEFAULT_VISIBLE_WHERE = `${BASE_VISIBLE_WHERE} AND IFNULL(is_invoke_asset_gen, 0) = 0`;

// The WHERE terms the m86 count index holds (m86_scope_count_indexes.rs reads this list).
// A count whose WHERE clause uses only these reads `scoped_count_images`, which names that
// index, so it never reads the metadata-heavy image rows. Any other term keeps `scoped_images`
// and the planner's own choice of index.
const COUNT_INDEX_TERMS = new Set([
    'invoke_scope_hidden = 0',
    'is_deleted = 0',
    'IFNULL(is_intermediate_gen, 0) = 0',
    'IFNULL(is_grid_gen, 0) = 0',
    'IFNULL(is_invoke_asset_gen, 0) = 0',
    'privacy_hidden = 0',
    '(media_type = ? OR media_type IS NULL)',
    'media_type = ?',
    'source_kind = ?',
]);

const countSourceFor = (finalWhere: string): string =>
    finalWhere.startsWith('WHERE ') &&
    finalWhere
        .slice('WHERE '.length)
        .split(' AND ')
        .every((term) => COUNT_INDEX_TERMS.has(term))
        ? 'scoped_count_images'
        : 'scoped_images';

// The name and size sort indexes (m50) start with these terms, so SQLite walks them only when the query has all
// three. The date index holds none of them, and a term it lacks would make SQLite read every image row.
const SORT_INDEX_TERMS = ['is_deleted = 0', 'IFNULL(is_intermediate_gen, 0) = 0', 'IFNULL(is_grid_gen, 0) = 0'];

const sortIndexWhere = (sortField: string, finalWhere: string): string =>
    sortField !== 'display_timestamp' && SORT_INDEX_TERMS.every((term) => finalWhere.includes(term))
        ? ` WHERE ${SORT_INDEX_TERMS.join(' AND ')}`
        : '';

const KEYWORD_BATCH_SIZE = 500;

const isDefaultGlobalScope = (whereClause: string, params: unknown[], collectionId?: string, loraName?: string): boolean => {
    const finalWhere = whereClause ? whereClause : DEFAULT_VISIBLE_WHERE;
    return !collectionId && !loraName && finalWhere === DEFAULT_VISIBLE_WHERE && params.length === 0;
};

const appendTrailingPredicate = (whereClause: string, predicate?: string): string =>
    predicate ? `${whereClause} AND ${predicate}` : whereClause;

const loraReferencePredicate = resourceReferenceEqualsSql('il.lora_name');
// A collection outside the current owner scope gives no rows: a selection an owner switch left behind
// must not filter the new owner's images by another owner's board (#572).
const collectionMembershipPredicate = 'ci.collection_id = ? AND ci.collection_id IN (SELECT id FROM scoped_collections)';

export const countImages = async (whereClause: string, params: unknown[], collectionId?: string, loraName?: string): Promise<number> => {
    const finalWhere = whereClause ? whereClause : DEFAULT_VISIBLE_WHERE;
    const reason = describeDbQueryReason(finalWhere, collectionId, loraName);

    // For combined Collection + LoRA counts
    if (collectionId && loraName) {
        const query = `
            SELECT count(*) as count 
            FROM collection_images ci
            JOIN image_loras il ON il.image_id = ci.image_id
            JOIN scoped_images AS images ON images.id = ci.image_id
            ${finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND ${loraReferencePredicate} AND`)}
        `;
        const result = await timeDbCall('countImages', reason, () =>
            selectReadonly<CountRow[]>(query, [collectionId, loraName, ...params])
        );
        return result[0]?.count || 0;
    }

    // For collection-filtered counts, use CROSS JOIN with collection_images to force scan order
    if (collectionId) {
        const query = `
            SELECT count(*) as count 
            FROM collection_images ci
            CROSS JOIN scoped_images AS images ON images.id = ci.image_id
            ${finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND`)}
        `;
        const result = await timeDbCall('countImages', reason, () => selectReadonly<CountRow[]>(query, [collectionId, ...params]));
        return result[0]?.count || 0;
    }

    // For single-lora-filtered counts, use CROSS JOIN to force scan order
    if (loraName) {
        const query = `
            SELECT count(*) as count 
            FROM image_loras il
            CROSS JOIN scoped_images AS images ON images.id = il.image_id
            ${finalWhere.replace('WHERE', `WHERE ${loraReferencePredicate} AND`)}
        `;
        const result = await timeDbCall('countImages', reason, () => selectReadonly<CountRow[]>(query, [loraName, ...params]));
        return result[0]?.count || 0;
    }

    // Simple count using denormalized columns - no JOIN needed
    const fromClause = `FROM ${countSourceFor(finalWhere)} AS images`;
    const query = `SELECT count(*) as count ${fromClause} ${finalWhere}`;

    const result = await timeDbCall('countImages', reason, () => selectReadonly<CountRow[]>(query, params));
    return result[0]?.count || 0;
};

interface LibraryScopeCountRow {
    source_kind: string;
    media_type: string | null;
    count: number;
}

const mapLibraryScopeCounts = (rows: LibraryScopeCountRow[]): LibraryScopeCounts => {
    const counts = createEmptyLibraryScopeCounts();
    rows.forEach((row) => {
        addLibraryScopeCount(counts, row.media_type, row.source_kind, row.count);
    });
    return counts;
};

export const countLibraryScopes = async (
    whereClause: string,
    params: unknown[],
    collectionId?: string,
    loraName?: string
): Promise<LibraryScopeCounts> => {
    const finalWhere = whereClause ? whereClause : DEFAULT_VISIBLE_WHERE;
    const select = 'SELECT images.source_kind, images.media_type, count(*) as count';
    const group = 'GROUP BY images.source_kind, images.media_type';
    let query = `${select} FROM ${countSourceFor(finalWhere)} AS images ${finalWhere} ${group}`;
    let queryParams = params;

    if (collectionId && loraName) {
        query = `${select}
            FROM collection_images ci
            JOIN image_loras il ON il.image_id = ci.image_id
            JOIN scoped_images AS images ON images.id = ci.image_id
            ${finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND ${loraReferencePredicate} AND`)}
            ${group}`;
        queryParams = [collectionId, loraName, ...params];
    } else if (collectionId) {
        query = `${select}
            FROM collection_images ci
            CROSS JOIN scoped_images AS images ON images.id = ci.image_id
            ${finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND`)}
            ${group}`;
        queryParams = [collectionId, ...params];
    } else if (loraName) {
        query = `${select}
            FROM image_loras il
            CROSS JOIN scoped_images AS images ON images.id = il.image_id
            ${finalWhere.replace('WHERE', `WHERE ${loraReferencePredicate} AND`)}
            ${group}`;
        queryParams = [loraName, ...params];
    }

    const rows = await timeDbCall('countLibraryScopes', 'media-scope', () => selectReadonly<LibraryScopeCountRow[]>(query, queryParams));
    return mapLibraryScopeCounts(rows);
};

/**
 * Fast global count - uses simpler query without JOINs for speed.
 * Result can be cached at the query layer.
 */
export const countGlobalImages = async (): Promise<number> => {
    const result = await timeDbCall('countGlobalImages', 'default', () =>
        selectReadonly<CountRow[]>(`SELECT count(*) as count FROM scoped_images WHERE invoke_scope_hidden = 0 AND is_deleted = 0`)
    );
    return result[0]?.count || 0;
};

export const searchImageIds = async (whereClause: string, params: unknown[]): Promise<string[]> => {
    const db = await getDb();
    const finalWhere = whereClause ? whereClause : DEFAULT_VISIBLE_WHERE;

    // Simple query using denormalized columns - no JOIN needed
    const query = `SELECT id FROM scoped_images AS images ${finalWhere}`;

    const rows = await db.select<{ id: string }[]>(query, params);
    return rows.map((r) => r.id);
};

export const searchImages = async (
    whereClause: string,
    params: unknown[],
    limit: number,
    // offset removed
    sortField: string = 'timestamp',
    sortOrder: 'ASC' | 'DESC' = 'DESC',
    prioritizePinned: boolean = false,
    collectionId?: string,
    loraName?: string,
    cursor?: { val: number | string; id: string; isPinned?: number }
): Promise<AIImage[]> => {
    const db = await getDb();
    const finalWhere = whereClause ? whereClause : DEFAULT_VISIBLE_WHERE;
    const reason = describeDbQueryReason(finalWhere, collectionId, loraName);

    // A prompt search walks the index of the sort order with only the prompts beside it, and reads the wide image
    // row only for a match: a common word fills the page within a few rows, a rare one passes over most images.
    // Another filter may leave too few images to fill the page, and that walk would then pass over the whole library:
    // SQLite picks the start, and the prompts of what it finds are looked up. Pins first has no sort index, so it
    // starts from the matches.
    const alongSort = !prioritizePinned && !collectionId && !loraName && searchesOnlyPrompts(finalWhere);
    const sortColumn = alongSort ? 'sort_value' : `images.${sortField}`;
    const idColumn = alongSort ? 'sorted_id' : 'images.id';

    const orderBy = prioritizePinned
        ? `ORDER BY images.is_pinned DESC, images.${sortField} ${sortOrder}, images.id ${sortOrder === 'DESC' ? 'DESC' : 'ASC'}` // Strict tie-breaker
        : `ORDER BY ${sortColumn} ${sortOrder}, ${idColumn} ${sortOrder === 'DESC' ? 'DESC' : 'ASC'}`;

    const buildCursorWhere = (): { sql: string; params: unknown[] } => {
        if (!cursor) return { sql: '', params: [] };

        const op = sortOrder === 'DESC' ? '<' : '>';

        if (prioritizePinned) {
            // Complex case: Pinned (1) -> Unpinned (0).
            // Sort: is_pinned DESC, sortField [dir], id [dir]

            // If we are currently paging through pinned items (isPinned=1)
            // AND the next item could be pinned OR unpinned.

            // Tuple comparison only works if all directions match.
            // Here is_pinned is DESC. If sortOrder is ASC, we can't use simple tuple.
            // We'll use a verbose logical expansion for safety.

            // Cursor Logic:
            // (is_pinned < cursor.pin) -- IMPOSSIBLE since max is 1, but conceptually valid for DESC
            // OR (is_pinned = cursor.pin AND sortField [op] cursor.val)
            // OR (is_pinned = cursor.pin AND sortField = cursor.val AND id [op] cursor.id)

            // Pinned (1) comes before Unpinned (0) so DESC means 1 > 0. Next page is <= current.
            // Actually, for DESC sort: "Row A comes after Cursor B" means Row A < Cursor B.
            // So is_pinned can confirm to < cursor.isPinned

            const pinnedVal = cursor.isPinned ?? 0;

            return {
                sql: `AND (
                    images.is_pinned < ?
                    OR (images.is_pinned = ? AND images.${sortField} ${op} ?)
                    OR (images.is_pinned = ? AND images.${sortField} = ? AND images.id ${op} ?)
                )`,
                params: [pinnedVal, pinnedVal, cursor.val, pinnedVal, cursor.val, cursor.id],
            };
        }

        // Simple case: (sortField, id) < (val, id)
        return {
            sql: `AND (${sortColumn}, ${idColumn}) ${op} (?, ?)`,
            params: [cursor.val, cursor.id],
        };
    };

    const cursorWhere = buildCursorWhere();

    // For combined Collection + LoRA searches
    if (collectionId && loraName) {
        const query = `
            SELECT ${getImageFieldsLight()}
            FROM collection_images ci
            JOIN image_loras il ON il.image_id = ci.image_id
            JOIN scoped_images AS images ON images.id = ci.image_id
            ${finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND ${loraReferencePredicate} AND`)}
            ${cursorWhere.sql}
            ${orderBy}
            LIMIT ${limit}
        `;
        const rows = await timeDbCall('searchImages', reason, () =>
            db.select<ImageRow[]>(query, [collectionId, loraName, ...params, ...cursorWhere.params])
        );
        return rows.map(mapRowToImage);
    }

    // For collection-filtered searches
    if (collectionId) {
        const query = `
            SELECT ${getImageFieldsLight()}
            FROM collection_images ci
            CROSS JOIN scoped_images AS images ON images.id = ci.image_id
            ${finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND`)}
            ${cursorWhere.sql}
            ${orderBy}
            LIMIT ${limit}
        `;
        const rows = await timeDbCall('searchImages', reason, () =>
            db.select<ImageRow[]>(query, [collectionId, ...params, ...cursorWhere.params])
        );
        return rows.map(mapRowToImage);
    }

    // For single-lora-filtered searches, use CROSS JOIN with image_loras
    // Same logic: force scanning the junction table first.
    if (loraName) {
        const query = `
            SELECT ${getImageFieldsLight()}
            FROM image_loras il
            CROSS JOIN scoped_images AS images ON images.id = il.image_id
            ${finalWhere.replace('WHERE', `WHERE ${loraReferencePredicate} AND`)}
            ${cursorWhere.sql}
            ${orderBy}
            LIMIT ${limit}
        `;
        const rows = await timeDbCall('searchImages', reason, () =>
            db.select<ImageRow[]>(query, [loraName, ...params, ...cursorWhere.params])
        );
        return rows.map(mapRowToImage);
    }

    // Use denormalized resolved_model_name column
    // The replace of images. prefix in orderBy is tricky if we added images.id.
    // If not joining, we don't need prefixes, but consistent use is better.
    // If table alias is implied, we might need to strip prefixes if query fails.
    // But 'images' table name is valid in simple select.

    // Keep table-style prefixes because the scoped view is consistently aliased as images.

    const fromClause = alongSort
        ? `FROM (SELECT id AS sorted_id, ${sortField} AS sort_value FROM images${sortIndexWhere(sortField, finalWhere)}) AS sorted
        CROSS JOIN image_prompts ON image_prompts.image_id = sorted_id
        CROSS JOIN scoped_images AS images ON images.id = sorted_id`
        : 'FROM scoped_images AS images';
    const unpinnedWhere = alongSort ? joinPrompts(finalWhere) : lookUpPrompts(finalWhere);
    const query = `
        SELECT ${getImageFieldsLight()}
        ${fromClause}
        ${prioritizePinned ? finalWhere : unpinnedWhere}
        ${cursorWhere.sql}
        ${orderBy} 
        LIMIT ${limit}
    `;

    const rows = await timeDbCall('searchImages', reason, () => db.select<ImageRow[]>(query, [...params, ...cursorWhere.params]));

    return rows.map(mapRowToImage);
};

let globalStatsSummaryCache: LibraryStatsSummary | null = null;

export const clearLibraryStatsCache = () => {
    globalStatsSummaryCache = null;
};

const buildScopedImageSourceParts = (
    whereClause: string,
    params: unknown[],
    collectionId: string | undefined,
    loraName: string | undefined,
    options: ScopedImageQueryOptions
): ScopedImageSourceParts => {
    const finalWhere = whereClause ? whereClause : DEFAULT_VISIBLE_WHERE;
    const reason = describeDbQueryReason(finalWhere, collectionId, loraName);
    const { defaultFromClause = 'FROM scoped_images AS images', trailingPredicate, trailingParams = [] } = options;

    if (collectionId && loraName) {
        return {
            fromClause: `
                FROM collection_images ci
                JOIN image_loras il ON il.image_id = ci.image_id
                JOIN scoped_images AS images ON images.id = ci.image_id
            `,
            scopedWhere: appendTrailingPredicate(
                finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND ${loraReferencePredicate} AND`),
                trailingPredicate
            ),
            queryParams: [collectionId, loraName, ...params, ...trailingParams],
            reason,
        };
    }

    if (collectionId) {
        return {
            fromClause: `
                FROM collection_images ci
                CROSS JOIN scoped_images AS images ON images.id = ci.image_id
            `,
            scopedWhere: appendTrailingPredicate(
                finalWhere.replace('WHERE', `WHERE ${collectionMembershipPredicate} AND`),
                trailingPredicate
            ),
            queryParams: [collectionId, ...params, ...trailingParams],
            reason,
        };
    }

    if (loraName) {
        return {
            fromClause: `
                FROM image_loras il
                CROSS JOIN scoped_images AS images ON images.id = il.image_id
            `,
            scopedWhere: appendTrailingPredicate(finalWhere.replace('WHERE', `WHERE ${loraReferencePredicate} AND`), trailingPredicate),
            queryParams: [loraName, ...params, ...trailingParams],
            reason,
        };
    }

    return {
        fromClause: defaultFromClause,
        scopedWhere: appendTrailingPredicate(finalWhere, trailingPredicate),
        queryParams: [...params, ...trailingParams],
        reason,
    };
};

const buildScopedImageQueryParts = (
    whereClause: string,
    params: unknown[],
    collectionId: string | undefined,
    loraName: string | undefined,
    selectedColumns: string[],
    options: ScopedImageQueryOptions
): ScopedImageQueryParts => {
    const sourceParts = buildScopedImageSourceParts(whereClause, params, collectionId, loraName, options);

    return {
        cteSql: `
            WITH filtered_images AS (
                SELECT ${selectedColumns.join(', ')}
                ${sourceParts.fromClause}
                ${sourceParts.scopedWhere}
            )
        `,
        queryParams: sourceParts.queryParams,
        reason: sourceParts.reason,
    };
};

const buildScopedFacetCountSql = (cacheType: string, cteSql: string): string | null => {
    switch (cacheType) {
        case 'checkpoints':
            return `
                ${cteSql}
                SELECT COALESCE(resolved_model_name, model_name, 'Unknown') AS name, count(*) AS count
                FROM filtered_images
                GROUP BY name
            `;
        case 'loras': {
            const nameExpr = resourceReferenceSql('il.lora_name');
            return `
                ${cteSql}
                SELECT COALESCE(${nameExpr}, 'Unknown') AS name, count(DISTINCT si.id) AS count
                FROM filtered_images si
                JOIN image_loras il ON il.image_id = si.id
                GROUP BY ${nameExpr}
            `;
        }
        case 'embeddings': {
            const nameExpr = resourceReferenceSql('ie.embedding_name');
            return `
                ${cteSql}
                SELECT COALESCE(${nameExpr}, 'Unknown') AS name, count(DISTINCT si.id) AS count
                FROM filtered_images si
                JOIN image_embeddings ie ON ie.image_id = si.id
                GROUP BY ${nameExpr}
            `;
        }
        case 'hypernetworks': {
            const nameExpr = resourceReferenceSql('ih.hypernetwork_name');
            return `
                ${cteSql}
                SELECT COALESCE(${nameExpr}, 'Unknown') AS name, count(DISTINCT si.id) AS count
                FROM filtered_images si
                JOIN image_hypernetworks ih ON ih.image_id = si.id
                GROUP BY ${nameExpr}
            `;
        }
        case 'control_nets': {
            const nameExpr = resourceReferenceSql('ic.controlnet_name');
            return `
                ${cteSql}
                SELECT COALESCE(${nameExpr}, 'Unknown') AS name, count(DISTINCT si.id) AS count
                FROM filtered_images si
                JOIN image_controlnets ic ON ic.image_id = si.id
                GROUP BY ${nameExpr}
            `;
        }
        case 'ip_adapters': {
            const nameExpr = resourceReferenceSql('ii.ipadapter_name');
            return `
                ${cteSql}
                SELECT COALESCE(${nameExpr}, 'Unknown') AS name, count(DISTINCT si.id) AS count
                FROM filtered_images si
                JOIN image_ipadapters ii ON ii.image_id = si.id
                GROUP BY ${nameExpr}
            `;
        }
        case 'tools':
            return `
                ${cteSql}
                SELECT COALESCE(tool, 'Unknown') AS name, count(*) AS count
                FROM filtered_images
                GROUP BY name
            `;
        default:
            return null;
    }
};

const getScopedFacetCountMaps = async (
    whereClause: string,
    params: unknown[],
    cacheTypes: string[],
    collectionId?: string,
    loraName?: string
): Promise<Map<string, Map<string, number>>> => {
    const scopedParts = buildScopedImageQueryParts(
        whereClause,
        params,
        collectionId,
        loraName,
        ['images.id AS id', 'images.resolved_model_name AS resolved_model_name', 'images.model_name AS model_name', 'images.tool AS tool'],
        { defaultFromClause: `FROM ${countSourceFor(whereClause || DEFAULT_VISIBLE_WHERE)} AS images` }
    );

    const queries = cacheTypes.map(async (cacheType) => {
        const sql = buildScopedFacetCountSql(cacheType, scopedParts.cteSql);
        if (!sql) return [cacheType, new Map<string, number>()] as const;

        const rows = await timeDbCall(`facets.scoped.${cacheType}`, scopedParts.reason, () =>
            selectReadonly<ModelStatsRow[]>(sql, scopedParts.queryParams)
        );

        return [
            cacheType,
            rows.reduce((counts, row) => {
                const key = normalizeFacetCountKey(row.name);
                counts.set(key, (counts.get(key) ?? 0) + row.count);
                return counts;
            }, new Map<string, number>()),
        ] as const;
    });

    return new Map(await Promise.all(queries));
};

const buildLibraryStatsSummary = (
    mediaStats: MediaStatsRow | undefined,
    averageSteps: number | null | undefined,
    modelRows: ModelStatsRow[]
): LibraryStatsSummary => {
    const totalItems = mediaStats?.total_items ?? 0;
    const totalBytes = mediaStats?.total_bytes ?? 0;
    return {
        totalItems,
        totalImages: mediaStats?.total_images ?? 0,
        totalVideos: mediaStats?.total_videos ?? 0,
        totalBytes,
        totalGenerations: totalItems,
        avgSteps: Math.round(averageSteps ?? 0),
        estSizeMB: (totalBytes / (1024 * 1024)).toFixed(1),
        modelStats: modelRows.map((r) => ({
            name: r.name || 'Unknown',
            fullName: r.name || 'Unknown',
            count: r.count,
        })),
    };
};

export const getLibraryStatsSummary = async (
    whereClause: string = '',
    params: unknown[] = [],
    collectionId?: string,
    loraName?: string
): Promise<LibraryStatsSummary> => {
    if (!whereClause && !collectionId && !loraName && globalStatsSummaryCache) {
        return globalStatsSummaryCache;
    }

    const scopedParts = buildScopedImageQueryParts(
        whereClause,
        params,
        collectionId,
        loraName,
        ['images.rowid AS rowid', 'images.media_type AS media_type', 'images.file_size AS file_size', 'images.steps AS steps'],
        {}
    );
    const modelScopedParts = buildScopedImageQueryParts(
        whereClause,
        params,
        collectionId,
        loraName,
        [
            'images.id AS id',
            'images.rowid AS rowid',
            'images.resolved_model_name AS resolved_model_name',
            'images.model_name AS model_name',
        ],
        {}
    );

    try {
        const mediaStatsQuery = `
            ${scopedParts.cteSql}
            SELECT
                COUNT(*) AS total_items,
                COALESCE(SUM(CASE WHEN media_type = 'image' THEN 1 ELSE 0 END), 0) AS total_images,
                COALESCE(SUM(CASE WHEN media_type = 'video' THEN 1 ELSE 0 END), 0) AS total_videos,
                COALESCE(SUM(file_size), 0) AS total_bytes
            FROM (
                SELECT DISTINCT rowid, media_type, file_size
                FROM filtered_images
            )
        `;
        const averageStepsQuery = `
            ${scopedParts.cteSql}
            SELECT AVG(steps) AS avg_steps
            FROM filtered_images
            WHERE steps > 0
        `;
        const modelQuery = `
            ${modelScopedParts.cteSql}
            SELECT
                COALESCE(resolved_model_name, model_name, 'Unknown') as name,
                count(*) as count
            FROM filtered_images
            GROUP BY name
            ORDER BY count DESC
        `;

        const [mediaStatsRows, averageRows, modelRows] = await Promise.all([
            timeDbCall('libraryStats.mediaStats', scopedParts.reason, () =>
                selectReadonly<MediaStatsRow[]>(mediaStatsQuery, scopedParts.queryParams)
            ),
            timeDbCall('libraryStats.avgSteps', scopedParts.reason, () =>
                selectReadonly<AverageStepsRow[]>(averageStepsQuery, scopedParts.queryParams)
            ),
            timeDbCall('libraryStats.modelStats', modelScopedParts.reason, () =>
                selectReadonly<ModelStatsRow[]>(modelQuery, modelScopedParts.queryParams)
            ),
        ]);
        const summary = buildLibraryStatsSummary(mediaStatsRows[0], averageRows[0]?.avg_steps, modelRows);

        if (!whereClause && !collectionId && !loraName) {
            globalStatsSummaryCache = summary;
        }

        return summary;
    } catch (e) {
        console.error('[DB] Failed to get library stats summary', e);
        return {
            totalItems: 0,
            totalImages: 0,
            totalVideos: 0,
            totalBytes: 0,
            totalGenerations: 0,
            avgSteps: 0,
            estSizeMB: '0',
            modelStats: [],
        };
    }
};

export const getLibraryStats = async (
    whereClause: string = '',
    params: unknown[] = [],
    collectionId?: string,
    loraName?: string
): Promise<LibraryStats> => {
    try {
        const [summary, keywordStats] = await Promise.all([
            getLibraryStatsSummary(whereClause, params, collectionId, loraName),
            getKeywordStats(whereClause, params, collectionId, loraName),
        ]);

        return {
            ...summary,
            keywordStats,
        };
    } catch (e) {
        console.error('[DB] Failed to get library stats', e);
        return {
            totalItems: 0,
            totalImages: 0,
            totalVideos: 0,
            totalBytes: 0,
            totalGenerations: 0,
            avgSteps: 0,
            estSizeMB: '0',
            modelStats: [],
            keywordStats: [],
        };
    }
};

export const getKeywordStats = async (
    whereClause: string = '',
    params: unknown[] = [],
    collectionId?: string,
    loraName?: string,
    signal?: AbortSignal
): Promise<{ text: string; value: number }[]> => {
    signal?.throwIfAborted();

    try {
        const stopWords = new Set(WORD_CLOUD_CONFIG.STOP_WORDS);
        const counts: Record<string, number> = {};
        let lastRowId = 0;

        for (;;) {
            signal?.throwIfAborted();
            const scopedParts = buildScopedImageQueryParts(
                whereClause,
                params,
                collectionId,
                loraName,
                ['images.id AS id', 'images.rowid AS rowid'],
                {
                    trailingPredicate: 'images.rowid > ?',
                    trailingParams: [lastRowId],
                }
            );
            const promptQuery = `
                ${scopedParts.cteSql}
                SELECT si.rowid, images_fts.positive_prompt
                FROM filtered_images si
                JOIN images_fts ON images_fts.rowid = si.rowid
                ORDER BY si.rowid ASC
                LIMIT ${KEYWORD_BATCH_SIZE}
            `;

            const rows = await timeDbCall('keywordStats.promptBatch', scopedParts.reason, () =>
                selectReadonly<PromptBatchRow[]>(promptQuery, scopedParts.queryParams)
            );
            signal?.throwIfAborted();

            rows.forEach((r) => {
                const tokens = (r.positive_prompt || '')
                    .toLowerCase()
                    .replace(/[^a-z0-9\s]/g, ' ')
                    .split(/\s+/);

                tokens.forEach((token: string) => {
                    if (token.length > 3 && !stopWords.has(token) && !/^\d+$/.test(token)) {
                        counts[token] = (counts[token] || 0) + 1;
                    }
                });
            });

            const finalRow = rows.at(-1);
            if (!finalRow) break;
            lastRowId = finalRow.rowid;

            if (rows.length < KEYWORD_BATCH_SIZE) break;
        }

        return Object.entries(counts)
            .map(([text, value]) => ({ text, value }))
            .sort((a, b) => b.value - a.value)
            .slice(0, 40);
    } catch (e) {
        if (signal?.aborted) throw e;
        console.error('[DB] Failed to get keyword stats', e);
        return [];
    }
};

/**
 * Fetches facets from the pre-built cache, overlaying filter-scoped usage counts for used/all scopes.
 */
export const getFacets = async (
    whereClause: string = '',
    params: unknown[] = [],
    types: FacetType[] = ['checkpoints', 'loras', 'embeddings', 'hypernetworks', 'tools'],
    options: GetFacetsOptions = {}
): Promise<Facets> => {
    const db = await getDb();
    const assetScope = options.assetScope ?? 'used';

    const result: Facets = { checkpoints: [], loras: [], embeddings: [], hypernetworks: [], controlNets: [], ipAdapters: [], tools: [] };

    try {
        const cacheTypeMap: Record<FacetType, string> = {
            checkpoints: 'checkpoints',
            loras: 'loras',
            embeddings: 'embeddings',
            hypernetworks: 'hypernetworks',
            controlNets: 'control_nets',
            ipAdapters: 'ip_adapters',
            tools: 'tools',
        };
        const cacheTypes = Array.from(new Set(types.map((type) => cacheTypeMap[type])));
        if (cacheTypes.length === 0) return result;

        const placeholders = cacheTypes.map(() => '?').join(',');
        const diskResourceTypes = Array.from(
            new Set(cacheTypes.map(cacheTypeToDiskResourceType).filter((type): type is string => type !== null))
        );
        const diskPlaceholders = diskResourceTypes.map(() => '?').join(',');
        const defaultScopedCountInput: ScopedFacetCountInput = {
            whereClause,
            params,
            collectionId: options.collectionId,
            loraName: options.loraName,
        };
        const scopedCountInputsByCacheType = new Map<string, ScopedFacetCountInput>();
        const shouldUseScopedFacetOverlayByCacheType = new Map<string, boolean>();

        for (const facetType of types) {
            const cacheType = cacheTypeMap[facetType];
            const scopedInput = options.scopedCountOverrides?.[facetType] ?? defaultScopedCountInput;
            scopedCountInputsByCacheType.set(cacheType, scopedInput);
            shouldUseScopedFacetOverlayByCacheType.set(
                cacheType,
                (cacheType === 'tools' || assetScope !== 'local') &&
                    !isDefaultGlobalScope(scopedInput.whereClause, scopedInput.params, scopedInput.collectionId, scopedInput.loraName)
            );
        }

        const scopedCountMaps = new Map<string, Map<string, number>>();
        const countScopedType = async ([cacheType, scopedInput]: [string, ScopedFacetCountInput]) => {
            if (!shouldUseScopedFacetOverlayByCacheType.get(cacheType)) return;

            const countMaps = await getScopedFacetCountMaps(
                scopedInput.whereClause,
                scopedInput.params,
                [cacheType],
                scopedInput.collectionId,
                scopedInput.loraName
            );
            scopedCountMaps.set(cacheType, countMaps.get(cacheType) as Map<string, number>);
        };
        if (options.countOneTypeAtATime) {
            for (const entry of scopedCountInputsByCacheType) await countScopedType(entry);
        } else {
            await Promise.all(Array.from(scopedCountInputsByCacheType, countScopedType));
        }

        const [cacheRows, diskRows] = await Promise.all([
            db.select<FacetCacheRow[]>(
                `
            SELECT
                fc.facet_type, fc.resource_name, fc.resource_hash, fc.count, fc.thumbnail_path, fc.preview_url,
                fc.last_used_at, fc.created_at, fc.is_manual, fc.has_sidecar, fc.is_user_override,
                fc.safe_thumbnail_path, fc.thumbnail_image_id, fc.thumbnail_is_sensitive, fc.thumbnail_sensitivity_override
            FROM facet_cache fc
            WHERE fc.facet_type IN(${placeholders})
            ORDER BY fc.count DESC, fc.resource_name ASC
            `,
                cacheTypes
            ),
            diskResourceTypes.length > 0
                ? db.select<DiskModelRow[]>(
                      `
                    SELECT
                        m.resource_type,
                        m.name,
                        m.hash,
                        COALESCE(sf.modified, m.scanned_at) AS local_modified_at,
                        m.scanned_at
                    FROM models m
                    LEFT JOIN scanned_files sf ON sf.hash = m.hash
                    WHERE m.lookup_source = 'disk_scan'
                      AND m.resource_type IN(${diskPlaceholders})
                `,
                      diskResourceTypes
                  )
                : Promise.resolve([] as DiskModelRow[]),
        ]);
        const diskLookups = buildDiskModelLookups(diskRows);

        const mergedResources: Record<string, Map<string, FacetMergeGroup>> = {
            checkpoints: new Map(),
            loras: new Map(),
            embeddings: new Map(),
            hypernetworks: new Map(),
            control_nets: new Map(),
            ip_adapters: new Map(),
        };

        for (const row of cacheRows) {
            if (row.facet_type === 'tools') {
                const name = row.resource_name || 'Unknown';
                const shouldUseScopedFacetOverlay = shouldUseScopedFacetOverlayByCacheType.get('tools') ?? false;
                const count = shouldUseScopedFacetOverlay
                    ? (scopedCountMaps.get('tools')?.get(normalizeFacetCountKey(name)) ?? 0)
                    : (row.count ?? 0);
                if (count > 0) result.tools.push(name);
                continue;
            }

            const assetMatchKey =
                resolveAssetMatchKey(row.resource_name, diskLookups.matchKeysByCacheType.get(row.facet_type)) ||
                (row.resource_name || 'Unknown').toLowerCase();
            const isLocalDisk = isDiskBackedFacetRow(row, assetMatchKey, diskLookups);
            const localModifiedAt = isLocalDisk ? getDiskModifiedAtForFacetRow(row, assetMatchKey, diskLookups) : undefined;
            const item: FacetItem = {
                name: row.resource_name || 'Unknown',
                hash: row.resource_hash ?? undefined,
                count: row.count ?? 0,
                lastUsedAt: row.last_used_at ?? undefined,
                createdAt: row.created_at ?? localModifiedAt,
                localModifiedAt,
                thumbnailPath: row.thumbnail_path ?? undefined,
                previewUrl: row.preview_url ?? undefined,
                isManual: row.is_manual ?? undefined,
                hasSidecar: row.has_sidecar ?? undefined,
                isUserOverride: row.is_user_override ?? undefined,
                safeThumbnailPath: row.safe_thumbnail_path ?? undefined,
                thumbnailImageId: row.thumbnail_image_id ?? undefined,
                thumbnailIsSensitive: row.thumbnail_is_sensitive ?? undefined,
                thumbnailSensitivityOverride: row.thumbnail_sensitivity_override,
                thumbnailSource: getThumbnailSource(row),
                isLocalDisk,
                assetMatchKey,
            };

            const groupMap = mergedResources[row.facet_type];
            if (!groupMap) continue;

            const existing = groupMap.get(assetMatchKey);
            if (existing) {
                mergeFacetItem(existing, item);
            } else {
                groupMap.set(assetMatchKey, {
                    item,
                    usedAliases: new Set([item.name]),
                    displayCount: item.count,
                });
            }
        }

        const shouldIncludeFacetItem = (item: FacetItem): boolean => {
            if (assetScope === 'used') return item.count > 0;
            if (assetScope === 'local') return Boolean(item.isLocalDisk);
            return item.count > 0 || Boolean(item.isLocalDisk);
        };

        const finalizeGroups = (facetType: keyof typeof mergedResources): FacetItem[] => {
            const scopedCountMap = scopedCountMaps.get(facetType);
            const shouldUseScopedFacetOverlay = shouldUseScopedFacetOverlayByCacheType.get(facetType) ?? false;

            return sortFacetItems(
                Array.from(mergedResources[facetType].values())
                    .map((group) => ({
                        ...group.item,
                        count:
                            assetScope === 'local' || !shouldUseScopedFacetOverlay
                                ? group.item.count
                                : getScopedCountForGroup(group, scopedCountMap as Map<string, number>),
                        filterAliases: uniqueAssetAliases([group.item.name, ...group.usedAliases]),
                    }))
                    .filter(shouldIncludeFacetItem)
            );
        };

        result.checkpoints = finalizeGroups('checkpoints');
        result.loras = finalizeGroups('loras');
        result.embeddings = finalizeGroups('embeddings');
        result.hypernetworks = finalizeGroups('hypernetworks');
        result.controlNets = finalizeGroups('control_nets');
        result.ipAdapters = finalizeGroups('ip_adapters');

        return result;
    } catch (e) {
        console.error('[DB] Failed to get facets from cache', e);
        return { checkpoints: [], loras: [], embeddings: [], hypernetworks: [], tools: [], controlNets: [], ipAdapters: [] };
    }
};

/**
 * Get valid facet names for drill-down filtering.
 * Returns distinct facet names that exist in the current filtered result set.
 * Used to hide facet options that have no matching images in the current filter context.
 */
export const getValidFacetNames = async (
    whereClause: string,
    params: unknown[],
    collectionId?: string,
    loraName?: string
): Promise<ValidFacetNames | null> => {
    try {
        const reason = describeDbQueryReason(whereClause, collectionId, loraName);
        const result = await timeDbCall('validFacets', reason, () =>
            commands.getValidFacetNames(whereClause, JSON.stringify(params), collectionId ?? null, loraName ?? null)
        );

        if (result.status === 'ok') {
            return result.data;
        } else {
            console.error('[DB] Failed to get valid facet names:', result.error);
            return null;
        }
    } catch (e) {
        console.error('[DB] Failed to get valid facet names', e);
        return null;
    }
};
