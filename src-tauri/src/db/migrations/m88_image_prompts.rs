use tauri_plugin_sql::{Migration, MigrationKind};

/// Keep a narrow copy of the positive prompts for text search (#437).
///
/// `images.positive_prompt` sits after the large metadata text, so a search over it
/// walked the overflow pages of every image. A search reads this table instead and
/// keeps its `LIKE` rules. The triggers are the only writers, so every path that
/// changes an image, a prompt or an image ID keeps the copy right. The exception is a
/// `REPLACE` that takes the path of an image with another ID, which the app never
/// writes: that image's prompt stays, and no search shows it, as all of them read `images`.
///
/// - NULL prompts have no row: `LIKE` and `NOT LIKE` both leave them out of a search.
///   Empty prompts have one, because `NOT LIKE` finds them.
/// - The key is the image ID, not the rowid, which `images` does not declare.
/// - A trigger deletes before it inserts. The outer statement's conflict rule replaces
///   the one written in a trigger, and `REPLACE` runs no delete trigger.
/// - `ORDER BY +id` sorts instead of walking the ID index, which would read the wide
///   rows in random order.
/// - The new table is analyzed here, for the reason given in m86.
pub fn migration88() -> Migration {
    Migration {
        version: 88,
        description: "add_image_prompts",
        sql: r#"
            CREATE TABLE image_prompts (
                image_id TEXT NOT NULL PRIMARY KEY,
                prompt_text TEXT NOT NULL
            ) WITHOUT ROWID;

            INSERT INTO image_prompts (image_id, prompt_text)
                SELECT id, positive_prompt FROM images
                WHERE positive_prompt IS NOT NULL
                ORDER BY +id;

            CREATE TRIGGER trg_image_prompts_ai AFTER INSERT ON images BEGIN
                DELETE FROM image_prompts WHERE image_id = new.id;
                INSERT INTO image_prompts (image_id, prompt_text)
                    SELECT new.id, new.positive_prompt
                    WHERE new.positive_prompt IS NOT NULL;
            END;

            CREATE TRIGGER trg_image_prompts_ad AFTER DELETE ON images BEGIN
                DELETE FROM image_prompts WHERE image_id = old.id;
            END;

            CREATE TRIGGER trg_image_prompts_au AFTER UPDATE OF id, positive_prompt ON images
            WHEN old.id IS NOT new.id OR old.positive_prompt IS NOT new.positive_prompt BEGIN
                DELETE FROM image_prompts WHERE image_id IN (old.id, new.id);
                INSERT INTO image_prompts (image_id, prompt_text)
                    SELECT new.id, new.positive_prompt
                    WHERE new.positive_prompt IS NOT NULL;
            END;

            ANALYZE image_prompts;
        "#,
        kind: MigrationKind::Up,
    }
}

#[cfg(test)]
mod tests {
    use super::migration88;
    use crate::db::migrations::get_migrations;
    use rusqlite::Connection;

    const SQL_HELPERS: &str = include_str!("../../../../src/utils/sqlHelpers.ts");

    fn library_before_upgrade() -> Connection {
        let conn = Connection::open_in_memory().expect("in-memory db");
        for migration in get_migrations().into_iter().filter(|m| m.version < 88) {
            conn.execute_batch(migration.sql)
                .unwrap_or_else(|error| panic!("apply migration {}: {error}", migration.version));
        }
        conn
    }

    fn upgraded_library() -> Connection {
        let conn = library_before_upgrade();
        conn.execute_batch(migration88().sql)
            .expect("apply migration 88");
        conn
    }

    fn pairs(conn: &Connection, sql: &str) -> Vec<(String, String)> {
        conn.prepare(sql)
            .expect("prepare")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    /// The copy holds exactly the prompts the images hold.
    fn assert_in_step(conn: &Connection, after: &str) {
        assert_eq!(
            pairs(
                conn,
                "SELECT image_id, prompt_text FROM image_prompts ORDER BY image_id"
            ),
            pairs(
                conn,
                "SELECT id, positive_prompt FROM images
                 WHERE positive_prompt IS NOT NULL ORDER BY id"
            ),
            "after {after}"
        );
    }

    #[test]
    fn upgrade_copies_every_prompt_and_changes_no_image() {
        let conn = library_before_upgrade();
        conn.execute_batch(
            "INSERT INTO images (id, path, timestamp, positive_prompt) VALUES
                 ('b', 'b.png', 1, 'a red fox'), ('a', 'a.png', 2, 'Ein großer Hügel, 猫'),
                 ('empty', 'empty.png', 3, ''), ('none', 'none.png', 4, NULL);",
        )
        .expect("images");
        let images = "SELECT id, IFNULL(positive_prompt, 'no prompt') FROM images ORDER BY id";
        let before = pairs(&conn, images);

        conn.execute_batch(migration88().sql)
            .expect("apply migration 88");

        assert_in_step(&conn, "the upgrade");
        assert_eq!(
            pairs(
                &conn,
                "SELECT image_id, prompt_text FROM image_prompts ORDER BY image_id"
            )
            .iter()
            .map(|(id, _)| id.as_str())
            .collect::<Vec<_>>(),
            ["a", "b", "empty"]
        );
        assert_eq!(pairs(&conn, images), before);
    }

    #[test]
    fn every_kind_of_image_write_keeps_the_copy_in_step() {
        let conn = upgraded_library();
        for write in [
            "INSERT INTO images (id, path, timestamp, positive_prompt) VALUES
                 ('a', 'a.png', 1, 'fox'), ('b', 'b.png', 2, 'owl'), ('c', 'c.png', 3, NULL),
                 ('d', 'd.png', 4, '')",
            "UPDATE images SET positive_prompt = 'red fox' WHERE id = 'a'",
            "UPDATE images SET positive_prompt = NULL WHERE id = 'b'",
            "UPDATE images SET positive_prompt = 'heron' WHERE id = 'c'",
            // The way a scan saves an image that is already in the library.
            "INSERT INTO images (id, path, timestamp, positive_prompt) VALUES ('a', 'a.png', 9, 'blue fox')
                 ON CONFLICT(id) DO UPDATE SET positive_prompt = excluded.positive_prompt",
            "INSERT OR IGNORE INTO images (id, path, timestamp, positive_prompt) VALUES ('a', 'a.png', 9, 'no')",
            // REPLACE removes the old row without a delete trigger.
            "INSERT OR REPLACE INTO images (id, path, timestamp, positive_prompt) VALUES ('c', 'c.png', 9, 'crane')",
            "INSERT OR REPLACE INTO images (id, path, timestamp, positive_prompt) VALUES ('c', 'c.png', 9, NULL)",
            // A moved file gets a new ID, with and without a new prompt.
            "UPDATE images SET id = 'moved/' || id, path = 'moved/' || path",
            "UPDATE OR IGNORE images SET id = 'last', positive_prompt = 'last fox' WHERE id = 'moved/a'",
            "UPDATE images SET notes = 'a note' WHERE id = 'last'",
            "DELETE FROM images WHERE id = 'last'",
            "DELETE FROM images",
        ] {
            conn.execute(write, [])
                .unwrap_or_else(|error| panic!("{write}: {error}"));
            assert_in_step(&conn, write);
        }
    }

    #[test]
    fn a_rolled_back_write_leaves_the_copy_as_it_was() {
        let conn = upgraded_library();
        conn.execute_batch(
            "INSERT INTO images (id, path, timestamp, positive_prompt) VALUES ('a', 'a.png', 1, 'fox');
             BEGIN;
             UPDATE images SET positive_prompt = 'owl' WHERE id = 'a';
             INSERT INTO images (id, path, timestamp, positive_prompt) VALUES ('b', 'b.png', 1, 'elk');
             ROLLBACK;",
        )
        .expect("rolled back writes");

        assert_in_step(&conn, "a rollback");
    }

    /// The statistics matter: without them, on the first day of a new library, SQLite
    /// prefers an index on `is_deleted` and visits every image.
    #[test]
    fn a_search_count_reads_the_prompts_once_and_only_the_matching_images() {
        let conn = library_before_upgrade();
        conn.execute_batch(
            "WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 500)
             INSERT INTO images (id, path, timestamp, positive_prompt)
                 SELECT 'image-' || n, n || '.png', n, 'a fox' FROM numbers;
             ANALYZE;",
        )
        .expect("a library with statistics");
        conn.execute_batch(migration88().sql)
            .expect("apply migration 88");
        let search_start = SQL_HELPERS
            .split("export const PROMPT_SEARCH_START = '")
            .nth(1)
            .and_then(|rest| rest.split('\'').next())
            .expect("PROMPT_SEARCH_START in sqlHelpers.ts");
        let plan: Vec<String> = conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN SELECT count(*) FROM scoped_images AS images
                 WHERE invoke_scope_hidden = 0 AND is_deleted = 0
                   AND {search_start}prompt_text LIKE '%fox%')"
            ))
            .expect("prepare")
            .query_map([], |row| row.get(3))
            .expect("plan")
            .collect::<Result<_, _>>()
            .expect("plan rows");

        assert!(
            plan.iter().any(|step| step == "SCAN image_prompts"),
            "{plan:?}"
        );
        assert!(
            plan.iter()
                .any(|step| step.starts_with("SEARCH i USING") && step.contains("(id=?)")),
            "only the matching images may be read: {plan:?}"
        );
    }
}
