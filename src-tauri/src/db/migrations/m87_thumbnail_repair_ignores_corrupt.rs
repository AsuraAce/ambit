use tauri_plugin_sql::{Migration, MigrationKind};

/// Offer images marked corrupt to thumbnail repair again (#620).
///
/// Up to v0.4 one failed thumbnail attempt set `is_corrupt` for good, and the
/// candidate views skipped those images although most of the files are readable.
/// Repair now records each failure with its reason and a retry time, so it needs
/// no permanent mark. Both views keep the rest of their m84 and m79 definitions.
///
/// The rows keep their mark: the indexes that would find them quickly leave out
/// missing, deleted and hidden images, and nothing else reads the mark of an image.
pub fn migration87() -> Migration {
    Migration {
        version: 87,
        description: "thumbnail_repair_ignores_corrupt_mark",
        sql: r#"
            DROP VIEW IF EXISTS thumbnail_repair_required;
            CREATE VIEW thumbnail_repair_required AS
                SELECT images.*, 'missing' AS thumbnail_repair_reason
                FROM images INDEXED BY idx_images_thumbnail_missing_queue_v3
                WHERE images.invoke_scope_hidden = 0
                  AND EXISTS (SELECT 1 FROM scoped_images scoped WHERE scoped.id = images.id)
                  AND images.is_deleted = 0
                  AND images.media_type = 'image'
                  AND images.is_missing = 0
                  AND IFNULL(images.is_intermediate_gen, 0) = 0
                  AND images.path NOT LIKE 'blob:%'
                  AND images.path NOT LIKE 'data:%'
                  AND (images.thumbnail_path IS NULL OR images.thumbnail_path = '' OR images.path = images.thumbnail_path)
                UNION ALL
                SELECT images.*, 'outdated' AS thumbnail_repair_reason
                FROM images INDEXED BY idx_images_thumbnail_outdated_queue_v3
                WHERE images.invoke_scope_hidden = 0
                  AND EXISTS (SELECT 1 FROM scoped_images scoped WHERE scoped.id = images.id)
                  AND images.is_deleted = 0
                  AND images.media_type = 'image'
                  AND images.is_missing = 0
                  AND IFNULL(images.is_intermediate_gen, 0) = 0
                  AND images.path NOT LIKE 'blob:%'
                  AND images.path NOT LIKE 'data:%'
                  AND images.thumbnail_source = 'ambit'
                  AND COALESCE(images.thumbnail_version, 0) < 2
                  AND images.thumbnail_path IS NOT NULL
                  AND images.thumbnail_path != ''
                  AND images.path != images.thumbnail_path;

            DROP VIEW IF EXISTS thumbnail_repair_upgradeable;
            CREATE VIEW thumbnail_repair_upgradeable AS
                SELECT images.*, 'upgradeable' AS thumbnail_repair_reason
                FROM images INDEXED BY idx_images_thumbnail_upgradeable_queue_v3
                WHERE images.invoke_scope_hidden = 0
                  AND EXISTS (SELECT 1 FROM scoped_images scoped WHERE scoped.id = images.id)
                  AND images.is_deleted = 0
                  AND images.media_type = 'image'
                  AND images.is_missing = 0
                  AND IFNULL(images.is_intermediate_gen, 0) = 0
                  AND images.path NOT LIKE 'blob:%'
                  AND images.path NOT LIKE 'data:%'
                  AND images.thumbnail_path IS NOT NULL
                  AND images.thumbnail_path != ''
                  AND images.path != images.thumbnail_path
                  AND (images.thumbnail_source IS NULL OR images.thumbnail_source != 'ambit');
        "#,
        kind: MigrationKind::Up,
    }
}

#[cfg(test)]
mod tests {
    use super::migration87;
    use crate::db::migrations::get_migrations;
    use rusqlite::Connection;

    fn view_sql(conn: &Connection, name: &str) -> String {
        conn.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'view' AND name = ?1",
            [name],
            |row| row.get(0),
        )
        .expect("view definition")
    }

    fn candidates(conn: &Connection) -> Vec<(String, String)> {
        conn.prepare(
            "SELECT id, thumbnail_repair_reason FROM thumbnail_repair_required
             UNION ALL
             SELECT id, thumbnail_repair_reason FROM thumbnail_repair_upgradeable
             ORDER BY id",
        )
        .expect("candidate query")
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("candidate rows")
        .collect::<Result<_, _>>()
        .expect("collect candidates")
    }

    #[test]
    fn upgrade_offers_marked_images_again_without_changing_a_row() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        for migration in get_migrations()
            .into_iter()
            .filter(|migration| migration.version < 87)
        {
            conn.execute_batch(migration.sql)
                .unwrap_or_else(|error| panic!("apply migration {}: {error}", migration.version));
        }
        conn.execute_batch(
            "INSERT INTO images (
                 id, path, timestamp, media_type, thumbnail_path, thumbnail_source,
                 thumbnail_version, is_corrupt, is_deleted, is_missing
             ) VALUES
                 ('deleted', 'deleted.png', 1, 'image', '', NULL, 0, 1, 1, 0),
                 ('gone', 'gone.png', 1, 'image', '', NULL, 0, 1, 0, 1),
                 ('missing', 'missing.png', 1, 'image', '', NULL, 0, 1, 0, 0),
                 ('outdated', 'outdated.png', 1, 'image', 'outdated.webp', 'ambit', 1, 1, 0, 0),
                 ('ready', 'ready.png', 1, 'image', 'ready.webp', 'ambit', 2, 1, 0, 0),
                 ('unmarked', 'unmarked.png', 1, 'image', '', NULL, 0, 0, 0, 0),
                 ('upgradeable', 'upgradeable.png', 1, 'image', 'external.png', 'external', 0, 1, 0, 0),
                 ('video', 'video.mp4', 1, 'video', '', NULL, 0, 1, 0, 0);",
        )
        .expect("marked rows");
        let pair = |id: &str, reason: &str| (id.to_string(), reason.to_string());
        assert_eq!(candidates(&conn), vec![pair("unmarked", "missing")]);
        let old_views = ["thumbnail_repair_required", "thumbnail_repair_upgradeable"]
            .map(|name| (name, view_sql(&conn, name)));
        let changes = conn.total_changes();

        conn.execute_batch(migration87().sql)
            .expect("apply migration 87");

        assert_eq!(conn.total_changes(), changes, "no row may be written");
        assert_eq!(
            candidates(&conn),
            vec![
                pair("missing", "missing"),
                pair("outdated", "outdated"),
                pair("unmarked", "missing"),
                pair("upgradeable", "upgradeable"),
            ]
        );
        // Only the condition on the mark is gone; the rest of the released policy is as it was.
        let words = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
        for (name, old) in old_views {
            assert_eq!(
                words(&view_sql(&conn, name)),
                words(&old).replace(
                    " AND (images.is_corrupt = 0 OR images.is_corrupt IS NULL)",
                    ""
                )
            );
        }
    }
}
