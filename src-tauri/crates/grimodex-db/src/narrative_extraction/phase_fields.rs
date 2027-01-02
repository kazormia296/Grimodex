//! Read the definition and semantic target of a phase detail field.

use rusqlite::{params, OptionalExtension};

use super::nir1_entity_relation::{a3_phase_context_mode_at_scene, is_a3_visible_context_mode};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PhaseFieldStoredValue {
    Document(String),
    LegacyText(String),
    Dropdown { label: String, option_ref: String },
    Ambiguous { label: String, option_refs: Vec<String> },
    Unresolved(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhaseFieldOption {
    pub label: String,
    pub option_ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PhaseFieldOptionResolution {
    Resolved { option_ref: String },
    Unresolved { label: String, reason: PhaseFieldOptionUnresolvedReason },
    Ambiguous { label: String, option_refs: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PhaseFieldOptionUnresolvedReason {
    DefinitionUnavailable,
    OptionRemoved,
    EmptySelection,
}

/// Resolve a stored dropdown label against the current definition options.
pub fn resolve_phase_field_option(
    label: &str,
    options: &[PhaseFieldOption],
) -> PhaseFieldOptionResolution {
    if label.is_empty() {
        return PhaseFieldOptionResolution::Unresolved {
            label: label.to_owned(),
            reason: PhaseFieldOptionUnresolvedReason::EmptySelection,
        };
    }
    let matching_refs: Vec<_> = options
        .iter()
        .filter(|option| option.label == label)
        .map(|option| option.option_ref.clone())
        .collect();
    match matching_refs.as_slice() {
        [option_ref] => PhaseFieldOptionResolution::Resolved {
            option_ref: option_ref.clone(),
        },
        [] => PhaseFieldOptionResolution::Unresolved {
            label: label.to_owned(),
            reason: PhaseFieldOptionUnresolvedReason::OptionRemoved,
        },
        _ => PhaseFieldOptionResolution::Ambiguous {
            label: label.to_owned(),
            option_refs: matching_refs,
        },
    }
}

/// Decode a stored text or dropdown value without changing its persisted form.
pub fn decode_phase_field_value(
    definition: &PhaseFieldDefinition,
    stored_value: &str,
    options: &[PhaseFieldOption],
) -> PhaseFieldStoredValue {
    match definition.field_type.as_str() {
        "text" => decode_text_value(stored_value),
        "dropdown" => match resolve_phase_field_option(stored_value, options) {
            PhaseFieldOptionResolution::Resolved { option_ref } => {
                PhaseFieldStoredValue::Dropdown {
                    label: stored_value.to_owned(),
                    option_ref,
                }
            }
            PhaseFieldOptionResolution::Ambiguous { label, option_refs } => {
                PhaseFieldStoredValue::Ambiguous { label, option_refs }
            }
            PhaseFieldOptionResolution::Unresolved { label, .. } => {
                PhaseFieldStoredValue::Unresolved(label)
            }
        },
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
    pub field_config: Option<String>,
    pub definition_version: i64,
    pub facet_key: String,
    pub projection_kind: String,
    pub temporal_policy: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PhaseFieldReadError {
    #[error("phase not found")]
    NotFound,
    #[error("phase field is not visible")]
    NotVisible,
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

/// This reader has no separate query scene: resolve at the phase's own anchor.
fn visible_phase_entry_type(
    conn: &rusqlite::Connection,
    project_id: &str,
    phase_id: &str,
) -> anyhow::Result<String> {
    let (entry_id, entry_type, same_project, anchor, mode) = conn
        .query_row(
            "SELECT e.id, e.type, e.project_id = ?2 AND (n.id IS NULL OR n.project_id = ?2),
                    n.id, pr.phase_resolution_mode
             FROM codex_entry_phases p
             JOIN codex_entries e ON e.id = p.entry_id
             JOIN projects pr ON pr.id = e.project_id
             LEFT JOIN tree_nodes n ON n.id = p.anchor_node_id
             WHERE p.id = ?1",
            params![phase_id, project_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?
        .ok_or(PhaseFieldReadError::NotFound)?;
    if !same_project {
        return Err(PhaseFieldReadError::OtherProject.into());
    }
    let anchor = anchor.ok_or(PhaseFieldReadError::NotVisible)?;
    let context =
        a3_phase_context_mode_at_scene(conn, project_id, &entry_id, phase_id, &anchor, &mode)?;
    if !context.as_deref().is_some_and(is_a3_visible_context_mode) {
        return Err(PhaseFieldReadError::NotVisible.into());
    }
    Ok(entry_type)
}

/// Resolve the supplied label against the current phase field definition.
pub fn resolve_phase_field_value(
    db: &crate::Database,
    project_id: &str,
    phase_id: &str,
    definition_id: &str,
    definition_version: i64,
    label: &str,
) -> Result<PhaseFieldOptionResolution, PhaseFieldReadError> {
    let result = db.with_read_transaction(|conn| {
        let entry_type = visible_phase_entry_type(conn, project_id, phase_id)?;
        read_phase_field_definition_in_tx(
            conn, project_id, &entry_type, definition_id, definition_version,
        )
        .map_err(anyhow::Error::from)
    });
    let definition = match result.map_err(|error| match error.downcast::<PhaseFieldReadError>() {
        Ok(error) => error,
        Err(error) => PhaseFieldReadError::Database(error.to_string()),
    }) {
        Ok(definition) => definition,
        Err(PhaseFieldReadError::Deleted) => {
            return Ok(PhaseFieldOptionResolution::Unresolved {
                label: label.to_owned(),
                reason: PhaseFieldOptionUnresolvedReason::DefinitionUnavailable,
            });
        }
        Err(error) => return Err(error),
    };
    if definition.field_type != "dropdown" {
        return Ok(PhaseFieldOptionResolution::Unresolved {
            label: label.to_owned(),
            reason: PhaseFieldOptionUnresolvedReason::DefinitionUnavailable,
        });
    }
    let Some(options) = definition
        .field_config
        .as_deref()
        .and_then(|config| serde_json::from_str::<serde_json::Value>(config).ok())
        .and_then(|config| config.get("options")?.as_array().cloned())
        .filter(|options| {
            !options.is_empty()
                && options.iter().all(|option| {
                    option
                        .as_str()
                        .is_some_and(|label| !label.is_empty() && label.trim() == label)
                })
        })
    else {
        return Ok(PhaseFieldOptionResolution::Unresolved {
            label: label.to_owned(),
            reason: PhaseFieldOptionUnresolvedReason::DefinitionUnavailable,
        });
    };
    let options: Vec<_> = options
        .iter()
        .enumerate()
        .filter_map(|(index, option)| {
            option.as_str().map(|label| PhaseFieldOption {
                label: label.to_owned(),
                option_ref: format!("O{:03}", index + 1),
            })
        })
        .collect();
    Ok(resolve_phase_field_option(label, &options))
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
        let entry_type: String = conn
            .query_row(
                "SELECT e.type FROM codex_entry_phases p
                 JOIN codex_entries e ON e.id = p.entry_id
                 WHERE p.id = ?1 AND e.project_id = ?2",
                params![phase_id, project_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(PhaseFieldReadError::NotFound)?;
        read_phase_field_definition_in_tx(
            conn, project_id, &entry_type, definition_id, definition_version,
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
    entry_type: &str,
    definition_id: &str,
    expected_version: i64,
) -> Result<PhaseFieldDefinition, PhaseFieldReadError> {
    let definition: Option<(String, String, String, String, Option<String>, i64)> = conn
        .query_row(
            "SELECT project_id, type_slug, name, field_type, field_config, version
             FROM codex_detail_definitions WHERE id = ?1",
            [definition_id],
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
        .optional()
        .map_err(|error| PhaseFieldReadError::Database(error.to_string()))?;
    let (definition_project, definition_type, name, field_type, field_config, version) =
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

    let mut statement = conn
        .prepare(
            "SELECT facet_key, projection_kind, temporal_policy
             FROM codex_detail_semantic_bindings
             WHERE project_id = ?1 AND definition_id = ?2",
        )
        .map_err(|error| PhaseFieldReadError::Database(error.to_string()))?;
    let bindings = statement
        .query_map(params![project_id, definition_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| PhaseFieldReadError::Database(error.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| PhaseFieldReadError::Database(error.to_string()))?;
    let [(facet_key, projection_kind, temporal_policy)] = bindings.as_slice() else {
        return Err(PhaseFieldReadError::NotManual);
    };
    if temporal_policy != "manual-only" {
        return Err(PhaseFieldReadError::NotManual);
    }
    Ok(PhaseFieldDefinition {
        name,
        field_type,
        field_config,
        definition_version: version,
        facet_key: facet_key.clone(),
        projection_kind: projection_kind.clone(),
        temporal_policy: temporal_policy.clone(),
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
                r#"INSERT INTO projects (id, title) VALUES ('p1', 'P1'), ('p2', 'P2');
                 INSERT INTO codex_entries (id, project_id) VALUES ('e1', 'p1'), ('e2', 'p2');
                 INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
                 VALUES ('s1', 'p1', 'scene', 'a1'), ('s2', 'p1', 'scene', 'a2'),
                        ('s3', 'p1', 'scene', 'a3'), ('other', 'p2', 'scene', 'a1');
                 INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label)
                 VALUES ('phase1', 'e1', 's2', 'Now');
                 INSERT INTO codex_detail_definitions
                    (id, project_id, type_slug, name, field_type, version)
                 VALUES ('d1', 'p1', 'character', 'Age', 'text', 4),
                        ('d2', 'p2', 'character', 'Other', 'text', 4),
                        ('d3', 'p1', 'lore', 'Wrong kind', 'text', 4),
                        ('d4', 'p1', 'character', 'Not manual', 'text', 4);
                 INSERT INTO codex_detail_definitions
                    (id, project_id, type_slug, name, field_type, field_config, version)
                 VALUES ('d5', 'p1', 'character', 'Role', 'dropdown',
                         '{"options":["主人公","主要人物"]}', 4);
                 INSERT INTO codex_detail_semantic_bindings
                    (id, project_id, definition_id, facet_key, projection_kind,
                     temporal_policy, source, confirmed)
                 VALUES ('b1', 'p1', 'd1', 'character.age', 'scalar-text', 'manual-only', 'user', 1),
                        ('b4', 'p1', 'd4', 'character.name', 'scalar-text', 'base-only', 'user', 1),
                        ('b5', 'p1', 'd5', 'character.role', 'enum', 'manual-only', 'user', 1);"#,
            )?;
            crate::narrative_extraction::ensure_scope_registry_in_tx(
                conn, "p1", "2026-01-01T00:00:00Z",
            )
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
            field_config: None,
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
    fn resolves_phase_dropdown_labels_without_guessing() {
        let options = [
            PhaseFieldOption { label: "主人公".into(), option_ref: "O001".into() },
            PhaseFieldOption { label: "主人公".into(), option_ref: "O002".into() },
        ];
        assert_eq!(
            decode_phase_field_value(
                &PhaseFieldDefinition {
                    name: "役割".into(), field_type: "dropdown".into(), field_config: None,
                    definition_version: 4, facet_key: "character.role".into(),
                    projection_kind: "enum".into(), temporal_policy: "manual-only".into(),
                },
                "主人公",
                &options,
            ),
            PhaseFieldStoredValue::Ambiguous {
                label: "主人公".into(), option_refs: vec!["O001".into(), "O002".into()],
            }
        );
        assert_eq!(
            resolve_phase_field_option("主人公", &options),
            PhaseFieldOptionResolution::Ambiguous {
                label: "主人公".into(),
                option_refs: vec!["O001".into(), "O002".into()],
            }
        );
        assert_eq!(
            resolve_phase_field_option("消えた", &options),
            PhaseFieldOptionResolution::Unresolved {
                label: "消えた".into(),
                reason: PhaseFieldOptionUnresolvedReason::OptionRemoved,
            }
        );
        assert_eq!(
            resolve_phase_field_option("主人公", &[PhaseFieldOption {
                label: "主人公".into(), option_ref: "O001".into(),
            }]),
            PhaseFieldOptionResolution::Resolved { option_ref: "O001".into() }
        );
    }

    #[test]
    fn reads_definition_and_target_attribute_and_temporal_policy() -> anyhow::Result<()> {
        let db = fixture()?;
        let result = read(&db, "d1", 4).unwrap();
        assert_eq!(result.name, "Age");
        assert_eq!(result.field_type, "text");
        assert_eq!(result.field_config, None);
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
    fn resolves_current_dropdown_definition_and_enforces_its_scope() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公")?,
            PhaseFieldOptionResolution::Resolved { option_ref: "O001".into() }
        );
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "削除済み")?,
            PhaseFieldOptionResolution::Unresolved {
                label: "削除済み".into(),
                reason: PhaseFieldOptionUnresolvedReason::OptionRemoved,
            }
        );
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "deleted", 4, "主人公")?,
            PhaseFieldOptionResolution::Unresolved {
                label: "主人公".into(),
                reason: PhaseFieldOptionUnresolvedReason::DefinitionUnavailable,
            }
        );
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d2", 4, "主人公"),
            Err(PhaseFieldReadError::OtherProject)
        );
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d4", 4, "主人公"),
            Err(PhaseFieldReadError::NotManual)
        );
        Ok(())
    }

    fn set_context(db: &crate::Database, base: &str, phase: &str) -> anyhow::Result<()> {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET context_mode = ?1 WHERE id = 'e1'",
                [base],
            )?;
            conn.execute(
                "UPDATE codex_entry_phases SET context_mode_override = ?1 WHERE id = 'phase1'",
                [phase],
            )?;
            Ok(())
        })
    }

    #[test]
    fn resolve_rejects_hidden_phase_before_returning_any_label() -> anyhow::Result<()> {
        let db = fixture()?;
        set_context(&db, "always", "hidden")?;
        assert_eq!(read(&db, "d5", 4)?.name, "Role");
        for definition in ["d5", "deleted"] {
            let error =
                resolve_phase_field_value(&db, "p1", "phase1", definition, 4, "主人公").unwrap_err();
            assert_eq!(error, PhaseFieldReadError::NotVisible);
            assert_eq!(error.to_string(), "phase field is not visible");
        }
        Ok(())
    }

    fn check_same_scene_visibility(first: (&str, &str), second: (&str, &str)) -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entry_phases
                    (id, entry_id, anchor_node_id, context_mode_override, created_at)
                 VALUES (?1, 'e1', 's1', ?2, '2026-01-01 00:00:01'),
                        (?3, 'e1', 's1', ?4, '2026-01-01 00:00:02')",
                params![first.0, first.1, second.0, second.1],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "a", "d5", 4, "主人公"),
            Err(PhaseFieldReadError::NotVisible)
        );
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "b", "d5", 4, "主人公"),
            Ok(PhaseFieldOptionResolution::Resolved {
                option_ref: "O001".into()
            })
        );
        Ok(())
    }

    #[test]
    fn resolve_rejects_hidden_phase_before_same_scene_always() -> anyhow::Result<()> {
        for mode in ["hidden", "suppress"] {
            check_same_scene_visibility(("a", mode), ("b", "always"))?;
        }
        Ok(())
    }

    #[test]
    fn resolve_accepts_always_phase_before_same_scene_hidden() -> anyhow::Result<()> {
        for mode in ["hidden", "suppress"] {
            check_same_scene_visibility(("b", "always"), ("a", mode))?;
        }
        Ok(())
    }

    #[test]
    fn resolve_preserves_database_errors_on_phase_and_definition_reads() -> anyhow::Result<()> {
        for sql in [
            "DROP TABLE codex_entry_phases",
            "DROP TABLE codex_detail_semantic_bindings",
        ] {
            let db = fixture()?;
            db.with_conn(|conn| Ok(conn.execute_batch(sql)?))?;
            let error =
                resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公").unwrap_err();
            assert!(
                matches!(error, PhaseFieldReadError::Database(_)),
                "{sql}: {error:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn resolve_rejects_hidden_or_suppressed_entry_despite_visible_override() -> anyhow::Result<()> {
        let db = fixture()?;
        for base in ["hidden", "suppress"] {
            set_context(&db, base, "always")?;
            assert_eq!(
                resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公"),
                Err(PhaseFieldReadError::NotVisible)
            );
        }
        Ok(())
    }

    #[test]
    fn resolve_accepts_visible_modes_without_confirmation_or_context_flag() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_semantic_bindings SET confirmed = 0 WHERE id = 'b5'",
                [],
            )?;
            Ok(())
        })?;
        for mode in ["always", "mentioned"] {
            set_context(&db, mode, mode)?;
            assert_eq!(
                resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主要人物")?,
                PhaseFieldOptionResolution::Resolved { option_ref: "O002".into() }
            );
        }
        Ok(())
    }

    #[test]
    fn resolve_inherits_prior_overrides_but_not_future_ones() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override)
                 VALUES ('past', 'e1', 's1', 'hidden'), ('future', 'e1', 's3', 'hidden');",
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公"),
            Err(PhaseFieldReadError::NotVisible)
        );
        set_context(&db, "mentioned", "always")?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公")?,
            PhaseFieldOptionResolution::Resolved { option_ref: "O001".into() }
        );
        Ok(())
    }

    #[test]
    fn future_phase_does_not_expose_the_visible_base_mode() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_read_transaction(|conn| {
            assert_eq!(
                a3_phase_context_mode_at_scene(conn, "p1", "e1", "phase1", "s1", "reading")?,
                None
            );
            Ok(())
        })
    }

    #[test]
    fn resolve_rejects_ambiguous_or_unanchored_phase_even_with_visible_base() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label)
                 VALUES ('collision', 'e1', 's1', 'phase1'), ('unanchored', 'e1', NULL, 'Unknown'),
                        ('draft', 'e1', 's2', 'Reserved');",
            )?;
            Ok(())
        })?;
        for phase in ["phase1", "unanchored", "draft"] {
            assert_eq!(
                resolve_phase_field_value(&db, "p1", phase, "d5", 4, "主人公"),
                Err(PhaseFieldReadError::NotVisible)
            );
        }
        Ok(())
    }

    #[test]
    fn resolve_rejects_foreign_entry_or_phase_anchor() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id)
                 VALUES ('foreign', 'e2', 'other'), ('cross', 'e1', 'other');",
            )?;
            Ok(())
        })?;
        for phase in ["foreign", "cross"] {
            assert_eq!(
                resolve_phase_field_value(&db, "p1", phase, "d5", 4, "主人公"),
                Err(PhaseFieldReadError::OtherProject)
            );
        }
        Ok(())
    }

    #[test]
    fn resolve_rejects_multiple_bindings() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_detail_semantic_bindings
                 (id, project_id, definition_id, facet_key, projection_kind, temporal_policy, source, confirmed)
                 VALUES ('b6', 'p1', 'd5', 'character.role.alt', 'enum', 'base-only', 'user', 1)",
                [],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公"),
            Err(PhaseFieldReadError::NotManual)
        );
        Ok(())
    }

    #[test]
    fn resolve_distinguishes_empty_selection() -> anyhow::Result<()> {
        let db = fixture()?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "")?,
            PhaseFieldOptionResolution::Unresolved {
                label: String::new(),
                reason: PhaseFieldOptionUnresolvedReason::EmptySelection,
            }
        );
        Ok(())
    }

    #[test]
    fn resolve_reports_ambiguous_dropdown_label() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_definitions SET field_config = ?1 WHERE id = 'd5'",
                [r#"{"options":["主人公","主人公"]}"#],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公")?,
            PhaseFieldOptionResolution::Ambiguous {
                label: "主人公".into(),
                option_refs: vec!["O001".into(), "O002".into()],
            }
        );
        Ok(())
    }

    #[test]
    fn resolve_reports_removed_label_after_definition_update() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_definitions
                 SET field_config = ?1, version = 5 WHERE id = 'd5'",
                [r#"{"options":["主要人物"]}"#],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 5, "主人公")?,
            PhaseFieldOptionResolution::Unresolved {
                label: "主人公".into(),
                reason: PhaseFieldOptionUnresolvedReason::OptionRemoved,
            }
        );
        Ok(())
    }

    #[test]
    fn resolve_rejects_old_definition_version() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_definitions SET version = 5 WHERE id = 'd5'",
                [],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公"),
            Err(PhaseFieldReadError::VersionChanged)
        );
        Ok(())
    }

    #[test]
    fn resolve_rejects_broken_dropdown_json() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_definitions SET field_config = ?1 WHERE id = 'd5'",
                ["not-json"],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公")?,
            PhaseFieldOptionResolution::Unresolved {
                label: "主人公".into(),
                reason: PhaseFieldOptionUnresolvedReason::DefinitionUnavailable,
            }
        );
        Ok(())
    }

    #[test]
    fn resolve_rejects_empty_dropdown_options() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_definitions SET field_config = ?1 WHERE id = 'd5'",
                [r#"{"options":[]}"#],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公")?,
            PhaseFieldOptionResolution::Unresolved {
                label: "主人公".into(),
                reason: PhaseFieldOptionUnresolvedReason::DefinitionUnavailable,
            }
        );
        Ok(())
    }

    #[test]
    fn resolve_rejects_non_dropdown_field_type() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_definitions SET field_type = 'text' WHERE id = 'd5'",
                [],
            )?;
            Ok(())
        })?;
        assert_eq!(
            resolve_phase_field_value(&db, "p1", "phase1", "d5", 4, "主人公")?,
            PhaseFieldOptionResolution::Unresolved {
                label: "主人公".into(),
                reason: PhaseFieldOptionUnresolvedReason::DefinitionUnavailable,
            }
        );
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
