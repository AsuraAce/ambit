import { convertFileSrc } from '@tauri-apps/api/core';
import { normalizePath, getFilename } from '../../utils/pathUtils';
import {
    AIImage,
    GeneratorTool,
    ImageMetadata,
    OriginalState,
    VideoAsset,
    type PhotoMetadata,
    type SourceKind,
    type VideoGenerationMode,
} from '../../types';

const INVOKE_IMAGE_SOURCE_COLUMNS = ['invoke_image_name', 'invoke_image_category', 'invoke_image_origin', 'invoke_owner_id'] as const;
export const INVOKE_IMAGE_SOURCE_FIELDS = INVOKE_IMAGE_SOURCE_COLUMNS.join(', ');

// Lightweight column set for grid/listing views. Keep this scalar-only: large
// JSON blobs are loaded by detail/viewer flows on demand.
export const getImageFieldsLight = (alias = 'images'): string => {
    const prefix = alias ? `${alias}.` : '';
    const invokeSourceFields = INVOKE_IMAGE_SOURCE_COLUMNS.map((field) => `${prefix}${field}`).join(', ');
    return `
        ${prefix}id, ${prefix}path, ${prefix}width, ${prefix}height, ${prefix}file_size, ${prefix}timestamp,
        ${prefix}thumbnail_path, ${prefix}micro_thumbnail, ${prefix}thumbnail_source, ${prefix}thumbnail_version,
        ${prefix}detected_source_kind, ${prefix}source_kind_override, ${prefix}source_kind,
        ${prefix}capture_wall_time_ms, ${prefix}display_timestamp,
        ${prefix}is_favorite, ${prefix}is_pinned, ${prefix}is_deleted, ${prefix}is_missing, ${prefix}is_corrupt,
        ${prefix}user_masked, ${prefix}group_id, ${prefix}board_id, ${prefix}notes,
        ${invokeSourceFields},
        ${prefix}is_intermediate_gen, ${prefix}is_grid_gen,
        ${prefix}model_name, ${prefix}model_hash, ${prefix}tool, ${prefix}resolved_model_name, ${prefix}file_hash,
        ${prefix}steps, ${prefix}seed, ${prefix}cfg, ${prefix}sampler, ${prefix}generation_type,
        ${prefix}positive_prompt, ${prefix}negative_prompt
        , ${prefix}media_type, ${prefix}media_container, ${prefix}media_mime_type,
        ${prefix}duration_ms, ${prefix}video_codec, ${prefix}video_profile,
        ${prefix}audio_present, ${prefix}audio_codec, ${prefix}frame_rate_num, ${prefix}frame_rate_den,
        ${prefix}rotation_degrees, ${prefix}probe_status, ${prefix}playback_status
    `;
};

export const getImageFieldsFull = (alias = 'images'): string => {
    const prefix = alias ? `${alias}.` : '';
    return `
        ${getImageFieldsLight(alias)},
        ${prefix}metadata_json, ${prefix}photo_metadata_json, ${prefix}original_metadata_json, ${prefix}original_parsed_json, ${prefix}original_state_json
    `;
};

const REMOVED_IMAGE_FIELDS_BASE = `
    id, path, width, height, file_size, timestamp, thumbnail_path, micro_thumbnail, thumbnail_source, thumbnail_version,
    detected_source_kind, source_kind_override, source_kind, capture_wall_time_ms, display_timestamp, photo_refresh_version,
    is_favorite, is_pinned, 0 as is_deleted, is_missing, user_masked, group_id, board_id, notes,
    ${INVOKE_IMAGE_SOURCE_FIELDS},
    0 as is_intermediate_gen, 0 as is_grid_gen,
    is_corrupt,
    NULL as model_name, NULL as model_hash, NULL as tool, NULL as resolved_model_name, NULL as file_hash,
    NULL as steps, NULL as seed, NULL as cfg, NULL as sampler, NULL as generation_type,
    NULL as negative_prompt,
    media_type, media_container, media_mime_type, duration_ms, video_codec, video_profile,
    audio_present, audio_codec, frame_rate_num, frame_rate_den, rotation_degrees, probe_status, playback_status
`;

// Removed lists must not send archival JSON blobs across IPC (#308). Extract only
// the positive prompt needed for privacy masking, matching mapRowToImage's sparse
// fallback to originalMetadata (no current prompt, sampler, or nonzero steps, and not cleared by the user).
export const REMOVED_IMAGE_FIELDS_LIGHT = `
    ${REMOVED_IMAGE_FIELDS_BASE},
    CASE
        WHEN json_extract(NULLIF(metadata_json, ''), '$.positivePrompt') NOT IN ('', 0)
        THEN CASE WHEN json_type(NULLIF(metadata_json, ''), '$.positivePrompt') = 'text'
            THEN json_extract(NULLIF(metadata_json, ''), '$.positivePrompt') END
        WHEN json_extract(NULLIF(metadata_json, ''), '$.fieldSources.positivePrompt') = 'user_override' THEN NULL
        WHEN COALESCE(json_extract(NULLIF(metadata_json, ''), '$.sampler'), 'Unknown') IN ('Unknown', '', 0)
         AND COALESCE(json_extract(NULLIF(metadata_json, ''), '$.steps'), 0) IN (0, '')
        THEN CASE WHEN json_type(NULLIF(original_parsed_json, ''), '$.positivePrompt') = 'text'
            THEN json_extract(NULLIF(original_parsed_json, ''), '$.positivePrompt') END
    END AS positive_prompt
`;

export const REMOVED_IMAGE_FIELDS = `
    ${REMOVED_IMAGE_FIELDS_BASE}, NULL as positive_prompt,
    original_metadata_json, original_parsed_json, original_state_json, metadata_json, photo_metadata_json
`;

export type ImageRow = Record<string, unknown>;

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);

const asNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value)
        ? value
        : typeof value === 'string' && value !== '' && Number.isFinite(Number(value))
          ? Number(value)
          : undefined;

const asBoolean = (value: unknown): boolean => value === true || value === 1 || value === '1';

const asSourceKind = (value: unknown): SourceKind | undefined =>
    value === 'generated' || value === 'photograph' || value === 'other' ? value : undefined;

const VIDEO_GENERATION_MODES = new Set<VideoGenerationMode>([
    'text_to_video',
    'image_to_video',
    'first_last_frame_to_video',
    'video_editing',
    'audio_lip_sync',
    'guided_video',
    'unknown',
]);

const asVideoGenerationMode = (value: unknown): VideoGenerationMode | undefined => {
    const mode = asString(value) as VideoGenerationMode | undefined;
    return mode && VIDEO_GENERATION_MODES.has(mode) ? mode : undefined;
};

const parseJson = <T>(value: unknown): T | undefined => {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    return JSON.parse(value) as T;
};

const buildLightMetadata = (row: ImageRow): ImageMetadata => {
    const generationType = (asString(row.generation_type) || 'unknown') as ImageMetadata['generationType'];
    return {
        tool: (asString(row.tool) || GeneratorTool.UNKNOWN) as GeneratorTool,
        model: asString(row.resolved_model_name) || asString(row.model_name) || 'Unknown',
        seed: asNumber(row.seed),
        steps: asNumber(row.steps) ?? 0,
        cfg: asNumber(row.cfg) ?? 0,
        sampler: asString(row.sampler) || 'Unknown',
        positivePrompt: asString(row.positive_prompt) || '',
        negativePrompt: asString(row.negative_prompt) || '',
        modelHash: asString(row.model_hash),
        generationType,
        generationMode: asString(row.media_type) === 'video' ? asVideoGenerationMode(generationType) : undefined,
        isGrid: asBoolean(row.is_grid_gen),
        isIntermediate: asBoolean(row.is_intermediate_gen),
    };
};

// Helper to keep mapping consistent
export function mapRowToImage(row: ImageRow): AIImage {
    const normalizedPath = normalizePath(asString(row.path) || asString(row.id) || '');
    const thumbValue = asString(row.thumbnail_path);
    const thumbPath = thumbValue
        ? thumbValue.startsWith('http') || thumbValue.startsWith('data:') || thumbValue.startsWith('blob:')
            ? thumbValue
            : normalizePath(thumbValue)
        : null;

    let metadata = parseJson<ImageMetadata>(row.metadata_json) || buildLightMetadata(row);

    // Ensure model/tool and prompt basics exist even for older/full rows with sparse JSON.
    metadata = {
        ...buildLightMetadata(row),
        ...metadata,
        seed: asNumber(metadata.seed) ?? asNumber(row.seed),
        model: asString(row.resolved_model_name) || metadata.model || asString(row.model_name) || 'Unknown',
        modelHash: metadata.modelHash || asString(row.model_hash),
        tool: metadata.tool || asString(row.tool) || GeneratorTool.UNKNOWN,
        positivePrompt: metadata.positivePrompt || asString(row.positive_prompt) || '',
        negativePrompt: metadata.negativePrompt || asString(row.negative_prompt) || '',
    };
    const originalMetadata = parseJson<ImageMetadata>(row.original_parsed_json);

    const result: AIImage = {
        mediaType: asString(row.media_type) === 'video' ? 'video' : 'image',
        id: asString(row.id) || normalizedPath,
        url: convertFileSrc(normalizedPath),
        thumbnailUrl: thumbPath
            ? thumbPath.startsWith('http') || thumbPath.startsWith('data:') || thumbPath.startsWith('blob:')
                ? thumbPath
                : convertFileSrc(thumbPath)
            : convertFileSrc(normalizedPath),
        microThumbnail: asString(row.micro_thumbnail),
        thumbnailSource: asString(row.thumbnail_source),
        thumbnailVersion: asNumber(row.thumbnail_version),
        filename: getFilename(normalizedPath),
        fileSize: asNumber(row.file_size),
        fileHash: asString(row.file_hash),
        timestamp: asNumber(row.timestamp) ?? 0,
        displayTimestamp: asNumber(row.display_timestamp) ?? asNumber(row.timestamp) ?? 0,
        detectedSourceKind: asSourceKind(row.detected_source_kind) ?? 'generated',
        sourceKindOverride: asSourceKind(row.source_kind_override),
        sourceKind: asSourceKind(row.source_kind) ?? asSourceKind(row.detected_source_kind) ?? 'generated',
        photoMetadata: parseJson<PhotoMetadata>(row.photo_metadata_json),
        captureWallTimeMs: asNumber(row.capture_wall_time_ms),
        width: asNumber(row.width) ?? 0,
        height: asNumber(row.height) ?? 0,
        isFavorite: asBoolean(row.is_favorite),
        isPinned: asBoolean(row.is_pinned),
        isDeleted: asBoolean(row.is_deleted),
        isMissing: asBoolean(row.is_missing),
        isCorrupt: asBoolean(row.is_corrupt),
        userMasked: row.user_masked === 1 ? true : row.user_masked === 0 ? false : undefined,
        groupId: asString(row.group_id),
        boardId: asString(row.board_id),
        invokeImageName: asString(row.invoke_image_name),
        invokeImageCategory: asString(row.invoke_image_category),
        invokeImageOrigin: asString(row.invoke_image_origin),
        invokeOwnerId: asString(row.invoke_owner_id),
        notes: asString(row.notes),
        isIntermediate: asBoolean(row.is_intermediate_gen),
        metadata,
        originalChunks: parseJson<Record<string, string>>(row.original_metadata_json),
        originalMetadata: originalMetadata ? { ...originalMetadata, seed: asNumber(originalMetadata.seed) } : undefined,
        originalState: parseJson<OriginalState>(row.original_state_json),
    };

    if (result.mediaType === 'video') {
        Object.assign(result, {
            mediaContainer: asString(row.media_container),
            mediaMimeType: asString(row.media_mime_type),
            durationMs: asNumber(row.duration_ms) ?? 0,
            videoCodec: asString(row.video_codec) || 'Unknown',
            videoProfile: asString(row.video_profile),
            audioPresent: asBoolean(row.audio_present),
            audioCodec: asString(row.audio_codec),
            frameRateNum: asNumber(row.frame_rate_num),
            frameRateDen: asNumber(row.frame_rate_den),
            rotationDegrees: (asNumber(row.rotation_degrees) ?? 0) as VideoAsset['rotationDegrees'],
            probeStatus: asString(row.probe_status) === 'invalid' ? 'invalid' : 'ready',
            playbackStatus: (asString(row.playback_status) || 'unknown') as VideoAsset['playbackStatus'],
        } satisfies Partial<VideoAsset>);
    }

    // FALLBACK: If metadata is very sparse (missing props from json_extract usually)
    // and we have originalMetadata, use it as a base.
    // We check if it only contains the 'light' load fields (model, tool, hash).
    const isSparse =
        !result.metadata.positivePrompt &&
        (!result.metadata.sampler || result.metadata.sampler === 'Unknown') &&
        (!result.metadata.steps || result.metadata.steps === 0);
    if (isSparse && result.originalMetadata) {
        const current = result.metadata;
        const original = result.originalMetadata;
        // A prompt the user cleared is empty on purpose.
        const promptOf = (field: 'positivePrompt' | 'negativePrompt') =>
            current.fieldSources?.[field] === 'user_override' ? current[field] : current[field] || original[field];
        result.metadata = {
            ...result.originalMetadata,
            ...current, // Overlays current sparse metadata (which might have tool/model)
            positivePrompt: promptOf('positivePrompt'),
            negativePrompt: promptOf('negativePrompt'),
            sampler: result.originalMetadata.sampler,
            steps: current.steps || result.originalMetadata.steps,
            cfg: current.cfg || result.originalMetadata.cfg,
            seed: current.seed ?? result.originalMetadata.seed,
        };
    }

    return result;
}
