use super::run_blocking;
use crate::db::facets::FacetResourceTouches;
use crate::db::ImageRecord;
use crate::metadata::photo::SourceKind;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;

const PRIVACY_KEYWORDS_FINGERPRINT_KEY: &str = "masked_keywords_fingerprint";
// The visibility owner-scope refresh and board snapshot reconciliation each
// receive this 2.5-second entry budget (5 seconds combined). It limits only
// their targeted SQLite preparation locks, not either complete startup stage.
const OWNER_PREPARATION_BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(2_500);
const OWNER_SCOPE_REFRESH_OPERATION: &str = "refresh_invoke_owner_scope";
const BOARD_SNAPSHOT_RECONCILIATION_OPERATION: &str = "reconcile_invoke_board_snapshot";
const PRIVACY_HIDDEN_CASE_SQL: &str = "CASE
    WHEN user_masked = 1 THEN 1
    WHEN user_masked = 0 THEN 0
    WHEN EXISTS (
        SELECT 1
        FROM privacy_mask_keywords k
        WHERE LOWER(COALESCE(positive_prompt, '')) LIKE '%' || k.keyword || '%'
    ) THEN 1
    ELSE 0
END";

struct ScopedBusyTimeout<'connection> {
    conn: &'connection Connection,
    previous_timeout: std::time::Duration,
    // Ends with the guard, which the caller keeps for as long as its transaction (#464).
    _hold: Option<crate::db::write_hold::WriteHold>,
}

impl Drop for ScopedBusyTimeout<'_> {
    fn drop(&mut self) {
        let _ = self.conn.busy_timeout(self.previous_timeout);
    }
}

fn sqlite_extended_code(error: &rusqlite::Error) -> i32 {
    match error {
        rusqlite::Error::SqliteFailure(sqlite_error, _) => sqlite_error.extended_code,
        _ => 0,
    }
}

fn begin_owner_preparation_transaction_with_timeout<'connection>(
    conn: &'connection Connection,
    operation: &'static str,
    timeout: std::time::Duration,
) -> Result<(ScopedBusyTimeout<'connection>, Transaction<'connection>), String> {
    let previous_timeout_ms: u64 = conn
        .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    conn.busy_timeout(timeout)
        .map_err(|error| error.to_string())?;
    let mut scoped_timeout = ScopedBusyTimeout {
        conn,
        previous_timeout: std::time::Duration::from_millis(previous_timeout_ms),
        _hold: None,
    };
    let transaction_entry_started = Instant::now();
    let transaction = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(|error| {
        crate::startup_log::owner_stage(operation, false, transaction_entry_started.elapsed().as_millis() as u64);
        log::warn!(
            "[DB] owner preparation transaction entry failed operation={operation} database_role=ambit_local sqlite_extended_code={} wait_ms={}",
            sqlite_extended_code(&error),
            transaction_entry_started.elapsed().as_millis()
        );
        error.to_string()
    })?;
    crate::startup_log::owner_stage(
        operation,
        true,
        transaction_entry_started.elapsed().as_millis() as u64,
    );
    log::info!(
        "[DB] owner preparation transaction entry succeeded operation={operation} database_role=ambit_local sqlite_extended_code=0 wait_ms={}",
        transaction_entry_started.elapsed().as_millis()
    );
    scoped_timeout._hold = Some(crate::db::write_hold::WriteHold::begin(operation));

    Ok((scoped_timeout, transaction))
}

fn begin_owner_preparation_transaction<'connection>(
    conn: &'connection Connection,
    operation: &'static str,
) -> Result<(ScopedBusyTimeout<'connection>, Transaction<'connection>), String> {
    begin_owner_preparation_transaction_with_timeout(
        conn,
        operation,
        OWNER_PREPARATION_BUSY_TIMEOUT,
    )
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyMaskRefreshResult {
    pub changed: bool,
    pub updated: usize,
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedImagesResult {
    pub saved: usize,
    /// Overwritten images saved without a new thumbnail, so they still show the old picture.
    pub outdated_thumbnails: usize,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImagePathIdentityMove {
    pub old_id: String,
    pub new_id: String,
    pub thumbnail_path: Option<String>,
    pub thumbnail_source: Option<String>,
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImagePathIdentityMoveResult {
    pub moved: usize,
    pub skipped_target_exists: usize,
    pub skipped_source_missing: usize,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeImageSourceUpdate {
    pub id: String,
    pub invoke_image_name: String,
    pub invoke_image_category: Option<String>,
    pub invoke_image_origin: Option<String>,
    pub invoke_owner_id: Option<String>,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeImageOwnerInventoryItem {
    pub id: String,
    pub invoke_owner_id: Option<String>,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeImageOwnerInventoryInput {
    pub db_path: String,
    pub images: Vec<InvokeImageOwnerInventoryItem>,
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct InvokeImageSourceReconcileResult {
    pub active_updated: usize,
    pub removed_updated: usize,
}

#[derive(serde::Deserialize, serde::Serialize, specta::Type, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InvokeOwnerScopeMode {
    Legacy,
    Unselected,
    Owner,
    All,
}

impl InvokeOwnerScopeMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Unselected => "unselected",
            Self::Owner => "owner",
            Self::All => "all",
        }
    }
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeOwnerScopeInput {
    pub db_path: String,
    pub images_root: String,
    pub mode: InvokeOwnerScopeMode,
    pub owner_id: Option<String>,
    pub force_refresh: bool,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeBoardSnapshotBoard {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub owner_id: Option<String>,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeBoardSnapshotMembership {
    pub image_name: String,
    pub board_id: String,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeBoardSnapshotInput {
    pub db_path: String,
    pub mode: InvokeOwnerScopeMode,
    pub owner_id: Option<String>,
    pub boards: Vec<InvokeBoardSnapshotBoard>,
    pub memberships: Vec<InvokeBoardSnapshotMembership>,
    pub reconcile_memberships: bool,
    pub delete_missing_collections: bool,
    #[serde(default)]
    pub ownership_only: bool,
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeBoardSnapshotResult {
    pub collections_updated: usize,
    pub collections_deleted: usize,
    pub images_updated: usize,
    pub memberships_deleted: usize,
    pub memberships_inserted: usize,
}

#[cfg(test)]
impl InvokeBoardSnapshotResult {
    pub fn changed_count(&self) -> usize {
        self.collections_updated
            + self.collections_deleted
            + self.images_updated
            + self.memberships_deleted
            + self.memberships_inserted
    }
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct InvokeOwnerScopeRefreshResult {
    pub changed: bool,
    pub active_updated: usize,
    pub removed_updated: usize,
    pub cache_status: FacetScopeCacheStatus,
    pub cache_repair: InvokeScopeCacheRepairPlan,
}

#[derive(
    serde::Deserialize, serde::Serialize, specta::Type, Debug, Clone, Copy, PartialEq, Eq, Default,
)]
#[serde(rename_all = "snake_case")]
pub enum InvokeScopeCacheAction {
    Restored,
    Selective,
    #[default]
    Full,
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct InvokeScopeCacheRepairPlan {
    pub action: InvokeScopeCacheAction,
    pub resources: FacetResourceTouches,
    pub facet_types: Vec<String>,
    pub collections_dirty: bool,
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeScopeCacheBuildClaim {
    pub scope_key: String,
    pub generation: i64,
    pub cache_status: FacetScopeCacheStatus,
    pub cache_repair: InvokeScopeCacheRepairPlan,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeScopeCacheBuildTicket {
    pub scope_key: String,
    pub generation: i64,
}

#[cfg(test)]
impl InvokeScopeCacheBuildClaim {
    fn ticket(&self) -> InvokeScopeCacheBuildTicket {
        InvokeScopeCacheBuildTicket {
            scope_key: self.scope_key.clone(),
            generation: self.generation,
        }
    }
}

#[derive(
    serde::Deserialize, serde::Serialize, specta::Type, Debug, Clone, Copy, PartialEq, Eq, Default,
)]
#[serde(rename_all = "snake_case")]
pub enum FacetScopeCacheState {
    #[default]
    Missing,
    Dirty,
    Building,
    Ready,
}

impl FacetScopeCacheState {
    fn from_str(value: &str) -> Self {
        match value {
            "dirty" => Self::Dirty,
            "building" => Self::Building,
            "ready" => Self::Ready,
            _ => Self::Missing,
        }
    }
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct FacetScopeCacheStatus {
    pub state: FacetScopeCacheState,
    pub generation: i64,
    pub built_generation: Option<i64>,
    pub facet_count: usize,
    pub collection_count: usize,
}

#[derive(serde::Deserialize, serde::Serialize, specta::Type, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[allow(
    clippy::enum_variant_names,
    reason = "variant names are the serde and Specta wire names"
)]
pub enum InvokeImageReferenceRole {
    InitImage,
    ControlnetImage,
    ControlnetProcessedImage,
    IpAdapterImage,
    #[serde(rename = "t2i_adapter_image")]
    T2iAdapterImage,
    #[serde(rename = "t2i_adapter_processed_image")]
    T2iAdapterProcessedImage,
}

impl InvokeImageReferenceRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::InitImage => "init_image",
            Self::ControlnetImage => "controlnet_image",
            Self::ControlnetProcessedImage => "controlnet_processed_image",
            Self::IpAdapterImage => "ip_adapter_image",
            Self::T2iAdapterImage => "t2i_adapter_image",
            Self::T2iAdapterProcessedImage => "t2i_adapter_processed_image",
        }
    }
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeImageReferenceInput {
    pub role: InvokeImageReferenceRole,
    pub target_invoke_image_name: String,
}

#[derive(serde::Deserialize, specta::Type, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeImageReferenceSet {
    pub source_image_id: String,
    pub references: Vec<InvokeImageReferenceInput>,
}

#[derive(serde::Serialize, specta::Type, Debug, Clone, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct InvokeImageReferenceReplaceResult {
    pub sources_replaced: usize,
    pub references_written: usize,
    pub skipped_missing_sources: usize,
}

fn normalize_privacy_keywords(masked_keywords: &[String]) -> Vec<String> {
    masked_keywords
        .iter()
        .map(|keyword| keyword.trim().to_lowercase())
        .filter(|keyword| !keyword.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

pub fn refresh_privacy_mask_index_for_conn(
    conn: &Connection,
    masked_keywords: &[String],
) -> Result<PrivacyMaskRefreshResult, String> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS privacy_mask_keywords (
            keyword TEXT PRIMARY KEY
        ) STRICT;

        CREATE TABLE IF NOT EXISTS privacy_mask_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        ) STRICT;
        ",
    )
    .map_err(|e| e.to_string())?;

    let keywords = normalize_privacy_keywords(masked_keywords);
    let fingerprint = keywords.join("\u{1f}");
    let current_fingerprint: Option<String> = conn
        .query_row(
            "SELECT value FROM privacy_mask_state WHERE key = ?1",
            [PRIVACY_KEYWORDS_FINGERPRINT_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if current_fingerprint.as_deref() == Some(fingerprint.as_str()) {
        return Ok(PrivacyMaskRefreshResult {
            changed: false,
            updated: 0,
        });
    }

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let _hold = crate::db::write_hold::WriteHold::begin("privacy.refresh_mask_index");
    tx.execute("DELETE FROM privacy_mask_keywords", [])
        .map_err(|e| e.to_string())?;

    {
        let mut insert_keyword = tx
            .prepare_cached("INSERT INTO privacy_mask_keywords(keyword) VALUES (?1)")
            .map_err(|e| e.to_string())?;
        for keyword in &keywords {
            insert_keyword
                .execute([keyword])
                .map_err(|e| e.to_string())?;
        }
    }

    let update_sql = format!(
        "UPDATE images
         SET privacy_hidden = {case_sql}
         WHERE privacy_hidden IS NOT ({case_sql})",
        case_sql = PRIVACY_HIDDEN_CASE_SQL
    );
    let updated = tx.execute(&update_sql, []).map_err(|e| e.to_string())?;

    tx.execute(
        "INSERT INTO privacy_mask_state(key, value)
         VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![PRIVACY_KEYWORDS_FINGERPRINT_KEY, fingerprint],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;

    Ok(PrivacyMaskRefreshResult {
        changed: true,
        updated,
    })
}

const ACTIVE_REPLACEMENT_CHUNK: usize = 500;

fn active_replacement_paths_sql(id_count: usize) -> String {
    let placeholders = vec!["?"; id_count].join(", ");
    // `+` keeps the planner off idx_images_thumbnail_source: nearly every row is 'ambit', so that
    // index scans the whole library for each chunk, and this read runs under the write lock (#602).
    format!(
        "SELECT id, thumbnail_path
         FROM images
         WHERE +thumbnail_source = 'ambit'
           AND LOWER(thumbnail_path) LIKE '%.replacement.webp'
           AND id IN ({placeholders})"
    )
}

/// The batch's rows whose active thumbnail is an Ambit replacement, as id → thumbnail path.
fn active_replacement_paths(
    conn: &Connection,
    images: &[ImageRecord],
) -> Result<BTreeMap<String, String>, String> {
    let mut paths = BTreeMap::new();

    for chunk in images.chunks(ACTIVE_REPLACEMENT_CHUNK) {
        let query = active_replacement_paths_sql(chunk.len());
        let ids = chunk
            .iter()
            .map(|image| image.id.as_str())
            .collect::<Vec<_>>();
        let mut stmt = conn.prepare(&query).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(ids), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?;

        for row in rows {
            let (id, path) = row.map_err(|error| error.to_string())?;
            paths.insert(id, path);
        }
    }

    Ok(paths)
}

fn is_decodable_replacement_thumbnail(path: &str) -> bool {
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    // Only preserve decodable generated thumbnails, not merely readable files.
    // Bound validation to the 512px repair output and a small encoded file.
    const MAX_THUMBNAIL_BYTES: u64 = 4 * 1024 * 1024;
    if !file.metadata().is_ok_and(|metadata| {
        metadata.is_file() && (1..=MAX_THUMBNAIL_BYTES).contains(&metadata.len())
    }) {
        return false;
    }
    let mut reader =
        image::ImageReader::with_format(std::io::BufReader::new(file), image::ImageFormat::WebP);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(512);
    limits.max_image_height = Some(512);
    limits.max_alloc = Some(MAX_THUMBNAIL_BYTES);
    reader.limits(limits);
    reader.decode().is_ok()
}

/// Decodes the batch's replacement thumbnails before the write transaction opens, so the decode
/// does not hold SQLite's write lock (#602). Returns id → path for each decodable one.
fn decodable_replacement_paths(
    conn: &Connection,
    images: &[ImageRecord],
) -> Result<BTreeMap<String, String>, String> {
    let mut paths = active_replacement_paths(conn, images)?;
    paths.retain(|_, path| is_decodable_replacement_thumbnail(path));
    Ok(paths)
}

/// Runs inside the write transaction. A replacement path that still matches the one decoded before
/// the transaction is trusted; any other (changed, or added since that read) is decoded here.
fn valid_active_replacement_ids(
    tx: &Connection,
    images: &[ImageRecord],
    decoded_before_transaction: &BTreeMap<String, String>,
) -> Result<BTreeSet<String>, String> {
    Ok(active_replacement_paths(tx, images)?
        .into_iter()
        .filter(|(id, path)| {
            decoded_before_transaction.get(id) == Some(path)
                || is_decodable_replacement_thumbnail(path)
        })
        .map(|(id, _)| id)
        .collect())
}

fn save_images_batch_inner(
    conn: &rusqlite::Connection,
    images: &[ImageRecord],
) -> Result<SavedImagesResult, String> {
    let decoded_replacements = decodable_replacement_paths(conn, images)?;
    save_images_batch_with_decoded_replacements(conn, images, &decoded_replacements)
}

fn save_images_batch_with_decoded_replacements(
    conn: &rusqlite::Connection,
    images: &[ImageRecord],
    decoded_replacements: &BTreeMap<String, String>,
) -> Result<SavedImagesResult, String> {
    let mut outdated_thumbnails = 0;
    // Immediate: a deferred transaction that reads first cannot wait on the busy timeout when it
    // upgrades to a write, so it failed at once while another connection held the lock (#602).
    let entry_started = Instant::now();
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(|error| {
        log::warn!(
            "[DB] image batch transaction entry failed sqlite_extended_code={} wait_ms={} records={}",
            sqlite_extended_code(&error),
            entry_started.elapsed().as_millis(),
            images.len()
        );
        error.to_string()
    })?;
    let _hold = crate::db::write_hold::WriteHold::begin("images.save_batch");

    {
        use crate::{
            db::reparse::CURRENT_PHOTO_REFRESH_VERSION,
            metadata::{
                user_edits::{edited_model_sql, UserEdits},
                CURRENT_PARSER_VERSION,
            },
            thumb::{source_was_overwritten, SourceFacts},
        };

        let valid_replacement_ids =
            valid_active_replacement_ids(&tx, images, decoded_replacements)?;
        let invoke_source_path_matches_scope =
            literal_invoke_images_prefix_sql("?2", "scope.images_root");
        // A cached canonical file must not push out a repaired replacement. A thumbnail this scan
        // just made (version above 0) shows the file as it is now, so it does (#627).
        let preserve_active_replacement_sql = "images.thumbnail_source = 'ambit'
            AND excluded.thumbnail_source = 'ambit'
            AND excluded.thumbnail_version = 0
            AND ?34 = 1
            AND LOWER(excluded.thumbnail_path) LIKE '%.webp'
            AND LOWER(excluded.thumbnail_path) NOT LIKE '%.replacement.webp'
            AND LOWER(images.thumbnail_path) = LOWER(
                SUBSTR(excluded.thumbnail_path, 1, LENGTH(excluded.thumbnail_path) - 5)
                || '.replacement.webp'
            )";
        let save_sql =
            "INSERT INTO images (id, path, width, height, file_size, file_hash, timestamp, metadata_json, thumbnail_path, micro_thumbnail, thumbnail_source, thumbnail_version, is_favorite, is_pinned, is_deleted, is_missing, user_masked, group_id, board_id, notes, original_metadata_json, original_state_json, is_corrupt, invoke_image_name, invoke_image_category, invoke_image_origin, invoke_owner_id, invoke_scope_hidden, invoke_source_id, model_hash, model_name, tool, resolved_model_name, steps, seed, cfg, sampler, generation_type, parser_version, original_parsed_json, positive_prompt, negative_prompt, detected_source_kind, source_kind_override, source_kind, photo_metadata_json, capture_wall_time_ms, display_timestamp, photo_refresh_version)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11,
                    CASE WHEN ?11 = 'ambit' AND ?9 IS NOT NULL AND ?9 != '' AND ?2 != ?9 THEN ?32 ELSE 0 END,
                    ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26,
                    0,
                    (SELECT scope.db_path FROM invoke_owner_scope_state scope
                     WHERE __INVOKE_SOURCE_PATH_MATCHES_SCOPE__
                     LIMIT 1),
                    json_extract(?8, '$.modelHash'),
                    json_extract(?8, '$.model'),
                    json_extract(?8, '$.tool'),
                    COALESCE(__EDITED_MODEL__, (SELECT m.name FROM models m WHERE m.hash = json_extract(?8, '$.modelHash')), json_extract(?8, '$.model')),
                    CAST(json_extract(?8, '$.steps') AS INTEGER),
                    CAST(json_extract(?8, '$.seed') AS INTEGER),
                    CAST(json_extract(?8, '$.cfg') AS REAL),
                    REPLACE(REPLACE(LOWER(json_extract(?8, '$.sampler')), '_', ' '), '-', ' '),
                    json_extract(?8, '$.generationType'),
                    ?27,
                    COALESCE(?35, ?8),
                    COALESCE(NULLIF(json_extract(?8, '$.positivePrompt'), ''), NULLIF(json_extract(?8, '$.positive_prompt'), '')),
                    COALESCE(NULLIF(json_extract(?8, '$.negativePrompt'), ''), NULLIF(json_extract(?8, '$.negative_prompt'), '')),
                    ?28,
                    ?29,
                    COALESCE(?29, ?28),
                    ?30,
                    ?31,
                    CASE WHEN COALESCE(?29, ?28) = 'photograph' THEN COALESCE(?31, ?7) ELSE ?7 END,
                    ?33
                )
                ON CONFLICT(id) DO UPDATE SET
                    path=excluded.path,
                    width=excluded.width,
                    height=excluded.height,
                    timestamp=excluded.timestamp,
                    file_size=excluded.file_size,
                    file_hash=excluded.file_hash,
                    metadata_json=excluded.metadata_json,
                    thumbnail_path=CASE
                        WHEN (__PRESERVE_ACTIVE_REPLACEMENT__) THEN images.thumbnail_path
                        ELSE COALESCE(NULLIF(excluded.thumbnail_path, ''), images.thumbnail_path)
                    END,
                    micro_thumbnail=COALESCE(excluded.micro_thumbnail, images.micro_thumbnail),
                    thumbnail_source=CASE
                        WHEN NULLIF(excluded.thumbnail_path, '') IS NOT NULL
                             AND images.thumbnail_path IS NOT excluded.thumbnail_path
                             AND NOT (__PRESERVE_ACTIVE_REPLACEMENT__) THEN excluded.thumbnail_source
                        ELSE images.thumbnail_source
                    END,
                    thumbnail_version=CASE
                        WHEN NULLIF(excluded.thumbnail_path, '') IS NOT NULL
                             AND images.thumbnail_path IS NOT excluded.thumbnail_path
                             AND NOT (__PRESERVE_ACTIVE_REPLACEMENT__)
                             AND excluded.thumbnail_source = 'ambit' THEN excluded.thumbnail_version
                        WHEN NULLIF(excluded.thumbnail_path, '') IS NOT NULL
                             AND images.thumbnail_path IS NOT excluded.thumbnail_path
                             AND NOT (__PRESERVE_ACTIVE_REPLACEMENT__) THEN 0
                        WHEN images.thumbnail_source = 'ambit'
                             AND (images.detected_source_kind IS NOT excluded.detected_source_kind
                                  OR images.photo_metadata_json IS NOT excluded.photo_metadata_json
                                  OR images.width != excluded.width
                                  OR images.height != excluded.height
                                  OR ?37) THEN 0
                        ELSE images.thumbnail_version
                    END,
                    thumbnail_failure_count=CASE
                        WHEN ?37 THEN 0
                        WHEN NULLIF(excluded.thumbnail_path, '') IS NOT NULL
                             AND images.thumbnail_path IS NOT excluded.thumbnail_path
                             AND NOT (__PRESERVE_ACTIVE_REPLACEMENT__) THEN 0
                        ELSE images.thumbnail_failure_count
                    END,
                    thumbnail_last_error=CASE
                        WHEN ?37 THEN NULL
                        WHEN NULLIF(excluded.thumbnail_path, '') IS NOT NULL
                             AND images.thumbnail_path IS NOT excluded.thumbnail_path
                             AND NOT (__PRESERVE_ACTIVE_REPLACEMENT__) THEN NULL
                        ELSE images.thumbnail_last_error
                    END,
                    thumbnail_last_attempt_at=CASE
                        WHEN ?37 THEN NULL
                        WHEN NULLIF(excluded.thumbnail_path, '') IS NOT NULL
                             AND images.thumbnail_path IS NOT excluded.thumbnail_path
                             AND NOT (__PRESERVE_ACTIVE_REPLACEMENT__) THEN NULL
                        ELSE images.thumbnail_last_attempt_at
                    END,
                    is_favorite=excluded.is_favorite,
                    is_pinned=excluded.is_pinned,
                    is_missing=excluded.is_missing,
                    group_id=COALESCE(images.group_id, excluded.group_id),
                    board_id=excluded.board_id,
                    notes=COALESCE(images.notes, excluded.notes),
                    original_metadata_json=excluded.original_metadata_json,
                    original_state_json=COALESCE(images.original_state_json, excluded.original_state_json),
                    is_corrupt=excluded.is_corrupt,
                    invoke_image_name=COALESCE(excluded.invoke_image_name, images.invoke_image_name),
                    invoke_image_category=CASE
                        WHEN excluded.invoke_image_name IS NOT NULL THEN excluded.invoke_image_category
                        ELSE images.invoke_image_category
                    END,
                    invoke_image_origin=CASE
                        WHEN excluded.invoke_image_name IS NOT NULL THEN excluded.invoke_image_origin
                        ELSE images.invoke_image_origin
                    END,
                    invoke_owner_id=CASE
                        WHEN excluded.invoke_image_name IS NOT NULL THEN excluded.invoke_owner_id
                        ELSE images.invoke_owner_id
                    END,
                    invoke_scope_hidden=CASE
                        WHEN excluded.invoke_source_id IS NOT NULL
                          OR images.invoke_source_id IS NOT NULL THEN 0
                        ELSE images.invoke_scope_hidden
                    END,
                    invoke_source_id=COALESCE(excluded.invoke_source_id, images.invoke_source_id),
                    model_hash=excluded.model_hash,
                    model_name=excluded.model_name,
                    tool=excluded.tool,
                    resolved_model_name=excluded.resolved_model_name,
                    steps=excluded.steps,
                    seed=excluded.seed,
                    cfg=excluded.cfg,
                    sampler=excluded.sampler,
                    generation_type=excluded.generation_type,
                    parser_version=excluded.parser_version,
                    original_parsed_json=CASE
                        WHEN ?36 = 'edited' THEN images.original_parsed_json
                        WHEN ?36 = 'file'
                             AND (images.timestamp != excluded.timestamp
                                  OR images.file_size != excluded.file_size) THEN excluded.original_parsed_json
                        ELSE COALESCE(images.original_parsed_json, excluded.original_parsed_json)
                    END,
                    positive_prompt=excluded.positive_prompt,
                    negative_prompt=excluded.negative_prompt,
                    detected_source_kind=excluded.detected_source_kind,
                    source_kind_override=images.source_kind_override,
                    source_kind=COALESCE(images.source_kind_override, excluded.detected_source_kind),
                    photo_metadata_json=excluded.photo_metadata_json,
                    capture_wall_time_ms=excluded.capture_wall_time_ms,
                    display_timestamp=CASE
                        WHEN COALESCE(images.source_kind_override, excluded.detected_source_kind) = 'photograph'
                        THEN COALESCE(excluded.capture_wall_time_ms, excluded.timestamp)
                        ELSE excluded.timestamp
                    END,
                    photo_refresh_version=excluded.photo_refresh_version
                WHERE images.metadata_json != excluded.metadata_json
                    OR images.timestamp != excluded.timestamp
                    OR images.file_size != excluded.file_size
                    OR images.file_hash IS NOT excluded.file_hash
                    OR (NULLIF(excluded.thumbnail_path, '') IS NOT NULL AND images.thumbnail_path IS NOT excluded.thumbnail_path
                             AND NOT (__PRESERVE_ACTIVE_REPLACEMENT__))
                    OR images.is_favorite IS NOT excluded.is_favorite
                    OR images.is_pinned IS NOT excluded.is_pinned
                    OR images.is_missing IS NOT excluded.is_missing
                    OR images.board_id IS NOT excluded.board_id
                    OR images.width != excluded.width
                    OR images.height != excluded.height
                    OR images.detected_source_kind != excluded.detected_source_kind
                    OR images.photo_metadata_json IS NOT excluded.photo_metadata_json
                    OR images.capture_wall_time_ms IS NOT excluded.capture_wall_time_ms
                    OR images.photo_refresh_version != excluded.photo_refresh_version
                    OR (excluded.invoke_image_name IS NOT NULL AND images.invoke_image_name IS NOT excluded.invoke_image_name)
                    OR (excluded.invoke_image_name IS NOT NULL AND images.invoke_image_category IS NOT excluded.invoke_image_category)
                    OR (excluded.invoke_image_name IS NOT NULL AND images.invoke_image_origin IS NOT excluded.invoke_image_origin)
                    OR (excluded.invoke_image_name IS NOT NULL AND images.invoke_owner_id IS NOT excluded.invoke_owner_id)
                    OR (images.invoke_scope_hidden != 0
                        AND (excluded.invoke_source_id IS NOT NULL
                             OR images.invoke_source_id IS NOT NULL))
                    OR (excluded.invoke_source_id IS NOT NULL AND images.invoke_source_id IS NOT excluded.invoke_source_id)
                    OR images.original_metadata_json IS NULL
                    OR images.original_metadata_json != excluded.original_metadata_json"
        .replace("__INVOKE_SOURCE_PATH_MATCHES_SCOPE__", &invoke_source_path_matches_scope)
        .replace(
            "__PRESERVE_ACTIVE_REPLACEMENT__",
            preserve_active_replacement_sql,
        )
        .replace("__EDITED_MODEL__", &edited_model_sql("?8"));
        let mut stmt = tx.prepare_cached(&save_sql).map_err(|e| e.to_string())?;
        let mut stored_stmt = tx
            .prepare_cached(
                "SELECT metadata_json, COALESCE(timestamp, 0), COALESCE(file_size, 0),
                        invoke_image_name IS NOT NULL
                 FROM images WHERE id = ?1",
            )
            .map_err(|e| e.to_string())?;

        let mut delete_loras = tx
            .prepare_cached("DELETE FROM image_loras WHERE image_id = ?1")
            .map_err(|e| e.to_string())?;
        let mut delete_controlnets = tx
            .prepare_cached("DELETE FROM image_controlnets WHERE image_id = ?1")
            .map_err(|e| e.to_string())?;
        let mut delete_ipadapters = tx
            .prepare_cached("DELETE FROM image_ipadapters WHERE image_id = ?1")
            .map_err(|e| e.to_string())?;
        let mut delete_embeddings = tx
            .prepare_cached("DELETE FROM image_embeddings WHERE image_id = ?1")
            .map_err(|e| e.to_string())?;
        let mut delete_hypernetworks = tx
            .prepare_cached("DELETE FROM image_hypernetworks WHERE image_id = ?1")
            .map_err(|e| e.to_string())?;

        let mut lora_stmt = tx
            .prepare_cached(
                "
            INSERT OR IGNORE INTO image_loras (image_id, lora_name)
            SELECT ?1,
                REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
                    CASE
                        WHEN instr(value, ' (') > 0 THEN substr(value, 1, instr(value, ' (') - 1)
                        WHEN instr(value, ':') > 0 THEN substr(value, 1, instr(value, ':') - 1)
                        ELSE value
                    END,
                '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', '')
            FROM json_each(?2, '$.loras')
            WHERE value IS NOT NULL AND value != ''
        ",
            )
            .map_err(|e| e.to_string())?;

        let mut cn_stmt = tx
            .prepare_cached(
                "
            INSERT OR IGNORE INTO image_controlnets (image_id, controlnet_name)
            SELECT ?1,
                REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
                    CASE
                        WHEN instr(value, ' (') > 0 THEN substr(value, 1, instr(value, ' (') - 1)
                        WHEN instr(value, ':') > 0 THEN substr(value, 1, instr(value, ':') - 1)
                        ELSE value
                    END,
                '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', '')
            FROM json_each(?2, '$.controlNets')
            WHERE value IS NOT NULL AND value != ''
        ",
            )
            .map_err(|e| e.to_string())?;

        let mut ip_stmt = tx
            .prepare_cached(
                "
            INSERT OR IGNORE INTO image_ipadapters (image_id, ipadapter_name)
            SELECT ?1,
                REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
                    CASE
                        WHEN instr(value, ' (') > 0 THEN substr(value, 1, instr(value, ' (') - 1)
                        WHEN instr(value, ':') > 0 THEN substr(value, 1, instr(value, ':') - 1)
                        ELSE value
                    END,
                '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', '')
            FROM json_each(?2, '$.ipAdapters')
            WHERE value IS NOT NULL AND value != ''
        ",
            )
            .map_err(|e| e.to_string())?;

        let mut emb_stmt = tx
            .prepare_cached(
                "
            INSERT OR IGNORE INTO image_embeddings (image_id, embedding_name)
            SELECT ?1,
                REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
                    CASE
                        WHEN instr(value, ' (') > 0 THEN substr(value, 1, instr(value, ' (') - 1)
                        WHEN instr(value, ':') > 0 THEN substr(value, 1, instr(value, ':') - 1)
                        ELSE value
                    END,
                '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', '')
            FROM json_each(?2, '$.embeddings')
            WHERE value IS NOT NULL AND value != ''
        ",
            )
            .map_err(|e| e.to_string())?;

        let mut hn_stmt = tx
            .prepare_cached(
                "
            INSERT OR IGNORE INTO image_hypernetworks (image_id, hypernetwork_name)
            SELECT ?1,
                REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
                    CASE
                        WHEN instr(value, ' (') > 0 THEN substr(value, 1, instr(value, ' (') - 1)
                        WHEN instr(value, ':') > 0 THEN substr(value, 1, instr(value, ':') - 1)
                        ELSE value
                    END,
                '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', '')
            FROM json_each(?2, '$.hypernetworks')
            WHERE value IS NOT NULL AND value != ''
        ",
            )
            .map_err(|e| e.to_string())?;

        for img in images {
            let photo_metadata_json = img
                .photo_metadata
                .as_ref()
                .map(serde_json::to_string)
                .transpose()
                .map_err(|error| error.to_string())?;
            let stored: Option<(Option<String>, SourceFacts)> = stored_stmt
                .query_row([&img.id], |row| {
                    Ok((
                        row.get(0)?,
                        SourceFacts {
                            modified_ms: row.get(1)?,
                            size: row.get(2)?,
                            is_invokeai: row.get(3)?,
                        },
                    ))
                })
                .optional()
                .map_err(|e| e.to_string())?;
            let was_overwritten = stored.as_ref().is_some_and(|(_, stored_source)| {
                source_was_overwritten(
                    *stored_source,
                    SourceFacts {
                        modified_ms: img.timestamp as i64,
                        size: img.file_size as i64,
                        is_invokeai: img.invoke_image_name.is_some(),
                    },
                )
            });
            // A scan that makes a thumbnail reports its version; a cached one has version 0.
            let has_new_thumbnail =
                img.thumbnail_source.as_deref() == Some("ambit") && img.thumbnail_version > 0;
            if was_overwritten && !has_new_thumbnail {
                outdated_thumbnails += 1;
            }
            let stored_metadata = stored.and_then(|(metadata, _)| metadata);
            let merged_metadata = stored_metadata
                .as_deref()
                .and_then(UserEdits::stored_in)
                .map(|edits| edits.apply_to(&img.metadata_json))
                .transpose()
                .map_err(|error| error.to_string())?;
            // An InvokeAI sync sends the stored metadata back, so only a file scan has a new original.
            let metadata_source = if UserEdits::stored_in(&img.metadata_json).is_some() {
                "edited"
            } else if img.invoke_image_name.is_some() {
                "invoke"
            } else {
                "file"
            };
            let rows_affected = stmt
                .execute(params![
                    img.id,
                    img.path,
                    img.width,
                    img.height,
                    img.file_size as i64,
                    img.file_hash,
                    img.timestamp as i64,
                    merged_metadata.as_ref().unwrap_or(&img.metadata_json),
                    img.thumbnail_path,
                    img.micro_thumbnail,
                    img.thumbnail_source,
                    img.is_favorite,
                    img.is_pinned,
                    img.is_deleted,
                    img.is_missing,
                    img.user_masked,
                    img.group_id,
                    img.board_id,
                    img.notes,
                    img.original_metadata_json,
                    img.original_state_json,
                    img.is_corrupt,
                    img.invoke_image_name,
                    img.invoke_image_category,
                    img.invoke_image_origin,
                    img.invoke_owner_id,
                    CURRENT_PARSER_VERSION,
                    img.detected_source_kind.as_str(),
                    img.source_kind_override.map(|kind| kind.as_str()),
                    photo_metadata_json,
                    img.capture_wall_time_ms,
                    img.thumbnail_version,
                    if img.photo_metadata_error.is_some() {
                        0
                    } else {
                        CURRENT_PHOTO_REFRESH_VERSION
                    },
                    i64::from(valid_replacement_ids.contains(&img.id)),
                    merged_metadata.as_ref().map(|_| &img.metadata_json),
                    metadata_source,
                    was_overwritten
                ])
                .map_err(|e| e.to_string())?;

            if rows_affected > 0 {
                delete_loras
                    .execute(params![img.id])
                    .map_err(|e| e.to_string())?;
                delete_controlnets
                    .execute(params![img.id])
                    .map_err(|e| e.to_string())?;
                delete_ipadapters
                    .execute(params![img.id])
                    .map_err(|e| e.to_string())?;
                delete_embeddings
                    .execute(params![img.id])
                    .map_err(|e| e.to_string())?;
                delete_hypernetworks
                    .execute(params![img.id])
                    .map_err(|e| e.to_string())?;

                lora_stmt
                    .execute(params![img.id, img.metadata_json])
                    .map_err(|e| e.to_string())?;
                emb_stmt
                    .execute(params![img.id, img.metadata_json])
                    .map_err(|e| e.to_string())?;
                hn_stmt
                    .execute(params![img.id, img.metadata_json])
                    .map_err(|e| e.to_string())?;
                cn_stmt
                    .execute(params![img.id, img.metadata_json])
                    .map_err(|e| e.to_string())?;
                ip_stmt
                    .execute(params![img.id, img.metadata_json])
                    .map_err(|e| e.to_string())?;
            }
        }

        drop(stmt);
        drop(stored_stmt);
        drop(delete_loras);
        drop(delete_controlnets);
        drop(delete_ipadapters);
        drop(delete_embeddings);
        drop(delete_hypernetworks);
        drop(lora_stmt);
        drop(cn_stmt);
        drop(ip_stmt);
        drop(emb_stmt);
        drop(hn_stmt);
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(SavedImagesResult {
        saved: images.len(),
        outdated_thumbnails,
    })
}

fn reconcile_invoke_image_sources_inner(
    conn: &rusqlite::Connection,
    updates: &[InvokeImageSourceUpdate],
) -> Result<InvokeImageSourceReconcileResult, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let _hold = crate::db::write_hold::WriteHold::begin("invoke.reconcile_image_sources");
    let mut result = InvokeImageSourceReconcileResult::default();

    {
        let update_sql = "SET invoke_image_name = ?1,
                              invoke_image_category = ?2,
                              invoke_image_origin = ?3,
                              invoke_owner_id = ?4
                          WHERE id = ?5
                            AND (invoke_image_name IS NOT ?1
                                 OR invoke_image_category IS NOT ?2
                                 OR invoke_image_origin IS NOT ?3
                                 OR invoke_owner_id IS NOT ?4)";
        let mut update_active = tx
            .prepare_cached(&format!("UPDATE images {update_sql}"))
            .map_err(|e| e.to_string())?;
        let mut update_removed = tx
            .prepare_cached(&format!("UPDATE removed_images {update_sql}"))
            .map_err(|e| e.to_string())?;

        for update in updates {
            result.active_updated += update_active
                .execute(params![
                    update.invoke_image_name,
                    update.invoke_image_category,
                    update.invoke_image_origin,
                    update.invoke_owner_id,
                    update.id
                ])
                .map_err(|e| e.to_string())?;
            result.removed_updated += update_removed
                .execute(params![
                    update.invoke_image_name,
                    update.invoke_image_category,
                    update.invoke_image_origin,
                    update.invoke_owner_id,
                    update.id
                ])
                .map_err(|e| e.to_string())?;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

/// How the owner inventory finds a source's rows. Windows compares the spelled path folded.
fn invoke_source_match_sql() -> &'static str {
    if cfg!(windows) {
        "LOWER(RTRIM(REPLACE(invoke_source_id, '\\', '/'), '/')) = LOWER(?1)"
    } else {
        "invoke_source_id = ?1"
    }
}

/// The reads and the write of one table's owner inventory (#568). Each read is answered from an
/// index, so no row's wide columns are read; the write names the rows that change by rowid.
///
/// - `current`: every row of the source with its stored owner, from
///   `idx_images_invoke_source_owner` (`idx_removed_images_invoke_source_owner` for removed rows).
/// - `target`: the inventory's owner for each row it names, found through the unique `id` index.
/// - `update`: rewrites only the rows whose stored owner differs from the target. A row of the
///   source that the inventory does not name gets `NULL`, as before.
struct OwnerInventorySql {
    current: String,
    target: String,
    update: String,
}

fn owner_inventory_sql(table: &str) -> OwnerInventorySql {
    OwnerInventorySql {
        current: format!(
            "INSERT INTO temp_invoke_owner_current (rid, owner_id)
             SELECT rowid, invoke_owner_id FROM {table} WHERE {}",
            invoke_source_match_sql()
        ),
        target: format!(
            "INSERT INTO temp_invoke_owner_target (rid, owner_id)
             SELECT image.rowid, inventory.owner_id
             FROM temp_invoke_owner_inventory inventory
             JOIN {table} image ON image.id = inventory.id"
        ),
        update: format!(
            "UPDATE {table}
             SET invoke_owner_id = (
                 SELECT target.owner_id FROM temp_invoke_owner_target target
                 WHERE target.rid = {table}.rowid
             )
             WHERE rowid IN (
                 SELECT current.rid
                 FROM temp_invoke_owner_current current
                 LEFT JOIN temp_invoke_owner_target target ON target.rid = current.rid
                 WHERE current.owner_id IS NOT target.owner_id
             )"
        ),
    }
}

fn reconcile_invoke_owner_inventory_inner(
    conn: &rusqlite::Connection,
    input: &InvokeImageOwnerInventoryInput,
) -> Result<InvokeImageSourceReconcileResult, String> {
    let db_path = normalize_invoke_root(&input.db_path);
    if db_path.is_empty() {
        return Err("InvokeAI database path is required".to_string());
    }

    // The inventory goes into a temp table first. That touches no table of the library, so it
    // takes no write lock and holds none while the 150k-row insert runs.
    {
        let fill = conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        fill.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS temp_invoke_owner_inventory (
                 id TEXT PRIMARY KEY,
                 owner_id TEXT
             );
             DELETE FROM temp_invoke_owner_inventory;",
        )
        .map_err(|error| error.to_string())?;
        {
            let mut insert = fill
                .prepare_cached(
                    "INSERT INTO temp_invoke_owner_inventory (id, owner_id)
                     VALUES (?1, ?2)
                     ON CONFLICT(id) DO UPDATE SET
                         owner_id = CASE
                             WHEN temp_invoke_owner_inventory.owner_id IS excluded.owner_id
                             THEN excluded.owner_id
                             ELSE NULL
                         END",
                )
                .map_err(|error| error.to_string())?;
            for item in &input.images {
                let id = item.id.trim();
                if id.is_empty() {
                    return Err("InvokeAI owner inventory paths cannot be empty".to_string());
                }
                insert
                    .execute(params![
                        id,
                        item.invoke_owner_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                    ])
                    .map_err(|error| error.to_string())?;
            }
        }
        fill.commit().map_err(|error| error.to_string())?;
    }

    // IMMEDIATE: the reads below come before the writes, so a deferred transaction could fail at
    // its first write when another connection committed in between, without waiting for the lock.
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    let _hold = crate::db::write_hold::WriteHold::begin("invoke.reconcile_owner_inventory");
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS temp_invoke_owner_current (
             rid INTEGER PRIMARY KEY,
             owner_id TEXT
         );
         CREATE TEMP TABLE IF NOT EXISTS temp_invoke_owner_target (
             rid INTEGER PRIMARY KEY,
             owner_id TEXT
         );",
    )
    .map_err(|error| error.to_string())?;

    let mut result = InvokeImageSourceReconcileResult::default();
    for (table, count) in [
        ("images", &mut result.active_updated),
        ("removed_images", &mut result.removed_updated),
    ] {
        let sql = owner_inventory_sql(table);
        tx.execute_batch(
            "DELETE FROM temp_invoke_owner_current; DELETE FROM temp_invoke_owner_target;",
        )
        .map_err(|error| error.to_string())?;
        tx.execute(&sql.current, [&db_path])
            .map_err(|error| error.to_string())?;
        tx.execute(&sql.target, [])
            .map_err(|error| error.to_string())?;
        *count = tx
            .execute(&sql.update, [])
            .map_err(|error| error.to_string())?;
    }

    tx.commit().map_err(|error| error.to_string())?;
    Ok(result)
}

fn normalize_invoke_root(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_string()
}

fn literal_invoke_images_prefix_sql(path_expression: &str, root_expression: &str) -> String {
    let normalized_path = format!("REPLACE({path_expression}, '\\', '/')");
    let normalized_root = format!("RTRIM(REPLACE({root_expression}, '\\', '/'), '/')");
    let prefix = format!("({normalized_root} || '/outputs/images/')");
    let windows_root = format!(
        "REPLACE({root_expression}, '\\', '/') GLOB '[A-Za-z]:/*' \
         OR REPLACE({root_expression}, '\\', '/') GLOB '//*'"
    );

    format!(
        "CASE WHEN ({windows_root}) \
         THEN LOWER(SUBSTR({normalized_path}, 1, LENGTH({prefix}))) = LOWER({prefix}) \
         ELSE SUBSTR({normalized_path}, 1, LENGTH({prefix})) = {prefix} END"
    )
}
fn invoke_scope_cache_key(
    db_path: &str,
    mode: InvokeOwnerScopeMode,
    owner_id: Option<&str>,
) -> String {
    format!(
        "{db_path}\u{1f}{}\u{1f}{}",
        mode.as_str(),
        owner_id.unwrap_or("")
    )
}

#[cfg(windows)]
fn canonicalize_windows_invoke_identity(
    tx: &rusqlite::Transaction<'_>,
    db_path: &str,
    images_root: &str,
) -> Result<(), String> {
    let aliases = {
        let mut statement = tx
            .prepare(
                "SELECT scope_key, scope_mode, owner_id
                 FROM invoke_scope_cache_state
                 WHERE LOWER(RTRIM(REPLACE(db_path, '\\', '/'), '/')) = LOWER(?1)",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([db_path], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        rows
    };

    for (alias_key, scope_mode, owner_id) in aliases {
        let canonical_key = format!(
            "{db_path}\u{1f}{scope_mode}\u{1f}{}",
            owner_id.as_deref().unwrap_or("")
        );
        if alias_key == canonical_key {
            tx.execute(
                "UPDATE invoke_scope_cache_state
                 SET db_path = ?1, images_root = ?2
                 WHERE scope_key = ?3",
                params![db_path, images_root, canonical_key],
            )
            .map_err(|error| error.to_string())?;
            continue;
        }

        let canonical_exists = tx
            .query_row(
                "SELECT 1 FROM invoke_scope_cache_state WHERE scope_key = ?1",
                [&canonical_key],
                |_| Ok(()),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .is_some();

        if canonical_exists {
            // Two differently-cased identities may both have been prepared before
            // Windows path canonicalization was introduced. Their derived rows
            // cannot be merged safely entry-by-entry, so retain the requested
            // identity and require one selective full rebuild.
            tx.execute(
                "UPDATE invoke_scope_cache_state
                 SET db_path = ?1, images_root = ?2, status = 'dirty',
                     generation = MAX(
                         generation,
                         COALESCE((SELECT generation FROM invoke_scope_cache_state WHERE scope_key = ?3), 0)
                     ) + 1,
                     built_generation = NULL,
                     updated_at = MAX(
                         updated_at,
                         COALESCE((SELECT updated_at FROM invoke_scope_cache_state WHERE scope_key = ?3), 0)
                     )
                 WHERE scope_key = ?4",
                params![db_path, images_root, alias_key, canonical_key],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "DELETE FROM invoke_scope_facet_cache WHERE scope_key = ?1",
                [&canonical_key],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "DELETE FROM invoke_scope_collection_cache WHERE scope_key = ?1",
                [&canonical_key],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "DELETE FROM invoke_scope_cache_dirty_items WHERE scope_key = ?1",
                [&canonical_key],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "INSERT INTO invoke_scope_cache_dirty_items (
                     scope_key, domain, facet_type, resource_name
                 ) VALUES (?1, 'full', '', '')",
                [&canonical_key],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "UPDATE invoke_scope_cache_control
                 SET active_scope_key = ?1
                 WHERE state_key = 'current' AND active_scope_key = ?2",
                params![canonical_key, alias_key],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "DELETE FROM invoke_scope_cache_state WHERE scope_key = ?1",
                [&alias_key],
            )
            .map_err(|error| error.to_string())?;
            continue;
        }

        tx.execute(
            "INSERT INTO invoke_scope_cache_state (
                 scope_key, db_path, images_root, scope_mode, owner_id,
                 status, generation, built_generation, updated_at
             )
             SELECT ?1, ?2, ?3, scope_mode, owner_id,
                    status, generation, built_generation, updated_at
             FROM invoke_scope_cache_state
             WHERE scope_key = ?4
             ",
            params![canonical_key, db_path, images_root, alias_key],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR IGNORE INTO invoke_scope_facet_cache (
                 scope_key, facet_type, resource_name, resource_hash, count,
                 thumbnail_path, preview_url, last_used_at, created_at, is_manual,
                 has_sidecar, is_user_override, guidance_subtype,
                 safe_thumbnail_path, thumbnail_image_id, thumbnail_is_sensitive,
                 thumbnail_sensitivity_override
             )
             SELECT ?1, facet_type, resource_name, resource_hash, count,
                    thumbnail_path, preview_url, last_used_at, created_at, is_manual,
                    has_sidecar, is_user_override, guidance_subtype,
                    safe_thumbnail_path, thumbnail_image_id, thumbnail_is_sensitive,
                    thumbnail_sensitivity_override
             FROM invoke_scope_facet_cache WHERE scope_key = ?2",
            params![canonical_key, alias_key],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR IGNORE INTO invoke_scope_collection_cache (
                 scope_key, collection_id, dynamic_thumbnail_path,
                 dynamic_safe_thumbnail_path, dynamic_thumbnail_is_sensitive,
                 dynamic_thumbnail_cached_at, dynamic_count
             )
             SELECT ?1, collection_id, dynamic_thumbnail_path,
                    dynamic_safe_thumbnail_path, dynamic_thumbnail_is_sensitive,
                    dynamic_thumbnail_cached_at, dynamic_count
             FROM invoke_scope_collection_cache WHERE scope_key = ?2",
            params![canonical_key, alias_key],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR IGNORE INTO invoke_scope_cache_dirty_items (
                 scope_key, domain, facet_type, resource_name
             )
             SELECT ?1, domain, facet_type, resource_name
             FROM invoke_scope_cache_dirty_items WHERE scope_key = ?2",
            params![canonical_key, alias_key],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "UPDATE invoke_scope_cache_control
             SET active_scope_key = ?1
             WHERE state_key = 'current' AND active_scope_key = ?2",
            params![canonical_key, alias_key],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "DELETE FROM invoke_scope_cache_state WHERE scope_key = ?1",
            [&alias_key],
        )
        .map_err(|error| error.to_string())?;
    }

    for table in ["images", "removed_images", "collections"] {
        let started = Instant::now();
        // Discover distinct aliases using the source-identity index, not wide
        // image records. Never UPDATE already-canonical rows: even assigning
        // the same value executes SQLite's row-update triggers.
        let aliases = {
            let mut statement = tx
                .prepare(&format!(
                    "SELECT DISTINCT invoke_source_id FROM {table}
                 WHERE invoke_source_id IS NOT NULL
                   AND invoke_source_id COLLATE BINARY != ?1
                   AND LOWER(RTRIM(REPLACE(invoke_source_id, '\\', '/'), '/')) = LOWER(?1)"
                ))
                .map_err(|error| error.to_string())?;
            let rows = statement
                .query_map([db_path], |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            rows
        };
        let mut updated_rows = 0;
        for alias in aliases {
            updated_rows += tx
                .execute(
                    &format!(
                        "UPDATE {table} SET invoke_source_id = ?1
                          WHERE invoke_source_id COLLATE BINARY = ?2"
                    ),
                    params![db_path, alias],
                )
                .map_err(|error| error.to_string())?;
        }
        log::info!(
            "[DB] owner identity normalization table={} updated_rows={} duration_ms={}",
            table,
            updated_rows,
            started.elapsed().as_millis()
        );
    }
    tx.execute(
        "UPDATE invoke_owner_scope_state
         SET db_path = ?1, images_root = ?2
         WHERE state_key = 'current'
           AND LOWER(RTRIM(REPLACE(db_path, '\\', '/'), '/')) = LOWER(?1)",
        params![db_path, images_root],
    )
    .map_err(|error| error.to_string())?;

    Ok(())
}

#[cfg(not(windows))]
fn canonicalize_windows_invoke_identity(
    _tx: &rusqlite::Transaction<'_>,
    _db_path: &str,
    _images_root: &str,
) -> Result<(), String> {
    Ok(())
}

fn read_scope_cache_status(
    conn: &Connection,
    scope_key: &str,
) -> Result<FacetScopeCacheStatus, String> {
    let state = conn
        .query_row(
            "SELECT status, generation, built_generation,
                    (SELECT COUNT(*) FROM invoke_scope_facet_cache f WHERE f.scope_key = s.scope_key),
                    (SELECT COUNT(*) FROM invoke_scope_collection_cache c WHERE c.scope_key = s.scope_key)
             FROM invoke_scope_cache_state s
             WHERE scope_key = ?1",
            [scope_key],
            |row| {
                let status: String = row.get(0)?;
                Ok(FacetScopeCacheStatus {
                    state: FacetScopeCacheState::from_str(&status),
                    generation: row.get(1)?,
                    built_generation: row.get(2)?,
                    facet_count: row.get(3)?,
                    collection_count: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    Ok(state.unwrap_or_default())
}

/// `stale_claims_for` is this page's claim session. A `building` claim left by another
/// session (a reload, a crash or a quit mid-repair) then plans like `dirty`: commit is
/// the only thing that clears dirty items, so they still list everything changed since
/// the last built snapshot. Every caller that gets a selective plan must start from that
/// snapshot: the owner-scope gate restores it, and the claim plans with the same session,
/// so the two always agree.
/// A full rebuild of a user's view costs minutes, so the log says why one was planned (#530).
/// The scope key holds local paths and owner ids, so it stays out of the log; the startup
/// journal's timing shows which switch it was.
fn full_scope_cache_repair(reason: &str) -> Result<InvokeScopeCacheRepairPlan, String> {
    log::info!("[OwnerCache] the view needs a full rebuild: {reason}");
    Ok(InvokeScopeCacheRepairPlan::default())
}

fn read_scope_cache_repair_plan(
    conn: &Connection,
    scope_key: &str,
    status: &FacetScopeCacheStatus,
    stale_claims_for: Option<&str>,
) -> Result<InvokeScopeCacheRepairPlan, String> {
    if status.state == FacetScopeCacheState::Ready
        && status.built_generation == Some(status.generation)
    {
        return Ok(InvokeScopeCacheRepairPlan {
            action: InvokeScopeCacheAction::Restored,
            ..Default::default()
        });
    }
    let plans_like_dirty = match (status.state, stale_claims_for) {
        (FacetScopeCacheState::Dirty, _) => true,
        // Without a snapshot there is nothing to repair selectively.
        (FacetScopeCacheState::Building, Some(session_id)) if status.facet_count > 0 => {
            let claim_session: Option<String> = conn
                .query_row(
                    "SELECT build_session_id FROM invoke_scope_cache_state WHERE scope_key = ?1",
                    [scope_key],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?
                .flatten();
            claim_session.as_deref() != Some(session_id)
        }
        _ => false,
    };
    if status.built_generation.is_none() {
        return full_scope_cache_repair("it was never built");
    }
    if !plans_like_dirty {
        return full_scope_cache_repair(match status.state {
            FacetScopeCacheState::Building if status.facet_count == 0 => {
                "a repair claimed it before it had a snapshot"
            }
            FacetScopeCacheState::Building => "this session's own repair still claims it",
            _ => "it has no usable snapshot",
        });
    }

    let mut statement = conn
        .prepare(
            "SELECT domain, facet_type, resource_name
             FROM invoke_scope_cache_dirty_items
             WHERE scope_key = ?1
             ORDER BY domain, facet_type, resource_name",
        )
        .map_err(|error| error.to_string())?;
    let rows: Vec<(String, String, String)> = statement
        .query_map([scope_key], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|error| error.to_string())?;

    if rows.is_empty() {
        return full_scope_cache_repair("it is dirty with no recorded changes");
    }
    if rows.iter().any(|(domain, _, _)| domain == "full") {
        return full_scope_cache_repair("a recorded change needs a full rebuild");
    }

    let mut resources = FacetResourceTouches::default();
    let mut facet_types = BTreeSet::new();
    let mut collections_dirty = false;
    for (domain, facet_type, resource_name) in rows {
        match domain.as_str() {
            "collections" => collections_dirty = true,
            "facet_type" if !facet_type.is_empty() => {
                facet_types.insert(facet_type);
            }
            "facet_resource" if !resource_name.trim().is_empty() => match facet_type.as_str() {
                "checkpoints" => resources.checkpoints.push(resource_name),
                "loras" => resources.loras.push(resource_name),
                "embeddings" => resources.embeddings.push(resource_name),
                "hypernetworks" => resources.hypernetworks.push(resource_name),
                "control_nets" => resources.control_nets.push(resource_name),
                "ip_adapters" => resources.ip_adapters.push(resource_name),
                "tools" => resources.tools.push(resource_name),
                _ => return full_scope_cache_repair("a change names an unknown filter"),
            },
            _ => return full_scope_cache_repair("a change has no filter or name"),
        }
    }

    Ok(InvokeScopeCacheRepairPlan {
        action: InvokeScopeCacheAction::Selective,
        resources,
        facet_types: facet_types.into_iter().collect(),
        collections_dirty,
    })
}

fn snapshot_active_scope_cache_if_ready(conn: &Connection) -> Result<(), String> {
    let active: Option<(String, String, i64, Option<i64>)> = conn
        .query_row(
            "SELECT s.scope_key, s.status, s.generation, s.built_generation
             FROM invoke_scope_cache_control control
             JOIN invoke_scope_cache_state s ON s.scope_key = control.active_scope_key
             WHERE control.state_key = 'current'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((scope_key, status, generation, built_generation)) = active else {
        return Ok(());
    };
    if status != "ready" || built_generation != Some(generation) {
        return Ok(());
    }

    conn.execute(
        "DELETE FROM invoke_scope_facet_cache WHERE scope_key = ?1",
        [&scope_key],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO invoke_scope_facet_cache (
             scope_key, facet_type, resource_name, resource_hash, count,
             thumbnail_path, preview_url, last_used_at, created_at, is_manual,
             has_sidecar, is_user_override, guidance_subtype,
             safe_thumbnail_path, thumbnail_image_id, thumbnail_is_sensitive,
             thumbnail_sensitivity_override
         )
         SELECT ?1, facet_type, resource_name, resource_hash, count,
                thumbnail_path, preview_url, last_used_at, created_at, is_manual,
                has_sidecar, is_user_override, guidance_subtype,
                safe_thumbnail_path, thumbnail_image_id, thumbnail_is_sensitive,
                thumbnail_sensitivity_override
         FROM facet_cache",
        [&scope_key],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "DELETE FROM invoke_scope_collection_cache WHERE scope_key = ?1",
        [&scope_key],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO invoke_scope_collection_cache (
             scope_key, collection_id, dynamic_thumbnail_path,
             dynamic_safe_thumbnail_path, dynamic_thumbnail_is_sensitive,
             dynamic_thumbnail_cached_at, dynamic_count
         )
         SELECT ?1, id, dynamic_thumbnail_path, dynamic_safe_thumbnail_path,
                dynamic_thumbnail_is_sensitive, dynamic_thumbnail_cached_at, dynamic_count
         FROM collections",
        [&scope_key],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

fn restore_scope_cache(conn: &Connection, scope_key: &str) -> Result<(), String> {
    conn.execute("DELETE FROM facet_cache", [])
        .map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO facet_cache (
             facet_type, resource_name, resource_hash, count, thumbnail_path,
             preview_url, last_used_at, created_at, is_manual, has_sidecar,
             is_user_override, guidance_subtype, safe_thumbnail_path,
             thumbnail_image_id, thumbnail_is_sensitive,
             thumbnail_sensitivity_override
         )
         SELECT facet_type, resource_name, resource_hash, count, thumbnail_path,
                preview_url, last_used_at, created_at, is_manual, has_sidecar,
                is_user_override, guidance_subtype, safe_thumbnail_path,
                thumbnail_image_id, thumbnail_is_sensitive,
                thumbnail_sensitivity_override
         FROM invoke_scope_facet_cache
         WHERE scope_key = ?1",
        [scope_key],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "UPDATE collections
         SET dynamic_thumbnail_path = (
                 SELECT cache.dynamic_thumbnail_path
                 FROM invoke_scope_collection_cache cache
                 WHERE cache.scope_key = ?1 AND cache.collection_id = collections.id
             ),
             dynamic_safe_thumbnail_path = (
                 SELECT cache.dynamic_safe_thumbnail_path
                 FROM invoke_scope_collection_cache cache
                 WHERE cache.scope_key = ?1 AND cache.collection_id = collections.id
             ),
             dynamic_thumbnail_is_sensitive = (
                 SELECT cache.dynamic_thumbnail_is_sensitive
                 FROM invoke_scope_collection_cache cache
                 WHERE cache.scope_key = ?1 AND cache.collection_id = collections.id
             ),
             dynamic_thumbnail_cached_at = (
                 SELECT cache.dynamic_thumbnail_cached_at
                 FROM invoke_scope_collection_cache cache
                 WHERE cache.scope_key = ?1 AND cache.collection_id = collections.id
             ),
             dynamic_count = (
                 SELECT cache.dynamic_count
                 FROM invoke_scope_collection_cache cache
                 WHERE cache.scope_key = ?1 AND cache.collection_id = collections.id
             )",
        [scope_key],
    )
    .map_err(|error| error.to_string())?;
    mask_restored_scope_thumbnails(conn)
}

/// SQL that is true when `path_column` names a thumbnail of an image the privacy mask hides.
/// Two lookups rather than one OR so each uses its own index; an OR across the columns
/// scans all images for every row. The literal guards match the partial index
/// idx_images_thumbnail_path_lookup_v1.
fn hidden_image_at(path_column: &str) -> String {
    format!(
        "(EXISTS (
             SELECT 1 FROM images i
             WHERE i.thumbnail_path IS NOT NULL AND i.thumbnail_path != ''
               AND i.thumbnail_path = {path_column}
               AND COALESCE(i.privacy_hidden, 0) != 0
         )
         OR EXISTS (
             SELECT 1 FROM images i
             WHERE i.path = {path_column}
               AND COALESCE(i.privacy_hidden, 0) != 0
         ))"
    )
}

/// The statements that bring a restored scope snapshot up to the current privacy mask,
/// in order: drop safe thumbnails that are now hidden themselves, then raise sensitivity.
fn restored_scope_mask_statements() -> [String; 4] {
    [
        format!(
            "UPDATE facet_cache
             SET safe_thumbnail_path = NULL
             WHERE safe_thumbnail_path IS NOT NULL AND safe_thumbnail_path != ''
               AND {}",
            hidden_image_at("facet_cache.safe_thumbnail_path")
        ),
        format!(
            "UPDATE facet_cache
             SET thumbnail_is_sensitive = 1
             WHERE COALESCE(thumbnail_is_sensitive, 0) = 0
               AND thumbnail_sensitivity_override IS NOT 0
               AND (
                   EXISTS (
                       SELECT 1 FROM privacy_mask_keywords k
                       WHERE LOWER(facet_cache.resource_name) LIKE '%' || k.keyword || '%'
                   )
                   OR EXISTS (
                       SELECT 1 FROM images i
                       WHERE i.id = facet_cache.thumbnail_image_id
                         AND COALESCE(i.privacy_hidden, 0) != 0
                   )
                   OR (
                       facet_cache.thumbnail_path IS NOT NULL
                       AND facet_cache.thumbnail_path != ''
                       AND {}
                   )
               )",
            hidden_image_at("facet_cache.thumbnail_path")
        ),
        format!(
            "UPDATE collections
             SET dynamic_safe_thumbnail_path = NULL
             WHERE dynamic_safe_thumbnail_path IS NOT NULL AND dynamic_safe_thumbnail_path != ''
               AND {}",
            hidden_image_at("collections.dynamic_safe_thumbnail_path")
        ),
        format!(
            "UPDATE collections
             SET dynamic_thumbnail_is_sensitive = 1
             WHERE COALESCE(dynamic_thumbnail_is_sensitive, 0) = 0
               AND dynamic_thumbnail_path IS NOT NULL AND dynamic_thumbnail_path != ''
               AND {}",
            hidden_image_at("collections.dynamic_thumbnail_path")
        ),
    ]
}

/// A scope snapshot keeps the thumbnails and sensitivity it was saved with, so a privacy
/// mask widened since then would show through it until the cache repair finishes. Bring
/// the restored rows up to the current mask; relaxing them is left to the repair.
fn mask_restored_scope_thumbnails(conn: &Connection) -> Result<(), String> {
    for sql in restored_scope_mask_statements() {
        conn.execute(&sql, []).map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Brings the live facet cache up to the current privacy mask, as for a restored snapshot.
/// A staged facet rebuild reads an older snapshot, so an image masked while it built would
/// otherwise come back as a visible facet thumbnail when the rows are swapped in (#464).
pub(crate) fn mask_facet_cache_thumbnails(conn: &Connection) -> Result<(), String> {
    for sql in restored_scope_mask_statements()
        .iter()
        .filter(|sql| sql.trim_start().starts_with("UPDATE facet_cache"))
    {
        conn.execute(sql, []).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn invoke_scope_cache_build_session_id() -> String {
    static PROCESS_ID: OnceLock<String> = OnceLock::new();
    let process = PROCESS_ID.get_or_init(|| {
        let started_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("{}-{started_at}", std::process::id())
    });
    // Each page load is its own session: after F5 the old page can no longer
    // commit or abort, so the new page must be able to take its claim over (#432).
    format!("{process}-{}", crate::db::background_work::current_page())
}

#[cfg(test)]
fn begin_active_scope_cache_build_inner(
    conn: &Connection,
) -> Result<InvokeScopeCacheBuildClaim, String> {
    begin_active_scope_cache_build_for_session_inner(conn, &invoke_scope_cache_build_session_id())
}

fn begin_active_scope_cache_build_for_session_inner(
    conn: &Connection,
    session_id: &str,
) -> Result<InvokeScopeCacheBuildClaim, String> {
    let scope_key: String = conn
        .query_row(
            "SELECT active_scope_key FROM invoke_scope_cache_control WHERE state_key = 'current'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let initial_status = read_scope_cache_status(conn, &scope_key)?;
    let cache_repair =
        read_scope_cache_repair_plan(conn, &scope_key, &initial_status, Some(session_id))?;
    let cache_status = if cache_repair.action == InvokeScopeCacheAction::Restored {
        initial_status
    } else {
        let updated = conn
            .execute(
                "UPDATE invoke_scope_cache_state
                 SET status = 'building',
                     build_session_id = ?3,
                     updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
                 WHERE scope_key = ?1
                   AND generation = ?2
                   AND (
                       status IN ('missing', 'dirty')
                       OR (status = 'building' AND COALESCE(build_session_id, '') <> ?3)
                   )",
                params![&scope_key, initial_status.generation, session_id],
            )
            .map_err(|error| error.to_string())?;
        if updated != 1 {
            return Err(
                "Invoke owner cache changed before its repair could be claimed.".to_string(),
            );
        }
        read_scope_cache_status(conn, &scope_key)?
    };

    Ok(InvokeScopeCacheBuildClaim {
        scope_key,
        generation: cache_status.generation,
        cache_status,
        cache_repair,
    })
}

#[cfg(test)]
fn commit_active_scope_cache_inner(
    conn: &Connection,
    ticket: &InvokeScopeCacheBuildTicket,
) -> Result<FacetScopeCacheStatus, String> {
    commit_active_scope_cache_for_session_inner(
        conn,
        ticket,
        &invoke_scope_cache_build_session_id(),
    )
}

fn commit_active_scope_cache_for_session_inner(
    conn: &Connection,
    ticket: &InvokeScopeCacheBuildTicket,
    session_id: &str,
) -> Result<FacetScopeCacheStatus, String> {
    let active_scope_key: String = conn
        .query_row(
            "SELECT active_scope_key FROM invoke_scope_cache_control WHERE state_key = 'current'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if active_scope_key != ticket.scope_key {
        return Err("Invoke owner cache scope changed while it was being prepared.".to_string());
    }

    let promoted = conn
        .execute(
            "UPDATE invoke_scope_cache_state
             SET status = 'ready', built_generation = ?2,
                 build_session_id = NULL,
                 updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
             WHERE scope_key = ?1
               AND status = 'building'
               AND generation = ?2
               AND build_session_id = ?3",
            params![&ticket.scope_key, ticket.generation, session_id],
        )
        .map_err(|error| error.to_string())?;
    if promoted != 1 {
        let status = read_scope_cache_status(conn, &ticket.scope_key)?;
        return Err(format!(
            "Invoke owner cache changed while it was being prepared (state: {:?}, generation: {}).",
            status.state, status.generation
        ));
    }

    conn.execute(
        "UPDATE invoke_scope_cache_control SET suppress_invalidation = 1 WHERE state_key = 'current'",
        [],
    )
    .map_err(|error| error.to_string())?;
    snapshot_active_scope_cache_if_ready(conn)?;
    conn.execute(
        "DELETE FROM invoke_scope_cache_dirty_items WHERE scope_key = ?1",
        [&ticket.scope_key],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "UPDATE invoke_scope_cache_control SET suppress_invalidation = 0 WHERE state_key = 'current'",
        [],
    )
    .map_err(|error| error.to_string())?;
    read_scope_cache_status(conn, &ticket.scope_key)
}

#[cfg(test)]
fn abort_active_scope_cache_build_inner(
    conn: &Connection,
    ticket: &InvokeScopeCacheBuildTicket,
) -> Result<FacetScopeCacheStatus, String> {
    abort_active_scope_cache_build_for_session_inner(
        conn,
        ticket,
        &invoke_scope_cache_build_session_id(),
    )
}

fn abort_active_scope_cache_build_for_session_inner(
    conn: &Connection,
    ticket: &InvokeScopeCacheBuildTicket,
    session_id: &str,
) -> Result<FacetScopeCacheStatus, String> {
    conn.execute(
        "UPDATE invoke_scope_cache_state
         SET status = 'dirty',
             build_session_id = NULL,
             updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
         WHERE scope_key = ?1
           AND status = 'building'
           AND generation = ?2
           AND build_session_id = ?3",
        params![&ticket.scope_key, ticket.generation, session_id],
    )
    .map_err(|error| error.to_string())?;
    read_scope_cache_status(conn, &ticket.scope_key)
}

fn measure_owner_preparation_stage<T>(
    stage: &'static str,
    work: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let started = Instant::now();
    let result = work();
    log::info!(
        "[DB] owner preparation operation={} stage={} database_role=ambit_local status={} duration_ms={}",
        OWNER_SCOPE_REFRESH_OPERATION,
        stage,
        if result.is_ok() { "completed" } else { "failed" },
        started.elapsed().as_millis()
    );
    crate::startup_log::owner_stage(
        stage,
        result.is_ok(),
        started.elapsed().as_millis().min(u64::MAX as u128) as u64,
    );
    result
}

#[cfg(test)]
fn refresh_invoke_owner_scope_inner(
    conn: &rusqlite::Connection,
    input: &InvokeOwnerScopeInput,
) -> Result<InvokeOwnerScopeRefreshResult, String> {
    refresh_invoke_owner_scope_for_session_inner(
        conn,
        input,
        &invoke_scope_cache_build_session_id(),
    )
}

fn refresh_invoke_owner_scope_for_session_inner(
    conn: &rusqlite::Connection,
    input: &InvokeOwnerScopeInput,
    session_id: &str,
) -> Result<InvokeOwnerScopeRefreshResult, String> {
    let db_path = normalize_invoke_root(&input.db_path);
    let images_root = normalize_invoke_root(&input.images_root);
    if db_path.is_empty() || images_root.is_empty() {
        return Err("InvokeAI database path and images root are required".to_string());
    }

    let owner_id = input
        .owner_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if input.mode == InvokeOwnerScopeMode::Owner && owner_id.is_none() {
        return Err("Owner scope requires a non-empty owner ID".to_string());
    }

    let (_busy_timeout, tx) =
        begin_owner_preparation_transaction(conn, OWNER_SCOPE_REFRESH_OPERATION)?;
    measure_owner_preparation_stage("cache-snapshot", || {
        snapshot_active_scope_cache_if_ready(&tx)
    })?;
    tx.execute(
        "UPDATE invoke_scope_cache_control SET suppress_invalidation = 1 WHERE state_key = 'current'",
        [],
    )
    .map_err(|error| error.to_string())?;
    measure_owner_preparation_stage("identity-normalization", || {
        canonicalize_windows_invoke_identity(&tx, &db_path, &images_root)
    })?;
    let previous: Option<(String, String, String, Option<String>)> = tx
        .query_row(
            "SELECT db_path, images_root, scope_mode, owner_id
             FROM invoke_owner_scope_state
             WHERE state_key = 'current'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let next = (
        db_path.clone(),
        images_root.clone(),
        input.mode.as_str().to_string(),
        owner_id.map(str::to_string),
    );
    let scope_key = invoke_scope_cache_key(&db_path, input.mode, owner_id);
    tx.execute(
        "INSERT INTO invoke_scope_cache_state (
             scope_key, db_path, images_root, scope_mode, owner_id,
             status, generation, built_generation, updated_at
         ) VALUES (
             ?1, ?2, ?3, ?4, ?5, 'missing', 0, NULL,
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
         )
         ON CONFLICT(scope_key) DO UPDATE SET
             db_path = excluded.db_path,
             images_root = excluded.images_root,
             scope_mode = excluded.scope_mode,
             owner_id = excluded.owner_id",
        params![
            scope_key,
            db_path,
            images_root,
            input.mode.as_str(),
            owner_id
        ],
    )
    .map_err(|error| error.to_string())?;
    if !input.force_refresh && previous.as_ref() == Some(&next) {
        let status = read_scope_cache_status(&tx, &scope_key)?;
        let cache_repair =
            read_scope_cache_repair_plan(&tx, &scope_key, &status, Some(session_id))?;
        if cache_repair.action != InvokeScopeCacheAction::Full {
            measure_owner_preparation_stage("cache-restore", || {
                restore_scope_cache(&tx, &scope_key)
            })?;
        }
        tx.execute(
            "UPDATE invoke_scope_cache_control
             SET active_scope_key = ?1, suppress_invalidation = 0
             WHERE state_key = 'current'",
            [&scope_key],
        )
        .map_err(|error| error.to_string())?;
        measure_owner_preparation_stage("commit", || tx.commit().map_err(|e| e.to_string()))?;
        return Ok(InvokeOwnerScopeRefreshResult {
            cache_repair,
            cache_status: status,
            ..Default::default()
        });
    }

    let source_changed = previous
        .as_ref()
        .is_none_or(|(previous_db, previous_root, _, _)| {
            previous_db != &db_path || previous_root != &images_root
        });
    let mut source_assignments = 0;
    if source_changed {
        let invoke_source_path_matches_root = literal_invoke_images_prefix_sql("path", "?2");
        for table in ["images", "removed_images"] {
            source_assignments += tx
                .execute(
                    &format!(
                        "UPDATE {table}
                     SET invoke_source_id = ?1,
                         invoke_scope_hidden = 0
                     WHERE invoke_source_id IS NULL
                       AND {invoke_source_path_matches_root}"
                    ),
                    params![&db_path, &images_root],
                )
                .map_err(|error| error.to_string())?;
        }
        if source_assignments > 0 {
            // Reclassifying rows changes which logical sources can see them. Any
            // previously prepared projection may therefore be stale, including a
            // target scope that was prepared before this source became active.
            tx.execute(
                "UPDATE invoke_scope_cache_state
                 SET status = 'dirty', generation = generation + 1,
                     updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
                 WHERE status IN ('ready', 'building')",
                [],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "INSERT OR IGNORE INTO invoke_scope_cache_dirty_items (
                     scope_key, domain, facet_type, resource_name
                 )
                 SELECT scope_key, 'full', '', '' FROM invoke_scope_cache_state",
                [],
            )
            .map_err(|error| error.to_string())?;
        }
    }

    let active_updated = 0;
    let removed_updated = 0;
    tx.execute(
        "INSERT INTO invoke_owner_scope_state (
             state_key, db_path, images_root, scope_mode, owner_id, boards_verified, updated_at
         ) VALUES (
             'current', ?1, ?2, ?3, ?4,
             CASE WHEN ?3 = 'owner' THEN 0 ELSE 1 END,
             CAST(strftime('%s', 'now') AS INTEGER) * 1000
         )
         ON CONFLICT(state_key) DO UPDATE SET
             boards_verified = CASE
                 WHEN excluded.scope_mode != 'owner' THEN 1
                 WHEN invoke_owner_scope_state.db_path = excluded.db_path
                  AND invoke_owner_scope_state.scope_mode = excluded.scope_mode
                  AND invoke_owner_scope_state.owner_id IS excluded.owner_id
                 THEN invoke_owner_scope_state.boards_verified
                 ELSE 0
             END,
             db_path = excluded.db_path,
             images_root = excluded.images_root,
             scope_mode = excluded.scope_mode,
             owner_id = excluded.owner_id,
             updated_at = excluded.updated_at",
        params![db_path, images_root, input.mode.as_str(), owner_id],
    )
    .map_err(|e| e.to_string())?;

    let cache_status = read_scope_cache_status(&tx, &scope_key)?;
    // The claim plans with this session too, so a stale claim repaired selectively
    // always starts from the snapshot restored here, never from another scope's live rows.
    let cache_repair =
        read_scope_cache_repair_plan(&tx, &scope_key, &cache_status, Some(session_id))?;
    if cache_repair.action != InvokeScopeCacheAction::Full {
        measure_owner_preparation_stage("cache-restore", || restore_scope_cache(&tx, &scope_key))?;
    }
    tx.execute(
        "UPDATE invoke_scope_cache_control
         SET active_scope_key = ?1, suppress_invalidation = 0
         WHERE state_key = 'current'",
        [&scope_key],
    )
    .map_err(|error| error.to_string())?;

    measure_owner_preparation_stage("commit", || tx.commit().map_err(|e| e.to_string()))?;

    Ok(InvokeOwnerScopeRefreshResult {
        changed: previous.as_ref() != Some(&next),
        active_updated,
        removed_updated,
        cache_status,
        cache_repair,
    })
}

fn replace_invoke_image_references_inner(
    conn: &rusqlite::Connection,
    reference_sets: &[InvokeImageReferenceSet],
) -> Result<InvokeImageReferenceReplaceResult, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let _hold = crate::db::write_hold::WriteHold::begin("invoke.replace_image_references");
    let mut result = InvokeImageReferenceReplaceResult::default();

    {
        let mut source_exists = tx
            .prepare_cached(
                "SELECT 1 FROM images WHERE id = ?1
                 UNION ALL
                 SELECT 1 FROM removed_images WHERE id = ?1
                 LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut delete_existing = tx
            .prepare_cached("DELETE FROM invoke_image_references WHERE source_image_id = ?1")
            .map_err(|e| e.to_string())?;
        let mut insert_reference = tx
            .prepare_cached(
                "INSERT OR IGNORE INTO invoke_image_references (
                    source_image_id,
                    role,
                    target_invoke_image_name,
                    target_image_id
                 ) VALUES (
                    ?1,
                    ?2,
                    ?3,
                    (
                        SELECT CASE WHEN COUNT(*) = 1 THEN MIN(id) ELSE NULL END
                        FROM images
                        WHERE invoke_image_name = ?3
                    )
                 )",
            )
            .map_err(|e| e.to_string())?;

        for reference_set in reference_sets {
            let source_image_id = normalize_image_identity_path(&reference_set.source_image_id);
            if !source_exists
                .exists(params![&source_image_id])
                .map_err(|e| e.to_string())?
            {
                result.skipped_missing_sources += 1;
                continue;
            }

            delete_existing
                .execute(params![&source_image_id])
                .map_err(|e| e.to_string())?;

            for reference in &reference_set.references {
                if reference.target_invoke_image_name.trim().is_empty() {
                    return Err("InvokeAI reference image names cannot be blank".to_string());
                }

                result.references_written += insert_reference
                    .execute(params![
                        &source_image_id,
                        reference.role.as_str(),
                        &reference.target_invoke_image_name,
                    ])
                    .map_err(|e| e.to_string())?;
            }

            result.sources_replaced += 1;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

fn normalize_image_identity_path(path: &str) -> String {
    path.replace('\\', "/")
}

fn alternate_windows_identity_path(path: &str) -> String {
    let normalized = normalize_image_identity_path(path);
    if let Some(rest) = normalized.strip_prefix("//?/UNC/") {
        return format!("//{rest}");
    }
    if let Some(rest) = normalized.strip_prefix("//?/") {
        return rest.to_string();
    }
    if let Some(rest) = normalized.strip_prefix("//") {
        return format!("//?/UNC/{rest}");
    }
    if normalized.as_bytes().get(1) == Some(&b':') {
        return format!("//?/{normalized}");
    }
    normalized
}

fn preserve_source_identity_prefix(source_id: &str, requested_target: &str) -> String {
    let source_id = normalize_image_identity_path(source_id);
    let requested_target = normalize_image_identity_path(requested_target);

    if source_id.starts_with("//?/UNC/") && !requested_target.starts_with("//?/UNC/") {
        if let Some(rest) = requested_target.strip_prefix("//") {
            return format!("//?/UNC/{rest}");
        }
    }
    if source_id.starts_with("//?/") && !requested_target.starts_with("//?/") {
        return format!("//?/{requested_target}");
    }

    requested_target
}

fn move_image_path_identities_inner(
    conn: &rusqlite::Connection,
    moves: &[ImagePathIdentityMove],
) -> Result<ImagePathIdentityMoveResult, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let _hold = crate::db::write_hold::WriteHold::begin("images.move_path_identities");
    tx.execute_batch("PRAGMA defer_foreign_keys = ON;")
        .map_err(|e| e.to_string())?;

    let mut result = ImagePathIdentityMoveResult {
        moved: 0,
        skipped_target_exists: 0,
        skipped_source_missing: 0,
    };

    {
        let mut target_exists = tx
            .prepare_cached(
                "SELECT 1 FROM images
                 WHERE id = ?1 OR id = ?2 OR path = ?1 OR path = ?2
                 LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut source_identity = tx
            .prepare_cached(
                "SELECT id, path, thumbnail_path FROM images
                 WHERE id = ?1 OR id = ?2 OR path = ?1 OR path = ?2
                 LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut update_image = tx
            .prepare_cached(
                "UPDATE images
                 SET id = ?1,
                     path = ?1,
                     thumbnail_path = COALESCE(NULLIF(?2, ''), thumbnail_path),
                     thumbnail_source = CASE
                         WHEN NULLIF(?2, '') IS NULL THEN thumbnail_source
                         ELSE ?3
                     END,
                     is_missing = 0
                 WHERE id = ?4",
            )
            .map_err(|e| e.to_string())?;
        let mut update_collections = tx
            .prepare_cached("UPDATE collection_images SET image_id = ?1 WHERE image_id = ?2")
            .map_err(|e| e.to_string())?;
        let mut update_loras = tx
            .prepare_cached("UPDATE image_loras SET image_id = ?1 WHERE image_id = ?2")
            .map_err(|e| e.to_string())?;
        let mut update_embeddings = tx
            .prepare_cached("UPDATE image_embeddings SET image_id = ?1 WHERE image_id = ?2")
            .map_err(|e| e.to_string())?;
        let mut update_hypernetworks = tx
            .prepare_cached("UPDATE image_hypernetworks SET image_id = ?1 WHERE image_id = ?2")
            .map_err(|e| e.to_string())?;
        let mut update_controlnets = tx
            .prepare_cached("UPDATE image_controlnets SET image_id = ?1 WHERE image_id = ?2")
            .map_err(|e| e.to_string())?;
        let mut update_ipadapters = tx
            .prepare_cached("UPDATE image_ipadapters SET image_id = ?1 WHERE image_id = ?2")
            .map_err(|e| e.to_string())?;
        let mut update_facet_thumbnail_image = tx
            .prepare_cached(
                "UPDATE facet_cache SET thumbnail_image_id = ?1 WHERE thumbnail_image_id = ?2",
            )
            .map_err(|e| e.to_string())?;
        let mut update_facet_thumbnail_path = tx
            .prepare_cached(
                "UPDATE facet_cache
                 SET thumbnail_path = ?1
                 WHERE thumbnail_path = ?2
                    OR thumbnail_path = ?3
                    OR (?4 IS NOT NULL AND thumbnail_path = ?4)",
            )
            .map_err(|e| e.to_string())?;
        let mut update_facet_safe_thumbnail_path = tx
            .prepare_cached(
                "UPDATE facet_cache
                 SET safe_thumbnail_path = ?1
                 WHERE safe_thumbnail_path = ?2
                    OR safe_thumbnail_path = ?3
                    OR (?4 IS NOT NULL AND safe_thumbnail_path = ?4)",
            )
            .map_err(|e| e.to_string())?;
        let mut update_collection_dynamic_thumbnail_path = tx
            .prepare_cached(
                "UPDATE collections
                 SET dynamic_thumbnail_path = ?1
                 WHERE dynamic_thumbnail_path = ?2
                    OR dynamic_thumbnail_path = ?3
                    OR (?4 IS NOT NULL AND dynamic_thumbnail_path = ?4)",
            )
            .map_err(|e| e.to_string())?;
        let mut update_collection_dynamic_safe_thumbnail_path = tx
            .prepare_cached(
                "UPDATE collections
                 SET dynamic_safe_thumbnail_path = ?1
                 WHERE dynamic_safe_thumbnail_path = ?2
                    OR dynamic_safe_thumbnail_path = ?3
                    OR (?4 IS NOT NULL AND dynamic_safe_thumbnail_path = ?4)",
            )
            .map_err(|e| e.to_string())?;
        let mut update_model_thumbnail_path = tx
            .prepare_cached(
                "UPDATE models
                 SET thumbnail_path = ?1
                 WHERE thumbnail_path = ?2
                    OR thumbnail_path = ?3
                    OR (?4 IS NOT NULL AND thumbnail_path = ?4)",
            )
            .map_err(|e| e.to_string())?;

        for item in moves {
            let requested_old_id = normalize_image_identity_path(&item.old_id);
            let requested_new_id = normalize_image_identity_path(&item.new_id);
            if requested_old_id == requested_new_id {
                continue;
            }

            let alternate_old_id = alternate_windows_identity_path(&requested_old_id);

            let source_row = source_identity
                .query_row(params![&requested_old_id, &alternate_old_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })
                .optional()
                .map_err(|e| e.to_string())?;
            let Some((old_id, source_path, source_thumbnail_path)) = source_row else {
                result.skipped_source_missing += 1;
                continue;
            };
            let new_id = preserve_source_identity_prefix(&old_id, &requested_new_id);
            let alternate_new_id = alternate_windows_identity_path(&new_id);
            let has_target = target_exists
                .exists(params![&new_id, &alternate_new_id])
                .map_err(|e| e.to_string())?;
            if has_target {
                result.skipped_target_exists += 1;
                continue;
            }
            let old_path = normalize_image_identity_path(&source_path);
            let old_thumbnail_path = source_thumbnail_path
                .as_deref()
                .map(normalize_image_identity_path);

            let thumbnail_path = item
                .thumbnail_path
                .as_deref()
                .map(normalize_image_identity_path);

            update_image
                .execute(params![
                    &new_id,
                    thumbnail_path,
                    item.thumbnail_source.as_deref(),
                    &old_id
                ])
                .map_err(|e| e.to_string())?;
            update_collections
                .execute(params![&new_id, &old_id])
                .map_err(|e| e.to_string())?;
            update_loras
                .execute(params![&new_id, &old_id])
                .map_err(|e| e.to_string())?;
            update_embeddings
                .execute(params![&new_id, &old_id])
                .map_err(|e| e.to_string())?;
            update_hypernetworks
                .execute(params![&new_id, &old_id])
                .map_err(|e| e.to_string())?;
            update_controlnets
                .execute(params![&new_id, &old_id])
                .map_err(|e| e.to_string())?;
            update_ipadapters
                .execute(params![&new_id, &old_id])
                .map_err(|e| e.to_string())?;
            update_facet_thumbnail_image
                .execute(params![&new_id, &old_id])
                .map_err(|e| e.to_string())?;

            if let Some(new_thumbnail_path) = thumbnail_path.as_deref() {
                update_model_thumbnail_path
                    .execute(params![
                        new_thumbnail_path,
                        &old_id,
                        &old_path,
                        old_thumbnail_path.as_deref()
                    ])
                    .map_err(|e| e.to_string())?;
                update_facet_thumbnail_path
                    .execute(params![
                        new_thumbnail_path,
                        &old_id,
                        &old_path,
                        old_thumbnail_path.as_deref()
                    ])
                    .map_err(|e| e.to_string())?;
                update_facet_safe_thumbnail_path
                    .execute(params![
                        new_thumbnail_path,
                        &old_id,
                        &old_path,
                        old_thumbnail_path.as_deref()
                    ])
                    .map_err(|e| e.to_string())?;
                update_collection_dynamic_thumbnail_path
                    .execute(params![
                        new_thumbnail_path,
                        &old_id,
                        &old_path,
                        old_thumbnail_path.as_deref()
                    ])
                    .map_err(|e| e.to_string())?;
                update_collection_dynamic_safe_thumbnail_path
                    .execute(params![
                        new_thumbnail_path,
                        &old_id,
                        &old_path,
                        old_thumbnail_path.as_deref()
                    ])
                    .map_err(|e| e.to_string())?;
            }

            result.moved += 1;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

fn mark_image_path_identities_missing_inner(
    conn: &rusqlite::Connection,
    ids: &[String],
) -> Result<usize, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let _hold = crate::db::write_hold::WriteHold::begin("images.mark_path_identities_missing");
    let mut marked = 0;
    let mut seen = BTreeSet::new();

    {
        let mut mark_missing = tx
            .prepare_cached(
                "UPDATE images
                 SET is_missing = 1
                 WHERE is_missing = 0
                   AND (id = ?1 OR id = ?2 OR path = ?1 OR path = ?2)",
            )
            .map_err(|e| e.to_string())?;

        for id in ids {
            let normalized = normalize_image_identity_path(id);
            let alternate = alternate_windows_identity_path(&normalized);
            let identity_key = if normalized.starts_with("//?/") {
                alternate.clone()
            } else {
                normalized.clone()
            };
            if !seen.insert(identity_key) {
                continue;
            }

            marked += mark_missing
                .execute(params![&normalized, &alternate])
                .map_err(|e| e.to_string())?;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(marked)
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn refresh_privacy_mask_index(
    app: AppHandle,
    masked_keywords: Vec<String>,
) -> Result<PrivacyMaskRefreshResult, String> {
    run_blocking(app, move |conn| {
        refresh_privacy_mask_index_for_conn(conn, &masked_keywords)
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn refresh_invoke_owner_scope(
    app: AppHandle,
    input: InvokeOwnerScopeInput,
) -> Result<InvokeOwnerScopeRefreshResult, String> {
    // Read at entry, like the stop epoch: a call that waited on the lock across a reload
    // still belongs to the page that made it.
    let session_id = invoke_scope_cache_build_session_id();
    let entered = Instant::now();
    run_blocking(app, move |conn| {
        let connection_ms = entered.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let _coordinator = wait_for_facet_builds_before_visibility(connection_ms)?;
        refresh_invoke_owner_scope_for_session_inner(conn, &input, &session_id)
    })
    .await
}

/// Takes the facet build lock for the visibility refresh, and records the two waits that come
/// before its transaction: reaching a database connection, and the facet build lock with the
/// caller holding it. The journal had no record of either (#578).
fn wait_for_facet_builds_before_visibility(
    connection_ms: u64,
) -> Result<std::sync::MutexGuard<'static, ()>, String> {
    crate::startup_log::owner_stage("visibility-connection", true, connection_ms);
    let (guard, wait) = crate::db::facets::lock_facet_builds_observed("owner visibility");
    crate::startup_log::owner_facet_wait(guard.is_ok(), wait);
    log::info!(
        "[DB] owner visibility wait operation={} status={} connection_ms={} facet_wait_ms={} {}",
        OWNER_SCOPE_REFRESH_OPERATION,
        if guard.is_ok() { "completed" } else { "failed" },
        connection_ms,
        wait.waited_ms,
        crate::db::facets::facet_lock_wait_log_fields(&wait)
    );
    guard
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn set_invoke_board_verification(
    app: AppHandle,
    db_path: String,
    owner_id: String,
    verified: bool,
) -> Result<(), String> {
    run_blocking(app, move |conn| {
        let db_path = normalize_invoke_root(&db_path);
        let owner_id = owner_id.trim();
        if db_path.is_empty() || owner_id.is_empty() {
            return Err("InvokeAI database path and owner ID are required".to_string());
        }
        let updated = conn
            .execute(
                "UPDATE invoke_owner_scope_state
                 SET boards_verified = ?3,
                     updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
                 WHERE state_key = 'current'
                   AND scope_mode = 'owner'
                   AND owner_id = ?2
                   AND (
                       db_path = ?1
                       OR LOWER(RTRIM(REPLACE(db_path, '\\', '/'), '/'))
                          = LOWER(RTRIM(REPLACE(?1, '\\', '/'), '/'))
                   )",
                params![db_path, owner_id, verified],
            )
            .map_err(|error| error.to_string())?;
        if updated != 1 {
            return Err(
                "InvokeAI board verification no longer matches the active owner scope".to_string(),
            );
        }
        Ok(())
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn begin_active_invoke_scope_cache_build(
    app: AppHandle,
) -> Result<InvokeScopeCacheBuildClaim, String> {
    // Read at entry: an old page's call that waited on the lock must not claim as the new page.
    let session_id = invoke_scope_cache_build_session_id();
    run_blocking(app, move |conn| {
        let _coordinator = crate::db::facets::lock_facet_builds("owner cache claim")?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let _hold = crate::db::write_hold::WriteHold::begin("owner_cache.begin_build");
        let claim = begin_active_scope_cache_build_for_session_inner(&tx, &session_id)?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(claim)
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn abort_active_invoke_scope_cache_build(
    app: AppHandle,
    ticket: InvokeScopeCacheBuildTicket,
) -> Result<FacetScopeCacheStatus, String> {
    // Read at entry: an old page's late abort must not release the new page's claim.
    let session_id = invoke_scope_cache_build_session_id();
    run_blocking(app, move |conn| {
        let _coordinator = crate::db::facets::lock_facet_builds("owner cache abort")?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let _hold = crate::db::write_hold::WriteHold::begin("owner_cache.abort_build");
        let status = abort_active_scope_cache_build_for_session_inner(&tx, &ticket, &session_id)?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(status)
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn commit_active_invoke_scope_cache(
    app: AppHandle,
    ticket: InvokeScopeCacheBuildTicket,
) -> Result<FacetScopeCacheStatus, String> {
    // Read at entry: an old page's commit that waited on the lock must not commit as the new page.
    let session_id = invoke_scope_cache_build_session_id();
    run_blocking(app, move |conn| {
        let _coordinator = crate::db::facets::lock_facet_builds("owner cache commit")?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let _hold = crate::db::write_hold::WriteHold::begin("owner_cache.commit");
        let status = commit_active_scope_cache_for_session_inner(&tx, &ticket, &session_id)?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(status)
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn save_images_batch(
    app: AppHandle,
    images: Vec<ImageRecord>,
) -> Result<SavedImagesResult, String> {
    // No retry: the immediate transaction already waits out a write hold on the busy timeout.
    run_blocking(app, move |conn| save_images_batch_inner(conn, &images)).await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn reconcile_invoke_owner_inventory(
    app: AppHandle,
    input: InvokeImageOwnerInventoryInput,
) -> Result<InvokeImageSourceReconcileResult, String> {
    run_blocking(app, move |conn| {
        reconcile_invoke_owner_inventory_after_facet_builds(conn, &input)
    })
    .await
}

/// Waits for a running facet build, then reconciles. Logs a long wait: an owner switch's source
/// repair can queue here behind a facet build (#533).
fn reconcile_invoke_owner_inventory_after_facet_builds(
    conn: &rusqlite::Connection,
    input: &InvokeImageOwnerInventoryInput,
) -> Result<InvokeImageSourceReconcileResult, String> {
    let _coordinator =
        crate::db::facets::lock_facet_builds_unless_stopped("owner inventory", None)?;
    reconcile_invoke_owner_inventory_inner(conn, input)
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn reconcile_invoke_image_sources(
    app: AppHandle,
    updates: Vec<InvokeImageSourceUpdate>,
) -> Result<InvokeImageSourceReconcileResult, String> {
    run_blocking(app, move |conn| {
        let max_retries = 5;
        let mut retry_delay_ms = 100;

        for attempt in 0..max_retries {
            let result = reconcile_invoke_image_sources_inner(conn, &updates);

            match result {
                Ok(result) => return Ok(result),
                Err(e) if e.contains("database is locked") && attempt < max_retries - 1 => {
                    std::thread::sleep(std::time::Duration::from_millis(retry_delay_ms));
                    retry_delay_ms *= 2;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }

        Err("Failed to reconcile InvokeAI image sources after max retries".to_string())
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn replace_invoke_image_references(
    app: AppHandle,
    reference_sets: Vec<InvokeImageReferenceSet>,
) -> Result<InvokeImageReferenceReplaceResult, String> {
    run_blocking(app, move |conn| {
        let max_retries = 5;
        let mut retry_delay_ms = 100;

        for attempt in 0..max_retries {
            let result = replace_invoke_image_references_inner(conn, &reference_sets);

            match result {
                Ok(result) => return Ok(result),
                Err(e) if e.contains("database is locked") && attempt < max_retries - 1 => {
                    std::thread::sleep(std::time::Duration::from_millis(retry_delay_ms));
                    retry_delay_ms *= 2;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }

        Err("Failed to replace InvokeAI image references after max retries".to_string())
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn move_image_path_identities(
    app: AppHandle,
    moves: Vec<ImagePathIdentityMove>,
) -> Result<ImagePathIdentityMoveResult, String> {
    run_blocking(app, move |conn| {
        let max_retries = 5;
        let mut retry_delay_ms = 100;

        for attempt in 0..max_retries {
            let result = move_image_path_identities_inner(conn, &moves);

            match result {
                Ok(result) => return Ok(result),
                Err(e) if e.contains("database is locked") && attempt < max_retries - 1 => {
                    std::thread::sleep(std::time::Duration::from_millis(retry_delay_ms));
                    retry_delay_ms *= 2;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }

        Err("Failed to move image paths after max retries".to_string())
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn mark_image_path_identities_missing(
    app: AppHandle,
    ids: Vec<String>,
) -> Result<usize, String> {
    run_blocking(app, move |conn| {
        let max_retries = 5;
        let mut retry_delay_ms = 100;

        for attempt in 0..max_retries {
            let result = mark_image_path_identities_missing_inner(conn, &ids);

            match result {
                Ok(marked) => return Ok(marked),
                Err(e) if e.contains("database is locked") && attempt < max_retries - 1 => {
                    std::thread::sleep(std::time::Duration::from_millis(retry_delay_ms));
                    retry_delay_ms *= 2;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }

        Err("Failed to mark missing image paths after max retries".to_string())
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn get_image_count_for_path_prefix(app: AppHandle, path: String) -> Result<i64, String> {
    run_blocking(app, move |conn| {
        let normalized = path.trim_end_matches(['/', '\\']);
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM scoped_images
                 WHERE invoke_scope_hidden = 0 AND (path LIKE ? OR path LIKE ?)",
                params![format!("{}/%", normalized), format!("{}\\%", normalized)],
                |r| r.get(0),
            )
            .unwrap_or(0);
        Ok(count)
    })
    .await
}

fn reconcile_invoke_board_snapshot_inner(
    conn: &rusqlite::Connection,
    input: &InvokeBoardSnapshotInput,
) -> Result<InvokeBoardSnapshotResult, String> {
    let db_path = normalize_invoke_root(input.db_path.trim());
    if db_path.is_empty() {
        return Err("InvokeAI database path is required".to_string());
    }
    let owner_id = input
        .owner_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if input.mode == InvokeOwnerScopeMode::Owner && owner_id.is_none() {
        return Err("Owner board reconciliation requires an owner ID".to_string());
    }
    if matches!(input.mode, InvokeOwnerScopeMode::Unselected) {
        return Err("Boards cannot be reconciled before an owner scope is selected".to_string());
    }

    if input.ownership_only {
        if input.reconcile_memberships
            || input.delete_missing_collections
            || !input.memberships.is_empty()
        {
            return Err("Ownership-only board reconciliation cannot change memberships or delete collections".to_string());
        }
        if !matches!(
            input.mode,
            InvokeOwnerScopeMode::All | InvokeOwnerScopeMode::Legacy
        ) {
            return Err(
                "Ownership-only board reconciliation requires an all-owner catalog".to_string(),
            );
        }
    }

    let (_busy_timeout, tx) =
        begin_owner_preparation_transaction(conn, BOARD_SNAPSHOT_RECONCILIATION_OPERATION)?;
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS temp_invoke_board_snapshot (
             board_id TEXT PRIMARY KEY,
             board_name TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             owner_id TEXT
         ) WITHOUT ROWID;
         CREATE TEMP TABLE IF NOT EXISTS temp_invoke_board_membership_snapshot (
             image_name TEXT PRIMARY KEY,
             board_id TEXT NOT NULL
         ) WITHOUT ROWID;
         DELETE FROM temp_invoke_board_snapshot;
         DELETE FROM temp_invoke_board_membership_snapshot;",
    )
    .map_err(|error| error.to_string())?;

    {
        let mut insert_board = tx
            .prepare_cached(
                "INSERT INTO temp_invoke_board_snapshot (
                     board_id, board_name, created_at, owner_id
                 ) VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|error| error.to_string())?;
        for board in &input.boards {
            let board_id = board.id.trim();
            if board_id.is_empty() {
                return Err("InvokeAI board IDs cannot be empty".to_string());
            }
            insert_board
                .execute(params![
                    board_id,
                    board.name,
                    board.created_at,
                    board
                        .owner_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                ])
                .map_err(|error| error.to_string())?;
        }
    }
    if input.reconcile_memberships {
        let mut insert_membership = tx
            .prepare_cached(
                "INSERT INTO temp_invoke_board_membership_snapshot (image_name, board_id)
                 VALUES (?1, ?2)",
            )
            .map_err(|error| error.to_string())?;
        for membership in &input.memberships {
            let image_name = membership.image_name.trim();
            let board_id = membership.board_id.trim();
            if image_name.is_empty() || board_id.is_empty() {
                return Err("InvokeAI board memberships cannot contain empty IDs".to_string());
            }
            insert_membership
                .execute(params![image_name, board_id])
                .map_err(|error| error.to_string())?;
        }
    }

    let source_match = invoke_source_match_sql();
    if input.ownership_only {
        // Refresh only imported boards already bound to this source. IDs alone
        // cannot authorize adopting local collections or retargeting another DB.
        let collections_updated = tx
            .execute(
                &format!(
                    "UPDATE collections
                 SET invoke_owner_id = (
                         SELECT owner_id FROM temp_invoke_board_snapshot snapshot
                         WHERE snapshot.board_id = collections.id
                     ),
                     invoke_board_verified = 1,
                     invoke_source_present = 1
                 WHERE source = 'invoke' AND {source_match}
                   AND EXISTS (
                       SELECT 1 FROM temp_invoke_board_snapshot snapshot
                       WHERE snapshot.board_id = collections.id
                         AND (collections.invoke_owner_id IS NOT snapshot.owner_id
                              OR collections.invoke_board_verified IS NOT 1
                              OR collections.invoke_source_present IS NOT 1)
                   )"
                ),
                [&db_path],
            )
            .map_err(|error| error.to_string())?;
        let missing_updated = tx
            .execute(
                &format!(
                    "UPDATE collections SET invoke_source_present = 0
                 WHERE source = 'invoke' AND {source_match}
                   AND invoke_source_present IS NOT 0
                   AND NOT EXISTS (
                       SELECT 1 FROM temp_invoke_board_snapshot snapshot
                       WHERE snapshot.board_id = collections.id
                   )"
                ),
                [&db_path],
            )
            .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        return Ok(InvokeBoardSnapshotResult {
            collections_updated: collections_updated + missing_updated,
            ..Default::default()
        });
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as i64;
    let has_collection_updated_at = {
        let mut statement = tx
            .prepare("PRAGMA table_info(collections)")
            .map_err(|error| error.to_string())?;
        let columns = statement
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        columns.iter().any(|column| column == "updated_at")
    };
    let upsert_boards_sql = if has_collection_updated_at {
        "INSERT INTO collections (
             id, name, is_archived, is_pinned, created_at, source,
             invoke_owner_id, invoke_source_id, invoke_board_verified,
             invoke_source_name, invoke_source_present, updated_at
         )
         SELECT board_id, board_name, 0, 0, created_at, 'invoke', owner_id, ?1, 1,
                board_name, 1, ?2
         FROM temp_invoke_board_snapshot
         WHERE 1 = 1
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
             invoke_board_verified = 1,
             invoke_source_name = excluded.invoke_source_name,
             invoke_source_present = 1,
             updated_at = CASE
                 WHEN collections.invoke_source_name IS NULL
                  AND collections.source IS 'invoke'
                  AND collections.invoke_owner_id IS excluded.invoke_owner_id
                  AND collections.invoke_source_id IS excluded.invoke_source_id
                  AND collections.invoke_board_verified IS 1
                  AND collections.invoke_source_present IS 1
                 THEN collections.updated_at
                 ELSE MAX(COALESCE(collections.updated_at, 0) + 1, excluded.updated_at)
             END
         WHERE (
                collections.invoke_source_name IS NOT NULL
                AND collections.name = collections.invoke_source_name
                AND collections.name IS NOT excluded.name
             )
            OR (collections.invoke_name_overridden = 0 AND (
                collections.invoke_source_id IS NULL
                OR collections.invoke_source_name IS NULL
                OR collections.name IS NOT collections.invoke_source_name
            ))
            OR collections.source IS NOT 'invoke'
            OR collections.invoke_owner_id IS NOT excluded.invoke_owner_id
            OR collections.invoke_source_id IS NOT excluded.invoke_source_id
            OR collections.invoke_board_verified IS NOT 1
            OR collections.invoke_source_name IS NOT excluded.invoke_source_name
            OR collections.invoke_source_present IS NOT 1"
    } else {
        "INSERT INTO collections (
             id, name, is_archived, is_pinned, created_at, source,
             invoke_owner_id, invoke_source_id, invoke_board_verified,
             invoke_source_name, invoke_source_present
         )
         SELECT board_id, board_name, 0, 0, created_at, 'invoke', owner_id, ?1, 1,
                board_name, 1
         FROM temp_invoke_board_snapshot
         WHERE 1 = 1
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
             invoke_board_verified = 1,
             invoke_source_name = excluded.invoke_source_name,
             invoke_source_present = 1
         WHERE (
                collections.invoke_source_name IS NOT NULL
                AND collections.name = collections.invoke_source_name
                AND collections.name IS NOT excluded.name
             )
            OR (collections.invoke_name_overridden = 0 AND (
                collections.invoke_source_id IS NULL
                OR collections.invoke_source_name IS NULL
                OR collections.name IS NOT collections.invoke_source_name
            ))
            OR collections.source IS NOT 'invoke'
            OR collections.invoke_owner_id IS NOT excluded.invoke_owner_id
            OR collections.invoke_source_id IS NOT excluded.invoke_source_id
            OR collections.invoke_board_verified IS NOT 1
            OR collections.invoke_source_name IS NOT excluded.invoke_source_name
            OR collections.invoke_source_present IS NOT 1"
    };
    let mut collections_updated = if has_collection_updated_at {
        tx.execute(upsert_boards_sql, params![db_path, now])
    } else {
        tx.execute(upsert_boards_sql, params![db_path])
    }
    .map_err(|error| error.to_string())?;

    // Keep one parameter shape for every mode. All-user and legacy snapshots
    // bind NULL so the predicate includes every owner; owner snapshots bind
    // the selected ID. This avoids dynamically producing one-parameter SQL
    // while still passing the two-parameter owner binding.
    let owner_match = "(?2 IS NULL OR invoke_owner_id = ?2)";
    let owner_param = match input.mode {
        InvokeOwnerScopeMode::Owner => owner_id,
        InvokeOwnerScopeMode::Legacy | InvokeOwnerScopeMode::All => None,
        InvokeOwnerScopeMode::Unselected => unreachable!(),
    };

    let missing_collections_updated = if input.delete_missing_collections {
        tx.execute(
            &format!(
                "UPDATE collections
                 SET invoke_source_present = 0
                 WHERE source = 'invoke'
                   AND {source_match}
                   AND {owner_match}
                   AND invoke_source_present IS NOT 0
                   AND NOT EXISTS (
                       SELECT 1 FROM temp_invoke_board_snapshot snapshot
                       WHERE snapshot.board_id = collections.id
                   )"
            ),
            params![db_path, owner_param],
        )
        .map_err(|error| error.to_string())?
    } else {
        0
    };

    if !input.delete_missing_collections
        && matches!(
            input.mode,
            InvokeOwnerScopeMode::All | InvokeOwnerScopeMode::Legacy
        )
    {
        // An authoritative catalog can prove that a previously synchronized board
        // is currently absent, but absence alone does not invalidate its last
        // verified owner. Preserve that verification so the retained local
        // collection remains recoverable and visible as source-unavailable.
        collections_updated += tx
            .execute(
                &format!(
                    "UPDATE collections
                     SET invoke_source_present = 0
                     WHERE source = 'invoke'
                       AND {source_match}
                       AND invoke_source_present IS NOT 0
                       AND NOT EXISTS (
                           SELECT 1 FROM temp_invoke_board_snapshot snapshot
                           WHERE snapshot.board_id = collections.id
                       )"
                ),
                [&db_path],
            )
            .map_err(|error| error.to_string())?;
    }

    let mut result = InvokeBoardSnapshotResult {
        collections_updated: collections_updated + missing_collections_updated,
        collections_deleted: 0,
        ..Default::default()
    };

    if input.reconcile_memberships {
        let image_source_match =
            source_match.replace("invoke_source_id", "images.invoke_source_id");
        let image_owner_match = owner_match.replace("invoke_owner_id", "images.invoke_owner_id");
        let removed_source_match =
            source_match.replace("invoke_source_id", "removed_images.invoke_source_id");
        let removed_owner_match =
            owner_match.replace("invoke_owner_id", "removed_images.invoke_owner_id");
        result.images_updated = tx
            .execute(
                &format!(
                    "UPDATE images
                     SET board_id = (
                         SELECT snapshot.board_id
                         FROM temp_invoke_board_membership_snapshot snapshot
                         WHERE snapshot.image_name = images.invoke_image_name
                     )
                     WHERE {image_source_match}
                       AND {image_owner_match}
                       AND board_id IS NOT (
                           SELECT snapshot.board_id
                           FROM temp_invoke_board_membership_snapshot snapshot
                           WHERE snapshot.image_name = images.invoke_image_name
                       )"
                ),
                params![db_path, owner_param],
            )
            .map_err(|error| error.to_string())?;

        result.images_updated += tx
            .execute(
                &format!(
                    "UPDATE removed_images
                     SET board_id = (
                         SELECT snapshot.board_id
                         FROM temp_invoke_board_membership_snapshot snapshot
                         WHERE snapshot.image_name = removed_images.invoke_image_name
                     )
                     WHERE {removed_source_match}
                       AND {removed_owner_match}
                       AND board_id IS NOT (
                           SELECT snapshot.board_id
                           FROM temp_invoke_board_membership_snapshot snapshot
                           WHERE snapshot.image_name = removed_images.invoke_image_name
                       )"
                ),
                params![db_path, owner_param],
            )
            .map_err(|error| error.to_string())?;

        tx.execute(
            "DELETE FROM invoke_board_membership_snapshot
             WHERE collection_id IN (
                 SELECT board_id FROM temp_invoke_board_snapshot
             )",
            [],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT INTO invoke_board_membership_snapshot (
                 collection_id, invoke_image_name
             )
             SELECT membership.board_id, membership.image_name
             FROM temp_invoke_board_membership_snapshot membership
             INNER JOIN temp_invoke_board_snapshot board
                ON board.board_id = membership.board_id",
            [],
        )
        .map_err(|error| error.to_string())?;

        result.memberships_deleted = tx
            .execute(
                "DELETE FROM collection_images AS membership
                 WHERE membership.collection_id IN (
                     SELECT board_id FROM temp_invoke_board_snapshot
                 )
                   AND NOT EXISTS (
                       SELECT 1
                       FROM invoke_board_membership_additions additions
                       WHERE additions.collection_id = membership.collection_id
                         AND additions.image_id = membership.image_id
                   )
                   AND NOT EXISTS (
                       SELECT 1
                       FROM images
                       INNER JOIN invoke_board_membership_snapshot snapshot
                          ON snapshot.invoke_image_name = images.invoke_image_name
                         AND snapshot.collection_id = membership.collection_id
                       WHERE images.id = membership.image_id
                         AND NOT EXISTS (
                             SELECT 1
                             FROM invoke_board_membership_exclusions exclusions
                             WHERE exclusions.collection_id = snapshot.collection_id
                               AND exclusions.invoke_image_name = snapshot.invoke_image_name
                         )
                   )",
                [],
            )
            .map_err(|error| error.to_string())?;
        result.memberships_inserted = tx
            .execute(
                &format!(
                    "INSERT OR IGNORE INTO collection_images (collection_id, image_id)
                     SELECT snapshot.collection_id, images.id
                     FROM invoke_board_membership_snapshot snapshot
                     INNER JOIN temp_invoke_board_snapshot board
                        ON board.board_id = snapshot.collection_id
                     INNER JOIN images
                        ON images.invoke_image_name = snapshot.invoke_image_name
                     WHERE {image_source_match}
                       AND {image_owner_match}
                       AND NOT EXISTS (
                           SELECT 1
                           FROM invoke_board_membership_exclusions exclusions
                           WHERE exclusions.collection_id = snapshot.collection_id
                             AND exclusions.invoke_image_name = snapshot.invoke_image_name
                       )"
                ),
                params![db_path, owner_param],
            )
            .map_err(|error| error.to_string())?;
        result.memberships_inserted += tx
            .execute(
                "INSERT OR IGNORE INTO collection_images (collection_id, image_id)
                 SELECT additions.collection_id, additions.image_id
                 FROM invoke_board_membership_additions additions
                 INNER JOIN temp_invoke_board_snapshot board
                    ON board.board_id = additions.collection_id
                 INNER JOIN images ON images.id = additions.image_id",
                [],
            )
            .map_err(|error| error.to_string())?;
        tx.execute(
            "UPDATE collections
             SET dynamic_thumbnail_path = NULL,
                 dynamic_safe_thumbnail_path = NULL,
                 dynamic_thumbnail_is_sensitive = NULL,
                 dynamic_thumbnail_cached_at = NULL,
                 dynamic_count = NULL
             WHERE id IN (SELECT board_id FROM temp_invoke_board_snapshot)",
            [],
        )
        .map_err(|error| error.to_string())?;
    }

    tx.commit().map_err(|error| error.to_string())?;
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn reconcile_invoke_board_snapshot(
    app: AppHandle,
    input: InvokeBoardSnapshotInput,
) -> Result<InvokeBoardSnapshotResult, String> {
    run_blocking(app, move |conn| {
        reconcile_invoke_board_snapshot_inner(conn, &input)
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn refresh_boards_native(
    app: AppHandle,
    board_mapping: std::collections::HashMap<String, String>,
) -> Result<usize, String> {
    run_blocking(app, move |conn| {
        let images_to_check: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, path FROM scoped_images WHERE board_id IS NULL")
                .map_err(|e| e.to_string())?;
            let items = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, rusqlite::Error>>()
                .map_err(|e| e.to_string())?;
            drop(stmt);
            items
        };

        if images_to_check.is_empty() {
            return Ok(0);
        }

        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let _hold = crate::db::write_hold::WriteHold::begin("invoke.refresh_boards_native");
        let mut updated_count = 0;
        {
            let mut update_stmt = tx
                .prepare_cached("UPDATE images SET board_id = ?1 WHERE id = ?2")
                .map_err(|e| e.to_string())?;
            for (id, path) in images_to_check {
                let filename = path
                    .split('/')
                    .next_back()
                    .or_else(|| path.split('\\').next_back())
                    .unwrap_or(&path);
                if let Some(board_name) = board_mapping.get(filename) {
                    update_stmt
                        .execute(params![board_name, id])
                        .map_err(|e| e.to_string())?;
                    updated_count += 1;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated_count)
    })
    .await
}

const SET_IMAGE_SOURCE_KIND_SQL: &str = "UPDATE images
     SET source_kind_override = ?1,
         source_kind = COALESCE(?1, detected_source_kind),
         display_timestamp = CASE
             WHEN COALESCE(?1, detected_source_kind) = 'photograph'
             THEN COALESCE(capture_wall_time_ms, timestamp)
             ELSE timestamp
         END
     WHERE id = ?2
       AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id AND scoped.media_type = 'image')";

pub fn set_image_source_kind_for_conn(
    conn: &Connection,
    image_ids: &[String],
    source_kind_override: Option<SourceKind>,
) -> Result<usize, String> {
    if image_ids.is_empty() {
        return Ok(0);
    }

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut updated = 0;
    {
        let mut stmt = tx
            .prepare_cached(SET_IMAGE_SOURCE_KIND_SQL)
            .map_err(|e| e.to_string())?;
        let override_value = source_kind_override.map(SourceKind::as_str);
        for id in image_ids {
            updated += stmt
                .execute(params![override_value, id])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(updated)
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn set_image_source_kind(
    app: AppHandle,
    image_ids: Vec<String>,
    source_kind_override: Option<SourceKind>,
) -> Result<usize, String> {
    run_blocking(app, move |conn| {
        set_image_source_kind_for_conn(conn, &image_ids, source_kind_override)
    })
    .await
}

#[derive(serde::Serialize, specta::Type)]
pub struct IntegrityResult {
    pub missing: usize,
    pub recovered: usize,
    pub broken_thumbs: usize,
}

fn load_visible_integrity_images(
    conn: &Connection,
) -> Result<Vec<(String, String, Option<String>)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, path, thumbnail_path
             FROM scoped_images
             WHERE invoke_scope_hidden = 0",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, rusqlite::Error>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn verify_library_integrity(app: AppHandle) -> Result<IntegrityResult, String> {
    run_blocking(app, move |conn| {
        let images = load_visible_integrity_images(conn)?;

        if images.is_empty() {
            return Ok(IntegrityResult {
                missing: 0,
                recovered: 0,
                broken_thumbs: 0,
            });
        }

        let mut ids_to_mark_missing = Vec::new();
        let mut ids_to_mark_found = Vec::new();
        let mut ids_to_clear_thumb = Vec::new();

        for (id, path, thumb_path) in images {
            let path_exists = std::path::Path::new(&path).exists();
            if !path_exists {
                ids_to_mark_missing.push(id.clone());
            } else {
                ids_to_mark_found.push(id.clone());
                if let Some(t_path) = thumb_path {
                    if !t_path.is_empty() && !std::path::Path::new(&t_path).exists() {
                        ids_to_clear_thumb.push(id);
                    }
                }
            }
        }

        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let _hold = crate::db::write_hold::WriteHold::begin("maintenance.verify_library_integrity");
        let mut missing_count = 0;
        let mut thumb_count = 0;
        {
            let mut missing_stmt = tx
                .prepare_cached("UPDATE images SET is_missing = 1 WHERE id = ?")
                .map_err(|e| e.to_string())?;
            for id in &ids_to_mark_missing {
                missing_count += missing_stmt
                    .execute(params![id])
                    .map_err(|e| e.to_string())?;
            }

            let mut found_stmt = tx
                .prepare_cached("UPDATE images SET is_missing = 0 WHERE id = ?")
                .map_err(|e| e.to_string())?;
            for id in &ids_to_mark_found {
                found_stmt.execute(params![id]).map_err(|e| e.to_string())?;
            }

            let mut clear_stmt = tx
                .prepare_cached(
                    "UPDATE images SET thumbnail_path = '', micro_thumbnail = NULL WHERE id = ?",
                )
                .map_err(|e| e.to_string())?;
            for id in ids_to_clear_thumb {
                thumb_count += clear_stmt.execute(params![id]).map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(IntegrityResult {
            missing: missing_count,
            recovered: ids_to_mark_found.len(),
            broken_thumbs: thumb_count,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use crate::db::{migrations::init_db, ImageRecord};
    use crate::metadata::user_edits::test_support::{choose_intermediate, edit_image, read_text};
    use rusqlite::{params, Connection, Transaction, TransactionBehavior};
    use std::{
        collections::BTreeMap,
        fs,
        path::{Path, PathBuf},
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc, Arc,
        },
        thread,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };

    const TEST_COLLECTION_CACHE_WRITER_HOLD: Duration = Duration::from_millis(250);

    fn create_image_record(
        id: &str,
        timestamp: u64,
        file_size: u64,
        metadata_json: &str,
    ) -> ImageRecord {
        ImageRecord {
            id: id.to_string(),
            path: format!("C:/library/{}.png", id),
            width: 1024,
            height: 1024,
            file_size,
            file_hash: Some(format!("hash-{}", id)),
            timestamp,
            metadata_json: metadata_json.to_string(),
            thumbnail_path: format!("C:/thumbs/{}.webp", id),
            micro_thumbnail: None,
            thumbnail_source: Some("ambit".to_string()),
            thumbnail_version: crate::thumb::CURRENT_THUMBNAIL_VERSION,
            detected_source_kind: crate::metadata::photo::SourceKind::Generated,
            source_kind_override: None,
            photo_metadata: None,
            photo_metadata_error: None,
            capture_wall_time_ms: None,
            is_favorite: false,
            is_pinned: false,
            is_deleted: false,
            is_missing: false,
            is_corrupt: false,
            user_masked: None,
            group_id: None,
            board_id: None,
            notes: None,
            original_metadata_json: Some(metadata_json.to_string()),
            original_state_json: None,
            invoke_image_name: None,
            invoke_image_category: None,
            invoke_image_origin: None,
            invoke_owner_id: None,
        }
    }

    fn apply_all_migrations(conn: &Connection) {
        for migration in init_db() {
            conn.execute_batch(migration.sql).expect("apply migrations");
        }
    }

    struct TemporaryDatabase {
        root: PathBuf,
    }

    impl Drop for TemporaryDatabase {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn migrated_file_database(test_name: &str) -> (TemporaryDatabase, PathBuf) {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "ambit-image-command-lock-{test_name}-{}-{timestamp}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("temporary database directory");
        let path = root.join("ambit.db");
        let conn = Connection::open(&path).expect("open temporary database");
        crate::db::configure_connection(&conn).expect("configure temporary database");
        apply_all_migrations(&conn);
        drop(conn);

        (TemporaryDatabase { root }, path)
    }

    fn start_collection_cache_writer(db_path: &Path) -> (Arc<AtomicBool>, thread::JoinHandle<()>) {
        let db_path = db_path.to_owned();
        let writer_active = Arc::new(AtomicBool::new(false));
        let worker_active = Arc::clone(&writer_active);
        let (ready, locked) = mpsc::sync_channel(0);
        let writer = thread::spawn(move || {
            let conn = Connection::open(&db_path).expect("open competing writer");
            crate::db::configure_connection(&conn).expect("configure competing writer");
            conn.execute_batch("BEGIN IMMEDIATE")
                .expect("start competing writer transaction");
            conn.execute(
                "UPDATE collections
                 SET dynamic_thumbnail_path = 'writer.webp', dynamic_count = 42
                 WHERE id = 'cache-target'",
                [],
            )
            .expect("write collection cache fields");
            worker_active.store(true, Ordering::SeqCst);
            ready.send(()).expect("signal competing writer lock");
            thread::sleep(TEST_COLLECTION_CACHE_WRITER_HOLD);
            conn.execute_batch("COMMIT")
                .expect("commit competing writer transaction");
            worker_active.store(false, Ordering::SeqCst);
        });
        locked
            .recv_timeout(Duration::from_secs(1))
            .expect("competing writer acquired its lock");
        (writer_active, writer)
    }

    fn seed_collection_cache_target(conn: &Connection) {
        conn.execute(
            "INSERT INTO collections (id, name, created_at, dynamic_thumbnail_path, dynamic_count)
             VALUES ('cache-target', 'Cache target', 1, 'before.webp', 1)",
            [],
        )
        .expect("seed collection cache target");
    }

    fn connection_busy_timeout_ms(conn: &Connection) -> u64 {
        conn.query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .expect("read busy timeout")
    }

    #[test]
    fn immediate_owner_preparation_exhausts_an_injected_short_lock_budget() {
        let (_temporary_database, db_path) = migrated_file_database("lock-budget-exhaustion");
        let seed_conn = Connection::open(&db_path).expect("open seed connection");
        seed_collection_cache_target(&seed_conn);
        drop(seed_conn);

        let conn = Connection::open(&db_path).expect("open owner preparation connection");
        crate::db::configure_connection(&conn).expect("configure owner preparation connection");
        let (writer_active, writer) = start_collection_cache_writer(&db_path);
        assert!(
            writer_active.load(Ordering::SeqCst),
            "the competing writer must remain active at transaction entry"
        );
        let started = Instant::now();
        let result = super::begin_owner_preparation_transaction_with_timeout(
            &conn,
            super::OWNER_SCOPE_REFRESH_OPERATION,
            Duration::from_millis(20),
        );
        let elapsed = started.elapsed();
        writer.join().expect("competing writer completed");

        assert!(
            result.is_err(),
            "a writer that outlasts the test budget must fail entry"
        );
        assert!(
            elapsed < TEST_COLLECTION_CACHE_WRITER_HOLD,
            "the injected timeout must bound entry waiting, elapsed: {elapsed:?}"
        );
        assert_eq!(
            connection_busy_timeout_ms(&conn),
            60_000,
            "the scoped entry timeout must restore the configured connection timeout"
        );
    }

    #[test]
    fn immediate_owner_preparation_does_not_retry_non_lock_entry_errors() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        conn.busy_timeout(Duration::from_millis(321))
            .expect("configure test timeout");
        let outer = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)
            .expect("start outer transaction");

        let result = super::begin_owner_preparation_transaction_with_timeout(
            &conn,
            super::OWNER_SCOPE_REFRESH_OPERATION,
            Duration::from_millis(20),
        );

        assert!(
            result.is_err(),
            "nested transaction entry must fail without retrying"
        );
        drop(outer);
        assert_eq!(connection_busy_timeout_ms(&conn), 321);
    }

    #[test]
    fn uncommitted_immediate_owner_preparation_rolls_back_before_timeout_restoration() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        seed_collection_cache_target(&conn);
        conn.busy_timeout(Duration::from_millis(321))
            .expect("configure test timeout");

        let (timeout, transaction) = super::begin_owner_preparation_transaction_with_timeout(
            &conn,
            super::OWNER_SCOPE_REFRESH_OPERATION,
            Duration::from_millis(20),
        )
        .expect("begin immediate transaction");
        transaction
            .execute(
                "UPDATE collections SET dynamic_count = 99 WHERE id = 'cache-target'",
                [],
            )
            .expect("write inside transaction");
        drop(transaction);
        drop(timeout);

        let dynamic_count: i64 = conn
            .query_row(
                "SELECT dynamic_count FROM collections WHERE id = 'cache-target'",
                [],
                |row| row.get(0),
            )
            .expect("read rolled back collection cache");
        assert_eq!(dynamic_count, 1);
        assert_eq!(connection_busy_timeout_ms(&conn), 321);
    }

    #[test]
    fn owner_scope_refresh_completes_after_a_brief_collection_cache_writer() {
        let (_temporary_database, db_path) = migrated_file_database("owner-scope-refresh");
        let seed_conn = Connection::open(&db_path).expect("open seed connection");
        seed_collection_cache_target(&seed_conn);
        drop(seed_conn);

        let conn = Connection::open(&db_path).expect("open owner scope connection");
        crate::db::configure_connection(&conn).expect("configure owner scope connection");
        let (writer_active, writer) = start_collection_cache_writer(&db_path);
        assert!(
            writer_active.load(Ordering::SeqCst),
            "the competing writer must remain active at owner scope entry"
        );
        let result = super::refresh_invoke_owner_scope_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "C:/Invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("owner-a".to_string()),
                force_refresh: false,
            },
        );
        writer.join().expect("competing writer completed");

        assert!(
            result.is_ok(),
            "owner scope preparation must recover after a short collection cache write: {result:?}"
        );
    }

    #[test]
    fn board_snapshot_reconciliation_completes_after_a_brief_collection_cache_writer() {
        let (_temporary_database, db_path) = migrated_file_database("board-snapshot");
        let seed_conn = Connection::open(&db_path).expect("open seed connection");
        seed_collection_cache_target(&seed_conn);
        drop(seed_conn);

        let conn = Connection::open(&db_path).expect("open board reconciliation connection");
        crate::db::configure_connection(&conn).expect("configure board reconciliation connection");
        let (writer_active, writer) = start_collection_cache_writer(&db_path);
        assert!(
            writer_active.load(Ordering::SeqCst),
            "the competing writer must remain active at board reconciliation entry"
        );
        let result = super::reconcile_invoke_board_snapshot_inner(
            &conn,
            &super::InvokeBoardSnapshotInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("owner-a".to_string()),
                boards: vec![super::InvokeBoardSnapshotBoard {
                    id: "owner-board".to_string(),
                    name: "Owner board".to_string(),
                    created_at: 1,
                    owner_id: Some("owner-a".to_string()),
                }],
                memberships: Vec::new(),
                reconcile_memberships: true,
                delete_missing_collections: false,
                ownership_only: false,
            },
        );
        writer.join().expect("competing writer completed");

        assert!(
            result.is_ok(),
            "board snapshot preparation must recover after a short collection cache write: {result:?}"
        );
    }

    #[test]
    fn invoke_root_classification_uses_literal_prefixes_for_save_and_refresh() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        for (root, matched, unmatched) in [
            (
                "/InvokeRoot",
                "/InvokeRoot/outputs/images/exact.png",
                "/invokeroot/outputs/images/case-only.png",
            ),
            (
                "C:/Invoke%Root",
                "c:/invoke%root/outputs/images/case.png",
                "C:/InvokeXRoot/outputs/images/percent.png",
            ),
            (
                "C:/Invoke_Root",
                "c:/invoke_root/outputs/images/underscore.png",
                "C:/InvokeXRoot/outputs/images/underscore-miss.png",
            ),
            (
                "//Server/Share",
                "//server/share/outputs/images/unc.png",
                "//ServerXShare/outputs/images/unc-miss.png",
            ),
        ] {
            let db_path = format!("{root}/invokeai.db");
            super::refresh_invoke_owner_scope_inner(
                &conn,
                &super::InvokeOwnerScopeInput {
                    db_path: db_path.clone(),
                    images_root: root.into(),
                    mode: super::InvokeOwnerScopeMode::All,
                    owner_id: None,
                    force_refresh: false,
                },
            )
            .expect("activate root");
            let mut save_match = create_image_record(&format!("save-match-{root}"), 1, 1, "{}");
            save_match.path = matched.into();
            let mut save_miss = create_image_record(&format!("save-miss-{root}"), 2, 1, "{}");
            save_miss.path = unmatched.into();
            super::save_images_batch_inner(&conn, &[save_match, save_miss]).expect("save rows");
            let saved: Vec<(String, Option<String>)> = conn.prepare(
                "SELECT path, invoke_source_id FROM images WHERE path IN (?1, ?2) ORDER BY path"
            ).expect("saved query").query_map([matched, unmatched], |row| Ok((row.get(0)?, row.get(1)?)))
                .expect("saved rows").collect::<Result<_, _>>().expect("collect saved");
            assert!(saved.iter().any(
                |(path, source)| path == matched && source.as_deref() == Some(db_path.as_str())
            ));
            assert!(saved
                .iter()
                .any(|(path, source)| path == unmatched && source.is_none()));

            let refresh_match_id = format!("refresh-match-{root}");
            conn.execute(
                "DELETE FROM images WHERE path IN (?1, ?2)",
                [matched, unmatched],
            )
            .expect("clear saved rows before refresh fixture");
            let refresh_miss_id = format!("refresh-miss-{root}");
            conn.execute(
                "INSERT INTO images (id, path, timestamp) VALUES (?1, ?2, 3), (?3, ?4, 4)",
                [
                    refresh_match_id.as_str(),
                    matched,
                    refresh_miss_id.as_str(),
                    unmatched,
                ],
            )
            .expect("seed refresh rows");
            super::refresh_invoke_owner_scope_inner(
                &conn,
                &super::InvokeOwnerScopeInput {
                    db_path: db_path.clone(),
                    images_root: root.into(),
                    mode: super::InvokeOwnerScopeMode::Owner,
                    owner_id: Some("owner".into()),
                    force_refresh: false,
                },
            )
            .expect("refresh root");
            let refreshed: Vec<(String, Option<String>)> = conn
                .prepare(
                    "SELECT path, invoke_source_id FROM images WHERE id IN (?1, ?2) ORDER BY path",
                )
                .expect("refreshed query")
                .query_map(
                    [refresh_match_id.as_str(), refresh_miss_id.as_str()],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("refreshed rows")
                .collect::<Result<_, _>>()
                .expect("collect refreshed");
            assert!(refreshed.iter().any(
                |(path, source)| path == matched && source.as_deref() == Some(db_path.as_str())
            ));
            assert!(refreshed
                .iter()
                .any(|(path, source)| path == unmatched && source.is_none()));
        }
    }
    #[test]
    fn dirty_ledger_survives_upgrade_and_remains_idempotent_inside_upserts() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        for migration in init_db()
            .into_iter()
            .filter(|migration| migration.version <= 71)
        {
            conn.execute_batch(migration.sql)
                .expect("apply migrations through dirty ledger v71");
        }
        conn.execute(
            "INSERT INTO invoke_scope_cache_state (
                 scope_key, db_path, images_root, scope_mode, owner_id,
                 status, generation, built_generation, updated_at
             ) VALUES ('all', 'C:/Invoke/databases/invokeai.db', 'C:/Invoke',
                       'all', NULL, 'ready', 0, 0, 1)",
            [],
        )
        .expect("seed all-users cache state");
        conn.execute(
            "UPDATE invoke_scope_cache_control
             SET active_scope_key = 'all' WHERE state_key = 'current'",
            [],
        )
        .expect("activate all-users cache state");
        conn.execute(
            "INSERT INTO collections (
                 id, name, created_at, source, invoke_owner_id, invoke_source_id
             ) VALUES ('board', 'Before', 1, 'invoke', 'owner-a',
                       'C:/Invoke/databases/invokeai.db')",
            [],
        )
        .expect("seed board and its dirty-ledger entry");

        let state_before: (String, i64, Option<i64>) = conn
            .query_row(
                "SELECT status, generation, built_generation
                 FROM invoke_scope_cache_state WHERE scope_key = 'all'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("cache state before migration 72");
        let dirty_before: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_cache_dirty_items WHERE scope_key = 'all'",
                [],
                |row| row.get(0),
            )
            .expect("dirty entries before migration 72");

        conn.execute_batch(
            crate::db::migrations::m72_invoke_scope_dirty_conflicts::migration72().sql,
        )
        .expect("apply dirty-ledger conflict repair");

        let repaired_trigger_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'trigger'
                   AND name LIKE 'invoke_scope_cache_%_detail'
                   AND sql LIKE '%ON CONFLICT(scope_key, domain, facet_type, resource_name) DO NOTHING%'
                   AND sql NOT LIKE '%INSERT OR IGNORE INTO invoke_scope_cache_dirty_items%'",
                [],
                |row| row.get(0),
            )
            .expect("repaired trigger count");
        assert_eq!(repaired_trigger_count, 26);

        let state_after: (String, i64, Option<i64>) = conn
            .query_row(
                "SELECT status, generation, built_generation
                 FROM invoke_scope_cache_state WHERE scope_key = 'all'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("cache state after migration 72");
        let dirty_after: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_cache_dirty_items WHERE scope_key = 'all'",
                [],
                |row| row.get(0),
            )
            .expect("dirty entries after migration 72");
        assert_eq!(
            state_after, state_before,
            "trigger repair must not rebuild cache state"
        );
        assert_eq!(
            dirty_after, dirty_before,
            "trigger repair must preserve pending work"
        );

        conn.execute(
            "INSERT INTO collections (
                 id, name, created_at, source, invoke_owner_id, invoke_source_id
             ) VALUES ('board', 'After', 1, 'invoke', 'owner-a',
                       'C:/Invoke/databases/invokeai.db')
             ON CONFLICT(id) DO UPDATE SET name = excluded.name",
            [],
        )
        .expect("board UPSERT must tolerate the existing collections dirty key");

        let mut initial =
            create_image_record("image", 100, 10, r#"{"model":"OldModel","tool":"OldTool"}"#);
        // The current save command requires the current schema; migration 72's
        // preservation guarantees were asserted above at the upgrade boundary.
        for migration in crate::db::migrations::init_db()
            .into_iter()
            .filter(|migration| migration.version > 72)
        {
            conn.execute_batch(migration.sql)
                .expect("finish schema upgrade");
        }
        initial.path = "C:/Invoke/outputs/images/image.png".to_string();
        super::save_images_batch_inner(&conn, &[initial]).expect("insert image");

        let mut updated =
            create_image_record("image", 101, 10, r#"{"model":"NewModel","tool":"NewTool"}"#);
        updated.path = "C:/Invoke/outputs/images/image.png".to_string();
        super::save_images_batch_inner(&conn, &[updated])
            .expect("image UPSERT must tolerate old dirty keys and record new ones");

        let checkpoint_resources: Vec<String> = conn
            .prepare(
                "SELECT resource_name FROM invoke_scope_cache_dirty_items
                 WHERE scope_key = 'all' AND domain = 'facet_resource'
                   AND facet_type = 'checkpoints'
                 ORDER BY resource_name",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(checkpoint_resources, vec!["NewModel", "OldModel"]);
    }

    #[test]
    fn integrity_scan_excludes_images_outside_the_active_owner_scope() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        conn.execute(
            "INSERT INTO images (id, path, timestamp, invoke_scope_hidden)
             VALUES
                ('visible', 'visible.png', 1, 0),
                ('owner-hidden', 'hidden.png', 2, 1)",
            [],
        )
        .expect("insert images");

        let rows = super::load_visible_integrity_images(&conn).expect("load integrity rows");

        assert_eq!(
            rows,
            vec![("visible".to_string(), "visible.png".to_string(), None)]
        );
    }

    fn fetch_thumbnail_state(
        conn: &Connection,
        id: &str,
    ) -> (
        String,
        Option<String>,
        i64,
        i64,
        Option<String>,
        Option<i64>,
    ) {
        conn.query_row(
            "SELECT thumbnail_path,
                    thumbnail_source,
                    thumbnail_version,
                    thumbnail_failure_count,
                    thumbnail_last_error,
                    thumbnail_last_attempt_at
             FROM images
             WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .expect("thumbnail state")
    }

    #[test]
    fn reconcile_invoke_sources_updates_only_source_facts_for_active_and_removed_rows() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut active = create_image_record(
            "invoke-active",
            100,
            200,
            r#"{"positivePrompt":"user edited"}"#,
        );
        active.is_favorite = true;
        active.is_pinned = true;
        active.board_id = Some("keep-active-board".to_string());
        active.notes = Some("keep active note".to_string());
        active.invoke_image_name = Some("old-active.png".to_string());
        active.invoke_image_category = Some("control".to_string());
        active.invoke_image_origin = Some("internal".to_string());
        super::save_images_batch_inner(&conn, &[active]).expect("insert active row");

        conn.execute(
            "INSERT INTO removed_images (
                id, path, timestamp, metadata_json, is_favorite, is_pinned, board_id,
                notes, removed_at,
                invoke_image_name, invoke_image_category, invoke_image_origin
             ) VALUES (
                'invoke-removed', 'C:/library/invoke-removed.png', 101,
                '{\"positivePrompt\":\"removed edit\"}', 1, 1, 'keep-removed-board',
                'keep removed note', 999,
                'old-removed.png', 'general', 'internal'
             )",
            [],
        )
        .expect("insert removed row");
        let updates = vec![
            super::InvokeImageSourceUpdate {
                id: "invoke-active".to_string(),
                invoke_image_name: "active.png".to_string(),
                invoke_image_category: None,
                invoke_image_origin: None,
                invoke_owner_id: Some("owner-active".to_string()),
            },
            super::InvokeImageSourceUpdate {
                id: "invoke-removed".to_string(),
                invoke_image_name: "removed.png".to_string(),
                invoke_image_category: Some("mask".to_string()),
                invoke_image_origin: Some("external".to_string()),
                invoke_owner_id: Some("owner-removed".to_string()),
            },
            super::InvokeImageSourceUpdate {
                id: "missing".to_string(),
                invoke_image_name: "missing.png".to_string(),
                invoke_image_category: Some("user".to_string()),
                invoke_image_origin: None,
                invoke_owner_id: None,
            },
        ];

        let result = super::reconcile_invoke_image_sources_inner(&conn, &updates)
            .expect("reconcile source facts");
        assert_eq!(result.active_updated, 1);
        assert_eq!(result.removed_updated, 1);

        #[allow(
            clippy::type_complexity,
            reason = "the tuple mirrors the SELECT row it reads"
        )]
        let active_state: (
            String,
            Option<String>,
            Option<String>,
            Option<i64>,
            String,
            i64,
            i64,
            String,
            String,
        ) = conn
            .query_row(
                "SELECT invoke_image_name, invoke_image_category, invoke_image_origin,
                        is_invoke_asset_gen, metadata_json, is_favorite, is_pinned,
                        board_id, notes
                 FROM images WHERE id = 'invoke-active'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                    ))
                },
            )
            .expect("active source state");
        assert_eq!(
            active_state,
            (
                "active.png".to_string(),
                None,
                None,
                None,
                r#"{"positivePrompt":"user edited"}"#.to_string(),
                1,
                1,
                "keep-active-board".to_string(),
                "keep active note".to_string(),
            )
        );

        let removed_state: (
            String,
            String,
            String,
            Option<i64>,
            String,
            i64,
            i64,
            String,
            String,
            i64,
        ) = conn
            .query_row(
                "SELECT invoke_image_name, invoke_image_category, invoke_image_origin,
                        is_invoke_asset_gen, metadata_json, is_favorite, is_pinned,
                        board_id, notes, removed_at
                 FROM removed_images WHERE id = 'invoke-removed'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                    ))
                },
            )
            .expect("removed source state");
        assert_eq!(
            removed_state,
            (
                "removed.png".to_string(),
                "mask".to_string(),
                "external".to_string(),
                Some(1),
                r#"{"positivePrompt":"removed edit"}"#.to_string(),
                1,
                1,
                "keep-removed-board".to_string(),
                "keep removed note".to_string(),
                999,
            )
        );

        let repeated = super::reconcile_invoke_image_sources_inner(&conn, &updates)
            .expect("repeat reconciliation");
        assert_eq!(repeated.active_updated, 0);
        assert_eq!(repeated.removed_updated, 0);
    }

    #[test]
    fn authoritative_owner_inventory_reassigns_transfers_and_unassigns_missing_rows() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        conn.execute_batch(
            "INSERT INTO images (
                 id, path, timestamp, invoke_source_id, invoke_owner_id
             ) VALUES
                 ('active-moved', 'C:/Invoke/outputs/images/moved.png', 1, 'invoke.db', 'owner-a'),
                 ('other-source', 'C:/Other/outputs/images/other.png', 2, 'other.db', 'owner-a');
             INSERT INTO removed_images (
                 id, path, timestamp, removed_at, invoke_image_name,
                 invoke_source_id, invoke_owner_id
             ) VALUES
                 (
                     'removed-missing', 'C:/Invoke/outputs/images/missing.png', 3, 4,
                     'missing.png', 'invoke.db', 'owner-a'
                 );",
        )
        .expect("seed ownership rows");

        let result = super::reconcile_invoke_owner_inventory_inner(
            &conn,
            &super::InvokeImageOwnerInventoryInput {
                db_path: "invoke.db".to_string(),
                images: vec![super::InvokeImageOwnerInventoryItem {
                    id: "active-moved".to_string(),
                    invoke_owner_id: Some("owner-b".to_string()),
                }],
            },
        )
        .expect("reconcile complete inventory");

        assert_eq!(result.active_updated, 1);
        assert_eq!(result.removed_updated, 1);
        let active_owner: Option<String> = conn
            .query_row(
                "SELECT invoke_owner_id FROM images WHERE id = 'active-moved'",
                [],
                |row| row.get(0),
            )
            .expect("active owner");
        let removed_owner: Option<String> = conn
            .query_row(
                "SELECT invoke_owner_id FROM removed_images WHERE id = 'removed-missing'",
                [],
                |row| row.get(0),
            )
            .expect("removed owner");
        let other_owner: Option<String> = conn
            .query_row(
                "SELECT invoke_owner_id FROM images WHERE id = 'other-source'",
                [],
                |row| row.get(0),
            )
            .expect("other source owner");
        assert_eq!(active_owner.as_deref(), Some("owner-b"));
        assert_eq!(removed_owner, None);
        assert_eq!(other_owner.as_deref(), Some("owner-a"));

        conn.execute(
            "INSERT INTO invoke_owner_scope_state (
                 state_key, db_path, images_root, scope_mode, owner_id, updated_at
             ) VALUES ('current', 'invoke.db', 'C:/Invoke', 'owner', 'owner-b', 1)
             ON CONFLICT(state_key) DO UPDATE SET
                 db_path = excluded.db_path,
                 images_root = excluded.images_root,
                 scope_mode = excluded.scope_mode,
                 owner_id = excluded.owner_id,
                 updated_at = excluded.updated_at",
            [],
        )
        .expect("activate owner scope");
        let relocated_removed_count: i64 = conn
            .query_row(
                "SELECT COUNT(*)
                 FROM removed_images
                 JOIN invoke_owner_scope_state AS scope ON scope.state_key = 'current'
                 WHERE removed_images.invoke_source_id = scope.db_path
                   AND removed_images.invoke_image_name = 'missing.png'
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
                   )",
                [],
                |row| row.get(0),
            )
            .expect("stable removed identity lookup");
        assert_eq!(relocated_removed_count, 1);

        let repeated = super::reconcile_invoke_owner_inventory_inner(
            &conn,
            &super::InvokeImageOwnerInventoryInput {
                db_path: "invoke.db".to_string(),
                images: vec![super::InvokeImageOwnerInventoryItem {
                    id: "active-moved".to_string(),
                    invoke_owner_id: Some("owner-b".to_string()),
                }],
            },
        )
        .expect("repeat inventory");
        assert_eq!(repeated, super::InvokeImageSourceReconcileResult::default());
    }

    /// The inventory update as it ran before #568, kept as the oracle for the index-driven one.
    fn former_owner_inventory_update(
        conn: &Connection,
        input: &super::InvokeImageOwnerInventoryInput,
    ) -> super::InvokeImageSourceReconcileResult {
        let db_path = super::normalize_invoke_root(&input.db_path);
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS temp_invoke_owner_inventory (
                 id TEXT PRIMARY KEY,
                 owner_id TEXT
             );
             DELETE FROM temp_invoke_owner_inventory;",
        )
        .unwrap();
        for item in &input.images {
            conn.execute(
                "INSERT INTO temp_invoke_owner_inventory (id, owner_id)
                 VALUES (?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET
                     owner_id = CASE
                         WHEN temp_invoke_owner_inventory.owner_id IS excluded.owner_id
                         THEN excluded.owner_id
                         ELSE NULL
                     END",
                params![item.id.trim(), item.invoke_owner_id.as_deref()],
            )
            .unwrap();
        }
        // A literal copy of the predicate on origin/main, not `invoke_source_match_sql`: the oracle
        // must not share a typo with the code it checks.
        let source_match = if cfg!(windows) {
            "LOWER(RTRIM(REPLACE(invoke_source_id, '\\', '/'), '/')) = LOWER(?1)"
        } else {
            "invoke_source_id = ?1"
        };
        let mut result = super::InvokeImageSourceReconcileResult::default();
        for (table, count) in [
            ("images", &mut result.active_updated),
            ("removed_images", &mut result.removed_updated),
        ] {
            *count = conn
                .execute(
                    &format!(
                        "UPDATE {table}
                         SET invoke_owner_id = (
                             SELECT inventory.owner_id
                             FROM temp_invoke_owner_inventory inventory
                             WHERE inventory.id = {table}.id
                         )
                         WHERE {source_match}
                           AND invoke_owner_id IS NOT (
                               SELECT inventory.owner_id
                               FROM temp_invoke_owner_inventory inventory
                               WHERE inventory.id = {table}.id
                           )"
                    ),
                    [&db_path],
                )
                .unwrap();
        }
        result
    }

    const INVENTORY_SOURCES: [Option<&str>; 6] = [
        Some("C:/Invoke/databases/invokeai.db"),
        Some("c:\\invoke\\databases\\INVOKEAI.db"),
        Some("C:/Invoke/databases/invokeai.db/"),
        Some("C:/Other/databases/invokeai.db"),
        None,
        Some("C:/Invoke/databases/invokeai.db"),
    ];

    /// Two owners, an owner-less row, rows of another source, rows of Windows spellings of this
    /// source, active and removed rows; the inventory omits some rows, repeats some with another
    /// owner (so they turn ambiguous) and names rows that do not exist.
    fn seed_owner_inventory_fixture(conn: &Connection) -> super::InvokeImageOwnerInventoryInput {
        let owners = [Some("a"), Some("b"), None, Some("c")];
        let mut images = Vec::new();
        for i in 0..240usize {
            let source = INVENTORY_SOURCES[i % INVENTORY_SOURCES.len()];
            let owner = owners[(i / 3) % owners.len()];
            let (table, id) = if i % 8 == 7 {
                ("removed_images", format!("removed-{i}"))
            } else {
                ("images", format!("image-{i}"))
            };
            let columns = if table == "images" {
                "(id, path, timestamp, invoke_source_id, invoke_owner_id)"
            } else {
                "(id, path, timestamp, removed_at, invoke_source_id, invoke_owner_id)"
            };
            let extra = if table == "images" { "" } else { "1, " };
            conn.execute(
                &format!("INSERT INTO {table} {columns} VALUES (?1, ?2, 1, {extra}?3, ?4)"),
                params![
                    id,
                    format!("C:/Invoke/outputs/images/{id}.png"),
                    source,
                    owner
                ],
            )
            .unwrap();
            let named = match i % 5 {
                0 => None,
                1 | 2 => Some(Some("b")),
                3 => Some(None),
                _ => Some(Some("a")),
            };
            if let Some(inventory_owner) = named {
                images.push(super::InvokeImageOwnerInventoryItem {
                    id: id.clone(),
                    invoke_owner_id: inventory_owner.map(str::to_string),
                });
            }
            if i % 11 == 0 {
                images.push(super::InvokeImageOwnerInventoryItem {
                    id: format!("  {id} "),
                    invoke_owner_id: Some("c".to_string()),
                });
            }
        }
        images.push(super::InvokeImageOwnerInventoryItem {
            id: "never-imported".to_string(),
            invoke_owner_id: Some("a".to_string()),
        });
        super::InvokeImageOwnerInventoryInput {
            db_path: "C:\\Invoke\\databases\\invokeai.db\\".to_string(),
            images,
        }
    }

    fn owners_of(conn: &Connection, table: &str) -> Vec<(String, Option<String>)> {
        conn.prepare(&format!(
            "SELECT id, invoke_owner_id FROM {table} ORDER BY id"
        ))
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    }

    // #568: the inventory reads its rows from indexes and writes only the rows that change. It
    // must leave every owner exactly as the former full-scan UPDATE did.
    #[test]
    fn owner_inventory_gives_the_same_owners_as_the_former_update() {
        let before = Connection::open_in_memory().unwrap();
        let after = Connection::open_in_memory().unwrap();
        apply_all_migrations(&before);
        apply_all_migrations(&after);
        let input = seed_owner_inventory_fixture(&before);
        seed_owner_inventory_fixture(&after);

        let expected = former_owner_inventory_update(&before, &input);
        let actual = super::reconcile_invoke_owner_inventory_inner(&after, &input).unwrap();

        assert_eq!(actual, expected);
        assert!(actual.active_updated + actual.removed_updated > 0);
        for table in ["images", "removed_images"] {
            assert_eq!(
                owners_of(&after, table),
                owners_of(&before, table),
                "{table}"
            );
        }
        // Another source is never touched.
        let other_source_owner: Option<String> = after
            .query_row(
                "SELECT invoke_owner_id FROM images WHERE id = 'image-3'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(other_source_owner, Some("b".to_string()));
        let repeated = super::reconcile_invoke_owner_inventory_inner(&after, &input).unwrap();
        assert_eq!(repeated, super::InvokeImageSourceReconcileResult::default());
    }

    // #568: a row whose source id is spelled with backslashes belongs to the source; when its
    // owner moved (Oscar to System) the inventory must move it, or the old owner still sees it.
    #[test]
    fn owner_inventory_moves_a_backslash_spelled_row_to_its_new_owner() {
        let conn = Connection::open_in_memory().unwrap();
        apply_all_migrations(&conn);
        for (table, id, extra_columns, extra_values) in [
            ("images", "active-oscar", "", ""),
            ("removed_images", "removed-oscar", "removed_at, ", "1, "),
        ] {
            conn.execute(
                &format!(
                    "INSERT INTO {table} (id, path, timestamp, {extra_columns}invoke_source_id, invoke_owner_id)
                     VALUES (?1, ?2, 1, {extra_values}?3, 'oscar')"
                ),
                params![
                    id,
                    format!("C:/Invoke/outputs/images/{id}.png"),
                    "C:\\Invoke\\databases\\InvokeAI.db"
                ],
            )
            .unwrap();
        }
        let input = super::InvokeImageOwnerInventoryInput {
            db_path: "c:/invoke/databases/invokeai.db".to_string(),
            images: ["active-oscar", "removed-oscar"]
                .into_iter()
                .map(|id| super::InvokeImageOwnerInventoryItem {
                    id: id.to_string(),
                    invoke_owner_id: Some("system".to_string()),
                })
                .collect(),
        };

        let result = super::reconcile_invoke_owner_inventory_inner(&conn, &input).unwrap();

        if cfg!(windows) {
            assert_eq!((result.active_updated, result.removed_updated), (1, 1));
            for table in ["images", "removed_images"] {
                let visible_to_oscar: i64 = conn
                    .query_row(
                        &format!("SELECT COUNT(*) FROM {table} WHERE invoke_owner_id = 'oscar'"),
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(visible_to_oscar, 0, "{table} still shows Oscar's old owner");
            }
        } else {
            // Off Windows the source id is compared exactly, so this spelling is another source.
            assert_eq!((result.active_updated, result.removed_updated), (0, 0));
        }
    }

    // #568: the full SCAN of `images` read each row's late columns past about 40 KB of overflow
    // pages. Every read must come from an index that already exists.
    #[test]
    fn owner_inventory_reads_use_the_existing_indexes() {
        let conn = Connection::open_in_memory().unwrap();
        apply_all_migrations(&conn);
        let input = seed_owner_inventory_fixture(&conn);
        super::reconcile_invoke_owner_inventory_inner(&conn, &input).unwrap();

        let plan = |sql: &str, params: &[&dyn rusqlite::ToSql]| -> String {
            conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                .unwrap()
                .query_map(params, |row| row.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .join(" | ")
        };
        for (table, source_index, id_index) in [
            (
                "images",
                "idx_images_invoke_source_owner",
                "sqlite_autoindex_images_1",
            ),
            (
                "removed_images",
                // The planner picks this covering index, which also holds the source and owner.
                "idx_removed_images_maintenance_counts_v1",
                "sqlite_autoindex_removed_images_1",
            ),
        ] {
            let sql = super::owner_inventory_sql(table);
            let current = plan(&sql.current, &[&"c:/invoke/databases/invokeai.db"]);
            let target = plan(&sql.target, &[]);
            let update = plan(&sql.update, &[]);
            eprintln!("{table}\n  current: {current}\n  target: {target}\n  update: {update}");
            assert!(
                current.contains(&format!("{table} USING COVERING INDEX {source_index}")),
                "{current}"
            );
            assert!(
                target.contains(&format!("USING COVERING INDEX {id_index} (id=?)")),
                "{target}"
            );
            assert!(
                update.contains("USING INTEGER PRIMARY KEY (rowid=?)"),
                "{update}"
            );
        }
    }

    /// Runs `entry` while another connection holds the SQLite write lock for 400 ms, optionally
    /// together with the facet-build coordinator, and returns what it did and how long it waited.
    fn inventory_against_a_writer(
        name: &str,
        holder_owns_facet_build: bool,
        entry: fn(
            &Connection,
            &super::InvokeImageOwnerInventoryInput,
        ) -> Result<super::InvokeImageSourceReconcileResult, String>,
    ) -> (
        Result<super::InvokeImageSourceReconcileResult, String>,
        Duration,
        Option<String>,
    ) {
        let _serial = crate::db::facets::serialize_facet_lock_test();
        let (_temporary_database, db_path) = migrated_file_database(name);
        let seed = Connection::open(&db_path).unwrap();
        let input = seed_owner_inventory_fixture(&seed);
        drop(seed);

        let (locked_tx, locked_rx) = mpsc::sync_channel(0);
        let writer_path = db_path.clone();
        let writer = thread::spawn(move || {
            // A facet build owns the build lock and then writes; an import or a thumbnail write
            // takes only the SQLite write lock.
            let _build = holder_owns_facet_build.then(|| {
                crate::db::facets::lock_facet_builds("test facet build").expect("facet build lock")
            });
            let conn = Connection::open(&writer_path).unwrap();
            crate::db::configure_connection(&conn).unwrap();
            conn.execute_batch("BEGIN IMMEDIATE").unwrap();
            conn.execute(
                "UPDATE images SET notes = 'writer' WHERE id = 'image-0'",
                [],
            )
            .unwrap();
            locked_tx.send(()).unwrap();
            thread::sleep(Duration::from_millis(400));
            conn.execute_batch("COMMIT").unwrap();
        });
        locked_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        let conn = Connection::open(&db_path).unwrap();
        crate::db::configure_connection(&conn).unwrap();
        let started = Instant::now();
        let result = entry(&conn, &input);
        let waited = started.elapsed();
        writer.join().unwrap();
        let notes = conn
            .query_row("SELECT notes FROM images WHERE id = 'image-0'", [], |row| {
                row.get(0)
            })
            .unwrap();
        (result, waited, notes)
    }

    // #568: the inventory waits for a facet build to finish, then for the write lock it still
    // holds, and then succeeds; it neither fails with `SQLITE_BUSY` nor skips the wait.
    #[test]
    fn owner_inventory_waits_for_a_facet_build_holding_the_write_lock() {
        let (result, waited, notes) = inventory_against_a_writer(
            "inventory-facet-build",
            true,
            super::reconcile_invoke_owner_inventory_after_facet_builds,
        );
        let result = result.expect("the inventory must wait for the facet build, not fail");
        assert!(
            waited >= Duration::from_millis(300),
            "waited only {waited:?}"
        );
        assert!(result.active_updated > 0);
        assert_eq!(notes.as_deref(), Some("writer"), "the facet write is kept");
    }

    // #568: an import or a thumbnail write holds the SQLite write lock without the facet
    // coordinator. The inventory reads before it writes, so it must start IMMEDIATE and wait for
    // that lock; a deferred transaction would read first and then fail at its first write with
    // a stale snapshot.
    #[test]
    fn owner_inventory_waits_for_a_plain_writer_holding_the_write_lock() {
        let (result, waited, notes) = inventory_against_a_writer(
            "inventory-plain-writer",
            false,
            super::reconcile_invoke_owner_inventory_inner,
        );
        let result = result.expect("the inventory must wait for the writer, not fail");
        assert!(
            waited >= Duration::from_millis(300),
            "waited only {waited:?}"
        );
        assert!(result.active_updated > 0);
        assert_eq!(notes.as_deref(), Some("writer"), "the other write is kept");
    }

    // #568: through the entry the Tauri command calls, the inventory runs its index-driven
    // statements (the two temp tables it fills, then writes by rowid) and not one UPDATE that
    // scans the library.
    #[test]
    fn owner_inventory_entry_runs_the_index_driven_statements() {
        let _serial = crate::db::facets::serialize_facet_lock_test();
        use rusqlite::hooks::{AuthAction, Authorization};
        use std::collections::BTreeSet;
        use std::sync::{Arc, Mutex};

        let mut conn = Connection::open_in_memory().unwrap();
        apply_all_migrations(&conn);
        let input = seed_owner_inventory_fixture(&conn);
        let seen = Arc::new(Mutex::new(BTreeSet::new()));
        let recorder = seen.clone();
        conn.authorizer(Some(move |context: rusqlite::hooks::AuthContext<'_>| {
            let entry = match context.action {
                AuthAction::Insert { table_name } => Some(format!("insert {table_name}")),
                AuthAction::Update { table_name, .. } => Some(format!("update {table_name}")),
                _ => None,
            };
            if let Some(entry) = entry {
                recorder.lock().unwrap().insert(entry);
            }
            Authorization::Allow
        }))
        .unwrap();

        let result =
            super::reconcile_invoke_owner_inventory_after_facet_builds(&conn, &input).unwrap();
        conn.authorizer(None::<fn(rusqlite::hooks::AuthContext<'_>) -> Authorization>)
            .unwrap();

        assert!(result.active_updated > 0 && result.removed_updated > 0);
        let seen = seen.lock().unwrap();
        for statement in [
            "insert temp_invoke_owner_current",
            "insert temp_invoke_owner_target",
            "update images",
            "update removed_images",
        ] {
            assert!(
                seen.contains(statement),
                "the entry never ran `{statement}`: {seen:?}"
            );
        }
    }

    #[test]
    fn owner_scope_reconciles_active_and_removed_rows_without_deleting_or_touching_other_roots() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        for (id, owner) in [("owner-a", "a"), ("owner-b", "b")] {
            let mut image = create_image_record(id, 100, 10, "{}");
            image.path = format!("C:/Invoke/outputs/images/{id}.png");
            image.invoke_image_name = Some(format!("{id}.png"));
            image.invoke_owner_id = Some(owner.to_string());
            super::save_images_batch_inner(&conn, &[image]).expect("insert Invoke row");
        }
        let mut outside = create_image_record("outside", 100, 10, "{}");
        outside.path = "C:/Other/outputs/images/outside.png".to_string();
        outside.invoke_image_name = Some("outside.png".to_string());
        outside.invoke_owner_id = Some("b".to_string());
        super::save_images_batch_inner(&conn, &[outside]).expect("insert outside row");
        conn.execute(
            "INSERT INTO removed_images (
                id, path, timestamp, metadata_json, removed_at,
                invoke_image_name, invoke_owner_id
             ) VALUES (
                'removed-a', 'C:/Invoke/outputs/images/removed-a.png', 100, '{}', 200,
                'removed-a.png', 'a'
             )",
            [],
        )
        .expect("insert removed row");
        conn.execute(
            "INSERT INTO invoke_scope_cache_state (
                scope_key, db_path, images_root, scope_mode, owner_id,
                status, generation, built_generation, updated_at
             ) VALUES ('old-ready', 'C:/Old/invokeai.db', 'C:/Old', 'all', NULL,
                       'ready', 0, 0, 1)",
            [],
        )
        .expect("insert previously prepared source cache");

        let owner_result = super::refresh_invoke_owner_scope_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "c:/invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("a".to_string()),
                force_refresh: false,
            },
        )
        .expect("apply owner scope");
        assert!(owner_result.changed);
        assert_eq!(owner_result.active_updated, 0);
        let old_cache: (String, i64) = conn
            .query_row(
                "SELECT status, generation FROM invoke_scope_cache_state
                 WHERE scope_key = 'old-ready'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("old cache state");
        assert_eq!(
            old_cache,
            ("dirty".to_string(), 1),
            "source classification must invalidate projections that previously treated rows as local"
        );

        let active: Vec<String> = conn
            .prepare("SELECT id FROM scoped_images ORDER BY id")
            .expect("prepare active visibility")
            .query_map([], |row| row.get(0))
            .expect("query active visibility")
            .collect::<Result<_, _>>()
            .expect("collect active visibility");
        assert_eq!(active, vec!["outside".to_string(), "owner-a".to_string()]);
        let removed_visible: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM scoped_removed_images WHERE id = 'removed-a')",
                [],
                |row| row.get(0),
            )
            .expect("removed visibility");
        assert_eq!(removed_visible, 1);

        conn.execute(
            "UPDATE images SET invoke_scope_hidden = 0 WHERE id = 'owner-b'",
            [],
        )
        .expect("introduce visibility drift");
        let no_op_result = super::refresh_invoke_owner_scope_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "c:/invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("a".to_string()),
                force_refresh: false,
            },
        )
        .expect("validate unchanged owner scope");
        assert_eq!(
            no_op_result,
            super::InvokeOwnerScopeRefreshResult::default()
        );
        let drifted_visibility: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM scoped_images WHERE id = 'owner-b')",
                [],
                |row| row.get(0),
            )
            .expect("drifted visibility");
        assert_eq!(
            drifted_visibility, 0,
            "logical scope must ignore drift in the retired compatibility column"
        );

        let forced_result = super::refresh_invoke_owner_scope_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "c:/invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("a".to_string()),
                force_refresh: true,
            },
        )
        .expect("force owner visibility repair");
        assert_eq!(forced_result.active_updated, 0);

        let mut generic_late = create_image_record("generic-late", 101, 10, "{}");
        generic_late.path = "C:/Invoke/outputs/images/generic-late.png".to_string();
        let mut owner_late = create_image_record("owner-late", 102, 10, "{}");
        owner_late.path = "C:/Invoke/outputs/images/owner-late.png".to_string();
        owner_late.invoke_image_name = Some("owner-late.png".to_string());
        owner_late.invoke_owner_id = Some("a".to_string());
        super::save_images_batch_inner(&conn, &[generic_late, owner_late])
            .expect("insert rows while owner scope is active");
        let late_visibility: Vec<String> = conn
            .prepare(
                "SELECT id FROM scoped_images
                 WHERE id IN ('generic-late', 'owner-late') ORDER BY id",
            )
            .expect("prepare late visibility")
            .query_map([], |row| row.get(0))
            .expect("query late visibility")
            .collect::<Result<_, _>>()
            .expect("collect late visibility");
        assert_eq!(
            late_visibility,
            vec!["owner-late".to_string()],
            "generic rescans must fail closed while authoritative owner imports may match"
        );

        let stale_result = super::refresh_invoke_owner_scope_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "C:/Invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("stale".to_string()),
                force_refresh: false,
            },
        )
        .expect("apply stale owner scope");
        assert_eq!(stale_result.active_updated, 0);
        let visible_in_root: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM scoped_images
                 WHERE path LIKE 'C:/Invoke/outputs/images/%'",
                [],
                |row| row.get(0),
            )
            .expect("visible owner rows");
        assert_eq!(visible_in_root, 0);

        let all_result = super::refresh_invoke_owner_scope_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "C:/Invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::All,
                owner_id: None,
                force_refresh: false,
            },
        )
        .expect("apply all-owner scope");
        assert_eq!(all_result.active_updated, 0);
        assert_eq!(all_result.removed_updated, 0);
        let total_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM images", [], |row| row.get(0))
            .expect("active row count");
        assert_eq!(total_rows, 5, "scope changes must never delete stored rows");
        let visible_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM scoped_images", [], |row| row.get(0))
            .expect("visible active row count");
        assert_eq!(visible_rows, 5);
    }

    #[test]
    fn prepared_owner_scope_restores_isolated_facet_and_collection_caches() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        for (id, owner) in [("owner-a", "a"), ("owner-b", "b")] {
            let mut image = create_image_record(id, 100, 10, "{}");
            image.path = format!("C:/Invoke/outputs/images/{id}.png");
            image.invoke_image_name = Some(format!("{id}.png"));
            image.invoke_owner_id = Some(owner.to_string());
            super::save_images_batch_inner(&conn, &[image]).expect("insert owner row");
        }
        conn.execute(
            "INSERT INTO collections (id, name, created_at, source)
             VALUES ('shared', 'Shared', 1, 'ambit')",
            [],
        )
        .expect("insert collection");

        let scope = |owner: &str| super::InvokeOwnerScopeInput {
            db_path: "C:/Invoke/databases/invokeai.db".to_string(),
            images_root: "C:/Invoke".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some(owner.to_string()),
            force_refresh: false,
        };

        let first_a = super::refresh_invoke_owner_scope_inner(&conn, &scope("a"))
            .expect("activate cold owner a");
        assert_eq!(
            first_a.cache_status.state,
            super::FacetScopeCacheState::Missing
        );
        let claim_a =
            super::begin_active_scope_cache_build_inner(&conn).expect("begin owner a cache");
        conn.execute("DELETE FROM facet_cache", []).unwrap();
        conn.execute(
            "INSERT INTO facet_cache (facet_type, resource_name, count)
             VALUES ('tools', 'Owner A', 11)",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE collections SET dynamic_count = 11 WHERE id = 'shared'",
            [],
        )
        .unwrap();
        super::commit_active_scope_cache_inner(&conn, &claim_a.ticket())
            .expect("commit owner a cache");

        let first_b = super::refresh_invoke_owner_scope_inner(&conn, &scope("b"))
            .expect("activate cold owner b");
        assert_eq!(
            first_b.cache_repair.action,
            super::InvokeScopeCacheAction::Full
        );
        let claim_b =
            super::begin_active_scope_cache_build_inner(&conn).expect("begin owner b cache");
        conn.execute("DELETE FROM facet_cache", []).unwrap();
        conn.execute(
            "INSERT INTO facet_cache (facet_type, resource_name, count)
             VALUES ('tools', 'Owner B', 22)",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE collections SET dynamic_count = 22 WHERE id = 'shared'",
            [],
        )
        .unwrap();
        super::commit_active_scope_cache_inner(&conn, &claim_b.ticket())
            .expect("commit owner b cache");

        let warm_a = super::refresh_invoke_owner_scope_inner(&conn, &scope("a"))
            .expect("restore owner a cache");
        assert_eq!(
            warm_a.cache_repair.action,
            super::InvokeScopeCacheAction::Restored
        );
        assert_eq!(
            warm_a.cache_status.state,
            super::FacetScopeCacheState::Ready
        );
        let restored_facet: (String, i64) = conn
            .query_row(
                "SELECT resource_name, count FROM facet_cache WHERE facet_type = 'tools'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(restored_facet, ("Owner A".into(), 11));
        let restored_count: i64 = conn
            .query_row(
                "SELECT dynamic_count FROM collections WHERE id = 'shared'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(restored_count, 11);

        conn.execute(
            "INSERT INTO image_loras (image_id, lora_name)
             VALUES ('owner-a', 'NewDetailer')",
            [],
        )
        .expect("mutate one owner-a resource");
        let selective_a = super::refresh_invoke_owner_scope_inner(&conn, &scope("a"))
            .expect("restore owner a for selective repair");
        assert_eq!(
            selective_a.cache_repair.action,
            super::InvokeScopeCacheAction::Selective
        );
        assert_eq!(
            selective_a.cache_repair.resources.loras,
            vec!["NewDetailer".to_string()]
        );
        assert!(selective_a.cache_repair.facet_types.is_empty());
        assert!(!selective_a.cache_repair.collections_dirty);
        let stale_but_isolated_facet: (String, i64) = conn
            .query_row(
                "SELECT resource_name, count FROM facet_cache WHERE facet_type = 'tools'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stale_but_isolated_facet, ("Owner A".into(), 11));

        let selective_claim = super::begin_active_scope_cache_build_inner(&conn)
            .expect("begin selective owner-a repair");
        assert_eq!(
            selective_claim.cache_repair.resources.loras,
            vec!["NewDetailer".to_string()],
            "dirty reasons added before the claim must be part of the claimed plan"
        );
        let touches = crate::db::facets::FacetResourceTouches {
            loras: vec!["NewDetailer".to_string()],
            ..Default::default()
        };
        crate::db::facets::refresh_live_facet_resources_in_transaction(&conn, &touches)
            .expect("repair exact owner-a resource");
        let committed_a = super::commit_active_scope_cache_inner(&conn, &selective_claim.ticket())
            .expect("commit selective owner-a repair");
        assert_eq!(committed_a.state, super::FacetScopeCacheState::Ready);
        assert_eq!(committed_a.generation, selective_claim.generation);
        assert_eq!(
            committed_a.built_generation,
            Some(selective_claim.generation)
        );
        let owner_a_dirty_items: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_cache_dirty_items
                 WHERE scope_key = ?1",
                [super::invoke_scope_cache_key(
                    "C:/Invoke/databases/invokeai.db",
                    super::InvokeOwnerScopeMode::Owner,
                    Some("a"),
                )],
                |row| row.get(0),
            )
            .expect("owner-a dirty ledger count");
        assert_eq!(owner_a_dirty_items, 0);

        let shared_model_dirty_b = super::refresh_invoke_owner_scope_inner(&conn, &scope("b"))
            .expect("activate owner b after shared model inventory changed");
        assert_eq!(
            shared_model_dirty_b.cache_repair.action,
            super::InvokeScopeCacheAction::Selective
        );
        assert_eq!(
            shared_model_dirty_b.cache_repair.resources.loras,
            vec!["NewDetailer".to_string()]
        );
    }

    #[test]
    fn restored_scope_snapshot_hides_thumbnails_masked_since_it_was_saved() {
        // Startup can show a restored snapshot while its repair runs in the background, so the
        // snapshot must never reveal a thumbnail that the current privacy mask hides.
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let hidden = create_image_record("hidden-image", 100, 10, "{}");
        let shown = create_image_record("shown-image", 101, 10, "{}");
        let safe = create_image_record("safe-image", 102, 10, "{}");
        super::save_images_batch_inner(&conn, &[hidden.clone(), shown.clone(), safe])
            .expect("insert images");
        conn.execute_batch(
            "UPDATE images SET thumbnail_path = 'thumbs/shown.webp' WHERE id = 'shown-image';
             UPDATE images SET privacy_hidden = 1, thumbnail_path = 'thumbs/hidden.webp'
             WHERE id = 'hidden-image';
             UPDATE images SET privacy_hidden = 1, thumbnail_path = 'thumbs/safe.webp'
             WHERE id = 'safe-image';",
        )
        .expect("mask images after the snapshot, including one used as a safe thumbnail");
        conn.execute(
            "INSERT INTO privacy_mask_keywords (keyword) VALUES ('secret')",
            [],
        )
        .expect("widen mask after the snapshot");
        conn.execute_batch(
            "INSERT INTO invoke_scope_cache_state (
                 scope_key, db_path, images_root, scope_mode, status, generation, built_generation, updated_at
             ) VALUES ('scope', 'D:/Invoke/invokeai.db', 'D:/Invoke', 'all', 'dirty', 2, 1, 0);
             INSERT INTO invoke_scope_facet_cache (
                 scope_key, facet_type, resource_name, count, thumbnail_path,
                 safe_thumbnail_path, thumbnail_image_id, thumbnail_is_sensitive,
                 thumbnail_sensitivity_override
             ) VALUES
                 ('scope', 'loras', 'MySecretStyle', 1, NULL, NULL, NULL, 0, NULL),
                 ('scope', 'checkpoints', 'HiddenThumb', 1, NULL, NULL, 'hidden-image', 0, NULL),
                 ('scope', 'checkpoints', 'ShownThumb', 1, NULL, NULL, 'shown-image', 0, NULL),
                 ('scope', 'loras', 'SecretButAllowed', 1, NULL, NULL, 'hidden-image', 0, 0),
                 ('scope', 'checkpoints', 'SafeNowHidden', 1, 'thumbs/hidden.webp',
                  'thumbs/safe.webp', 'hidden-image', 1, NULL),
                 ('scope', 'checkpoints', 'ShowsSafeNowHidden', 1, 'thumbs/safe.webp',
                  'thumbs/safe.webp', NULL, 0, NULL),
                 ('scope', 'checkpoints', 'SafeStillShown', 1, 'thumbs/hidden.webp',
                  'thumbs/shown.webp', 'hidden-image', 1, NULL);
             INSERT INTO collections (id, name) VALUES
                 ('masked', 'Masked'), ('masked-thumb', 'Masked thumb'), ('visible', 'Visible'),
                 ('safe-now-hidden', 'Safe now hidden'), ('safe-still-shown', 'Safe still shown');",
        )
        .expect("seed snapshot saved before the mask changed");
        conn.execute(
            "INSERT INTO invoke_scope_collection_cache (
                 scope_key, collection_id, dynamic_thumbnail_path, dynamic_safe_thumbnail_path,
                 dynamic_thumbnail_is_sensitive
             ) VALUES
                 ('scope', 'masked', ?1, NULL, 0),
                 ('scope', 'masked-thumb', 'thumbs/hidden.webp', NULL, 0),
                 ('scope', 'visible', ?2, NULL, 0),
                 ('scope', 'safe-now-hidden', 'thumbs/hidden.webp', 'thumbs/safe.webp', 1),
                 ('scope', 'safe-still-shown', 'thumbs/hidden.webp', 'thumbs/shown.webp', 1)",
            params![hidden.path, shown.path],
        )
        .expect("seed collection snapshot");

        super::restore_scope_cache(&conn, "scope").expect("restore snapshot");

        let facet = |name: &str| -> i64 {
            conn.query_row(
                "SELECT thumbnail_is_sensitive FROM facet_cache WHERE resource_name = ?1",
                [name],
                |row| row.get(0),
            )
            .expect("restored facet")
        };
        assert_eq!(facet("MySecretStyle"), 1, "name matches a masked keyword");
        assert_eq!(facet("HiddenThumb"), 1, "thumbnail image is now hidden");
        assert_eq!(facet("ShownThumb"), 0, "unmasked thumbnails stay visible");
        assert_eq!(facet("SecretButAllowed"), 0, "a user override still wins");
        // A safe thumbnail is shown unblurred in place of a sensitive one, so a safe image
        // hidden since the snapshot must stop being offered.
        let facet_safe = |name: &str| -> Option<String> {
            conn.query_row(
                "SELECT safe_thumbnail_path FROM facet_cache WHERE resource_name = ?1",
                [name],
                |row| row.get(0),
            )
            .expect("restored facet safe thumbnail")
        };
        assert_eq!(
            facet_safe("SafeNowHidden"),
            None,
            "hidden safe thumbnail dropped"
        );
        assert_eq!(facet("SafeNowHidden"), 1);
        assert_eq!(facet_safe("ShowsSafeNowHidden"), None);
        assert_eq!(
            facet("ShowsSafeNowHidden"),
            1,
            "a shown thumbnail hidden since the snapshot is masked even without an image id"
        );
        assert_eq!(
            facet_safe("SafeStillShown").as_deref(),
            Some("thumbs/shown.webp"),
            "a safe thumbnail that is still visible is kept"
        );
        let collection = |id: &str| -> i64 {
            conn.query_row(
                "SELECT dynamic_thumbnail_is_sensitive FROM collections WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .expect("restored collection")
        };
        assert_eq!(collection("masked"), 1, "image path is now hidden");
        assert_eq!(
            collection("masked-thumb"),
            1,
            "thumbnail path is now hidden"
        );
        assert_eq!(collection("visible"), 0);
        let collection_safe = |id: &str| -> Option<String> {
            conn.query_row(
                "SELECT dynamic_safe_thumbnail_path FROM collections WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .expect("restored collection safe thumbnail")
        };
        assert_eq!(collection_safe("safe-now-hidden"), None);
        assert_eq!(collection("safe-now-hidden"), 1);
        assert_eq!(
            collection_safe("safe-still-shown").as_deref(),
            Some("thumbs/shown.webp")
        );
    }

    #[test]
    fn restored_scope_mask_looks_up_images_by_index() {
        // The mask runs on every startup restore, so a full scan of images per collection or
        // facet blocks a large library for minutes before it is shown (#430).
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        for sql in super::restored_scope_mask_statements() {
            let mut stmt = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                .expect("explain mask");
            let plan: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(3))
                .expect("plan rows")
                .collect::<Result<_, _>>()
                .expect("plan");
            assert!(
                !plan.iter().any(|step| step.starts_with("SCAN i")),
                "mask must not scan images: {plan:?}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn owner_scope_reuses_cache_when_windows_path_casing_changes() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let old_db_path = "c:/invoke/databases/invokeai.db";
        let old_scope_key = format!("{old_db_path}\u{1f}owner\u{1f}owner-a");

        let mut image = create_image_record("owner-a-image", 100, 10, "{}");
        image.path = "C:/Invoke/outputs/images/owner-a-image.png".to_string();
        image.invoke_image_name = Some("owner-a-image.png".to_string());
        image.invoke_owner_id = Some("owner-a".to_string());
        super::save_images_batch_inner(&conn, &[image]).expect("insert owner image");
        conn.execute(
            "UPDATE images SET invoke_source_id = ?1 WHERE id = 'owner-a-image'",
            [old_db_path],
        )
        .expect("seed source identity");
        conn.execute(
            "INSERT INTO invoke_owner_scope_state (
                 state_key, db_path, images_root, scope_mode, owner_id, updated_at
             ) VALUES ('current', ?1, 'C:/Invoke', 'owner', 'owner-a', 1)",
            [old_db_path],
        )
        .expect("seed previous owner scope");
        conn.execute(
            "INSERT INTO invoke_scope_cache_state (
                 scope_key, db_path, images_root, scope_mode, owner_id,
                 status, generation, built_generation, updated_at
             ) VALUES (?1, ?2, 'C:/Invoke', 'owner', 'owner-a', 'ready', 3, 3, 1)",
            params![old_scope_key, old_db_path],
        )
        .expect("seed prepared mixed-case cache");
        conn.execute(
            "INSERT INTO invoke_scope_facet_cache (
                 scope_key, facet_type, resource_name, count
             ) VALUES (?1, 'tools', 'Cached Tool', 1)",
            [&old_scope_key],
        )
        .expect("seed prepared facet");
        conn.execute(
            "INSERT INTO facet_cache (facet_type, resource_name, count)
             VALUES ('tools', 'Cached Tool', 1)",
            [],
        )
        .expect("seed active facet projection");
        conn.execute(
            "UPDATE invoke_scope_cache_control
             SET active_scope_key = ?1 WHERE state_key = 'current'",
            [&old_scope_key],
        )
        .expect("activate mixed-case cache");

        let result = super::refresh_invoke_owner_scope_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "C:/Invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("owner-a".to_string()),
                force_refresh: false,
            },
        )
        .expect("reuse mixed-case Windows cache");

        assert_eq!(
            result.cache_repair.action,
            super::InvokeScopeCacheAction::Restored
        );
        assert_eq!(
            result.cache_status.state,
            super::FacetScopeCacheState::Ready
        );
        let canonical_db_path = "C:/Invoke/databases/invokeai.db";
        let canonical_scope_key = format!("{canonical_db_path}\u{1f}owner\u{1f}owner-a");
        let state: (String, String, String) = conn
            .query_row(
                "SELECT scope_key, db_path, images_root
                 FROM invoke_scope_cache_state WHERE scope_key = ?1",
                [&canonical_scope_key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("canonical cache state");
        assert_eq!(
            state,
            (
                canonical_scope_key.clone(),
                canonical_db_path.to_string(),
                "C:/Invoke".to_string()
            )
        );
        let old_state_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_cache_state WHERE scope_key = ?1",
                [&old_scope_key],
                |row| row.get(0),
            )
            .expect("old cache count");
        assert_eq!(old_state_count, 0);
        let source_id: String = conn
            .query_row(
                "SELECT invoke_source_id FROM images WHERE id = 'owner-a-image'",
                [],
                |row| row.get(0),
            )
            .expect("canonical image source");
        assert_eq!(source_id, canonical_db_path);

        let mut newly_synced = create_image_record("new-owner-a-image", 101, 10, "{}");
        newly_synced.path = "C:/Invoke/outputs/images/new-owner-a-image.png".to_string();
        newly_synced.invoke_image_name = Some("new-owner-a-image.png".to_string());
        newly_synced.invoke_owner_id = Some("owner-a".to_string());
        super::save_images_batch_inner(&conn, &[newly_synced])
            .expect("insert using configured path casing");
        conn.execute(
            "UPDATE images SET invoke_source_id = ?1 WHERE id = 'new-owner-a-image'",
            [canonical_db_path],
        )
        .expect("assign configured source identity");
        let visible_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM scoped_images
                 WHERE id = 'new-owner-a-image'",
                [],
                |row| row.get(0),
            )
            .expect("visible newly synced image");
        assert_eq!(visible_count, 1);
    }

    #[cfg(windows)]
    #[test]
    fn owner_scope_normalizes_only_different_source_aliases_on_repeated_startup() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let canonical = "C:/Invoke/databases/invokeai.db";
        conn.execute(
            "INSERT INTO invoke_owner_scope_state (
                 state_key, db_path, images_root, scope_mode, boards_verified, updated_at
             ) VALUES ('current', ?1, 'C:/Invoke', 'all', 1, 1)",
            [canonical],
        )
        .expect("current canonical scope");
        let fixtures = [
            ("canonical", Some(canonical)),
            ("case-alias", Some("c:/invoke/databases/invokeai.db")),
            ("slash-alias", Some("C:\\Invoke\\databases\\invokeai.db\\")),
            ("unrelated", Some("C:/Other/databases/invokeai.db")),
            ("local", None),
        ];
        conn.execute_batch("CREATE TABLE normalization_audit (table_name TEXT, id TEXT);")
            .expect("normalization audit");
        for table in ["images", "removed_images", "collections"] {
            for (id, source) in fixtures {
                let sql = match table {
                    "collections" => "INSERT INTO collections (id, name, source, invoke_source_id)
                                      VALUES (?1, ?1, CASE WHEN ?2 IS NULL THEN 'ambit' ELSE 'invoke' END, ?2)",
                    "removed_images" => "INSERT INTO removed_images (id, path, timestamp, removed_at, invoke_source_id)
                                         VALUES (?1, 'C:/Library/' || ?1 || '.png', 1, 2, ?2)",
                    _ => "INSERT INTO images (id, path, timestamp, invoke_source_id)
                          VALUES (?1, 'C:/Library/' || ?1 || '.png', 1, ?2)",
                };
                conn.execute(sql, params![id, source])
                    .expect("source fixture");
            }
            conn.execute_batch(&format!(
                "CREATE TRIGGER audit_{table}_normalization AFTER UPDATE OF invoke_source_id ON {table}
                 BEGIN INSERT INTO normalization_audit VALUES ('{table}', NEW.id); END;"
            )).expect("observe actual source updates");
        }
        let input = super::InvokeOwnerScopeInput {
            db_path: canonical.into(),
            images_root: "C:/Invoke".into(),
            mode: super::InvokeOwnerScopeMode::All,
            owner_id: None,
            force_refresh: false,
        };
        for _ in 0..2 {
            super::refresh_invoke_owner_scope_inner(&conn, &input)
                .expect("repeat owner preparation");
        }
        for table in ["images", "removed_images", "collections"] {
            let updates: Vec<String> = conn
                .prepare("SELECT id FROM normalization_audit WHERE table_name = ?1 ORDER BY id")
                .expect("audit query")
                .query_map([table], |row| row.get(0))
                .expect("audit rows")
                .collect::<Result<_, _>>()
                .expect("audit results");
            assert_eq!(updates, ["case-alias", "slash-alias"],
                "{table}: canonical rows must not be rewritten and each alias needs only one update");
            for (id, original) in fixtures {
                let source: Option<String> = conn
                    .query_row(
                        &format!("SELECT invoke_source_id FROM {table} WHERE id = ?1"),
                        [id],
                        |row| row.get(0),
                    )
                    .expect("retained source identity");
                let expected = match id {
                    "case-alias" | "slash-alias" => Some(canonical),
                    _ => original,
                };
                assert_eq!(source.as_deref(), expected, "{table}/{id}");
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn owner_scope_marks_conflicting_windows_path_aliases_dirty() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let canonical_db_path = "C:/Invoke/databases/invokeai.db";
        let alias_db_path = "c:/invoke/databases/invokeai.db";
        let canonical_key = format!("{canonical_db_path}\u{1f}owner\u{1f}owner-a");
        let alias_key = format!("{alias_db_path}\u{1f}owner\u{1f}owner-a");
        for (key, path, updated_at) in [
            (&canonical_key, canonical_db_path, 1),
            (&alias_key, alias_db_path, 2),
        ] {
            conn.execute(
                "INSERT INTO invoke_scope_cache_state (
                     scope_key, db_path, images_root, scope_mode, owner_id,
                     status, generation, built_generation, updated_at
                 ) VALUES (?1, ?2, 'C:/Invoke', 'owner', 'owner-a', 'ready', 3, 3, ?3)",
                params![key, path, updated_at],
            )
            .expect("seed conflicting cache identity");
            conn.execute(
                "INSERT INTO invoke_scope_facet_cache (
                     scope_key, facet_type, resource_name, count
                 ) VALUES (?1, 'tools', ?2, 1)",
                params![key, path],
            )
            .expect("seed conflicting facet");
        }
        conn.execute(
            "UPDATE invoke_scope_cache_control SET active_scope_key = ?1 WHERE state_key = 'current'",
            [&alias_key],
        )
        .expect("activate alias cache");

        let tx = conn.unchecked_transaction().expect("identity transaction");
        super::canonicalize_windows_invoke_identity(&tx, canonical_db_path, "C:/Invoke")
            .expect("canonicalize conflicting aliases");
        tx.commit().expect("commit canonical identity");

        let status =
            super::read_scope_cache_status(&conn, &canonical_key).expect("canonical cache status");
        assert_eq!(status.state, super::FacetScopeCacheState::Dirty);
        let cached_facets: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_facet_cache WHERE scope_key = ?1",
                [&canonical_key],
                |row| row.get(0),
            )
            .expect("canonical facet count");
        assert_eq!(cached_facets, 0);
        let full_dirty: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_cache_dirty_items
                 WHERE scope_key = ?1 AND domain = 'full'",
                [&canonical_key],
                |row| row.get(0),
            )
            .expect("full dirty marker");
        assert_eq!(full_dirty, 1);
    }

    #[test]
    fn scope_cache_abort_releases_exact_build_for_retry_and_retains_dirty_ledger() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let input = super::InvokeOwnerScopeInput {
            db_path: "C:/Invoke/databases/invokeai.db".to_string(),
            images_root: "C:/Invoke".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some("a".to_string()),
            force_refresh: false,
        };
        super::refresh_invoke_owner_scope_inner(&conn, &input).expect("activate owner");
        let claim = super::begin_active_scope_cache_build_inner(&conn).expect("begin cache build");
        conn.execute(
            "INSERT OR IGNORE INTO invoke_scope_cache_dirty_items
             (scope_key, domain, facet_type, resource_name)
             VALUES (?1, 'full', '', '')",
            [&claim.scope_key],
        )
        .expect("seed dirty reason");

        let aborted = super::abort_active_scope_cache_build_inner(&conn, &claim.ticket())
            .expect("abort cache build");
        assert_eq!(aborted.state, super::FacetScopeCacheState::Dirty);
        let retained: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_cache_dirty_items WHERE scope_key = ?1",
                [&claim.scope_key],
                |row| row.get(0),
            )
            .expect("retained dirty reasons");
        assert_eq!(retained, 1);

        let retry =
            super::begin_active_scope_cache_build_inner(&conn).expect("retry released cache build");
        assert_eq!(retry.scope_key, claim.scope_key);
        assert_eq!(retry.generation, claim.generation);
        assert_eq!(
            retry.cache_status.state,
            super::FacetScopeCacheState::Building
        );
    }

    fn owner_scope_input(owner: &str) -> super::InvokeOwnerScopeInput {
        super::InvokeOwnerScopeInput {
            db_path: "C:/Invoke/databases/invokeai.db".to_string(),
            images_root: "C:/Invoke".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some(owner.to_string()),
            force_refresh: false,
        }
    }

    /// Owner a has a built snapshot, then one LoRA changes and an earlier page
    /// claims the repair and never finishes it, as after F5 or a quit mid-repair.
    fn owner_a_with_unfinished_repair(conn: &Connection) -> super::InvokeScopeCacheBuildClaim {
        apply_all_migrations(conn);
        for (id, owner) in [("owner-a", "a"), ("owner-b", "b")] {
            let mut image = create_image_record(id, 100, 10, "{}");
            image.path = format!("C:/Invoke/outputs/images/{id}.png");
            image.invoke_image_name = Some(format!("{id}.png"));
            image.invoke_owner_id = Some(owner.to_string());
            super::save_images_batch_inner(conn, &[image]).expect("insert owner row");
        }
        super::refresh_invoke_owner_scope_inner(conn, &owner_scope_input("a"))
            .expect("activate owner a");
        let first = super::begin_active_scope_cache_build_for_session_inner(conn, "page-1")
            .expect("first build");
        conn.execute("DELETE FROM facet_cache", []).unwrap();
        conn.execute(
            "INSERT INTO facet_cache (facet_type, resource_name, count)
             VALUES ('tools', 'Owner A', 11)",
            [],
        )
        .unwrap();
        super::commit_active_scope_cache_for_session_inner(conn, &first.ticket(), "page-1")
            .expect("commit first build");
        conn.execute(
            "INSERT INTO image_loras (image_id, lora_name) VALUES ('owner-a', 'NewDetailer')",
            [],
        )
        .expect("change one owner-a resource");
        let unfinished = super::begin_active_scope_cache_build_for_session_inner(conn, "page-1")
            .expect("claim the repair");
        assert_eq!(
            unfinished.cache_repair.action,
            super::InvokeScopeCacheAction::Selective
        );
        // The repair had started rewriting the live cache when its page went away.
        conn.execute("UPDATE facet_cache SET count = 999", [])
            .unwrap();
        unfinished
    }

    fn live_owner_a_count(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT count FROM facet_cache WHERE resource_name = 'Owner A'",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    #[test]
    fn reloaded_page_takes_over_an_unfinished_repair_and_repairs_only_what_changed() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        let old_claim = owner_a_with_unfinished_repair(&conn);

        // The reloaded page's gate: same scope, a claim from another page session.
        let gate = super::refresh_invoke_owner_scope_inner(&conn, &owner_scope_input("a"))
            .expect("reloaded page gate");
        assert_eq!(
            gate.cache_repair.action,
            super::InvokeScopeCacheAction::Selective
        );
        assert_eq!(
            gate.cache_repair.resources.loras,
            vec!["NewDetailer".to_string()]
        );
        assert_eq!(
            live_owner_a_count(&conn),
            11,
            "the gate restores the snapshot under the selective repair"
        );

        let new_claim = super::begin_active_scope_cache_build_for_session_inner(&conn, "page-2")
            .expect("the reloaded page takes the claim over (#432)");
        assert_eq!(new_claim.generation, old_claim.generation);
        assert_eq!(
            new_claim.cache_repair.action,
            super::InvokeScopeCacheAction::Selective
        );

        // The old page's work unwinds late: it must not release or finish the new claim.
        super::abort_active_scope_cache_build_for_session_inner(
            &conn,
            &old_claim.ticket(),
            "page-1",
        )
        .expect("late abort runs");
        super::commit_active_scope_cache_for_session_inner(&conn, &old_claim.ticket(), "page-1")
            .expect_err("a late commit from the old page must be refused");
        let owner: String = conn
            .query_row(
                "SELECT build_session_id FROM invoke_scope_cache_state WHERE scope_key = ?1",
                [&new_claim.scope_key],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owner, "page-2");

        let committed = super::commit_active_scope_cache_for_session_inner(
            &conn,
            &new_claim.ticket(),
            "page-2",
        )
        .expect("the new page commits its repair");
        assert_eq!(committed.state, super::FacetScopeCacheState::Ready);
        assert_eq!(committed.built_generation, Some(new_claim.generation));
    }

    #[test]
    fn a_stale_claim_after_a_scope_switch_or_forced_refresh_repairs_from_the_restored_snapshot() {
        // Switching away and back: the gate and the claim must agree. A selective claim
        // repairs only the dirty items, so it must start from owner a's restored snapshot,
        // never from the live rows owner b left behind. One session for the gate and the
        // claim, as in the app; the abandoned claim belongs to "page-1".
        let session = "page-2";
        let conn = Connection::open_in_memory().expect("in-memory db");
        owner_a_with_unfinished_repair(&conn);
        super::refresh_invoke_owner_scope_for_session_inner(
            &conn,
            &owner_scope_input("b"),
            session,
        )
        .expect("switch to owner b");
        // Owner a's image changes while owner b is active. The dirty-item triggers record
        // it for every scope, not only the active one, so a's selective repair includes it.
        conn.execute(
            "INSERT INTO image_loras (image_id, lora_name) VALUES ('owner-a', 'WhileBActive')",
            [],
        )
        .expect("change an owner-a resource while owner b is active");
        conn.execute("DELETE FROM facet_cache", []).unwrap();
        conn.execute(
            "INSERT INTO facet_cache (facet_type, resource_name, count)
             VALUES ('tools', 'Owner B', 22)",
            [],
        )
        .unwrap();
        let back = super::refresh_invoke_owner_scope_for_session_inner(
            &conn,
            &owner_scope_input("a"),
            session,
        )
        .expect("switch back to owner a");
        let claim = super::begin_active_scope_cache_build_for_session_inner(&conn, session)
            .expect("claim after switching back");
        assert_eq!(back.cache_repair.action, claim.cache_repair.action);
        assert_eq!(
            claim.cache_repair.action,
            super::InvokeScopeCacheAction::Selective
        );
        assert!(
            claim
                .cache_repair
                .resources
                .loras
                .contains(&"WhileBActive".to_string()),
            "a change made while owner b was active is repaired: {:?}",
            claim.cache_repair.resources.loras
        );
        let owner_b_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM facet_cache WHERE resource_name = 'Owner B'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            owner_b_rows, 0,
            "owner b's live rows must not be repaired as owner a's"
        );
        assert_eq!(
            live_owner_a_count(&conn),
            11,
            "owner a's snapshot is restored"
        );

        // A forced refresh of the unchanged scope takes the same path.
        let conn = Connection::open_in_memory().expect("in-memory db");
        owner_a_with_unfinished_repair(&conn);
        let forced = super::refresh_invoke_owner_scope_for_session_inner(
            &conn,
            &super::InvokeOwnerScopeInput {
                force_refresh: true,
                ..owner_scope_input("a")
            },
            session,
        )
        .expect("forced refresh");
        let claim = super::begin_active_scope_cache_build_for_session_inner(&conn, session)
            .expect("claim after a forced refresh");
        assert_eq!(forced.cache_repair.action, claim.cache_repair.action);
        assert_eq!(
            live_owner_a_count(&conn),
            11,
            "the selective claim starts from the snapshot"
        );
    }

    /// The background owner repair (#539) shows the live cache before it is repaired, which is
    /// safe only because a selective plan has just restored this owner's own snapshot. Rows
    /// that exist only for another owner must not survive that restore.
    #[test]
    fn selective_owner_start_restores_only_its_own_snapshot() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        for (id, owner) in [("owner-a", "a"), ("owner-b", "b")] {
            let mut image = create_image_record(id, 100, 10, "{}");
            image.path = format!("C:/Invoke/outputs/images/{id}.png");
            image.invoke_image_name = Some(format!("{id}.png"));
            image.invoke_owner_id = Some(owner.to_string());
            super::save_images_batch_inner(&conn, &[image]).expect("insert owner row");
        }
        conn.execute(
            "INSERT INTO collections (id, name, created_at, source, filter_state)
             VALUES ('known', 'Known', 1, 'ambit', NULL),
                    ('smart-known', 'Smart known', 1, 'ambit', '{}')",
            [],
        )
        .expect("insert collections");

        super::refresh_invoke_owner_scope_inner(&conn, &owner_scope_input("a"))
            .expect("activate owner a");
        let claim = super::begin_active_scope_cache_build_inner(&conn).expect("begin owner a");
        conn.execute("DELETE FROM facet_cache", []).unwrap();
        conn.execute(
            "INSERT INTO facet_cache (facet_type, resource_name, count)
             VALUES ('tools', 'Owner A', 11)",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE collections
             SET dynamic_count = 11, dynamic_thumbnail_path = 'C:/thumbs/owner-a.webp'
             WHERE id IN ('known', 'smart-known')",
            [],
        )
        .unwrap();
        super::commit_active_scope_cache_inner(&conn, &claim.ticket()).expect("commit owner a");

        // A collection created after the snapshot and a new LoRA make the plan selective.
        conn.execute(
            "INSERT INTO collections (id, name, created_at, source, filter_state)
             VALUES ('late', 'Late', 2, 'ambit', NULL),
                    ('smart-late', 'Smart late', 2, 'ambit', '{}')",
            [],
        )
        .expect("insert collections after the snapshot");
        conn.execute(
            "INSERT INTO image_loras (image_id, lora_name) VALUES ('owner-a', 'NewDetailer')",
            [],
        )
        .expect("change one owner-a resource");
        // What a view of another owner left in the live tables: a facet only b has, a count and
        // a thumbnail of b's image for a collection a's snapshot does not hold, and b's values
        // for the one it does.
        conn.execute(
            "INSERT INTO facet_cache (facet_type, resource_name, count)
             VALUES ('tools', 'Only Owner B', 22)",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE collections
             SET dynamic_count = 22, dynamic_thumbnail_path = 'C:/thumbs/owner-b.webp'
             WHERE id IN ('known', 'late', 'smart-known', 'smart-late')",
            [],
        )
        .unwrap();

        let restart = super::refresh_invoke_owner_scope_inner(&conn, &owner_scope_input("a"))
            .expect("restart on owner a");
        assert_eq!(
            restart.cache_repair.action,
            super::InvokeScopeCacheAction::Selective
        );
        assert!(restart.cache_repair.collections_dirty);

        let facets: Vec<(String, i64)> = conn
            .prepare("SELECT resource_name, count FROM facet_cache ORDER BY resource_name")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(facets, vec![("Owner A".to_string(), 11)]);
        let collection = |id: &str| -> (Option<i64>, Option<String>) {
            conn.query_row(
                "SELECT dynamic_count, dynamic_thumbnail_path FROM collections WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(
            collection("known"),
            (Some(11), Some("C:/thumbs/owner-a.webp".to_string()))
        );
        assert_eq!(
            collection("smart-known"),
            (Some(11), Some("C:/thumbs/owner-a.webp".to_string()))
        );
        assert_eq!(collection("late"), (None, None));
        assert_eq!(collection("smart-late"), (None, None));
    }

    #[test]
    fn unfinished_repair_still_rebuilds_fully_when_selective_would_be_wrong() {
        // A full-rebuild reason recorded before the claim keeps the full rebuild.
        let conn = Connection::open_in_memory().expect("in-memory db");
        let claim = owner_a_with_unfinished_repair(&conn);
        conn.execute(
            "INSERT INTO invoke_scope_cache_dirty_items (scope_key, domain, facet_type, resource_name)
             VALUES (?1, 'full', '', '')",
            [&claim.scope_key],
        )
        .unwrap();
        let gate = super::refresh_invoke_owner_scope_inner(&conn, &owner_scope_input("a"))
            .expect("gate with a full reason");
        assert_eq!(
            gate.cache_repair.action,
            super::InvokeScopeCacheAction::Full
        );

        // No snapshot to restore: nothing was built for a selective repair to start from.
        let conn = Connection::open_in_memory().expect("in-memory db");
        let claim = owner_a_with_unfinished_repair(&conn);
        conn.execute(
            "DELETE FROM invoke_scope_facet_cache WHERE scope_key = ?1",
            [&claim.scope_key],
        )
        .unwrap();
        let gate = super::refresh_invoke_owner_scope_inner(&conn, &owner_scope_input("a"))
            .expect("gate without a snapshot");
        assert_eq!(
            gate.cache_repair.action,
            super::InvokeScopeCacheAction::Full
        );

        // This page's own claim in progress is not stale: the gate must not restore over it.
        let conn = Connection::open_in_memory().expect("in-memory db");
        let claim = owner_a_with_unfinished_repair(&conn);
        conn.execute(
            "UPDATE invoke_scope_cache_state SET build_session_id = ?2 WHERE scope_key = ?1",
            params![
                &claim.scope_key,
                super::invoke_scope_cache_build_session_id()
            ],
        )
        .unwrap();
        let gate = super::refresh_invoke_owner_scope_inner(&conn, &owner_scope_input("a"))
            .expect("gate during this page's own repair");
        assert_eq!(
            gate.cache_repair.action,
            super::InvokeScopeCacheAction::Full
        );
        assert_eq!(
            live_owner_a_count(&conn),
            999,
            "the repair in progress keeps its cache"
        );
    }

    #[test]
    fn scope_cache_claim_reclaims_a_prior_session_build_after_restart() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let db_path = std::env::temp_dir().join(format!(
            "ambit-scope-claim-restart-{}-{unique}.db",
            std::process::id()
        ));
        let (scope_key, generation) = {
            let conn = Connection::open(&db_path).expect("open first session db");
            apply_all_migrations(&conn);
            let input = super::InvokeOwnerScopeInput {
                db_path: "C:/Invoke/databases/invokeai.db".to_string(),
                images_root: "C:/Invoke".to_string(),
                mode: super::InvokeOwnerScopeMode::Owner,
                owner_id: Some("a".to_string()),
                force_refresh: false,
            };
            super::refresh_invoke_owner_scope_inner(&conn, &input).expect("activate owner");
            let claim = super::begin_active_scope_cache_build_for_session_inner(
                &conn,
                "session-before-restart",
            )
            .expect("claim before restart");
            conn.execute(
                "INSERT INTO invoke_scope_cache_dirty_items
                 (scope_key, domain, facet_type, resource_name)
                 VALUES (?1, 'full', '', '')",
                [&claim.scope_key],
            )
            .expect("record invalidation during abandoned build");
            let duplicate = super::begin_active_scope_cache_build_for_session_inner(
                &conn,
                "session-before-restart",
            )
            .expect_err("same session must not steal an active claim");
            assert!(duplicate.contains("changed before its repair could be claimed"));
            (claim.scope_key, claim.generation)
        };

        {
            let conn = Connection::open(&db_path).expect("reopen db after restart");
            let reclaimed = super::begin_active_scope_cache_build_for_session_inner(
                &conn,
                "session-after-restart",
            )
            .expect("reclaim prior-session build");
            assert_eq!(reclaimed.scope_key, scope_key);
            assert_eq!(reclaimed.generation, generation);
            assert_eq!(
                reclaimed.cache_status.state,
                super::FacetScopeCacheState::Building
            );
            let build_session_id: String = conn
                .query_row(
                    "SELECT build_session_id FROM invoke_scope_cache_state WHERE scope_key = ?1",
                    [&scope_key],
                    |row| row.get(0),
                )
                .expect("reclaimed build session");
            assert_eq!(build_session_id, "session-after-restart");
            let retained: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM invoke_scope_cache_dirty_items WHERE scope_key = ?1",
                    [&scope_key],
                    |row| row.get(0),
                )
                .expect("retained repair ledger");
            assert!(retained > 0);
            super::abort_active_scope_cache_build_for_session_inner(
                &conn,
                &reclaimed.ticket(),
                "session-after-restart",
            )
            .expect("release reclaimed build");
        }
        std::fs::remove_file(&db_path).expect("remove restart fixture db");
    }

    #[test]
    fn owner_scope_activation_preserves_only_matching_board_verification() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let owner_a = super::InvokeOwnerScopeInput {
            db_path: "C:/Invoke/databases/invokeai.db".to_string(),
            images_root: "C:/Invoke".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some("a".to_string()),
            force_refresh: false,
        };

        super::refresh_invoke_owner_scope_inner(&conn, &owner_a).expect("activate owner A");
        conn.execute(
            "UPDATE invoke_owner_scope_state SET boards_verified = 1 WHERE state_key = 'current'",
            [],
        )
        .expect("verify owner A boards");
        super::refresh_invoke_owner_scope_inner(&conn, &owner_a).expect("reactivate owner A");
        let same_owner_verified: i64 = conn
            .query_row(
                "SELECT boards_verified FROM invoke_owner_scope_state WHERE state_key = 'current'",
                [],
                |row| row.get(0),
            )
            .expect("same-owner verification");
        assert_eq!(same_owner_verified, 1);

        let mut owner_b = owner_a.clone();
        owner_b.owner_id = Some("b".to_string());
        super::refresh_invoke_owner_scope_inner(&conn, &owner_b).expect("activate owner B");
        let changed_owner_verified: i64 = conn
            .query_row(
                "SELECT boards_verified FROM invoke_owner_scope_state WHERE state_key = 'current'",
                [],
                |row| row.get(0),
            )
            .expect("changed-owner verification");
        assert_eq!(changed_owner_verified, 0);

        let mut all_users = owner_a;
        all_users.mode = super::InvokeOwnerScopeMode::All;
        all_users.owner_id = None;
        super::refresh_invoke_owner_scope_inner(&conn, &all_users).expect("activate All users");
        let all_users_verified: i64 = conn
            .query_row(
                "SELECT boards_verified FROM invoke_owner_scope_state WHERE state_key = 'current'",
                [],
                |row| row.get(0),
            )
            .expect("All users verification");
        assert_eq!(all_users_verified, 1);
    }

    #[test]
    fn scope_cache_commit_rejects_content_changes_during_build() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let input = super::InvokeOwnerScopeInput {
            db_path: "C:/Invoke/databases/invokeai.db".to_string(),
            images_root: "C:/Invoke".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some("a".to_string()),
            force_refresh: false,
        };
        super::refresh_invoke_owner_scope_inner(&conn, &input).expect("activate owner");
        let claim = super::begin_active_scope_cache_build_inner(&conn).expect("begin cache build");

        let mut image = create_image_record("late", 100, 10, "{}");
        image.path = "C:/Invoke/outputs/images/late.png".to_string();
        image.invoke_image_name = Some("late.png".to_string());
        image.invoke_owner_id = Some("a".to_string());
        super::save_images_batch_inner(&conn, &[image]).expect("mutate active scope");

        let error = super::commit_active_scope_cache_inner(&conn, &claim.ticket())
            .expect_err("dirty build must not be promoted");
        assert!(error.contains("changed while it was being prepared"));
        let status = super::read_scope_cache_status(
            &conn,
            &super::invoke_scope_cache_key(
                &super::normalize_invoke_root(&input.db_path),
                super::InvokeOwnerScopeMode::Owner,
                Some("a"),
            ),
        )
        .expect("cache status");
        assert_eq!(status.state, super::FacetScopeCacheState::Dirty);
        assert!(status.generation > claim.generation);
        let retained_dirty_reasons: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM invoke_scope_cache_dirty_items WHERE scope_key = ?1",
                [&claim.scope_key],
                |row| row.get(0),
            )
            .expect("retained dirty ledger");
        assert!(
            retained_dirty_reasons > 0,
            "a rejected commit must retain dirty reasons"
        );
    }

    #[test]
    fn scope_cache_commit_rejects_external_model_changes_during_build() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let input = super::InvokeOwnerScopeInput {
            db_path: "C:/Invoke/databases/invokeai.db".to_string(),
            images_root: "C:/Invoke".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some("a".to_string()),
            force_refresh: false,
        };
        super::refresh_invoke_owner_scope_inner(&conn, &input).expect("activate owner");
        let claim = super::begin_active_scope_cache_build_inner(&conn).expect("begin cache build");

        conn.execute(
            "INSERT INTO models (hash, name, lookup_source, scanned_at, resource_type)
             VALUES ('external-model', 'External Model', 'disk_scan', 1, 'checkpoint')",
            [],
        )
        .expect("mutate shared model inventory");

        let error = super::commit_active_scope_cache_inner(&conn, &claim.ticket())
            .expect_err("a model mutation must invalidate the active build");
        assert!(error.contains("changed while it was being prepared"));
        let status = super::read_scope_cache_status(
            &conn,
            &super::invoke_scope_cache_key(
                &super::normalize_invoke_root(&input.db_path),
                super::InvokeOwnerScopeMode::Owner,
                Some("a"),
            ),
        )
        .expect("cache status");
        assert_eq!(status.state, super::FacetScopeCacheState::Dirty);
    }

    #[test]
    fn replace_invoke_references_is_atomic_exact_and_resolution_safe() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut source = create_image_record("source", 100, 200, r#"{"tool":"InvokeAI"}"#);
        source.invoke_image_name = Some("source.png".to_string());
        let mut target = create_image_record("target-a", 101, 200, r#"{"tool":"InvokeAI"}"#);
        target.invoke_image_name = Some("Target.PNG".to_string());
        super::save_images_batch_inner(&conn, &[source, target]).expect("insert source and target");

        let reference = super::InvokeImageReferenceInput {
            role: super::InvokeImageReferenceRole::ControlnetImage,
            target_invoke_image_name: "Target.PNG".to_string(),
        };
        let result = super::replace_invoke_image_references_inner(
            &conn,
            &[super::InvokeImageReferenceSet {
                source_image_id: "source".to_string(),
                references: vec![reference.clone(), reference],
            }],
        )
        .expect("replace references");
        assert_eq!(result.sources_replaced, 1);
        assert_eq!(result.references_written, 1);
        assert_eq!(result.skipped_missing_sources, 0);

        let stored: (String, String, String, Option<String>) = conn
            .query_row(
                "SELECT source_image_id, role, target_invoke_image_name, target_image_id
                 FROM invoke_image_references",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("stored reference");
        assert_eq!(
            stored,
            (
                "source".to_string(),
                "controlnet_image".to_string(),
                "Target.PNG".to_string(),
                Some("target-a".to_string()),
            )
        );

        let blank = super::replace_invoke_image_references_inner(
            &conn,
            &[super::InvokeImageReferenceSet {
                source_image_id: "source".to_string(),
                references: vec![super::InvokeImageReferenceInput {
                    role: super::InvokeImageReferenceRole::InitImage,
                    target_invoke_image_name: "   ".to_string(),
                }],
            }],
        );
        assert!(blank.is_err());
        let preserved_after_rollback: i64 = conn
            .query_row("SELECT COUNT(*) FROM invoke_image_references", [], |row| {
                row.get(0)
            })
            .expect("reference preserved after rollback");
        assert_eq!(preserved_after_rollback, 1);

        let mut duplicate = create_image_record("target-b", 102, 200, r#"{"tool":"InvokeAI"}"#);
        duplicate.invoke_image_name = Some("Target.PNG".to_string());
        super::save_images_batch_inner(&conn, &[duplicate]).expect("insert ambiguous target");
        let ambiguous: Option<String> = conn
            .query_row(
                "SELECT target_image_id FROM invoke_image_references",
                [],
                |row| row.get(0),
            )
            .expect("ambiguous target");
        assert_eq!(ambiguous, None);

        conn.execute("DELETE FROM images WHERE id = 'target-b'", [])
            .expect("delete duplicate target");
        let resolved_again: Option<String> = conn
            .query_row(
                "SELECT target_image_id FROM invoke_image_references",
                [],
                |row| row.get(0),
            )
            .expect("resolved target");
        assert_eq!(resolved_again.as_deref(), Some("target-a"));

        let cleared = super::replace_invoke_image_references_inner(
            &conn,
            &[
                super::InvokeImageReferenceSet {
                    source_image_id: "missing".to_string(),
                    references: vec![],
                },
                super::InvokeImageReferenceSet {
                    source_image_id: "source".to_string(),
                    references: vec![],
                },
            ],
        )
        .expect("clear references");
        assert_eq!(cleared.sources_replaced, 1);
        assert_eq!(cleared.references_written, 0);
        assert_eq!(cleared.skipped_missing_sources, 1);
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM invoke_image_references", [], |row| {
                row.get(0)
            })
            .expect("cleared references");
        assert_eq!(remaining, 0);
    }

    #[test]
    fn upsert_updates_live_sync_controlled_fields_even_when_metadata_is_unchanged() {
        let conn = Connection::open_in_memory().expect("in-memory db");

        conn.execute_batch(
            "
            CREATE TABLE images (
                id TEXT PRIMARY KEY,
                metadata_json TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                is_favorite INTEGER,
                is_pinned INTEGER,
                board_id TEXT,
                original_metadata_json TEXT
            );
            ",
        )
        .expect("schema");

        let upsert_sql = "
            INSERT INTO images (id, metadata_json, timestamp, file_size, is_favorite, is_pinned, board_id, original_metadata_json)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(id) DO UPDATE SET
                metadata_json = excluded.metadata_json,
                timestamp = excluded.timestamp,
                file_size = excluded.file_size,
                is_favorite = excluded.is_favorite,
                is_pinned = excluded.is_pinned,
                board_id = excluded.board_id,
                original_metadata_json = excluded.original_metadata_json
            WHERE images.metadata_json != excluded.metadata_json
                OR images.timestamp != excluded.timestamp
                OR images.file_size != excluded.file_size
                OR images.is_favorite IS NOT excluded.is_favorite
                OR images.is_pinned IS NOT excluded.is_pinned
                OR images.board_id IS NOT excluded.board_id
                OR images.original_metadata_json IS NULL
                OR images.original_metadata_json != excluded.original_metadata_json
        ";

        conn.execute(
            upsert_sql,
            params![
                "img-1",
                "{}",
                123_i64,
                456_i64,
                0_i64,
                0_i64,
                Option::<String>::None,
                "{}"
            ],
        )
        .expect("initial insert");

        conn.execute(
            upsert_sql,
            params![
                "img-1",
                "{}",
                123_i64,
                456_i64,
                1_i64,
                1_i64,
                Some("board-1"),
                "{}"
            ],
        )
        .expect("conflict update");

        let updated = conn
            .query_row(
                "SELECT is_favorite, is_pinned, board_id FROM images WHERE id = ?1",
                ["img-1"],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .expect("fetch row");

        assert_eq!(updated.0, 1);
        assert_eq!(updated.1, 1);
        assert_eq!(updated.2.as_deref(), Some("board-1"));
    }

    #[test]
    fn refresh_privacy_mask_index_respects_manual_overrides() {
        let conn = Connection::open_in_memory().expect("in-memory db");

        conn.execute_batch(
            "
            CREATE TABLE images (
                id TEXT PRIMARY KEY,
                positive_prompt TEXT,
                user_masked INTEGER,
                privacy_hidden INTEGER NOT NULL DEFAULT 0
            ) STRICT;

            INSERT INTO images(id, positive_prompt, user_masked) VALUES
                ('auto-match', 'a secret landscape', NULL),
                ('manual-hidden', 'a public landscape', 1),
                ('manual-visible', 'a secret portrait', 0),
                ('auto-visible', 'a public portrait', NULL);
            ",
        )
        .expect("schema");

        let result = super::refresh_privacy_mask_index_for_conn(
            &conn,
            &["Secret".to_string(), "secret".to_string()],
        )
        .expect("refresh privacy index");

        assert!(result.changed);
        assert_eq!(result.updated, 2);

        let rows = conn
            .prepare("SELECT id, privacy_hidden FROM images ORDER BY id")
            .expect("prepare")
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");

        assert_eq!(
            rows,
            vec![
                ("auto-match".to_string(), 1),
                ("auto-visible".to_string(), 0),
                ("manual-hidden".to_string(), 1),
                ("manual-visible".to_string(), 0),
            ]
        );

        let second = super::refresh_privacy_mask_index_for_conn(&conn, &["secret".to_string()])
            .expect("second refresh");

        assert!(!second.changed);
        assert_eq!(second.updated, 0);
    }

    #[test]
    fn save_images_batch_resets_stale_ambit_source_when_external_thumbnail_replaces_path() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let initial = create_image_record("img-source", 100, 200, "{}");
        super::save_images_batch_inner(&conn, &[initial]).expect("initial save");

        let mut external = create_image_record("img-source", 101, 201, "{}");
        external.thumbnail_path = "C:/invoke/img-source.webp".to_string();
        external.thumbnail_source = None;

        super::save_images_batch_inner(&conn, &[external]).expect("external update");

        let row = fetch_thumbnail_state(&conn, "img-source");
        assert_eq!(row.0, "C:/invoke/img-source.webp");
        assert_eq!(row.1, None);
        assert_eq!(row.2, 0);
    }

    #[test]
    fn save_images_batch_updates_invoke_source_without_generation_metadata_ownership() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut invoke_asset = create_image_record("invoke-source", 100, 200, "{}");
        invoke_asset.invoke_image_name = Some("source.png".to_string());
        invoke_asset.invoke_image_category = Some("control".to_string());
        invoke_asset.invoke_image_origin = Some("internal".to_string());
        super::save_images_batch_inner(&conn, &[invoke_asset]).expect("initial source save");

        let generic_rescan = create_image_record(
            "invoke-source",
            101,
            201,
            r#"{"positivePrompt":"user edited"}"#,
        );
        super::save_images_batch_inner(&conn, &[generic_rescan]).expect("generic metadata rescan");

        let preserved: (String, String, String, Option<i64>, String) = conn
            .query_row(
                "SELECT invoke_image_name, invoke_image_category, invoke_image_origin,
                        is_invoke_asset_gen, metadata_json
                 FROM images WHERE id = 'invoke-source'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .expect("preserved source fields");
        assert_eq!(preserved.0, "source.png");
        assert_eq!(preserved.1, "control");
        assert_eq!(preserved.2, "internal");
        assert_eq!(preserved.3, Some(1));
        assert_eq!(preserved.4, r#"{"positivePrompt":"user edited"}"#);

        let mut unclassified = create_image_record(
            "invoke-source",
            101,
            201,
            r#"{"positivePrompt":"user edited"}"#,
        );
        unclassified.invoke_image_name = Some("source.png".to_string());
        super::save_images_batch_inner(&conn, &[unclassified])
            .expect("authoritative source clearing");

        let unclassified: (Option<String>, Option<String>, Option<i64>) = conn
            .query_row(
                "SELECT invoke_image_category, invoke_image_origin, is_invoke_asset_gen
                 FROM images WHERE id = 'invoke-source'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("unclassified source fields");
        assert_eq!(unclassified, (None, None, None));

        let mut reclassified = create_image_record(
            "invoke-source",
            101,
            201,
            r#"{"positivePrompt":"user edited"}"#,
        );
        reclassified.invoke_image_name = Some("source.png".to_string());
        reclassified.invoke_image_category = Some("general".to_string());
        super::save_images_batch_inner(&conn, &[reclassified]).expect("source reclassification");

        let reclassified: (String, Option<i64>) = conn
            .query_row(
                "SELECT invoke_image_category, is_invoke_asset_gen
                 FROM images WHERE id = 'invoke-source'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("reclassified source fields");
        assert_eq!(reclassified, ("general".into(), Some(0)));
    }

    #[test]
    fn generic_rescan_does_not_reveal_an_unbound_legacy_owner_row() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let initial = create_image_record("legacy-owner", 100, 200, "{}");
        super::save_images_batch_inner(&conn, &[initial]).expect("initial save");
        conn.execute(
            "UPDATE images
             SET invoke_scope_hidden = 1, invoke_source_id = NULL
             WHERE id = 'legacy-owner'",
            [],
        )
        .expect("mark legacy owner row");

        let rescanned = create_image_record(
            "legacy-owner",
            101,
            201,
            r#"{"positivePrompt":"rescanned"}"#,
        );
        super::save_images_batch_inner(&conn, &[rescanned]).expect("generic rescan");

        let hidden: i64 = conn
            .query_row(
                "SELECT invoke_scope_hidden FROM images WHERE id = 'legacy-owner'",
                [],
                |row| row.get(0),
            )
            .expect("legacy visibility");
        assert_eq!(hidden, 1);
    }

    #[test]
    fn save_images_batch_preserves_thumbnail_source_when_path_is_unchanged() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let initial = create_image_record("img-same", 100, 200, "{}");
        let unchanged_path = initial.thumbnail_path.clone();
        super::save_images_batch_inner(&conn, &[initial]).expect("initial save");

        let mut update = create_image_record("img-same", 101, 200, "{}");
        update.thumbnail_path = unchanged_path;
        update.thumbnail_source = None;

        super::save_images_batch_inner(&conn, &[update]).expect("same path update");

        let row = fetch_thumbnail_state(&conn, "img-same");
        assert_eq!(row.1.as_deref(), Some("ambit"));
        assert_eq!(row.2, i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION));
    }

    #[test]
    fn save_images_batch_preserves_active_replacement_slot_during_rescan() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let thumbnail_dir = std::env::temp_dir().join(format!(
            "ambit-rescan-replacement-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&thumbnail_dir).expect("create thumbnail fixture directory");
        let canonical_path = thumbnail_dir.join("img-rescan.webp");
        let replacement_path = thumbnail_dir.join("img-rescan.replacement.webp");
        std::fs::write(&canonical_path, b"canonical").expect("write canonical thumbnail");
        image::RgbaImage::from_pixel(512, 512, image::Rgba([255, 0, 0, 255]))
            .save(&replacement_path)
            .expect("write valid replacement thumbnail");

        let mut repaired = create_image_record("img-rescan", 100, 200, "{}");
        repaired.thumbnail_path = replacement_path.to_string_lossy().to_string();
        super::save_images_batch_inner(&conn, &[repaired]).expect("save repaired row");

        let mut rescanned =
            create_image_record("img-rescan", 101, 200, r#"{"positivePrompt":"rescanned"}"#);
        rescanned.thumbnail_path = canonical_path.to_string_lossy().to_string();
        rescanned.thumbnail_version = 0; // what a scan reports for a cached thumbnail
        super::save_images_batch_inner(&conn, &[rescanned]).expect("rescan row");

        let row = fetch_thumbnail_state(&conn, "img-rescan");
        assert_eq!(row.0, replacement_path.to_string_lossy());
        assert_eq!(row.1.as_deref(), Some("ambit"));
        assert_eq!(row.2, i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION));
        let metadata: String = conn
            .query_row(
                "SELECT metadata_json FROM images WHERE id = 'img-rescan'",
                [],
                |row| row.get(0),
            )
            .expect("rescanned metadata");
        assert_eq!(metadata, r#"{"positivePrompt":"rescanned"}"#);

        std::fs::remove_dir_all(&thumbnail_dir).expect("remove thumbnail fixture directory");
    }

    #[test]
    fn save_images_batch_replaces_invalid_active_replacements_during_rescan() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let thumbnail_dir = std::env::temp_dir().join(format!(
            "ambit-rescan-invalid-replacement-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&thumbnail_dir).expect("create thumbnail fixture directory");
        let canonical_path = thumbnail_dir.join("img-rescan.webp");
        let replacement_path = thumbnail_dir.join("img-rescan.replacement.webp");
        image::RgbaImage::from_pixel(8, 8, image::Rgba([0, 255, 0, 255]))
            .save(&canonical_path)
            .expect("write valid canonical thumbnail");
        let valid_webp = std::fs::read(&canonical_path).expect("read valid thumbnail");

        for invalid in [b"".as_slice(), b"not a WebP".as_slice(), &valid_webp[..20]] {
            std::fs::write(&replacement_path, invalid).expect("write invalid replacement");
            let mut repaired = create_image_record("img-rescan", 100, 200, "{}");
            repaired.thumbnail_path = replacement_path.to_string_lossy().to_string();
            super::save_images_batch_inner(&conn, &[repaired])
                .expect("save damaged replacement row");

            let mut rescanned = create_image_record("img-rescan", 100, 200, "{}");
            rescanned.thumbnail_path = canonical_path.to_string_lossy().to_string();
            super::save_images_batch_inner(&conn, &[rescanned]).expect("rescan row");

            let row = fetch_thumbnail_state(&conn, "img-rescan");
            assert_eq!(
                row.0,
                canonical_path.to_string_lossy(),
                "invalid bytes: {invalid:?}"
            );
            assert_eq!(row.1.as_deref(), Some("ambit"));
            assert_eq!(row.2, i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION));
        }

        std::fs::remove_dir_all(&thumbnail_dir).expect("remove thumbnail fixture directory");
    }

    #[test]
    fn save_images_batch_replaces_a_missing_active_replacement_during_rescan() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let thumbnail_dir = std::env::temp_dir().join(format!(
            "ambit-rescan-missing-replacement-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&thumbnail_dir).expect("create thumbnail fixture directory");
        let canonical_path = thumbnail_dir.join("img-rescan.webp");
        let replacement_path = thumbnail_dir.join("img-rescan.replacement.webp");
        std::fs::write(&canonical_path, b"canonical").expect("write canonical thumbnail");

        let mut repaired = create_image_record("img-rescan", 100, 200, "{}");
        repaired.thumbnail_path = replacement_path.to_string_lossy().to_string();
        super::save_images_batch_inner(&conn, &[repaired]).expect("save broken replacement row");

        let mut rescanned =
            create_image_record("img-rescan", 101, 201, r#"{"positivePrompt":"rescanned"}"#);
        rescanned.thumbnail_path = canonical_path.to_string_lossy().to_string();
        super::save_images_batch_inner(&conn, &[rescanned]).expect("rescan row");

        let row = fetch_thumbnail_state(&conn, "img-rescan");
        assert_eq!(row.0, canonical_path.to_string_lossy());
        assert_eq!(row.1.as_deref(), Some("ambit"));
        assert_eq!(row.2, i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION));

        std::fs::remove_dir_all(&thumbnail_dir).expect("remove thumbnail fixture directory");
    }

    #[test]
    fn save_images_batch_marks_ambit_replacement_current_and_clears_failure_metadata() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut initial = create_image_record("img-fixed", 100, 200, "{}");
        initial.thumbnail_path = "C:/invoke/img-fixed.webp".to_string();
        initial.thumbnail_source = Some("invokeai".to_string());
        super::save_images_batch_inner(&conn, &[initial]).expect("initial external save");

        conn.execute(
            "UPDATE images
             SET thumbnail_version = 0,
                 thumbnail_failure_count = 2,
                 thumbnail_last_error = 'decode failed',
                 thumbnail_last_attempt_at = 42
             WHERE id = 'img-fixed'",
            [],
        )
        .expect("mark failure");

        let mut repaired = create_image_record("img-fixed", 101, 201, "{}");
        repaired.thumbnail_path = "C:/thumbs/img-fixed-repaired.webp".to_string();
        repaired.thumbnail_source = Some("ambit".to_string());

        super::save_images_batch_inner(&conn, &[repaired]).expect("ambit repair");

        let row = fetch_thumbnail_state(&conn, "img-fixed");
        assert_eq!(row.0, "C:/thumbs/img-fixed-repaired.webp");
        assert_eq!(row.1.as_deref(), Some("ambit"));
        assert_eq!(row.2, i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION));
        assert_eq!(row.3, 0);
        assert_eq!(row.4, None);
        assert_eq!(row.5, None);
    }

    /// What a folder scan saves: it reads the file but makes no thumbnail.
    fn scanned_without_thumbnail(id: &str, timestamp: u64, file_size: u64) -> ImageRecord {
        let mut record = create_image_record(id, timestamp, file_size, "{}");
        record.thumbnail_path = String::new();
        record.thumbnail_source = None;
        record.thumbnail_version = 0;
        record
    }

    #[test]
    fn overwritten_image_is_queued_for_a_new_thumbnail_and_keeps_the_old_one_until_then() {
        // #627: the thumbnail still shows the old picture, so the healer has to see the row at
        // once, also when an earlier failure put it in backoff. The old path stays usable.
        for (case, timestamp, file_size) in [
            ("newer file", 9_000, 200),
            ("older file", 2_000, 200),
            ("same time, other size", 5_000, 201),
        ] {
            let conn = Connection::open_in_memory().expect("in-memory db");
            apply_all_migrations(&conn);
            let initial = create_image_record("img-over", 5_000, 200, "{}");
            let old_path = initial.thumbnail_path.clone();
            super::save_images_batch_inner(&conn, &[initial]).expect("initial save");
            conn.execute(
                "UPDATE images
                 SET thumbnail_failure_count = 2,
                     thumbnail_last_error = 'decode failed',
                     thumbnail_last_attempt_at = 42
                 WHERE id = 'img-over'",
                [],
            )
            .expect("earlier failure");

            let saved = super::save_images_batch_inner(
                &conn,
                &[scanned_without_thumbnail("img-over", timestamp, file_size)],
            )
            .expect("rescan overwritten file");

            // The import starts the healer when this is above 0.
            assert_eq!(saved.outdated_thumbnails, 1, "{case}");
            assert_eq!(
                fetch_thumbnail_state(&conn, "img-over"),
                (old_path, Some("ambit".to_string()), 0, 0, None, None),
                "{case}"
            );
        }
    }

    #[test]
    fn unchanged_or_unknown_source_facts_never_queue_a_thumbnail() {
        // A wrong "changed" here would re-encode a whole library after an update. Old rows can hold
        // whole seconds or no size, and FAT and network drives round the time.
        for (case, stored, scanned) in [
            ("same file", (5_000, 200), (5_000, 200)),
            ("time within the tolerance", (5_000, 200), (7_000, 200)),
            ("stored size unknown", (5_000, 0), (5_000, 200)),
            ("scanned size unknown", (5_000, 200), (5_000, 0)),
            ("stored time unknown", (0, 200), (5_000, 200)),
            ("scanned time unknown", (5_000, 200), (0, 200)),
        ] {
            let conn = Connection::open_in_memory().expect("in-memory db");
            apply_all_migrations(&conn);
            let initial = create_image_record("img-kept", stored.0, stored.1, "{}");
            super::save_images_batch_inner(&conn, &[initial]).expect("initial save");

            let saved = super::save_images_batch_inner(
                &conn,
                &[scanned_without_thumbnail("img-kept", scanned.0, scanned.1)],
            )
            .expect("rescan");

            // Above 0 would start a healer run after every import of such an image.
            assert_eq!(saved.outdated_thumbnails, 0, "{case}");
            assert_eq!(
                fetch_thumbnail_state(&conn, "img-kept").2,
                i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION),
                "{case}"
            );
        }
    }

    #[test]
    fn null_stored_source_facts_never_queue_a_thumbnail() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let initial = create_image_record("img-null", 5_000, 200, "{}");
        super::save_images_batch_inner(&conn, &[initial]).expect("initial save");
        conn.execute(
            "UPDATE images SET file_size = NULL WHERE id = 'img-null'",
            [],
        )
        .expect("row without a size");

        // The prompt change makes the upsert write the row.
        let mut rescanned = scanned_without_thumbnail("img-null", 5_000, 999);
        rescanned.metadata_json = r#"{"positivePrompt":"rescan"}"#.to_string();
        super::save_images_batch_inner(&conn, &[rescanned]).expect("rescan");

        assert_eq!(
            fetch_thumbnail_state(&conn, "img-null").2,
            i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION)
        );
    }

    #[test]
    fn invokeai_time_is_never_read_as_an_overwritten_file() {
        // InvokeAI rows store InvokeAI's created_at, a file scan stores the file's own time. The two
        // writers take turns on the same row, so only the size can show an overwrite there.
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let current = i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION);
        let scanned = create_image_record("img-invoke", 900_000, 200, "{}");
        super::save_images_batch_inner(&conn, &[scanned]).expect("file scan");

        let mut synced = scanned_without_thumbnail("img-invoke", 100_000, 200);
        synced.invoke_image_name = Some("img-invoke.png".to_string());
        super::save_images_batch_inner(&conn, &[synced]).expect("InvokeAI sync");
        assert_eq!(fetch_thumbnail_state(&conn, "img-invoke").2, current);

        super::save_images_batch_inner(
            &conn,
            &[scanned_without_thumbnail("img-invoke", 900_000, 200)],
        )
        .expect("file rescan");
        assert_eq!(fetch_thumbnail_state(&conn, "img-invoke").2, current);

        super::save_images_batch_inner(
            &conn,
            &[scanned_without_thumbnail("img-invoke", 900_000, 300)],
        )
        .expect("overwritten file");
        assert_eq!(fetch_thumbnail_state(&conn, "img-invoke").2, 0);
    }

    #[test]
    fn overwritten_image_keeps_a_thumbnail_ambit_did_not_make() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let mut initial = create_image_record("img-external", 5_000, 200, "{}");
        initial.thumbnail_path = "C:/invoke/img-external.webp".to_string();
        initial.thumbnail_source = Some("invokeai".to_string());
        super::save_images_batch_inner(&conn, &[initial]).expect("initial save");
        // A version of its own, so that a reset to 0 shows: it belongs to Ambit thumbnails only.
        conn.execute(
            "UPDATE images SET thumbnail_version = 1 WHERE id = 'img-external'",
            [],
        )
        .expect("external thumbnail version");

        super::save_images_batch_inner(
            &conn,
            &[scanned_without_thumbnail("img-external", 90_000, 300)],
        )
        .expect("rescan");

        let row = fetch_thumbnail_state(&conn, "img-external");
        assert_eq!(row.0, "C:/invoke/img-external.webp");
        assert_eq!(row.1.as_deref(), Some("invokeai"));
        assert_eq!(row.2, 1);
    }

    #[test]
    fn fresh_canonical_thumbnail_replaces_a_valid_but_outdated_replacement() {
        // The replacement slot decodes fine but shows the overwritten picture. A thumbnail made by
        // this scan is newer, so keeping the replacement would keep the old picture.
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let dir = replacement_fixture_dir("fresh-canonical");
        let canonical_path = dir.join("img-fresh.webp");
        let replacement_path = dir.join("img-fresh.replacement.webp");
        fs::write(&canonical_path, b"canonical").unwrap();
        image::RgbaImage::from_pixel(512, 512, image::Rgba([0, 128, 255, 255]))
            .save(&replacement_path)
            .unwrap();
        save_replacement_row(&conn, "img-fresh", &replacement_path);

        let mut fresh = create_image_record("img-fresh", 90_000, 300, "{}");
        fresh.thumbnail_path = canonical_path.to_string_lossy().to_string();
        let saved = super::save_images_batch_inner(&conn, &[fresh]).expect("save fresh scan");
        assert_eq!(saved.outdated_thumbnails, 0);

        let row = fetch_thumbnail_state(&conn, "img-fresh");
        assert_eq!(row.0, canonical_path.to_string_lossy());
        assert_eq!(row.2, i64::from(crate::thumb::CURRENT_THUMBNAIL_VERSION));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn photo_upsert_materializes_capture_date_invalidates_orientation_and_preserves_override() {
        use crate::metadata::photo::{CaptureTimeMetadata, PhotoMetadata, SourceKind};

        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let initial = create_image_record("photo", 100, 200, "{}");
        super::save_images_batch_inner(&conn, &[initial]).expect("initial save");
        conn.execute(
            "UPDATE images SET source_kind_override = 'other', source_kind = 'other' WHERE id = 'photo'",
            [],
        )
        .expect("set manual override");

        let mut photo = create_image_record("photo", 200, 300, "{}");
        photo.width = 3000;
        photo.height = 4000;
        photo.detected_source_kind = SourceKind::Photograph;
        photo.photo_metadata = Some(PhotoMetadata {
            captured_at: Some(CaptureTimeMetadata {
                local: "2026:07:29 14:15:16".to_string(),
                offset: None,
                subsecond: None,
            }),
            camera_model: Some("Camera One".to_string()),
            orientation: Some(6),
            ..PhotoMetadata::default()
        });
        photo.capture_wall_time_ms = Some(123_456);
        super::save_images_batch_inner(&conn, &[photo]).expect("photo rescan");

        let row: (String, String, String, String, i64, i64, i64, i64) = conn
            .query_row(
                "SELECT detected_source_kind, source_kind_override, source_kind,
                        photo_metadata_json, capture_wall_time_ms, display_timestamp,
                        thumbnail_version, width
                 FROM images WHERE id = 'photo'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                },
            )
            .expect("photo row");

        assert_eq!(row.0, "photograph");
        assert_eq!(row.1, "other", "rescan must preserve the manual override");
        assert_eq!(row.2, "other");
        assert!(row.3.contains("Camera One"));
        assert_eq!(row.4, 123_456);
        assert_eq!(row.5, 200, "Other uses file-modified display time");
        assert_eq!(row.6, 0, "new photo orientation requires thumbnail repair");
        assert_eq!(row.7, 3000);

        let mut unoverridden = create_image_record("photo-effective", 500, 600, "{}");
        unoverridden.detected_source_kind = SourceKind::Photograph;
        unoverridden.capture_wall_time_ms = Some(456_789);
        unoverridden.photo_metadata = Some(PhotoMetadata {
            camera_make: Some("Camera Co".to_string()),
            lens_model: Some("Prime".to_string()),
            ..PhotoMetadata::default()
        });
        super::save_images_batch_inner(&conn, &[unoverridden]).expect("new effective photo");

        let effective: (String, i64, i64) = conn
            .query_row(
                "SELECT source_kind, display_timestamp, thumbnail_version
                 FROM images WHERE id = 'photo-effective'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("effective photo row");
        assert_eq!(effective, ("photograph".to_string(), 456_789, 2));
    }

    #[test]
    fn upsert_invalidates_ambit_thumbnail_when_orientation_changes_without_axis_swap() {
        use crate::metadata::photo::PhotoMetadata;

        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut initial = create_image_record("orientation-only", 100, 200, "{}");
        initial.photo_metadata = Some(PhotoMetadata {
            orientation: Some(1),
            ..PhotoMetadata::default()
        });
        super::save_images_batch_inner(&conn, &[initial]).expect("initial save");

        let mut rotated = create_image_record("orientation-only", 101, 201, "{}");
        rotated.photo_metadata = Some(PhotoMetadata {
            orientation: Some(3),
            ..PhotoMetadata::default()
        });
        super::save_images_batch_inner(&conn, &[rotated]).expect("orientation refresh");

        let row = fetch_thumbnail_state(&conn, "orientation-only");
        assert_eq!(
            row.2, 0,
            "an orientation-only metadata change makes the cached pixels stale"
        );
    }

    #[test]
    fn source_kind_correction_excludes_hidden_owner_images_and_videos() {
        use crate::metadata::photo::SourceKind;
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        conn.execute_batch(
            "INSERT INTO images (id, path, timestamp, media_type, invoke_scope_hidden)
             VALUES ('visible', 'visible.jpg', 100, 'image', 0),
                    ('hidden', 'hidden.jpg', 100, 'image', 1),
                    ('video', 'video.mp4', 100, 'video', 0);",
        )
        .unwrap();
        let updated = super::set_image_source_kind_for_conn(
            &conn,
            &["visible".into(), "hidden".into(), "video".into()],
            Some(SourceKind::Photograph),
        )
        .unwrap();
        assert_eq!(updated, 1);
        let corrected: String = conn
            .query_row(
                "SELECT id FROM images WHERE source_kind_override = 'photograph'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(corrected, "visible");
    }

    #[test]
    fn source_kind_correction_reads_only_the_target_row() {
        // The correction runs once per selected image inside one transaction. A scope check that
        // reads the whole library per image holds the write lock for minutes on a large library,
        // and every other write fails with "database is locked" behind it (#463).
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let mut stmt = conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN {}",
                super::SET_IMAGE_SOURCE_KIND_SQL
            ))
            .expect("explain source kind write");
        let plan: Vec<String> = stmt
            .query_map(params!["photograph", "id"], |row| row.get::<_, String>(3))
            .expect("plan rows")
            .collect::<Result<_, _>>()
            .expect("plan");
        // A media_type index search reads every image too, so each read of `i` must be by id.
        assert!(
            !plan.iter().any(|step| step.starts_with("SCAN i")
                || (step.starts_with("SEARCH i ") && !step.contains("(id=?)"))),
            "source kind write must read only the target image: {plan:?}"
        );
    }

    #[test]
    fn source_kind_correction_updates_effective_kind_and_display_time_atomically() {
        use crate::metadata::photo::SourceKind;

        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut photo = create_image_record("corrected-photo", 100, 200, "{}");
        photo.detected_source_kind = SourceKind::Photograph;
        photo.capture_wall_time_ms = Some(456_789);
        super::save_images_batch_inner(&conn, &[photo]).expect("initial photo save");

        let updated = super::set_image_source_kind_for_conn(
            &conn,
            &["corrected-photo".to_string()],
            Some(SourceKind::Other),
        )
        .expect("set other override");
        assert_eq!(updated, 1);

        let overridden: (Option<String>, String, i64) = conn
            .query_row(
                "SELECT source_kind_override, source_kind, display_timestamp
                 FROM images WHERE id = 'corrected-photo'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("overridden row");
        assert_eq!(
            overridden,
            (Some("other".to_string()), "other".to_string(), 100)
        );

        super::set_image_source_kind_for_conn(&conn, &["corrected-photo".to_string()], None)
            .expect("reset to detected kind");

        let automatic: (Option<String>, String, i64) = conn
            .query_row(
                "SELECT source_kind_override, source_kind, display_timestamp
                 FROM images WHERE id = 'corrected-photo'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("automatic row");
        assert_eq!(automatic, (None, "photograph".to_string(), 456_789));
    }

    #[test]
    fn save_images_batch_keeps_failed_photo_metadata_probes_retryable() {
        use crate::metadata::photo::{PhotoMetadata, SourceKind};

        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut fresh_failure = create_image_record("fresh-photo-failure", 50, 100, "{}");
        fresh_failure.photo_metadata_error = Some("Malformed EXIF directory".to_string());
        super::save_images_batch_inner(&conn, &[fresh_failure]).expect("save fresh failed probe");
        let fresh_checkpoint: i64 = conn
            .query_row(
                "SELECT photo_refresh_version FROM images WHERE id = 'fresh-photo-failure'",
                [],
                |row| row.get(0),
            )
            .expect("fresh failed photo checkpoint");
        assert_eq!(fresh_checkpoint, 0, "fresh failed probes must be retryable");

        let mut image = create_image_record("current-photo-metadata", 100, 200, "{}");
        image.detected_source_kind = SourceKind::Photograph;
        image.photo_metadata = Some(PhotoMetadata {
            camera_model: Some("Camera One".to_string()),
            ..PhotoMetadata::default()
        });
        super::save_images_batch_inner(&conn, &[image.clone()]).expect("initial save");

        conn.execute(
            "UPDATE images SET source_kind_override = 'other', source_kind = 'other' WHERE id = 'current-photo-metadata'",
            [],
        )
        .expect("set manual override");

        image.photo_metadata_error = Some("Malformed EXIF directory".to_string());
        super::save_images_batch_inner(&conn, &[image.clone()]).expect("save failed probe");

        let failed_state: (i64, String, String, String) = conn
            .query_row(
                "SELECT photo_refresh_version, source_kind_override, source_kind, photo_metadata_json
                 FROM images WHERE id = 'current-photo-metadata'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("failed photo refresh state");
        assert_eq!(failed_state.0, 0);
        assert_eq!(
            failed_state.1, "other",
            "failed probe must preserve manual override"
        );
        assert_eq!(failed_state.2, "other");
        assert!(
            failed_state.3.contains("Camera One"),
            "failed probe must retain known camera metadata"
        );

        let retryable_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM images
                 WHERE id = 'current-photo-metadata' AND photo_refresh_version < ?1",
                [crate::db::reparse::CURRENT_PHOTO_REFRESH_VERSION],
                |row| row.get(0),
            )
            .expect("retry eligibility");
        assert_eq!(
            retryable_count, 1,
            "failed probe must remain eligible for non-forced photo refreshes"
        );

        image.photo_metadata_error = None;
        super::save_images_batch_inner(&conn, &[image]).expect("rescan stale row");
        let refreshed_state: (i64, String, String, String) = conn
            .query_row(
                "SELECT photo_refresh_version, source_kind_override, source_kind, photo_metadata_json
                 FROM images WHERE id = 'current-photo-metadata'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("successful photo refresh state");
        assert_eq!(
            refreshed_state.0,
            crate::db::reparse::CURRENT_PHOTO_REFRESH_VERSION
        );
        assert_eq!(refreshed_state.1, "other");
        assert_eq!(refreshed_state.2, "other");
        assert!(refreshed_state.3.contains("Camera One"));
    }

    #[test]
    fn save_images_batch_synchronizes_missing_and_recovered_sources() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let mut image = create_image_record("img-missing", 100, 200, "{}");
        super::save_images_batch_inner(&conn, &[image.clone()]).expect("initial save");

        image.is_missing = true;
        super::save_images_batch_inner(&conn, &[image.clone()]).expect("mark missing");
        let missing: i64 = conn
            .query_row(
                "SELECT is_missing FROM images WHERE id = 'img-missing'",
                [],
                |row| row.get(0),
            )
            .expect("missing state");
        assert_eq!(missing, 1);

        image.is_missing = false;
        super::save_images_batch_inner(&conn, &[image]).expect("mark recovered");
        let recovered: i64 = conn
            .query_row(
                "SELECT is_missing FROM images WHERE id = 'img-missing'",
                [],
                |row| row.get(0),
            )
            .expect("recovered state");
        assert_eq!(recovered, 0);
    }

    #[test]
    fn move_image_path_identities_moves_image_and_preserves_relationships() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let old_id = "D:/Invoke/outputs/images/old.png";
        let old_path = "D:/Invoke/outputs/images/legacy/old.png";
        let old_thumbnail_path = "D:/Invoke/outputs/images/thumbnails/old.webp";
        let new_id = "D:/Invoke/outputs/images/2026/05/old.png";
        let mut image = create_image_record(old_id, 100, 200, "{}");
        image.path = old_path.to_string();
        image.thumbnail_path = old_thumbnail_path.to_string();
        image.thumbnail_source = Some("invokeai".to_string());
        image.invoke_image_name = Some("old.png".to_string());
        image.invoke_image_category = Some("control".to_string());
        image.invoke_image_origin = Some("internal".to_string());
        super::save_images_batch_inner(&conn, &[image]).expect("initial save");

        conn.execute(
            "INSERT INTO collections (id, name, created_at, source) VALUES ('board-1', 'Board', 1, 'invoke')",
            [],
        )
        .expect("collection");
        conn.execute(
            "INSERT INTO collection_images (collection_id, image_id) VALUES ('board-1', ?1)",
            params![old_id],
        )
        .expect("collection image");
        conn.execute(
            "INSERT INTO image_loras (image_id, lora_name) VALUES (?1, 'DetailBoost')",
            params![old_id],
        )
        .expect("lora");
        conn.execute(
            "INSERT INTO image_embeddings (image_id, embedding_name) VALUES (?1, 'EasyNegative')",
            params![old_id],
        )
        .expect("embedding");
        conn.execute(
            "INSERT INTO image_hypernetworks (image_id, hypernetwork_name) VALUES (?1, 'Hyper')",
            params![old_id],
        )
        .expect("hypernetwork");
        conn.execute(
            "INSERT INTO image_controlnets (image_id, controlnet_name) VALUES (?1, 'Depth')",
            params![old_id],
        )
        .expect("controlnet");
        conn.execute(
            "INSERT INTO image_ipadapters (image_id, ipadapter_name) VALUES (?1, 'Face')",
            params![old_id],
        )
        .expect("ipadapter");
        conn.execute(
            "INSERT INTO facet_cache (
                facet_type,
                resource_name,
                thumbnail_path,
                safe_thumbnail_path,
                thumbnail_image_id
             ) VALUES (
                'checkpoints',
                'Model A',
                ?1,
                ?2,
                ?3
             )",
            params![old_path, old_thumbnail_path, old_id],
        )
        .expect("facet cache");
        conn.execute(
            "UPDATE collections
             SET dynamic_thumbnail_path = ?1,
                 dynamic_safe_thumbnail_path = ?2,
                 dynamic_thumbnail_is_sensitive = 0,
                 dynamic_thumbnail_cached_at = 123
             WHERE id = 'board-1'",
            params![old_path, old_thumbnail_path],
        )
        .expect("collection thumbnail cache");
        for (hash, name, thumbnail_path) in [
            ("model-old-id", "Model Old Id", old_id),
            ("model-old-path", "Model Old Path", old_path),
            (
                "model-old-thumbnail",
                "Model Old Thumbnail",
                old_thumbnail_path,
            ),
        ] {
            conn.execute(
                "INSERT INTO models (
                    hash,
                    name,
                    lookup_source,
                    scanned_at,
                    thumbnail_path,
                    resource_type
                 ) VALUES (?1, ?2, 'manual_thumbnail', 1, ?3, 'checkpoint')",
                params![hash, name, thumbnail_path],
            )
            .expect("manual model thumbnail");
        }

        let result = super::move_image_path_identities_inner(
            &conn,
            &[super::ImagePathIdentityMove {
                old_id: old_id.to_string(),
                new_id: new_id.to_string(),
                thumbnail_path: Some(new_id.to_string()),
                thumbnail_source: None,
            }],
        )
        .expect("move paths");

        assert_eq!(result.moved, 1);
        assert_eq!(result.skipped_target_exists, 0);
        assert_eq!(result.skipped_source_missing, 0);

        let row = conn
            .query_row(
                "SELECT id, path, thumbnail_path, thumbnail_source, is_missing,
                        invoke_image_name, invoke_image_category, invoke_image_origin,
                        is_invoke_asset_gen
                 FROM images WHERE id = ?1",
                params![new_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, Option<i64>>(8)?,
                    ))
                },
            )
            .expect("moved image");
        assert_eq!(row.0, new_id);
        assert_eq!(row.1, new_id);
        assert_eq!(row.2, new_id);
        assert_eq!(row.3, None);
        assert_eq!(row.4, 0);
        assert_eq!(row.5, "old.png");
        assert_eq!(row.6, "control");
        assert_eq!(row.7, "internal");
        assert_eq!(row.8, Some(1));

        let relation_tables = [
            ("collection_images", "image_id"),
            ("image_loras", "image_id"),
            ("image_embeddings", "image_id"),
            ("image_hypernetworks", "image_id"),
            ("image_controlnets", "image_id"),
            ("image_ipadapters", "image_id"),
        ];
        for (table, column) in relation_tables {
            let count: i64 = conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE {column} = ?1"),
                    params![new_id],
                    |row| row.get(0),
                )
                .expect("relation count");
            assert_eq!(count, 1, "{table} should point at moved image id");
        }

        let facet_row = conn
            .query_row(
                "SELECT thumbnail_path, safe_thumbnail_path, thumbnail_image_id
                 FROM facet_cache
                 WHERE facet_type = 'checkpoints' AND resource_name = 'Model A'",
                [],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .expect("facet cache row");
        assert_eq!(facet_row.0.as_deref(), Some(new_id));
        assert_eq!(facet_row.1.as_deref(), Some(new_id));
        assert_eq!(facet_row.2.as_deref(), Some(new_id));

        let collection_thumb_row = conn
            .query_row(
                "SELECT dynamic_thumbnail_path,
                        dynamic_safe_thumbnail_path,
                        dynamic_thumbnail_is_sensitive,
                        dynamic_thumbnail_cached_at
                 FROM collections
                 WHERE id = 'board-1'",
                [],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, Option<i64>>(3)?,
                    ))
                },
            )
            .expect("collection thumbnail cache row");
        assert_eq!(collection_thumb_row.0.as_deref(), Some(new_id));
        assert_eq!(collection_thumb_row.1.as_deref(), Some(new_id));
        assert_eq!(collection_thumb_row.2, Some(0));
        assert_eq!(collection_thumb_row.3, Some(123));

        let repaired_model_thumbnails: i64 = conn
            .query_row(
                "SELECT COUNT(*)
                 FROM models
                 WHERE hash IN ('model-old-id', 'model-old-path', 'model-old-thumbnail')
                   AND thumbnail_path = ?1",
                params![new_id],
                |row| row.get(0),
            )
            .expect("repaired model thumbnails");
        assert_eq!(
            repaired_model_thumbnails, 3,
            "manual model thumbnail sources should follow moved image identities"
        );
    }

    #[test]
    fn move_image_path_identities_matches_windows_verbatim_source_identity() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let stored_old_id = "//?/C:/library/old.webm";
        let watcher_old_id = "C:/library/old.webm";
        let watcher_new_id = "C:/library/renamed.webm";
        let stored_new_id = "//?/C:/library/renamed.webm";
        let old_thumbnail_path = "C:/thumbs/old.webp";
        let mut image = create_image_record(stored_old_id, 100, 200, "{}");
        image.path = stored_old_id.to_string();
        image.thumbnail_path = old_thumbnail_path.to_string();
        image.thumbnail_source = Some("ambit-video-v1".to_string());
        image.is_favorite = true;
        image.is_pinned = true;
        super::save_images_batch_inner(&conn, &[image]).expect("initial save");

        conn.execute(
            "INSERT INTO collections (id, name, created_at, source) VALUES ('favorites', 'Favorites', 1, 'manual')",
            [],
        )
        .expect("collection");
        conn.execute(
            "INSERT INTO collection_images (collection_id, image_id) VALUES ('favorites', ?1)",
            params![stored_old_id],
        )
        .expect("collection image");

        let result = super::move_image_path_identities_inner(
            &conn,
            &[super::ImagePathIdentityMove {
                old_id: watcher_old_id.to_string(),
                new_id: watcher_new_id.to_string(),
                thumbnail_path: None,
                thumbnail_source: None,
            }],
        )
        .expect("move verbatim identity");

        assert_eq!(result.moved, 1);
        assert_eq!(result.skipped_target_exists, 0);
        assert_eq!(result.skipped_source_missing, 0);

        let moved = conn
            .query_row(
                "SELECT path, is_favorite, is_pinned, thumbnail_path, thumbnail_source
                 FROM images WHERE id = ?1",
                params![stored_new_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .expect("moved verbatim row");
        assert_eq!(moved.0, stored_new_id);
        assert_eq!(moved.1, 1);
        assert_eq!(moved.2, 1);
        assert_eq!(moved.3, old_thumbnail_path);
        assert_eq!(moved.4.as_deref(), Some("ambit-video-v1"));

        let membership_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM collection_images WHERE image_id = ?1",
                params![stored_new_id],
                |row| row.get(0),
            )
            .expect("moved collection membership");
        assert_eq!(membership_count, 1);
    }

    #[test]
    fn move_image_path_identities_does_not_double_prefix_verbatim_unc_target() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let old_id = "//?/UNC/server/library/old.webm";
        let new_id = "//?/UNC/server/library/renamed.webm";
        let mut image = create_image_record(old_id, 100, 200, "{}");
        image.path = old_id.to_string();
        super::save_images_batch_inner(&conn, &[image]).expect("initial save");

        let result = super::move_image_path_identities_inner(
            &conn,
            &[super::ImagePathIdentityMove {
                old_id: old_id.to_string(),
                new_id: new_id.to_string(),
                thumbnail_path: None,
                thumbnail_source: None,
            }],
        )
        .expect("move verbatim UNC identity");

        assert_eq!(result.moved, 1);
        let stored_path: String = conn
            .query_row(
                "SELECT path FROM images WHERE id = ?1",
                params![new_id],
                |row| row.get(0),
            )
            .expect("moved verbatim UNC row");
        assert_eq!(stored_path, new_id);
    }

    #[test]
    fn mark_image_path_identities_missing_matches_windows_verbatim_identity() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let stored_id = "//?/C:/library/removed.webm";
        let watcher_id = "C:/library/removed.webm";
        let mut image = create_image_record(stored_id, 100, 200, "{}");
        image.path = stored_id.to_string();
        image.is_favorite = true;
        image.is_pinned = true;
        super::save_images_batch_inner(&conn, &[image]).expect("initial save");

        let marked = super::mark_image_path_identities_missing_inner(
            &conn,
            &[watcher_id.to_string(), stored_id.to_string()],
        )
        .expect("mark missing through either identity form");

        assert_eq!(marked, 1, "equivalent identities must only update once");
        let state = conn
            .query_row(
                "SELECT is_missing, is_favorite, is_pinned FROM images WHERE id = ?1",
                params![stored_id],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .expect("missing row");
        assert_eq!(state, (1, 1, 1));
    }

    #[test]
    fn move_image_path_identities_skips_existing_target() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let old_id = "D:/Invoke/outputs/images/old.png";
        let new_id = "D:/Invoke/outputs/images/2026/05/old.png";
        let old_thumbnail_path = "D:/Invoke/outputs/images/thumbnails/old.webp";
        let mut old_image = create_image_record(old_id, 100, 200, "{}");
        old_image.path = old_id.to_string();
        old_image.thumbnail_path = old_thumbnail_path.to_string();
        let mut new_image = create_image_record(new_id, 101, 201, "{}");
        new_image.path = new_id.to_string();
        super::save_images_batch_inner(&conn, &[old_image, new_image]).expect("initial save");
        conn.execute(
            "INSERT INTO facet_cache (
                facet_type,
                resource_name,
                thumbnail_path,
                safe_thumbnail_path,
                thumbnail_image_id
             ) VALUES (
                'checkpoints',
                'Model A',
                ?1,
                ?2,
                ?3
             )",
            params![old_id, old_thumbnail_path, old_id],
        )
        .expect("facet cache");
        conn.execute(
            "INSERT INTO models (
                hash,
                name,
                lookup_source,
                scanned_at,
                thumbnail_path,
                resource_type
             ) VALUES ('model-skip-target', 'Model A', 'manual_thumbnail', 1, ?1, 'checkpoint')",
            params![old_id],
        )
        .expect("manual model thumbnail");

        let result = super::move_image_path_identities_inner(
            &conn,
            &[super::ImagePathIdentityMove {
                old_id: old_id.to_string(),
                new_id: new_id.to_string(),
                thumbnail_path: Some(new_id.to_string()),
                thumbnail_source: None,
            }],
        )
        .expect("skip target");

        assert_eq!(result.moved, 0);
        assert_eq!(result.skipped_target_exists, 1);
        assert_eq!(result.skipped_source_missing, 0);

        let facet_row = conn
            .query_row(
                "SELECT thumbnail_path, safe_thumbnail_path, thumbnail_image_id
                 FROM facet_cache
                 WHERE facet_type = 'checkpoints' AND resource_name = 'Model A'",
                [],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .expect("facet cache row");
        assert_eq!(facet_row.0.as_deref(), Some(old_id));
        assert_eq!(facet_row.1.as_deref(), Some(old_thumbnail_path));
        assert_eq!(facet_row.2.as_deref(), Some(old_id));

        let model_thumbnail_path: Option<String> = conn
            .query_row(
                "SELECT thumbnail_path FROM models WHERE hash = 'model-skip-target'",
                [],
                |row| row.get(0),
            )
            .expect("model thumbnail");
        assert_eq!(model_thumbnail_path.as_deref(), Some(old_id));
    }

    #[test]
    fn move_image_path_identities_skips_missing_source_without_repairing_caches() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let old_id = "D:/Invoke/outputs/images/missing.png";
        let old_thumbnail_path = "D:/Invoke/outputs/images/thumbnails/missing.webp";
        let new_id = "D:/Invoke/outputs/images/2026/05/missing.png";
        conn.execute(
            "INSERT INTO facet_cache (
                facet_type,
                resource_name,
                thumbnail_path,
                safe_thumbnail_path,
                thumbnail_image_id
             ) VALUES (
                'checkpoints',
                'Model A',
                ?1,
                ?2,
                ?3
             )",
            params![old_id, old_thumbnail_path, old_id],
        )
        .expect("facet cache");
        conn.execute(
            "INSERT INTO models (
                hash,
                name,
                lookup_source,
                scanned_at,
                thumbnail_path,
                resource_type
             ) VALUES ('model-missing-source', 'Model A', 'manual_thumbnail', 1, ?1, 'checkpoint')",
            params![old_id],
        )
        .expect("manual model thumbnail");

        let result = super::move_image_path_identities_inner(
            &conn,
            &[super::ImagePathIdentityMove {
                old_id: old_id.to_string(),
                new_id: new_id.to_string(),
                thumbnail_path: Some(new_id.to_string()),
                thumbnail_source: None,
            }],
        )
        .expect("skip missing source");

        assert_eq!(result.moved, 0);
        assert_eq!(result.skipped_target_exists, 0);
        assert_eq!(result.skipped_source_missing, 1);

        let facet_row = conn
            .query_row(
                "SELECT thumbnail_path, safe_thumbnail_path, thumbnail_image_id
                 FROM facet_cache
                 WHERE facet_type = 'checkpoints' AND resource_name = 'Model A'",
                [],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .expect("facet cache row");
        assert_eq!(facet_row.0.as_deref(), Some(old_id));
        assert_eq!(facet_row.1.as_deref(), Some(old_thumbnail_path));
        assert_eq!(facet_row.2.as_deref(), Some(old_id));

        let model_thumbnail_path: Option<String> = conn
            .query_row(
                "SELECT thumbnail_path FROM models WHERE hash = 'model-missing-source'",
                [],
                |row| row.get(0),
            )
            .expect("model thumbnail");
        assert_eq!(model_thumbnail_path.as_deref(), Some(old_id));
    }

    #[test]
    fn save_images_batch_routes_reparsed_invoke_t2i_adapters_to_controlnet_junction() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        let original = r#"{
            "t2iAdapters": [
                { "model": { "name": "t2iadapter_depth_sd15v2.pth" } },
                "T2I-Adapter-Canny-SDXL-1.0.safetensors"
            ]
        }"#;
        let reparsed = crate::metadata::reparse::reparse_from_json(original, "InvokeAI")
            .expect("reparse InvokeAI metadata");

        super::save_images_batch_inner(
            &conn,
            &[create_image_record(
                "invoke-t2i",
                100,
                200,
                &reparsed.metadata_json,
            )],
        )
        .expect("save reparsed image");

        let controlnet_rows: Vec<String> = {
            let mut stmt = conn
                .prepare(
                    "SELECT controlnet_name FROM image_controlnets
                     WHERE image_id = 'invoke-t2i' ORDER BY controlnet_name",
                )
                .expect("prepare controlnet query");
            stmt.query_map([], |row| row.get(0))
                .expect("query controlnets")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect controlnets")
        };
        let ipadapter_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM image_ipadapters WHERE image_id = 'invoke-t2i'",
                [],
                |row| row.get(0),
            )
            .expect("ip-adapter count");

        assert_eq!(
            controlnet_rows,
            vec![
                "t2i_adapter_canny_sdxl_1.0".to_string(),
                "t2iadapter_depth_sd15v2".to_string(),
            ]
        );
        assert_eq!(ipadapter_count, 0);
    }

    #[test]
    fn save_images_batch_replaces_existing_junction_rows_when_metadata_changes() {
        let conn = Connection::open_in_memory().expect("in-memory db");

        apply_all_migrations(&conn);

        let initial_metadata = r#"{
            "model": "Base Model",
            "modelHash": "hash-1",
            "tool": "ComfyUI",
            "loras": ["OldLora:1.0"],
            "embeddings": ["OldEmbedding"],
            "controlNets": ["OldControl"]
        }"#;
        let updated_metadata = r#"{
            "model": "Base Model",
            "modelHash": "hash-1",
            "tool": "ComfyUI",
            "loras": ["NewLora:1.0"],
            "ipAdapters": ["Face Adapter"]
        }"#;

        super::save_images_batch_inner(
            &conn,
            &[create_image_record("img-1", 100, 200, initial_metadata)],
        )
        .expect("initial save");

        super::save_images_batch_inner(
            &conn,
            &[create_image_record("img-1", 200, 300, updated_metadata)],
        )
        .expect("updated save");

        let lora_rows: Vec<String> = {
            let mut stmt = conn
                .prepare(
                    "SELECT lora_name FROM image_loras WHERE image_id = 'img-1' ORDER BY lora_name",
                )
                .expect("prepare lora query");
            stmt.query_map([], |row| row.get(0))
                .expect("query loras")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect loras")
        };
        let embedding_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM image_embeddings WHERE image_id = 'img-1'",
                [],
                |row| row.get(0),
            )
            .expect("embedding count");
        let controlnet_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM image_controlnets WHERE image_id = 'img-1'",
                [],
                |row| row.get(0),
            )
            .expect("controlnet count");
        let ipadapter_rows: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT ipadapter_name FROM image_ipadapters WHERE image_id = 'img-1' ORDER BY ipadapter_name")
                .expect("prepare ipadapter query");
            stmt.query_map([], |row| row.get(0))
                .expect("query ipadapters")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect ipadapters")
        };

        assert_eq!(lora_rows, vec!["NewLora".to_string()]);
        assert_eq!(embedding_count, 0);
        assert_eq!(controlnet_count, 0);
        assert_eq!(ipadapter_rows, vec!["Face Adapter".to_string()]);
    }

    const PARSED: &str = r#"{"tool":"InvokeAI","model":"parsed","modelHash":"knownhash","steps":20,"positivePrompt":"a cat","negativePrompt":"blurry"}"#;
    const PARSED_AGAIN: &str = r#"{"tool":"InvokeAI","model":"parsed","modelHash":"knownhash","steps":30,"positivePrompt":"a dog","negativePrompt":"noise"}"#;

    /// Two images saved from `PARSED`, of which "edited" then got edits in every editable field.
    fn database_with_an_edited_image() -> Connection {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        conn.execute(
            "INSERT INTO models (hash, name, lookup_source, scanned_at, resource_type)
             VALUES ('knownhash', 'Known Model', 'civitai', 1, 'checkpoint')",
            [],
        )
        .expect("known model");
        super::save_images_batch_inner(
            &conn,
            &["edited", "plain"].map(|id| create_image_record(id, 100, 200, PARSED)),
        )
        .expect("first import");
        edit_image(
            &conn,
            "edited",
            &[
                ("positivePrompt", "a red fox"),
                ("negativePrompt", ""),
                ("tool", "ComfyUI"),
                ("overrideModel", "my-model"),
            ],
        );
        conn
    }

    fn assert_edits_kept(conn: &Connection) {
        for (expression, expected) in [
            ("positive_prompt", "a red fox"),
            ("json_extract(metadata_json, '$.positivePrompt')", "a red fox"),
            ("COALESCE(negative_prompt, '')", ""),
            ("json_extract(metadata_json, '$.negativePrompt')", ""),
            ("tool", "ComfyUI"),
            ("json_extract(metadata_json, '$.tool')", "ComfyUI"),
            ("resolved_model_name", "my-model"),
            ("json_extract(metadata_json, '$.overrideModel')", "my-model"),
            (
                "(SELECT COUNT(*) FROM json_each(metadata_json, '$.fieldSources') WHERE value = 'user_override')",
                "5",
            ),
            (
                "rowid IN (SELECT rowid FROM images_fts WHERE images_fts MATCH 'fox')",
                "1",
            ),
        ] {
            assert_eq!(
                read_text(conn, "edited", expression).as_deref(),
                Some(expected),
                "{expression}"
            );
        }
    }

    // A changed file is read anew. The edit stays, even over a different picture, and "Revert to
    // original" brings what the file says now (#686).
    #[test]
    fn a_rescan_of_a_changed_file_keeps_edits_and_updates_the_original() {
        let conn = database_with_an_edited_image();
        for _ in 0..2 {
            super::save_images_batch_inner(
                &conn,
                &["edited", "plain"].map(|id| create_image_record(id, 101, 201, PARSED_AGAIN)),
            )
            .expect("rescan");

            assert_edits_kept(&conn);
            assert_eq!(read_text(&conn, "edited", "steps").as_deref(), Some("30"));
            assert_eq!(
                read_text(&conn, "plain", "metadata_json").as_deref(),
                Some(PARSED_AGAIN)
            );
            assert_eq!(
                read_text(&conn, "plain", "resolved_model_name").as_deref(),
                Some("Known Model")
            );
            for id in ["edited", "plain"] {
                assert_eq!(
                    read_text(&conn, id, "original_parsed_json").as_deref(),
                    Some(PARSED_AGAIN),
                    "{id}"
                );
            }
        }
    }

    // A scan can also rewrite a row whose file did not change, such as when it finds photo data. The
    // original then stays what was first read.
    #[test]
    fn a_rescan_of_an_unchanged_file_leaves_the_original_alone() {
        let conn = database_with_an_edited_image();

        super::save_images_batch_inner(
            &conn,
            &["edited", "plain"].map(|id| create_image_record(id, 100, 200, PARSED_AGAIN)),
        )
        .expect("rescan");

        assert_edits_kept(&conn);
        for id in ["edited", "plain"] {
            assert_eq!(read_text(&conn, id, "steps").as_deref(), Some("30"));
            assert_eq!(
                read_text(&conn, id, "original_parsed_json").as_deref(),
                Some(PARSED),
                "{id}"
            );
        }
    }

    // A rescan and an InvokeAI sync both send what the source says about an image, not what the user
    // chose for it (#699).
    #[test]
    fn a_rescan_or_sync_keeps_a_manual_intermediate_choice() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let save = |timestamp: u64, invoke: bool| {
            let records = [("hidden", false), ("shown", true), ("unchosen", true)].map(
                |(id, intermediate)| {
                    let metadata = format!(
                        r#"{{"tool":"InvokeAI","steps":{timestamp},"isIntermediate":{intermediate}}}"#
                    );
                    let mut record = create_image_record(id, timestamp, 200, &metadata);
                    record.invoke_image_name = invoke.then(|| format!("{id}.png"));
                    record
                },
            );
            super::save_images_batch_inner(&conn, &records).expect("save images");
        };
        let shown_as_intermediate = || {
            ["hidden", "shown", "unchosen"]
                .map(|id| read_text(&conn, id, "is_intermediate_gen").unwrap_or_default())
        };
        save(100, false);
        assert_eq!(shown_as_intermediate(), ["0", "1", "1"]);

        choose_intermediate(&conn, "hidden", true);
        choose_intermediate(&conn, "shown", false);
        for (timestamp, invoke) in [(101, false), (102, true)] {
            save(timestamp, invoke);
            assert_eq!(shown_as_intermediate(), ["1", "0", "1"]);
            assert_eq!(
                read_text(&conn, "hidden", "steps"),
                Some(timestamp.to_string()),
                "the rest of the metadata must still follow the source"
            );
        }
    }

    // A sync sends the stored metadata back, edits included. Storing that as the original would
    // leave "Revert to original" nothing to go back to.
    #[test]
    fn an_invoke_sync_keeps_edits_and_never_stores_them_as_the_original() {
        let conn = database_with_an_edited_image();
        let sync = |conn: &Connection| {
            let stored = read_text(conn, "edited", "metadata_json").expect("stored metadata");
            let mut record = create_image_record("edited", 101, 201, &stored);
            record.invoke_image_name = Some("edited.png".to_string());
            super::save_images_batch_inner(conn, &[record]).expect("sync");
        };

        sync(&conn);
        assert_edits_kept(&conn);
        assert_eq!(
            read_text(&conn, "edited", "original_parsed_json").as_deref(),
            Some(PARSED)
        );

        conn.execute(
            "UPDATE images SET original_parsed_json = NULL, timestamp = 1 WHERE id = 'edited'",
            [],
        )
        .unwrap();
        sync(&conn);
        assert_edits_kept(&conn);
        assert_eq!(read_text(&conn, "edited", "original_parsed_json"), None);
    }

    // The metadata a sync sends for a row without marks may hold edits from before v0.11, so even a
    // changed file must not make it the original.
    #[test]
    fn an_invoke_sync_of_a_changed_file_leaves_the_original_alone() {
        let conn = database_with_an_edited_image();
        let mut record = create_image_record("plain", 101, 201, PARSED_AGAIN);
        record.invoke_image_name = Some("plain.png".to_string());

        super::save_images_batch_inner(&conn, &[record]).expect("sync");

        assert_eq!(
            read_text(&conn, "plain", "original_parsed_json").as_deref(),
            Some(PARSED)
        );
    }

    #[test]
    fn save_images_batch_synchronizes_zero_and_unknown_seed_values() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);

        super::save_images_batch_inner(
            &conn,
            &[create_image_record(
                "seed-image",
                100,
                200,
                r#"{"tool":"ComfyUI","model":"Model","seed":0}"#,
            )],
        )
        .expect("save zero seed");

        let zero_seed: Option<i64> = conn
            .query_row(
                "SELECT seed FROM images WHERE id = 'seed-image'",
                [],
                |row| row.get(0),
            )
            .expect("zero seed");
        assert_eq!(zero_seed, Some(0));

        super::save_images_batch_inner(
            &conn,
            &[create_image_record(
                "seed-image",
                101,
                201,
                r#"{"tool":"ComfyUI","model":"Model"}"#,
            )],
        )
        .expect("save unknown seed");

        let unknown_seed: Option<i64> = conn
            .query_row(
                "SELECT seed FROM images WHERE id = 'seed-image'",
                [],
                |row| row.get(0),
            )
            .expect("unknown seed");
        assert_eq!(unknown_seed, None);
    }

    fn board_catalog(ownership_only: bool) -> super::InvokeBoardSnapshotInput {
        super::InvokeBoardSnapshotInput {
            db_path: "invoke.db".into(),
            mode: super::InvokeOwnerScopeMode::All,
            owner_id: None,
            boards: vec![super::InvokeBoardSnapshotBoard {
                id: "board".into(),
                name: "A".into(),
                created_at: 1,
                owner_id: Some("owner-new".into()),
            }],
            memberships: Vec::new(),
            reconcile_memberships: false,
            delete_missing_collections: false,
            ownership_only,
        }
    }

    #[test]
    fn explicit_board_name_override_survives_upstream_name_convergence() {
        for with_revision in [false, true] {
            let conn = Connection::open_in_memory().unwrap();
            apply_all_migrations(&conn);
            if with_revision {
                conn.execute("ALTER TABLE collections ADD COLUMN updated_at INTEGER", [])
                    .unwrap();
            }
            let mut snapshot = board_catalog(false);
            super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot).unwrap();
            let read = |conn: &Connection| -> (String, String, i64) {
                conn.query_row("SELECT name,invoke_source_name,invoke_name_overridden FROM collections WHERE id='board'", [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap()
            };
            assert_eq!(read(&conn), ("A".into(), "A".into(), 0));
            conn.execute(
                "UPDATE collections SET name='B',invoke_name_overridden=1 WHERE id='board'",
                [],
            )
            .unwrap();
            for name in ["A", "B", "C"] {
                snapshot.boards[0].name = name.into();
                super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot).unwrap();
                assert_eq!(
                    read(&conn),
                    ("B".into(), name.into(), 1),
                    "source convergence must not relinquish the local rename"
                );
            }
            conn.execute("UPDATE collections SET name=invoke_source_name,invoke_name_overridden=0 WHERE id='board'", []).unwrap();
            snapshot.boards[0].name = "D".into();
            super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot).unwrap();
            assert_eq!(
                read(&conn),
                ("D".into(), "D".into(), 0),
                "unmodified names follow upstream"
            );
        }
    }

    #[test]
    fn legacy_board_adoption_preserves_ambiguous_names() {
        let conn = Connection::open_in_memory().unwrap();
        apply_all_migrations(&conn);
        conn.execute(
            "INSERT INTO collections (id,name,created_at) VALUES ('board','A',1)",
            [],
        )
        .unwrap();
        let mut snapshot = board_catalog(false);
        for name in ["A", "B", "C"] {
            snapshot.boards[0].name = name.into();
            super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot).unwrap();
            let state: (String, i64) = conn
                .query_row(
                    "SELECT name,invoke_name_overridden FROM collections WHERE id='board'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(
                state,
                ("A".into(), 1),
                "matching the first catalog name cannot prove legacy rename intent"
            );
        }
    }

    #[test]
    fn board_sync_off_first_and_different_sources_never_adopt_unknown_boards() {
        for previous_source in [None, Some("other.db")] {
            for mode in [
                super::InvokeOwnerScopeMode::Owner,
                super::InvokeOwnerScopeMode::Unselected,
            ] {
                let conn = Connection::open_in_memory().unwrap();
                apply_all_migrations(&conn);
                conn.execute_batch("INSERT INTO collections (id,name,created_at,source,invoke_owner_id,invoke_source_name,invoke_name_overridden) VALUES
                    ('board','Local name',1,'invoke','owner-new','Old upstream',1),
                    ('unmatched','Other unknown board',1,'invoke',NULL,NULL,1);
                    INSERT INTO collections (id,name,created_at,source,invoke_source_id,invoke_owner_id) VALUES
                    ('foreign','Foreign',1,'invoke','other.db','owner-new');
                    INSERT INTO images(id,path,invoke_image_name,invoke_owner_id) VALUES
                    ('image','C:/Current/outputs/images/image.png','image.png','owner-new');").unwrap();
                if let Some(previous_source) = previous_source {
                    conn.execute("INSERT INTO invoke_owner_scope_state (state_key,db_path,images_root,scope_mode,boards_verified,updated_at)
                        VALUES ('current',?1,'C:/Other','all',1,1)", [previous_source]).unwrap();
                }
                let db_path = "C:/Current/databases/invokeai.db";
                super::refresh_invoke_owner_scope_inner(
                    &conn,
                    &super::InvokeOwnerScopeInput {
                        db_path: db_path.into(),
                        images_root: "C:/Current".into(),
                        mode,
                        owner_id: Some("owner-new".into()),
                        force_refresh: false,
                    },
                )
                .unwrap();
                let source: Option<String> = conn
                    .query_row(
                        "SELECT invoke_source_id FROM images WHERE id='image'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(
                    source,
                    Some(super::normalize_invoke_root(db_path)),
                    "image paths still prove source binding"
                );
                let mut catalog = board_catalog(true);
                catalog.db_path = db_path.into();
                catalog.boards.push(super::InvokeBoardSnapshotBoard {
                    id: "foreign".into(),
                    name: "Upstream foreign".into(),
                    created_at: 2,
                    owner_id: Some("owner-new".into()),
                });
                assert_eq!(
                    super::reconcile_invoke_board_snapshot_inner(&conn, &catalog)
                        .unwrap()
                        .changed_count(),
                    0
                );
                let unknown: (String,Option<String>,i64) = conn.query_row("SELECT name,invoke_source_id,invoke_name_overridden FROM collections WHERE id='board'", [],
                    |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap();
                assert_eq!(
                    unknown,
                    ("Local name".into(), None, 1),
                    "off-mode source preparation cannot adopt legacy boards"
                );
                conn.execute("UPDATE invoke_owner_scope_state SET boards_verified=1 WHERE state_key='current'", []).unwrap();
                assert_eq!(conn.query_row("SELECT COUNT(*) FROM scoped_collections WHERE id IN ('board','unmatched','foreign')", [], |row| row.get::<_,i64>(0)).unwrap(),0,
                    "unknown and cross-source boards stay guarded even after catalog verification");
                catalog.ownership_only = false;
                catalog.boards.truncate(1);
                super::reconcile_invoke_board_snapshot_inner(&conn, &catalog).unwrap();
                let adopted: (String, Option<String>) = conn
                    .query_row(
                        "SELECT name,invoke_source_id FROM collections WHERE id='board'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(
                    adopted,
                    (
                        "Local name".into(),
                        Some(super::normalize_invoke_root(db_path))
                    ),
                    "sync-on may adopt a catalog-matched board authoritatively"
                );
                let unmatched: Option<String> = conn
                    .query_row(
                        "SELECT invoke_source_id FROM collections WHERE id='unmatched'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(unmatched, None, "unmatched legacy boards remain unbound");
            }
        }
    }

    #[test]
    fn ownership_only_board_catalog_updates_only_bound_source_facts() {
        let conn = Connection::open_in_memory().unwrap();
        apply_all_migrations(&conn);
        conn.execute("ALTER TABLE collections ADD COLUMN updated_at INTEGER", [])
            .unwrap();
        conn.execute_batch("INSERT INTO collections
            (id,name,created_at,source,invoke_source_id,invoke_owner_id,invoke_board_verified,
             invoke_source_name,invoke_source_present,invoke_name_overridden,invoke_suppressed,
             color,is_pinned,is_archived,custom_thumbnail,updated_at) VALUES
            ('board','Local',1,'invoke','invoke.db','owner-old',0,'Old source',0,1,1,'red',1,1,'keep.png',42),
            ('absent','Absent',1,'invoke','invoke.db','owner-verified',1,'Absent source',1,1,1,'blue',1,1,'absent.png',43),
            ('collision','Other source',1,'invoke','other.db','other-owner',0,'Other',0,0,0,NULL,0,0,NULL,44),
            ('local','Ambit',1,'ambit','invoke.db',NULL,0,NULL,1,0,0,NULL,0,0,NULL,45),
            ('unbound','Unbound',1,'invoke',NULL,NULL,0,NULL,1,0,0,NULL,0,0,NULL,46),
            ('null-source','Legacy',1,NULL,'invoke.db',NULL,0,NULL,1,0,0,NULL,0,0,NULL,47);
            INSERT INTO images(id,path,invoke_source_id,invoke_owner_id,invoke_image_name,board_id) VALUES ('image','image.png','invoke.db','owner-old','image.png','board');
            INSERT INTO collection_images VALUES ('board','image');
            INSERT INTO invoke_board_membership_snapshot VALUES ('board','source.png');
            INSERT INTO invoke_board_membership_exclusions VALUES ('board','source.png');
            INSERT INTO invoke_board_membership_additions VALUES ('board','image');").unwrap();
        let contents = |conn: &Connection| -> Vec<Vec<rusqlite::types::Value>> {
            let mut rows = Vec::new();
            for query in [
                "SELECT id,name,created_at,source,invoke_source_id,invoke_source_name,invoke_name_overridden,invoke_suppressed,color,is_pinned,is_archived,custom_thumbnail,updated_at FROM collections ORDER BY id",
                "SELECT * FROM images ORDER BY id",
                "SELECT * FROM collection_images ORDER BY collection_id,image_id",
                "SELECT * FROM invoke_board_membership_snapshot ORDER BY collection_id,invoke_image_name",
                "SELECT * FROM invoke_board_membership_exclusions ORDER BY collection_id,invoke_image_name",
                "SELECT * FROM invoke_board_membership_additions ORDER BY collection_id,image_id",
            ] {
                let mut stmt = conn.prepare(query).unwrap();
                let count = stmt.column_count();
                rows.extend(stmt.query_map([], |row| (0..count).map(|i| row.get(i)).collect())
                    .unwrap().collect::<Result<Vec<_>, _>>().unwrap());
            }
            rows
        };
        let before = contents(&conn);
        let mut snapshot = board_catalog(true);
        for id in ["collision", "local", "unbound", "null-source", "new"] {
            let mut board = snapshot.boards[0].clone();
            board.id = id.into();
            snapshot.boards.push(board);
        }
        let result = super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot).unwrap();
        assert_eq!(
            result,
            super::InvokeBoardSnapshotResult {
                collections_updated: 2,
                ..Default::default()
            }
        );
        assert_eq!(
            contents(&conn),
            before,
            "ownership refresh must neither insert boards nor mutate content, overlays or images"
        );
        let facts: Vec<(String,Option<String>,i64,i64)> = conn.prepare("SELECT id,invoke_owner_id,invoke_board_verified,invoke_source_present FROM collections ORDER BY id")
            .unwrap().query_map([], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))
            .unwrap().collect::<Result<_,_>>().unwrap();
        assert_eq!(
            facts,
            vec![
                ("absent".into(), Some("owner-verified".into()), 1, 0),
                ("board".into(), Some("owner-new".into()), 1, 1),
                ("collision".into(), Some("other-owner".into()), 0, 0),
                ("local".into(), None, 0, 1),
                ("null-source".into(), None, 0, 1),
                ("unbound".into(), None, 0, 1),
            ]
        );
        assert_eq!(
            super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot)
                .unwrap()
                .changed_count(),
            0
        );
    }

    #[test]
    fn ownership_only_board_refresh_rolls_back_on_missing_board_failure() {
        let conn = Connection::open_in_memory().unwrap();
        apply_all_migrations(&conn);
        conn.execute_batch("INSERT INTO collections (id,name,created_at,source,invoke_source_id,invoke_owner_id,invoke_board_verified) VALUES
            ('board','Local',1,'invoke','invoke.db','old-owner',0),
            ('absent','Absent',1,'invoke','invoke.db','verified-owner',1);
            CREATE TRIGGER reject_missing_board BEFORE UPDATE OF invoke_source_present ON collections
            WHEN NEW.invoke_source_present = 0 BEGIN SELECT RAISE(ABORT,'blocked missing board'); END;").unwrap();
        let error =
            super::reconcile_invoke_board_snapshot_inner(&conn, &board_catalog(true)).unwrap_err();
        assert!(error.contains("blocked missing board"));
        let state: (String,i64,i64) = conn.query_row("SELECT invoke_owner_id,invoke_board_verified,invoke_source_present FROM collections WHERE id='board'", [],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap();
        assert_eq!(
            state,
            ("old-owner".into(), 0, 1),
            "the present-board update rolls back when any catalog write fails"
        );
    }

    #[test]
    fn ownership_only_catalog_rejects_content_requests_before_writes() {
        let conn = Connection::open_in_memory().unwrap();
        apply_all_migrations(&conn);
        for invalid in 0..4 {
            let mut snapshot = board_catalog(true);
            match invalid {
                0 => snapshot.reconcile_memberships = true,
                1 => snapshot.delete_missing_collections = true,
                2 => snapshot
                    .memberships
                    .push(super::InvokeBoardSnapshotMembership {
                        image_name: "image.png".into(),
                        board_id: "board".into(),
                    }),
                _ => {
                    snapshot.mode = super::InvokeOwnerScopeMode::Owner;
                    snapshot.owner_id = Some("owner".into());
                }
            }
            assert!(super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot).is_err());
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM collections", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        let snapshot: super::InvokeBoardSnapshotInput = serde_json::from_str(r#"{"dbPath":"invoke.db","mode":"all","ownerId":null,"boards":[],"memberships":[],"reconcileMemberships":false,"deleteMissingCollections":false}"#).unwrap();
        assert!(
            !snapshot.ownership_only,
            "old callers retain their normal mode"
        );
    }

    #[test]
    fn authoritative_board_snapshot_preserves_revision_for_source_name_backfill() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        conn.execute("ALTER TABLE collections ADD COLUMN updated_at INTEGER", [])
            .expect("production collection revision schema");
        conn.execute(
            "INSERT INTO collections (
                 id, name, created_at, updated_at, source, invoke_source_id, invoke_owner_id
             ) VALUES ('board-a', 'Board A', 1, 123, 'invoke', 'invoke.db', 'owner-a')",
            [],
        )
        .expect("seed pre-ownership board");

        let mut snapshot = super::InvokeBoardSnapshotInput {
            db_path: "invoke.db".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some("owner-a".to_string()),
            boards: vec![super::InvokeBoardSnapshotBoard {
                id: "board-a".to_string(),
                name: "Board A".to_string(),
                created_at: 1,
                owner_id: Some("owner-a".to_string()),
            }],
            memberships: Vec::new(),
            reconcile_memberships: false,
            delete_missing_collections: false,
            ownership_only: false,
        };

        super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot)
            .expect("initialize source name");
        let initialized: (String, Option<String>, i64) = conn
            .query_row(
                "SELECT name, invoke_source_name, updated_at
                 FROM collections WHERE id = 'board-a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("initialized board");
        assert_eq!(
            initialized,
            ("Board A".to_string(), Some("Board A".to_string()), 123),
            "backfilling source bookkeeping must not change Recently Updated order"
        );

        snapshot.boards[0].name = "Renamed upstream".to_string();
        super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot)
            .expect("apply upstream rename");
        let renamed: (String, i64) = conn
            .query_row(
                "SELECT name, updated_at FROM collections WHERE id = 'board-a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("renamed board");
        assert_eq!(renamed.0, "Board A", "an ambiguous legacy name stays local");
        assert!(
            renamed.1 > 123,
            "a genuine upstream rename must advance Recently Updated order"
        );
    }

    #[test]
    fn authoritative_board_snapshot_preserves_local_collection_organization() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        super::save_images_batch_inner(
            &conn,
            &[
                create_image_record("source-kept", 100, 10, "{}"),
                create_image_record("source-excluded", 101, 11, "{}"),
                create_image_record("local-added", 102, 12, "{}"),
                create_image_record("absent-source", 103, 13, "{}"),
            ],
        )
        .expect("seed images");
        conn.execute_batch(
            "UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-a',
                 invoke_image_name = 'kept.png', board_id = 'board-a'
             WHERE id = 'source-kept';
             UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-a',
                 invoke_image_name = 'excluded.png', board_id = 'board-a'
             WHERE id = 'source-excluded';
             UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-a',
                 invoke_image_name = 'absent.png', board_id = 'board-absent'
             WHERE id = 'absent-source';
             INSERT INTO collections (
                 id, name, created_at, source, invoke_source_id, invoke_owner_id,
                 invoke_source_name
             ) VALUES
                 (
                     'board-a', 'Local label', 1, 'invoke', 'invoke.db', 'owner-a',
                     'Old upstream label'
                 ),
                 (
                     'board-absent', 'Offline board', 1, 'invoke', 'invoke.db', 'owner-a',
                     'Offline board'
                 );
             INSERT INTO invoke_board_membership_snapshot VALUES
                 ('board-a', 'kept.png'),
                 ('board-a', 'excluded.png'),
                 ('board-absent', 'absent.png');
             INSERT INTO invoke_board_membership_exclusions VALUES
                 ('board-a', 'excluded.png');
             INSERT INTO invoke_board_membership_additions VALUES
                 ('board-a', 'local-added');
             INSERT INTO collection_images VALUES
                 ('board-a', 'source-kept'),
                 ('board-a', 'local-added'),
                 ('board-absent', 'absent-source');",
        )
        .expect("seed local organization");

        let snapshot = super::InvokeBoardSnapshotInput {
            db_path: "invoke.db".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some("owner-a".to_string()),
            boards: vec![super::InvokeBoardSnapshotBoard {
                id: "board-a".to_string(),
                name: "New upstream label".to_string(),
                created_at: 2,
                owner_id: Some("owner-a".to_string()),
            }],
            memberships: vec![
                super::InvokeBoardSnapshotMembership {
                    image_name: "kept.png".to_string(),
                    board_id: "board-a".to_string(),
                },
                super::InvokeBoardSnapshotMembership {
                    image_name: "excluded.png".to_string(),
                    board_id: "board-a".to_string(),
                },
            ],
            reconcile_memberships: true,
            delete_missing_collections: true,
            ownership_only: false,
        };

        super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot)
            .expect("apply authoritative snapshot");

        let board_state: (String, Option<String>, i64) = conn
            .query_row(
                "SELECT name, invoke_source_name, invoke_source_present
                 FROM collections WHERE id = 'board-a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("current board");
        assert_eq!(
            board_state,
            (
                "Local label".to_string(),
                Some("New upstream label".to_string()),
                1
            )
        );

        let absent_state: (i64, i64) = conn
            .query_row(
                "SELECT invoke_source_present, COUNT(*)
                 FROM collections WHERE id = 'board-absent'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("absent board remains recoverable");
        assert_eq!(absent_state, (0, 1));

        let memberships: Vec<String> = conn
            .prepare(
                "SELECT image_id FROM collection_images
                 WHERE collection_id = 'board-a' ORDER BY image_id",
            )
            .expect("prepare effective membership")
            .query_map([], |row| row.get(0))
            .expect("query effective membership")
            .collect::<Result<_, _>>()
            .expect("collect effective membership");
        assert_eq!(
            memberships,
            vec!["local-added".to_string(), "source-kept".to_string()]
        );
    }

    #[test]
    fn authoritative_owner_board_snapshot_reconciles_source_facts_without_deleting_boards() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        super::save_images_batch_inner(
            &conn,
            &[
                create_image_record("owner-a-moved", 100, 10, "{}"),
                create_image_record("owner-a-removed", 101, 11, "{}"),
                create_image_record("owner-b-image", 102, 12, "{}"),
            ],
        )
        .expect("seed images");
        conn.execute_batch(
            "UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-a',
                 invoke_image_name = 'moved.png', board_id = 'old-board'
             WHERE id = 'owner-a-moved';
             UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-a',
                 invoke_image_name = 'removed.png', board_id = 'kept-board'
             WHERE id = 'owner-a-removed';
             UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-b',
                 invoke_image_name = 'owner-b.png', board_id = 'owner-b-board'
             WHERE id = 'owner-b-image';
             INSERT INTO collections (
                 id, name, created_at, source, invoke_source_id, invoke_owner_id,
                 invoke_source_name
             ) VALUES
                 (
                     'old-board', 'Transferred away', 1, 'invoke', 'invoke.db', 'owner-a',
                     'Transferred away'
                 ),
                 (
                     'kept-board', 'Old name', 1, 'invoke', 'invoke.db', 'owner-a',
                     'Old name'
                 ),
                 (
                     'owner-b-board', 'Owner B', 1, 'invoke', 'invoke.db', 'owner-b',
                     'Owner B'
                 );
             INSERT INTO collection_images VALUES
                 ('old-board', 'owner-a-moved'),
                 ('kept-board', 'owner-a-removed'),
                 ('owner-b-board', 'owner-b-image');
             INSERT INTO invoke_owner_scope_state (
                 state_key, db_path, images_root, scope_mode, owner_id, boards_verified, updated_at
             ) VALUES ('current', 'invoke.db', 'images', 'owner', 'owner-a', 1, 1);",
        )
        .expect("seed stale boards");

        let snapshot = super::InvokeBoardSnapshotInput {
            db_path: "invoke.db".to_string(),
            mode: super::InvokeOwnerScopeMode::Owner,
            owner_id: Some("owner-a".to_string()),
            boards: vec![super::InvokeBoardSnapshotBoard {
                id: "kept-board".to_string(),
                name: "Current name".to_string(),
                created_at: 2,
                owner_id: Some("owner-a".to_string()),
            }],
            memberships: vec![super::InvokeBoardSnapshotMembership {
                image_name: "moved.png".to_string(),
                board_id: "kept-board".to_string(),
            }],
            reconcile_memberships: true,
            delete_missing_collections: true,
            ownership_only: false,
        };
        let mut catalog_snapshot = snapshot.clone();
        catalog_snapshot.mode = super::InvokeOwnerScopeMode::All;
        catalog_snapshot.owner_id = None;
        catalog_snapshot
            .boards
            .push(super::InvokeBoardSnapshotBoard {
                id: "owner-b-board".to_string(),
                name: "Owner B".to_string(),
                created_at: 1,
                owner_id: Some("owner-b".to_string()),
            });
        catalog_snapshot.reconcile_memberships = false;
        catalog_snapshot.delete_missing_collections = false;
        let catalog_result = super::reconcile_invoke_board_snapshot_inner(&conn, &catalog_snapshot)
            .expect("apply non-destructive owner catalog");
        assert_eq!(catalog_result.collections_deleted, 0);
        let transferred_board: (Option<String>, i64, i64) = conn
            .query_row(
                "SELECT invoke_owner_id, invoke_board_verified, invoke_source_present
                 FROM collections WHERE id = 'old-board'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("old board remains");
        assert_eq!(transferred_board, (Some("owner-a".to_string()), 1, 0));
        let scoped_unavailable_board: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM scoped_collections WHERE id = 'old-board'",
                [],
                |row| row.get(0),
            )
            .expect("source-unavailable board remains visible in its verified owner scope");
        assert_eq!(scoped_unavailable_board, 1);
        let retained_membership: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM collection_images WHERE collection_id = 'old-board'",
                [],
                |row| row.get(0),
            )
            .expect("retained old-board membership");
        assert_eq!(retained_membership, 1);

        let result = super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot)
            .expect("replace owner A board snapshot");

        assert!(result.changed_count() > 0);
        let owner_a_boards: Vec<(String, String, i64)> = conn
            .prepare(
                "SELECT id, name, invoke_source_present FROM collections
                 WHERE source = 'invoke' AND invoke_owner_id = 'owner-a' ORDER BY id",
            )
            .expect("owner A boards query")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .expect("owner A boards")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect owner A boards");
        assert_eq!(
            owner_a_boards,
            vec![
                ("kept-board".to_string(), "Current name".to_string(), 1),
                ("old-board".to_string(), "Transferred away".to_string(), 0),
            ]
        );
        let board_ids: Vec<(String, Option<String>)> = conn
            .prepare("SELECT id, board_id FROM images ORDER BY id")
            .expect("image boards query")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("image boards")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect image boards");
        assert_eq!(
            board_ids,
            vec![
                ("owner-a-moved".to_string(), Some("kept-board".to_string())),
                ("owner-a-removed".to_string(), None),
                (
                    "owner-b-image".to_string(),
                    Some("owner-b-board".to_string())
                ),
            ]
        );
        let memberships: Vec<(String, String)> = conn
            .prepare(
                "SELECT collection_id, image_id FROM collection_images
                 ORDER BY image_id, collection_id",
            )
            .expect("memberships query")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("memberships")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect memberships");
        assert_eq!(
            memberships,
            vec![
                ("kept-board".to_string(), "owner-a-moved".to_string()),
                ("old-board".to_string(), "owner-a-moved".to_string()),
                ("owner-b-board".to_string(), "owner-b-image".to_string()),
            ]
        );
        let unchanged = super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot)
            .expect("repeat authoritative snapshot");
        assert_eq!(unchanged.changed_count(), 0);
    }

    #[test]
    fn authoritative_unscoped_board_snapshots_reconcile_every_owner() {
        for mode in [
            super::InvokeOwnerScopeMode::All,
            super::InvokeOwnerScopeMode::Legacy,
        ] {
            let conn = Connection::open_in_memory().expect("in-memory db");
            apply_all_migrations(&conn);
            super::save_images_batch_inner(
                &conn,
                &[
                    create_image_record("owner-a-image", 100, 10, "{}"),
                    create_image_record("owner-b-image", 101, 11, "{}"),
                ],
            )
            .expect("seed images");
            conn.execute_batch(
                "UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-a',
                     invoke_image_name = 'owner-a.png', board_id = 'stale-a'
                 WHERE id = 'owner-a-image';
                 UPDATE images SET invoke_source_id = 'invoke.db', invoke_owner_id = 'owner-b',
                     invoke_image_name = 'owner-b.png', board_id = 'stale-b'
                 WHERE id = 'owner-b-image';
                 INSERT INTO collections (
                     id, name, created_at, source, invoke_source_id, invoke_owner_id
                 ) VALUES
                     ('stale-a', 'Stale A', 1, 'invoke', 'invoke.db', 'owner-a'),
                     ('stale-b', 'Stale B', 1, 'invoke', 'invoke.db', 'owner-b');
                 INSERT INTO collection_images VALUES
                     ('stale-a', 'owner-a-image'),
                     ('stale-b', 'owner-b-image');",
            )
            .expect("seed stale boards");

            let snapshot = super::InvokeBoardSnapshotInput {
                db_path: "invoke.db".to_string(),
                mode,
                owner_id: Some("must-not-restrict-unscoped-mode".to_string()),
                boards: vec![
                    super::InvokeBoardSnapshotBoard {
                        id: "current-a".to_string(),
                        name: "Current A".to_string(),
                        created_at: 2,
                        owner_id: Some("owner-a".to_string()),
                    },
                    super::InvokeBoardSnapshotBoard {
                        id: "current-b".to_string(),
                        name: "Current B".to_string(),
                        created_at: 3,
                        owner_id: Some("owner-b".to_string()),
                    },
                ],
                memberships: vec![
                    super::InvokeBoardSnapshotMembership {
                        image_name: "owner-a.png".to_string(),
                        board_id: "current-a".to_string(),
                    },
                    super::InvokeBoardSnapshotMembership {
                        image_name: "owner-b.png".to_string(),
                        board_id: "current-b".to_string(),
                    },
                ],
                reconcile_memberships: true,
                delete_missing_collections: true,
                ownership_only: false,
            };

            let result = super::reconcile_invoke_board_snapshot_inner(&conn, &snapshot)
                .expect("replace unscoped board snapshot");
            assert!(result.changed_count() > 0);

            let boards: Vec<(String, Option<String>, i64)> = conn
                .prepare(
                    "SELECT id, invoke_owner_id, invoke_source_present FROM collections
                     WHERE source = 'invoke' ORDER BY id",
                )
                .expect("board query")
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .expect("boards")
                .collect::<Result<_, _>>()
                .expect("collect boards");
            assert_eq!(
                boards,
                vec![
                    ("current-a".to_string(), Some("owner-a".to_string()), 1),
                    ("current-b".to_string(), Some("owner-b".to_string()), 1),
                    ("stale-a".to_string(), Some("owner-a".to_string()), 0),
                    ("stale-b".to_string(), Some("owner-b".to_string()), 0),
                ]
            );
            let image_boards: Vec<(String, Option<String>)> = conn
                .prepare("SELECT id, board_id FROM images ORDER BY id")
                .expect("image board query")
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .expect("image boards")
                .collect::<Result<_, _>>()
                .expect("collect image boards");
            assert_eq!(
                image_boards,
                vec![
                    ("owner-a-image".to_string(), Some("current-a".to_string())),
                    ("owner-b-image".to_string(), Some("current-b".to_string())),
                ]
            );
        }
    }

    /// Another connection takes the write lock, signals, holds it for `hold`, then commits.
    fn hold_write_lock(db_path: &Path, hold: Duration) -> thread::JoinHandle<()> {
        let db_path = db_path.to_owned();
        let (locked_tx, locked_rx) = mpsc::sync_channel(0);
        let holder = thread::spawn(move || {
            let conn = Connection::open(&db_path).expect("open holder");
            crate::db::configure_connection(&conn).expect("configure holder");
            conn.execute_batch("BEGIN IMMEDIATE")
                .expect("holder takes the write lock");
            conn.execute(
                "INSERT INTO collections (id, name, created_at) VALUES ('holder', 'Holder', 1)",
                [],
            )
            .expect("holder writes");
            locked_tx.send(()).expect("signal holder lock");
            thread::sleep(hold);
            conn.execute_batch("COMMIT").expect("holder commits");
        });
        locked_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("holder acquired the write lock");
        holder
    }

    #[test]
    fn save_images_batch_waits_out_a_write_hold_longer_than_the_old_retry_budget() {
        // A background job can hold the write lock for many seconds (29 s in #547). An import that
        // fails during the hold loses its files, so it must wait for the lock instead (#602).
        // The old retry loop gave up after about 1.5 s, so hold well past that.
        let (_temporary_database, db_path) = migrated_file_database("save-batch-waits");
        let conn = Connection::open(&db_path).unwrap();
        crate::db::configure_connection(&conn).unwrap();
        let hold = Duration::from_millis(3_500);
        let holder = hold_write_lock(&db_path, hold);

        let started = Instant::now();
        let saved =
            super::save_images_batch_inner(&conn, &[create_image_record("waited", 100, 200, "{}")]);
        let waited = started.elapsed();
        holder.join().unwrap();

        assert_eq!(saved.map(|result| result.saved), Ok(1));
        assert!(
            waited >= hold - Duration::from_millis(200),
            "the batch should have waited for the hold, waited {waited:?}"
        );
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM images WHERE id = 'waited'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn save_images_batch_returns_an_error_when_a_hold_outlasts_the_busy_timeout() {
        // The wait is bounded by the busy timeout: a hold longer than it must fail the batch, so
        // the caller can report or retry it, rather than hang the import.
        let (_temporary_database, db_path) = migrated_file_database("save-batch-times-out");
        let conn = Connection::open(&db_path).unwrap();
        crate::db::configure_connection(&conn).unwrap();
        conn.busy_timeout(Duration::from_millis(200)).unwrap();
        let holder = hold_write_lock(&db_path, Duration::from_secs(2));

        let started = Instant::now();
        let saved = super::save_images_batch_inner(
            &conn,
            &[create_image_record("timed-out", 100, 200, "{}")],
        );
        let waited = started.elapsed();
        holder.join().unwrap();

        let error = saved.expect_err("a hold past the busy timeout must fail the batch");
        assert!(error.contains("database is locked"), "{error}");
        assert!(waited < Duration::from_millis(1_500), "waited {waited:?}");
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM images WHERE id = 'timed-out'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }

    fn replacement_fixture_dir(name: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("ambit-{name}-{}-{unique}", std::process::id()));
        fs::create_dir_all(&dir).expect("create thumbnail fixture directory");
        dir
    }

    fn save_replacement_row(conn: &Connection, id: &str, replacement_path: &Path) {
        let mut repaired = create_image_record(id, 100, 200, "{}");
        repaired.thumbnail_path = replacement_path.to_string_lossy().to_string();
        super::save_images_batch_with_decoded_replacements(conn, &[repaired], &BTreeMap::new())
            .expect("save repaired row");
    }

    fn rescanned_record(id: &str, canonical_path: &Path) -> ImageRecord {
        let mut rescanned = create_image_record(id, 101, 200, r#"{"positivePrompt":"rescan"}"#);
        rescanned.thumbnail_path = canonical_path.to_string_lossy().to_string();
        rescanned.thumbnail_version = 0; // what a scan reports for a cached thumbnail
        rescanned
    }

    #[test]
    fn save_images_batch_does_not_trust_a_replacement_path_that_changed_after_it_was_decoded() {
        // Replacements are decoded before the write lock so the decode does not block other
        // writers (#602). If the row's replacement path changed in between, the earlier decode says
        // nothing about the new file: it is checked again, and a broken one is not kept.
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let dir = replacement_fixture_dir("replacement-changed");
        let canonical_path = dir.join("img-changed.webp");
        let replacement_path = dir.join("img-changed.replacement.webp");
        fs::write(&canonical_path, b"canonical").unwrap();
        fs::write(&replacement_path, b"not a webp").unwrap();
        save_replacement_row(&conn, "img-changed", &replacement_path);
        let decoded_earlier = BTreeMap::from([(
            "img-changed".to_string(),
            dir.join("img-changed-old.replacement.webp")
                .to_string_lossy()
                .to_string(),
        )]);

        super::save_images_batch_with_decoded_replacements(
            &conn,
            &[rescanned_record("img-changed", &canonical_path)],
            &decoded_earlier,
        )
        .expect("rescan row");

        let row = fetch_thumbnail_state(&conn, "img-changed");
        assert_eq!(row.0, canonical_path.to_string_lossy());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_images_batch_keeps_a_replacement_added_after_the_pre_transaction_read() {
        // A thumbnail repair can commit a replacement between the read before the lock and the
        // transaction. A rescan must not overwrite it just because the earlier read missed it.
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let dir = replacement_fixture_dir("replacement-added");
        let canonical_path = dir.join("img-added.webp");
        let replacement_path = dir.join("img-added.replacement.webp");
        fs::write(&canonical_path, b"canonical").unwrap();
        image::RgbaImage::from_pixel(512, 512, image::Rgba([0, 128, 255, 255]))
            .save(&replacement_path)
            .unwrap();
        save_replacement_row(&conn, "img-added", &replacement_path);

        super::save_images_batch_with_decoded_replacements(
            &conn,
            &[rescanned_record("img-added", &canonical_path)],
            &BTreeMap::new(),
        )
        .expect("rescan row");

        let row = fetch_thumbnail_state(&conn, "img-added");
        assert_eq!(row.0, replacement_path.to_string_lossy());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn replacement_read_looks_rows_up_by_id() {
        // This read runs under the write lock (#602). Through the thumbnail_source index it reads
        // every Ambit row, nearly the whole library, for each 500-id chunk, so every other writer
        // waits on a cost that grows with the library instead of the batch.
        let conn = Connection::open_in_memory().expect("in-memory db");
        apply_all_migrations(&conn);
        let mut stmt = conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN {}",
                super::active_replacement_paths_sql(super::ACTIVE_REPLACEMENT_CHUNK)
            ))
            .expect("explain replacement read");
        let ids: Vec<String> = (0..super::ACTIVE_REPLACEMENT_CHUNK)
            .map(|i| format!("id-{i}"))
            .collect();
        let plan: Vec<String> = stmt
            .query_map(rusqlite::params_from_iter(&ids), |row| {
                row.get::<_, String>(3)
            })
            .expect("plan rows")
            .collect::<Result<_, _>>()
            .expect("plan");
        assert!(
            plan.iter().all(|step| step.contains("(id=?)")),
            "replacement read must look rows up by id: {plan:?}"
        );
    }
}
