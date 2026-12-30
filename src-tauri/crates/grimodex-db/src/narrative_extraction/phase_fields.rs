//! Read the definition and semantic target of a phase detail field.

use rusqlite::{OptionalExtension, params};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PhaseFieldStoredValue {
    Document(String),
    LegacyText(String),
    Dropdown { label: String, option_ref: String },
    Unresolved(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhaseFieldOption {
    pub label: String,
    pub option_ref: String,
}

/// Decode a stored text or dropdown value without changing its persisted form.
pub fn decode_phase_field_value(
    definition: &PhaseFieldDefinition,
    stored_value: &str,
    options: &[PhaseFieldOption],
) -> PhaseFieldStoredValue {
    match definition.field_type.as_str() {
        "text" => decode_text_value(stored_value),
        "dropdown" => options
            .iter()
            .find(|option| option.label == stored_value)
            .map(|option| PhaseFieldStoredValue::Dropdown {
                label: stored_value.to_owned(),
                option_ref: option.option_ref.clone(),
            })
            .unwrap_or_else(|| PhaseFieldStoredValue::Unresolved(stored_value.to_owned())),
        _ => PhaseFieldStoredValue::Unresolved(stored_value.to_owned()),
    }
}

fn decode_text_value(stored_value: &str) -> PhaseFieldStoredValue {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(stored_value) else {
        return PhaseFieldStoredValue::LegacyText(stored_value.to_owned());
    };
    if let Some(object) = parsed.as_object() {
        if object.is_empty() {
            return PhaseFieldStoredValue::Document(String::new());
        }
        if object.get("type").and_then(serde_json::Value::as_str) == Some("doc") {
            let Some(content_value) = object.get("content") else {
                return PhaseFieldStoredValue::Document(String::new());
            };
            let Some(content) = content_value.as_array() else {
                return PhaseFieldStoredValue::Unresolved(stored_value.to_owned());
            };
            return decode_document_content(content)
                .map(PhaseFieldStoredValue::Document)
                .unwrap_or_else(|| PhaseFieldStoredValue::Unresolved(stored_value.to_owned()));
        }
        return PhaseFieldStoredValue::Unresolved(stored_value.to_owned());
    }
    PhaseFieldStoredValue::LegacyText(stored_value.to_owned())
}

fn decode_document_content(content: &[serde_json::Value]) -> Option<String> {
    let mut output = String::new();
    let mut previous_block = false;
    for node in content {
        let (text, is_block) = decode_document_node(node)?;
        if !output.is_empty() && (previous_block || is_block) {
            output.push('\n');
        }
        output.push_str(&text);
        previous_block = is_block;
    }
    Some(output)
}

fn decode_document_node(node: &serde_json::Value) -> Option<(String, bool)> {
    let object = node.as_object()?;
    let node_type = object.get("type")?.as_str()?;
    if node_type == "text" {
        return Some((object.get("text")?.as_str()?.to_owned(), false));
    }
    if node_type == "hardBreak" {
        return Some(("\n".to_owned(), false));
    }
    let is_block = matches!(
        node_type,
        "doc"
            | "paragraph"
            | "heading"
            | "blockquote"
            | "bulletList"
            | "orderedList"
            | "listItem"
            | "taskList"
            | "taskItem"
            | "codeBlock"
            | "table"
            | "tableRow"
            | "tableCell"
            | "tableHeader"
            | "sceneBeat"
            | "generatedProseBlock"
    );
    let Some(content) = object.get("content") else {
        return Some((String::new(), is_block));
    };
    let children = content.as_array()?;
    let mut text = String::new();
    let mut previous_block = false;
    for child in children {
        let (child_text, child_block) = decode_document_node(child)?;
        if !text.is_empty() && (previous_block || child_block) {
            text.push('\n');
        }
        text.push_str(&child_text);
        previous_block = child_block;
    }
    Some((text, is_block))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhaseFieldDefinition {
    pub name: String,
    pub field_type: String,
    pub definition_version: i64,
    pub facet_key: String,
    pub projection_kind: String,
    pub temporal_policy: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PhaseFieldReadError {
    #[error("phase not found")]
    NotFound,
    #[error("detail definition belongs to another project")]
    OtherProject,
    #[error("detail definition is not for the phase target type")]
    WrongKind,
    #[error("detail definition is not manually scoped")]
    NotManual,
    #[error("detail definition was deleted")]
    Deleted,
    #[error("detail definition version changed")]
    VersionChanged,
    #[error("database read failed: {0}")]
    Database(String),
}

/// Read one manually-scoped phase detail field and its target facet in a single
/// read transaction. `definition_version` is the version observed by the caller.
pub fn read_phase_field_definition(
    db: &crate::Database,
    project_id: &str,
    phase_id: &str,
    definition_id: &str,
    definition_version: i64,
) -> Result<PhaseFieldDefinition, PhaseFieldReadError> {
    db.with_read_transaction(|conn| {
        read_phase_field_definition_in_tx(
            conn,
            project_id,
            phase_id,
            definition_id,
            definition_version,
        )
        .map_err(anyhow::Error::from)
    })
    .map_err(|error| {
        error
            .downcast::<PhaseFieldReadError>()
            .unwrap_or_else(|error| PhaseFieldReadError::Database(error.to_string()))
    })
}

fn read_phase_field_definition_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    phase_id: &str,
    definition_id: &str,
    expected_version: i64,
) -> Result<PhaseFieldDefinition, PhaseFieldReadError> {
    let entry_type: Option<String> = conn
        .query_row(
            "SELECT e.type FROM codex_entry_phases p
             JOIN codex_entries e ON e.id = p.entry_id
             WHERE p.id = ?1 AND e.project_id = ?2",
            params![phase_id, project_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| PhaseFieldReadError::Database(error.to_string()))?;
    let entry_type = entry_type.ok_or(PhaseFieldReadError::NotFound)?;

    let definition: Option<(String, String, String, String, i64)> = conn
        .query_row(
            "SELECT project_id, type_slug, name, field_type, version
             FROM codex_detail_definitions WHERE id = ?1",
            [definition_id],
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
        .optional()
        .map_err(|error| PhaseFieldReadError::Database(error.to_string()))?;
    let (definition_project, definition_type, name, field_type, version) =
        definition.ok_or(PhaseFieldReadError::Deleted)?;
    if definition_project != project_id {
        return Err(PhaseFieldReadError::OtherProject);
    }
    if definition_type != entry_type {
        return Err(PhaseFieldReadError::WrongKind);
    }
    if version != expected_version {
        return Err(PhaseFieldReadError::VersionChanged);
    }

    let binding: Option<(String, String, String)> = conn
        .query_row(
            "SELECT facet_key, projection_kind, temporal_policy
             FROM codex_detail_semantic_bindings
             WHERE project_id = ?1 AND definition_id = ?2",
            params![project_id, definition_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| PhaseFieldReadError::Database(error.to_string()))?;
    let (facet_key, projection_kind, temporal_policy) =
        binding.ok_or(PhaseFieldReadError::NotManual)?;
    if temporal_policy != "manual-only" {
        return Err(PhaseFieldReadError::NotManual);
    }
    Ok(PhaseFieldDefinition {
        name,
        field_type,
        definition_version: version,
        facet_key,
        projection_kind,
        temporal_policy,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::current_schema_memory;

    fn fixture() -> anyhow::Result<crate::Database> {
        let db = current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p1', 'P1'), ('p2', 'P2');
                 INSERT INTO codex_entries (id, project_id) VALUES ('e1', 'p1'), ('e2', 'p2');
                 INSERT INTO codex_entry_phases (id, entry_id, label)
                 VALUES ('phase1', 'e1', 'Now');
                 INSERT INTO codex_detail_definitions
                    (id, project_id, type_slug, name, field_type, version)
                 VALUES ('d1', 'p1', 'character', 'Age', 'text', 4),
                        ('d2', 'p2', 'character', 'Other', 'text', 4),
                        ('d3', 'p1', 'lore', 'Wrong kind', 'text', 4),
                        ('d4', 'p1', 'character', 'Not manual', 'text', 4);
                 INSERT INTO codex_detail_semantic_bindings
                    (id, project_id, definition_id, facet_key, projection_kind,
                     temporal_policy, source, confirmed)
                 VALUES ('b1', 'p1', 'd1', 'character.age', 'scalar-text', 'manual-only', 'user', 1),
                        ('b4', 'p1', 'd4', 'character.name', 'scalar-text', 'base-only', 'user', 1);",
            )?;
            Ok(())
        })?;
        Ok(db)
    }

    fn read(
        db: &crate::Database,
        definition_id: &str,
        version: i64,
    ) -> Result<PhaseFieldDefinition, PhaseFieldReadError> {
        read_phase_field_definition(db, "p1", "phase1", definition_id, version)
    }

    #[test]
    fn decodes_the_shared_storage_examples() -> anyhow::Result<()> {
        let definition = PhaseFieldDefinition {
            name: "役割".into(),
            field_type: "dropdown".into(),
            definition_version: 4,
            facet_key: "character.role".into(),
            projection_kind: "scalar-text".into(),
            temporal_policy: "manual-only".into(),
        };
        let options = [
            PhaseFieldOption {
                label: "主人公".into(),
                option_ref: "O001".into(),
            },
            PhaseFieldOption {
                label: "主要人物".into(),
                option_ref: "O002".into(),
            },
        ];
        let cases = [
            (
                "legacy",
                "共和国監察局に所属",
                PhaseFieldStoredValue::LegacyText("共和国監察局に所属".into()),
            ),
            (
                "document",
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"共和国監察局に所属"}]}]}"#,
                PhaseFieldStoredValue::Document("共和国監察局に所属".into()),
            ),
            (
                "known-label",
                "主人公",
                PhaseFieldStoredValue::Dropdown {
                    label: "主人公".into(),
                    option_ref: "O001".into(),
                },
            ),
            (
                "unknown-label (差: TS例外 / Rust未解決)",
                "敵対者",
                PhaseFieldStoredValue::Unresolved("敵対者".into()),
            ),
            (
                "unresolvable",
                r#"{"type":"doc","content":"invalid"}"#,
                PhaseFieldStoredValue::Unresolved(r#"{"type":"doc","content":"invalid"}"#.into()),
            ),
        ];
        for (name, stored, expected) in cases {
            let mut field = definition.clone();
            if name == "legacy" || name == "document" || name == "unresolvable" {
                field.field_type = "text".into();
            }
            assert_eq!(decode_phase_field_value(&field, stored, &options), expected);
        }
        Ok(())
    }

    #[test]
    fn reads_definition_and_target_attribute_and_temporal_policy() -> anyhow::Result<()> {
        let db = fixture()?;
        let result = read(&db, "d1", 4).unwrap();
        assert_eq!(result.name, "Age");
        assert_eq!(result.field_type, "text");
        assert_eq!(result.definition_version, 4);
        assert_eq!(result.facet_key, "character.age");
        assert_eq!(result.temporal_policy, "manual-only");
        Ok(())
    }

    #[test]
    fn missing_phase_is_not_found() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(
            read_phase_field_definition(&db, "p1", "missing", "d1", 4),
            Err(PhaseFieldReadError::NotFound)
        );
        Ok(())
    }

    #[test]
    fn definition_in_another_project_is_distinct() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(read(&db, "d2", 4), Err(PhaseFieldReadError::OtherProject));
        Ok(())
    }

    #[test]
    fn wrong_codex_type_is_distinct() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(read(&db, "d3", 4), Err(PhaseFieldReadError::WrongKind));
        Ok(())
    }

    #[test]
    fn non_manual_binding_is_distinct() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(read(&db, "d4", 4), Err(PhaseFieldReadError::NotManual));
        Ok(())
    }

    #[test]
    fn deleted_definition_is_distinct() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(read(&db, "deleted", 4), Err(PhaseFieldReadError::Deleted));
        Ok(())
    }

    #[test]
    fn changed_definition_version_is_distinct() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(read(&db, "d1", 3), Err(PhaseFieldReadError::VersionChanged));
        Ok(())
    }
}
