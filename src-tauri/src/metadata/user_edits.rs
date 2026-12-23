//! Keeps the fields a user edited when newly parsed metadata replaces an image's stored metadata.
//!
//! Saving an edit (`updateImageMetadataFields` or `toggleImageIntermediate` in `imageRepo.ts`) stores the
//! new value and marks it as `fieldSources.<field> = "user_override"`. "Revert to original" removes both.

use serde_json::{Map, Value};

const EDITED: &str = "user_override";
const EDITABLE_FIELDS: [&str; 8] = [
    "tool",
    "positivePrompt",
    "negativePrompt",
    "model",
    "overrideModel",
    "generationType",
    "generationMode",
    "isIntermediate",
];

/// The edits stored in one image's metadata.
#[derive(Debug)]
pub(crate) struct UserEdits(Map<String, Value>);

impl UserEdits {
    /// Reads the edits out of stored metadata, or `None` when the user edited nothing.
    pub(crate) fn stored_in(metadata_json: &str) -> Option<Self> {
        // Most rows have no edit, and their JSON can hold a whole workflow, so look before parsing.
        if !metadata_json.contains(EDITED) {
            return None;
        }
        let stored: Value = serde_json::from_str(metadata_json).ok()?;
        let sources = stored.get("fieldSources")?;
        let edits: Map<String, Value> = EDITABLE_FIELDS
            .iter()
            .filter(|field| sources.get(**field).and_then(Value::as_str) == Some(EDITED))
            .filter_map(|field| Some((field.to_string(), stored.get(*field)?.clone())))
            .collect();
        (!edits.is_empty()).then_some(Self(edits))
    }

    /// Returns `parsed_json` with the edited fields, and their marks, put back in.
    pub(crate) fn apply_to(&self, parsed_json: &str) -> Result<String, serde_json::Error> {
        let mut metadata: Map<String, Value> = serde_json::from_str(parsed_json)?;
        let mut sources = match metadata.remove("fieldSources") {
            Some(Value::Object(sources)) => sources,
            _ => Map::new(),
        };
        for (field, value) in &self.0 {
            sources.insert(field.clone(), EDITED.into());
            // An edited model name lives in `overrideModel`; `model` keeps what the file says.
            if field != "model" || !self.0.contains_key("overrideModel") {
                metadata.insert(field.clone(), value.clone());
            }
        }
        metadata.insert("fieldSources".to_string(), Value::Object(sources));
        serde_json::to_string(&metadata)
    }

    pub(crate) fn text(&self, field: &str) -> Option<&str> {
        self.0.get(field).and_then(Value::as_str)
    }

    /// The model name to show and filter by.
    pub(crate) fn model(&self) -> Option<&str> {
        self.text("overrideModel").or_else(|| self.text("model"))
    }
}

/// SQL for the model name the user chose, or NULL when they did not edit it. Looks for the mark
/// before parsing, like `UserEdits::stored_in`.
pub(crate) fn edited_model_sql(metadata_json: &str) -> String {
    format!(
        "CASE WHEN instr({metadata_json}, '{EDITED}') > 0 THEN
            CASE '{EDITED}'
                WHEN json_extract({metadata_json}, '$.fieldSources.overrideModel')
                    THEN json_extract({metadata_json}, '$.overrideModel')
                WHEN json_extract({metadata_json}, '$.fieldSources.model')
                    THEN json_extract({metadata_json}, '$.model')
            END
        END"
    )
}

#[cfg(test)]
pub(crate) mod test_support {
    use rusqlite::{params, Connection};

    /// Stores the edits the way the app's save does: value, mark and column.
    pub(crate) fn edit_image(conn: &Connection, id: &str, edits: &[(&str, &str)]) {
        for (field, value) in edits {
            let column = match *field {
                "positivePrompt" => "positive_prompt",
                "negativePrompt" => "negative_prompt",
                "tool" => "tool",
                "overrideModel" => "resolved_model_name",
                other => panic!("{other} is not a field the user edits on an image"),
            };
            let changed = conn
                .execute(
                    &format!(
                        "UPDATE images SET {column} = NULLIF(?3, ''), metadata_json = json_set(
                            COALESCE(metadata_json, '{{}}'), '$.' || ?2, ?3,
                            '$.fieldSources.' || ?2, 'user_override',
                            CASE ?2 WHEN 'overrideModel' THEN '$.fieldSources.model'
                                ELSE '$.fieldSources.' || ?2 END, 'user_override')
                         WHERE id = ?1"
                    ),
                    params![id, field, value],
                )
                .expect("store edit");
            assert_eq!(changed, 1, "no image {id}");
        }
    }

    /// Marks or unmarks an image as intermediate the way the app does. Its SQL plugin binds numbers as reals.
    pub(crate) fn choose_intermediate(conn: &Connection, id: &str, intermediate: bool) {
        let changed = conn
            .execute(
                "UPDATE images SET metadata_json = json_set(COALESCE(metadata_json, '{}'),
                     '$.isIntermediate', ?2, '$.fieldSources.isIntermediate', 'user_override')
                 WHERE id = ?1",
                params![id, f64::from(u8::from(intermediate))],
            )
            .expect("store choice");
        assert_eq!(changed, 1, "no image {id}");
    }

    /// Reads one column, or one path inside a JSON column, as text.
    pub(crate) fn read_text(conn: &Connection, id: &str, expression: &str) -> Option<String> {
        conn.query_row(
            &format!("SELECT CAST({expression} AS TEXT) FROM images WHERE id = ?1"),
            [id],
            |row| row.get(0),
        )
        .expect("read image")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn merged(stored: Value, parsed: Value) -> Value {
        let edits = UserEdits::stored_in(&stored.to_string()).expect("edits");
        serde_json::from_str(&edits.apply_to(&parsed.to_string()).expect("merge")).expect("json")
    }

    #[test]
    fn metadata_without_a_mark_has_no_edits() {
        for stored in [
            "",
            "{}",
            "not json user_override",
            r#"{"positivePrompt":"the text user_override"}"#,
            r#"{"positivePrompt":"a","fieldSources":{"positivePrompt":"embedded","seed":"user_override"}}"#,
        ] {
            assert!(UserEdits::stored_in(stored).is_none(), "{stored}");
        }
    }

    #[test]
    fn only_marked_fields_replace_what_was_parsed() {
        assert_eq!(
            merged(
                json!({ "positivePrompt": "", "negativePrompt": "old", "steps": 1,
                    "fieldSources": { "positivePrompt": "user_override" } }),
                json!({ "positivePrompt": "new", "negativePrompt": "new", "steps": 2 }),
            ),
            json!({ "positivePrompt": "", "negativePrompt": "new", "steps": 2,
                "fieldSources": { "positivePrompt": "user_override" } })
        );
    }

    // `model` is what the file says, so a better parse of it must still arrive under the edit.
    #[test]
    fn an_edited_model_name_leaves_the_parsed_name_alone() {
        let stored = json!({ "model": "old", "overrideModel": "mine",
            "fieldSources": { "model": "user_override", "overrideModel": "user_override" } });
        assert_eq!(
            UserEdits::stored_in(&stored.to_string()).unwrap().model(),
            Some("mine")
        );
        assert_eq!(
            merged(stored.clone(), json!({ "model": "new" })),
            json!({ "model": "new", "overrideModel": "mine", "fieldSources": stored["fieldSources"] })
        );
    }
}
