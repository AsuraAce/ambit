use crate::db::resolve_db_path;
use crate::metadata::models::{ModelResolutionState, ProgressPayload, ResolutionResult};
use crate::metadata::user_edits::edited_model_sql;
use reqwest::Client;
use rusqlite::{params, Connection};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Emitter;

#[derive(Deserialize)]
pub struct CivitAiVersion {
    #[serde(rename = "model")]
    pub model: CivitAiModel,
    pub name: String,
    pub id: i64,
}

#[derive(Deserialize)]
pub struct CivitAiModel {
    pub name: String,
    #[serde(rename = "type")]
    pub model_type: String,
}

const LOCAL_HASH_PREFIXES: [&str; 7] = [
    "name:", "file:", "lora_", "emb_", "hyper_", "cnet_", "ipad_",
];

fn is_online_resolvable_hash(hash: &str) -> bool {
    let trimmed = hash.trim();
    let normalized = trimmed.to_ascii_lowercase();
    !trimmed.is_empty()
        && !LOCAL_HASH_PREFIXES
            .iter()
            .any(|prefix| normalized.starts_with(prefix))
}

fn collect_hashes_to_resolve(conn: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT hash FROM (
                SELECT DISTINCT i.model_hash as hash
                FROM scoped_images i
                WHERE i.model_hash IS NOT NULL
                AND i.invoke_scope_hidden = 0
                AND NOT EXISTS (
                    SELECT 1 FROM models m
                    WHERE m.hash = i.model_hash
                )

                UNION

                SELECT DISTINCT json_extract(i.metadata_json, '$.modelHash') as hash
                FROM scoped_images i
                WHERE json_extract(i.metadata_json, '$.modelHash') IS NOT NULL
                AND i.invoke_scope_hidden = 0
                AND NOT EXISTS (
                    SELECT 1 FROM models m
                    WHERE m.hash = json_extract(i.metadata_json, '$.modelHash')
                )

                UNION

                SELECT hash FROM models
                WHERE civitai_version_id IS NULL
                AND (
                    (filename IS NOT NULL AND filename != '')
                    OR lookup_source = 'disk_scan'
                    OR lookup_source LIKE 'local_cache%'
                    OR EXISTS (
                        SELECT 1 FROM scoped_images visible_image
                        WHERE visible_image.invoke_scope_hidden = 0
                          AND (
                              visible_image.model_hash = models.hash
                              OR json_extract(visible_image.metadata_json, '$.modelHash') = models.hash
                        )
                    )
                )
                AND (
                    COALESCE(lookup_source, '') NOT LIKE 'harvest_%'
                    OR EXISTS (
                        SELECT 1 FROM scoped_images visible_image
                        WHERE visible_image.invoke_scope_hidden = 0
                          AND (
                              visible_image.model_hash = models.hash
                              OR json_extract(visible_image.metadata_json, '$.modelHash') = models.hash
                          )
                    )
                )
                AND (
                    lookup_source IS NULL
                    OR lookup_source != 'civitai_failed'
                    OR (
                        lookup_source = 'civitai_failed'
                        AND (
                            scanned_at IS NULL
                            OR scanned_at < unixepoch('now', '-1 day')
                        )
                    )
                )
            )
            WHERE hash IS NOT NULL AND hash != ''",
        )
        .map_err(|e| e.to_string())?;

    let mut hashes = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|hash| hash.trim().to_string())
        .filter(|hash| is_online_resolvable_hash(hash))
        .collect::<Vec<_>>();

    hashes.sort();
    hashes.dedup();
    Ok(hashes)
}

fn count_unresolved_hashes(conn: &Connection) -> Result<(usize, usize), String> {
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT i.model_hash, i.model_name
             FROM scoped_images i
             LEFT JOIN models m ON m.hash = i.model_hash
             WHERE i.model_hash IS NOT NULL
             AND i.model_hash != ''
             AND i.invoke_scope_hidden = 0
             AND (m.hash IS NULL OR m.lookup_source = 'civitai_failed')",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|e| e.to_string())?;

    let mut named_fallback = HashSet::new();
    let mut unknown = HashSet::new();

    for row in rows {
        let (hash, model_name) = row.map_err(|e| e.to_string())?;
        if !is_online_resolvable_hash(&hash) {
            continue;
        }

        if model_name
            .as_deref()
            .map(|name| !name.trim().is_empty())
            .unwrap_or(false)
        {
            named_fallback.insert(hash);
        } else {
            unknown.insert(hash);
        }
    }

    unknown.retain(|hash| !named_fallback.contains(hash));

    Ok((named_fallback.len(), unknown.len()))
}

fn open_configured_connection(db_path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    crate::db::configure_connection(&conn).map_err(|e| e.to_string())?;
    Ok(conn)
}

#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn resolve_hashes_online(
    app: tauri::AppHandle,
    skip_harvest: bool,
    state: tauri::State<'_, ModelResolutionState>,
) -> Result<ResolutionResult, String> {
    state.is_cancelled.store(false, Ordering::SeqCst);

    let db_path = resolve_db_path(&app)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();

    let mut harvest_count = 0;

    let hashes_to_resolve = {
        let conn = open_configured_connection(&db_path)?;

        if !skip_harvest {
            let _ = app.emit(
                "model_resolution_progress",
                ProgressPayload {
                    current: 0,
                    total: 100,
                    message: "Harvesting existing local metadata...".to_string(),
                },
            );

            harvest_count += conn.execute(
                "INSERT OR IGNORE INTO models (hash, name, lookup_source, scanned_at, resource_type) 
                 SELECT DISTINCT 
                    'lora_' || REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(clean_name, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(clean_name, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    'harvest_lora', 
                    ?1,
                    'loras'
                 FROM (
                     SELECT 
                        CASE 
                            WHEN instr(j.value, ' (') > 0 THEN substr(j.value, 1, instr(j.value, ' (') - 1)
                            WHEN instr(j.value, ':') > 0 THEN substr(j.value, 1, instr(j.value, ':') - 1)
                            ELSE j.value 
                        END as clean_name
                     FROM scoped_images AS images, json_each(metadata_json, '$.loras') j
                     WHERE images.invoke_scope_hidden = 0
                 ) 
                 WHERE clean_name IS NOT NULL AND clean_name != ''",
                params![now],
            )
            .map_err(|e| e.to_string())?;

            harvest_count += conn.execute(
                "INSERT OR IGNORE INTO models (hash, name, lookup_source, scanned_at, resource_type) 
                 SELECT DISTINCT 
                    'emb_' || REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    'harvest_embedding', 
                    ?1,
                    'embeddings'
                 FROM scoped_images AS images, json_each(metadata_json, '$.embeddings') j
                 WHERE images.invoke_scope_hidden = 0
                   AND j.value IS NOT NULL AND j.value != ''",
                params![now],
            )
            .map_err(|e| e.to_string())?;

            harvest_count += conn.execute(
                "INSERT OR IGNORE INTO models (hash, name, lookup_source, scanned_at, resource_type) 
                 SELECT DISTINCT 
                    'hyper_' || REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    'harvest_hypernet', 
                    ?1,
                    'hypernetworks'
                 FROM scoped_images AS images, json_each(metadata_json, '$.hypernetworks') j
                 WHERE images.invoke_scope_hidden = 0
                   AND j.value IS NOT NULL AND j.value != ''",
                params![now],
            )
            .map_err(|e| e.to_string())?;

            harvest_count += conn.execute(
                "INSERT OR IGNORE INTO models (hash, name, lookup_source, scanned_at, resource_type) 
                 SELECT DISTINCT 
                    COALESCE(json_extract(metadata_json, '$.modelHash'), 'name:' || json_extract(metadata_json, '$.model')), 
                    json_extract(metadata_json, '$.model'), 
                    'harvest_checkpoint', 
                    ?1,
                    'checkpoint'
                 FROM scoped_images
                 WHERE invoke_scope_hidden = 0
                 AND (json_extract(metadata_json, '$.modelHash') IS NOT NULL OR json_extract(metadata_json, '$.model') IS NOT NULL)
                 AND json_extract(metadata_json, '$.model') IS NOT NULL",
                params![now],
            )
            .map_err(|e| e.to_string())?;

            harvest_count += conn.execute(
                "INSERT OR IGNORE INTO models (hash, name, lookup_source, scanned_at, resource_type) 
                 SELECT DISTINCT 
                    'cnet_' || REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    'harvest_controlnet', 
                    ?1,
                    'control_nets'
                 FROM scoped_images AS images, json_each(metadata_json, '$.controlNets') j
                 WHERE images.invoke_scope_hidden = 0
                   AND j.value IS NOT NULL AND j.value != ''",
                params![now],
            )
            .map_err(|e| e.to_string())?;

            harvest_count += conn.execute(
                "INSERT OR IGNORE INTO models (hash, name, lookup_source, scanned_at, resource_type) 
                 SELECT DISTINCT 
                    'ipad_' || REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(j.value, '.safetensors', ''), '.ckpt', ''), '.pt', ''), '.bin', ''), '.pth', ''), 
                    'harvest_ipadapter', 
                    ?1,
                    'ip_adapters'
                 FROM scoped_images AS images, json_each(metadata_json, '$.ipAdapters') j
                 WHERE images.invoke_scope_hidden = 0
                   AND j.value IS NOT NULL AND j.value != ''",
                params![now],
            )
            .map_err(|e| e.to_string())?;
        } else {
            let _ = app.emit(
                "model_resolution_progress",
                ProgressPayload {
                    current: 0,
                    total: 100,
                    message: "Skipping harvest, searching unknown hashes...".to_string(),
                },
            );
        }

        let _ = app.emit(
            "model_resolution_progress",
            ProgressPayload {
                current: 15,
                total: 100,
                message: "Collecting unresolved online hashes...".to_string(),
            },
        );

        collect_hashes_to_resolve(&conn)?
    };

    let total = hashes_to_resolve.len();

    // CRITICAL: Always sync images table, even if no NEW hashes to resolve.
    // This handles cases where models table is populated but images table is stale.
    let conn = open_configured_connection(&db_path)?;
    let _ = update_images_with_resolved_names(&conn);

    if total == 0 {
        let _ = app.emit(
            "model_resolution_progress",
            ProgressPayload {
                current: 100,
                total: 100,
                message: "No unresolved online hashes found.".to_string(),
            },
        );
        let (named_fallback_count, unknown_count) =
            count_unresolved_hashes(&conn).unwrap_or((0, 0));
        return Ok(ResolutionResult {
            resolved_count: 0,
            harvested_count: harvest_count,
            failed_count: 0,
            named_fallback_count,
            unknown_count,
        });
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let mut resolved_items = Vec::new();
    let mut failed_items = Vec::new();

    for (i, hash) in hashes_to_resolve.into_iter().enumerate() {
        if state.is_cancelled.load(Ordering::SeqCst) {
            return Err("Resolution cancelled by user".to_string());
        }

        if i > 0 && i % 5 == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }

        let _ = app.emit(
            "model_resolution_progress",
            ProgressPayload {
                current: i + 1,
                total,
                message: format!("Resolving online {}/{}", i + 1, total),
            },
        );

        let url = format!("https://civitai.com/api/v1/model-versions/by-hash/{}", hash);
        match client.get(&url).send().await {
            Ok(resp) => {
                if resp.status().is_success() {
                    if let Ok(version) = resp.json::<CivitAiVersion>().await {
                        let full_name = format!("{} {}", version.model.name, version.name);

                        let r_type = match version.model.model_type.to_lowercase().as_str() {
                            "checkpoint" => "checkpoint",
                            "lora" | "lycoris" => "loras",
                            "textualinversion" => "embeddings",
                            "hypernetwork" => "hypernetworks",
                            "controlnet" => "control_nets",
                            _ => "checkpoint",
                        };

                        resolved_items.push((hash, full_name, version.id, r_type.to_string()));
                    } else {
                        failed_items.push(hash);
                    }
                } else {
                    failed_items.push(hash);
                }
            }
            Err(_) => {
                failed_items.push(hash);
            }
        }
    }

    let newly_resolved = resolved_items.len();
    let newly_failed = failed_items.len();

    if newly_resolved > 0 || newly_failed > 0 {
        let mut conn = open_configured_connection(&db_path)?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        // 1. Insert/Update Resolved Models
        for (hash, name, version_id, r_type) in resolved_items {
            let _ = tx.execute(
                "INSERT INTO models (hash, name, lookup_source, civitai_version_id, scanned_at, resource_type) 
                 VALUES (?1, ?2, 'civitai', ?3, ?4, ?5)
                 ON CONFLICT(hash) DO UPDATE SET 
                    name = excluded.name, 
                    lookup_source = 'civitai', 
                    civitai_version_id = excluded.civitai_version_id, 
                    resource_type = excluded.resource_type",
                params![hash, name, version_id, now, r_type]
            );
        }

        // 2. Insert/Update Failed Models (to prevent infinite retry loops)
        // We mark them as 'civitai_failed' and set a timestamp.
        // Future logic could retry these after X days if needed.
        for hash in failed_items {
            let _ = tx.execute(
                "INSERT INTO models (hash, name, lookup_source, scanned_at, resource_type)
                 VALUES (
                    ?1,
                    COALESCE(
                        (
                            SELECT model_name
                            FROM scoped_images
                            WHERE model_hash = ?1
                            AND invoke_scope_hidden = 0
                            AND model_name IS NOT NULL
                            AND model_name != ''
                            ORDER BY timestamp DESC
                            LIMIT 1
                        ),
                        'Unknown Model'
                    ),
                    'civitai_failed',
                    ?2,
                    'checkpoint'
                 )
                 ON CONFLICT(hash) DO UPDATE SET 
                    lookup_source = 'civitai_failed',
                    scanned_at = excluded.scanned_at,
                    name = CASE
                        WHEN models.name IS NULL OR models.name = '' OR models.name = 'Unknown Model'
                        THEN excluded.name
                        ELSE models.name
                    END",
                params![hash, now]
            );
        }

        let _ = crate::metadata::models::classify_unlabeled_models(&tx);

        tx.commit().map_err(|e| e.to_string())?;

        // CRITICAL FIX: Update the 'images' table to reflect the new resolved names immediately
        // This ensures the UI updates without requiring a full re-scan
        let conn = open_configured_connection(&db_path)?;
        let _ = update_images_with_resolved_names(&conn);
    }

    let conn = open_configured_connection(&db_path)?;
    let (named_fallback, truly_unknown) = count_unresolved_hashes(&conn)?;

    Ok(ResolutionResult {
        resolved_count: newly_resolved,
        harvested_count: harvest_count,
        failed_count: newly_failed,
        named_fallback_count: named_fallback,
        unknown_count: truly_unknown,
    })
}

// In both statements the edit check reads metadata_json, which can hold a whole workflow. It sits
// inside a CASE so that only rows about to be renamed reach it.
fn fallback_resolved_name_sql() -> String {
    format!(
        "UPDATE images
     SET resolved_model_name = model_name
     WHERE model_name IS NOT NULL
     AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)
     AND model_name != ''
     AND CASE WHEN (
        resolved_model_name IS NULL
        OR resolved_model_name = ''
        OR resolved_model_name = 'Unknown'
        OR resolved_model_name = 'Unknown Model'
     ) THEN ({}) IS NULL ELSE 0 END",
        edited_model_sql("images.metadata_json")
    )
}

fn resolved_name_from_models_sql() -> String {
    format!(
        "UPDATE images
     SET resolved_model_name = (
        SELECT m.name
        FROM models m
        WHERE m.hash = images.model_hash
        AND COALESCE(m.lookup_source, '') != 'civitai_failed'
        AND m.name != 'Unknown Model'
        LIMIT 1
     )
     WHERE model_hash IS NOT NULL
     AND EXISTS (SELECT 1 FROM scoped_images AS scoped WHERE scoped.id = images.id)
     AND EXISTS (
        SELECT 1
        FROM models m
        WHERE m.hash = images.model_hash
        AND COALESCE(m.lookup_source, '') != 'civitai_failed'
        AND m.name != 'Unknown Model'
     )
     AND CASE WHEN (
        resolved_model_name IS NULL
        OR resolved_model_name = ''
        OR resolved_model_name = 'Unknown'
        OR resolved_model_name = 'Unknown Model'
        OR resolved_model_name != (
            SELECT m.name
            FROM models m
            WHERE m.hash = images.model_hash
            AND COALESCE(m.lookup_source, '') != 'civitai_failed'
            AND m.name != 'Unknown Model'
            LIMIT 1
        )
     ) THEN ({}) IS NULL ELSE 0 END",
        edited_model_sql("images.metadata_json")
    )
}

/// Helper to sync the 'images.resolved_model_name' column with the 'models' table.
/// This fixes the issue where resolved hashes wouldn't show up in the UI until a re-scan.
fn update_images_with_resolved_names(conn: &Connection) -> Result<usize, rusqlite::Error> {
    log::info!("[CivitAI] Syncing resolved model names to images table...");

    let fallback_count = conn.execute(&fallback_resolved_name_sql(), [])?;

    // We update any image where the model_hash matches a known non-failed model,
    // and the current resolved_name is either missing or outdated.
    let resolved_count = conn.execute(&resolved_name_from_models_sql(), [])?;

    let count = fallback_count + resolved_count;

    log::info!("[CivitAI] Synced {} images with new model names.", count);
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations::init_db;
    use serde_json::json;

    fn setup_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("in-memory db");
        for migration in init_db() {
            conn.execute_batch(migration.sql).expect("apply migration");
        }
        conn
    }

    // #466: the resolved-name sync runs after every CivitAI lookup. A scope check that reads
    // the whole library as a list holds the write lock for that read on a large library.
    #[test]
    fn resolved_name_sync_writes_check_scope_by_row() {
        let conn = setup_conn();
        let mut scans = Vec::new();
        for sql in [
            fallback_resolved_name_sql(),
            resolved_name_from_models_sql(),
        ] {
            scans.push(crate::db::subquery_scans(&conn, &sql));
        }
        assert!(
            scans.iter().all(Vec::is_empty),
            "scope checks must not scan: {scans:?}"
        );
    }

    // #384: the cache import reads a whole file the webview names.
    fn insert_image(
        conn: &Connection,
        id: &str,
        model_hash: &str,
        model_name: Option<&str>,
        resolved_model_name: Option<&str>,
    ) {
        let metadata_json = match model_name {
            Some(name) => json!({ "modelHash": model_hash, "model": name }).to_string(),
            None => json!({ "modelHash": model_hash }).to_string(),
        };

        conn.execute(
            "INSERT INTO images (
                id, path, timestamp, metadata_json, model_hash, model_name, resolved_model_name
             )
             VALUES (?1, ?2, 100, ?3, ?4, ?5, ?6)",
            params![
                id,
                format!("{id}.png"),
                metadata_json,
                model_hash,
                model_name,
                resolved_model_name
            ],
        )
        .expect("insert image");
    }

    #[test]
    fn pseudo_and_local_hashes_are_excluded_from_online_candidates() {
        let conn = setup_conn();
        for hash in [
            "abc123",
            "name:ParsedModel",
            "Name:UpperParsedModel",
            "file:C:/models/foo.safetensors",
            "lora_style",
            "LORA_upper",
            "emb_negative",
            "hyper_old",
            "cnet_pose",
            "ipad_face",
        ] {
            insert_image(&conn, hash, hash, Some("ParsedModel"), Some("ParsedModel"));
        }

        let hashes = collect_hashes_to_resolve(&conn).expect("collect hashes");

        assert_eq!(hashes, vec!["abc123".to_string()]);
    }

    #[test]
    fn online_candidates_exclude_images_outside_the_active_owner_scope() {
        let conn = setup_conn();
        insert_image(&conn, "visible", "visiblehash", None, None);
        insert_image(&conn, "hidden", "hiddenhash", None, None);
        conn.execute(
            "UPDATE images SET invoke_scope_hidden = 1 WHERE id = 'hidden'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO models (hash, name, lookup_source, scanned_at, resource_type)
             VALUES ('hiddenhash', 'Hidden Model', 'harvest_checkpoint', 1, 'checkpoint')",
            [],
        )
        .unwrap();

        let hashes = collect_hashes_to_resolve(&conn).expect("collect hashes");

        assert_eq!(hashes, vec!["visiblehash".to_string()]);
        assert_eq!(count_unresolved_hashes(&conn).unwrap(), (0, 1));
    }

    #[test]
    fn failed_lookup_retry_uses_unix_second_cutoff() {
        let conn = setup_conn();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        conn.execute(
            "INSERT INTO models (hash, name, filename, lookup_source, scanned_at, resource_type)
             VALUES
                ('oldfailed', 'Old Failed', 'old.safetensors', 'civitai_failed', ?1, 'checkpoint'),
                ('recentfailed', 'Recent Failed', 'recent.safetensors', 'civitai_failed', ?2, 'checkpoint'),
                ('nullfailed', 'Missing Timestamp Failed', 'null.safetensors', 'civitai_failed', NULL, 'checkpoint'),
                ('name:oldfailed', 'Pseudo Failed', 'pseudo.safetensors', 'civitai_failed', ?1, 'checkpoint')",
            params![now - (2 * 24 * 60 * 60), now],
        )
        .expect("insert failed models");

        let hashes = collect_hashes_to_resolve(&conn).expect("collect hashes");

        assert_eq!(
            hashes,
            vec!["nullfailed".to_string(), "oldfailed".to_string()]
        );
    }

    #[test]
    fn civitai_failed_rows_do_not_overwrite_parsed_model_names() {
        let conn = setup_conn();
        insert_image(
            &conn,
            "img1",
            "failedhash",
            Some("Parsed Model"),
            Some("Parsed Model"),
        );
        conn.execute(
            "INSERT INTO models (hash, name, lookup_source, scanned_at, resource_type)
             VALUES ('failedhash', 'Unknown Model', 'civitai_failed', 1, 'checkpoint')",
            [],
        )
        .expect("insert failed model");

        update_images_with_resolved_names(&conn).expect("sync names");

        let resolved: String = conn
            .query_row(
                "SELECT resolved_model_name FROM scoped_images WHERE id = 'img1'",
                [],
                |row| row.get(0),
            )
            .expect("query resolved name");
        assert_eq!(resolved, "Parsed Model");
    }

    // The hash still names the model the file was made with, so every lookup would undo the edit (#687).
    #[test]
    fn a_resolved_hash_leaves_an_edited_model_name_alone() {
        use crate::metadata::user_edits::test_support::{edit_image, read_text};

        let conn = setup_conn();
        for id in ["edited", "unknown", "plain", "none"] {
            insert_image(&conn, id, "knownhash", Some("Parsed"), Some("Parsed"));
        }
        edit_image(&conn, "edited", &[("overrideModel", "my-model")]);
        edit_image(&conn, "unknown", &[("overrideModel", "Unknown")]);
        conn.execute_batch(
            "UPDATE images SET metadata_json = NULL WHERE id = 'none';
             INSERT INTO models (hash, name, lookup_source, scanned_at, resource_type)
             VALUES ('knownhash', 'Known Model', 'civitai', 1, 'checkpoint');",
        )
        .expect("known model");

        update_images_with_resolved_names(&conn).expect("sync names");

        for (id, expected) in [
            ("edited", "my-model"),
            ("unknown", "Unknown"),
            ("plain", "Known Model"),
            ("none", "Known Model"),
        ] {
            assert_eq!(
                read_text(&conn, id, "resolved_model_name").as_deref(),
                Some(expected)
            );
        }
    }

    #[test]
    fn unknown_model_damage_is_repaired_to_parsed_model_name() {
        let conn = setup_conn();
        insert_image(
            &conn,
            "img1",
            "failedhash",
            Some("Parsed Model"),
            Some("Unknown Model"),
        );
        conn.execute(
            "INSERT INTO models (hash, name, lookup_source, scanned_at, resource_type)
             VALUES ('failedhash', 'Unknown Model', 'civitai_failed', 1, 'checkpoint')",
            [],
        )
        .expect("insert failed model");

        update_images_with_resolved_names(&conn).expect("sync names");

        let resolved: String = conn
            .query_row(
                "SELECT resolved_model_name FROM scoped_images WHERE id = 'img1'",
                [],
                |row| row.get(0),
            )
            .expect("query resolved name");
        assert_eq!(resolved, "Parsed Model");
    }
}
