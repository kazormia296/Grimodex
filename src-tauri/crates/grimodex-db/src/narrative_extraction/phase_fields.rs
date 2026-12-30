//! Read the definition and semantic target of a phase detail field.

use rusqlite::{params, OptionalExtension};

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
