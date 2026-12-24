use super::*;
use crate::Database;
use serde_json::{json, Value};

fn fixture() -> Database {
    let db = crate::test_support::current_schema_memory().expect("schema");
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p1','One'),('p2','Two');
             INSERT INTO codex_types (id, project_id, slug, label)
               VALUES ('t1','p1','person','Person'),('t2','p2','person','Person');
             INSERT INTO codex_entries (id, project_id, type, name, content, summary)
               VALUES ('e1','p1','person','One','body','summary'),
                      ('e2','p2','person','Two','body','summary');
             INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
               VALUES ('d1','p1','person','Detail'),('d2','p2','person','Other detail');
             INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
               VALUES ('v1','e1','d1','detail'),('v2','e1','d2','foreign definition');
             INSERT INTO codex_entry_phases (id, entry_id, label, content_override, summary_override)
               VALUES ('ph1','e1','Phase','phase body','phase summary'),('ph2','e2','Phase','phase body','phase summary');
             INSERT INTO snippets (id, project_id, content) VALUES ('s1','p1','snippet'),('s2','p2','snippet');
             INSERT INTO tree_nodes (id, project_id, node_type, title, content)
               VALUES ('scene1','p1','scene','Scene','scene body'),
                      ('note1','p1','note','Note','note body'),
                      ('folder1','p1','folder','Folder','folder body'),
                      ('scene2','p2','scene','Other scene','scene body');",
        )?;
        Ok(())
    }).expect("seed");
    db
}

fn fields() -> Vec<(ProjectedField<'static>, Value)> {
    vec![
        (
            ProjectedField::CodexEntryContent { entry_id: "e1" },
            json!({"kind":"codex-entry","entryId":"e1"}),
        ),
        (
            ProjectedField::CodexEntrySummary { entry_id: "e1" },
            json!({"kind":"codex-entry","entryId":"e1"}),
        ),
        (
            ProjectedField::CodexDetailValue { value_id: "v1" },
            json!({"kind":"codex-detail-value","valueId":"v1"}),
        ),
        (
            ProjectedField::PhaseContent { phase_id: "ph1" },
            json!({"kind":"codex-phase","phaseId":"ph1"}),
        ),
        (
            ProjectedField::PhaseSummary { phase_id: "ph1" },
            json!({"kind":"codex-phase","phaseId":"ph1"}),
        ),
        (
            ProjectedField::SnippetContent { snippet_id: "s1" },
            json!({"kind":"component","componentId":"snippet:s1"}),
        ),
        (
            ProjectedField::NodeContent { node_id: "scene1" },
            json!({"kind":"scene","sceneId":"scene1"}),
        ),
        (
            ProjectedField::NodeContent { node_id: "note1" },
            json!({"kind":"component","componentId":"tree-node:note1"}),
        ),
    ]
}

#[test]
fn each_field_returns_its_key_and_the_loader_finds_the_row() {
    let db = fixture();
    db.with_conn(|conn| {
        let changes: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        for (field, key) in fields() {
            let state = read_projected_field(
                conn,
                "p1",
                &field,
                match field {
                    ProjectedField::CodexEntryContent { .. } => "body",
                    ProjectedField::CodexEntrySummary { .. } => "summary",
                    ProjectedField::CodexDetailValue { .. } => "detail",
                    ProjectedField::PhaseContent { .. } => "phase body",
                    ProjectedField::PhaseSummary { .. } => "phase summary",
                    ProjectedField::SnippetContent { .. } => "snippet",
                    ProjectedField::NodeContent { node_id: "scene1" } => "scene body",
                    ProjectedField::NodeContent { .. } => "note body",
                },
                "next",
            )?;
            assert_eq!(
                state,
                FieldState::Ready {
                    object_key: key.clone()
                }
            );
            assert!(
                crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
                    conn, "p1", &key
                )?
                .is_some()
            );
        }
        assert_eq!(
            conn.query_row("SELECT total_changes()", [], |row| row.get::<_, i64>(0))?,
            changes
        );
        Ok(())
    })
    .expect("read fields");
}

#[test]
fn value_equal_to_next_is_already_applied() {
    let db = fixture();
    db.with_conn(|conn| {
        assert_eq!(
            read_projected_field(
                conn,
                "p1",
                &ProjectedField::CodexEntryContent { entry_id: "e1" },
                "old",
                "body"
            )?,
            FieldState::AlreadyApplied {
                object_key: json!({"kind":"codex-entry","entryId":"e1"})
            }
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn different_or_null_value_is_changed() {
    let db = fixture();
    db.with_conn(|conn| {
        assert_eq!(
            read_projected_field(
                conn,
                "p1",
                &ProjectedField::CodexEntryContent { entry_id: "e1" },
                "old",
                "next"
            )?,
            FieldState::Changed
        );
        conn.execute(
            "UPDATE codex_entries SET content = NULL WHERE id = 'e1'",
            [],
        )?;
        assert_eq!(
            read_projected_field(
                conn,
                "p1",
                &ProjectedField::CodexEntryContent { entry_id: "e1" },
                "old",
                "next"
            )?,
            FieldState::Changed
        );
        conn.execute(
            "UPDATE codex_entries SET content = x'626f6479' WHERE id = 'e1'",
            [],
        )?;
        assert_eq!(
            read_projected_field(
                conn,
                "p1",
                &ProjectedField::CodexEntryContent { entry_id: "e1" },
                "body",
                "next"
            )?,
            FieldState::Changed
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn rows_outside_the_project_are_not_found() {
    let db = fixture();
    db.with_conn(|conn| {
        for field in [
            ProjectedField::CodexEntryContent { entry_id: "e2" },
            ProjectedField::CodexDetailValue { value_id: "v2" },
            ProjectedField::PhaseContent { phase_id: "ph2" },
            ProjectedField::SnippetContent { snippet_id: "s2" },
            ProjectedField::NodeContent { node_id: "scene2" },
            ProjectedField::CodexEntryContent {
                entry_id: "missing",
            },
        ] {
            assert_eq!(
                read_projected_field(conn, "p1", &field, "body", "next")?,
                FieldState::NotInProject
            );
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn folder_node_is_unsupported() {
    let db = fixture();
    db.with_conn(|conn| {
        assert_eq!(
            read_projected_field(
                conn,
                "p1",
                &ProjectedField::NodeContent { node_id: "folder1" },
                "folder body",
                "next"
            )?,
            FieldState::UnsupportedNode
        );
        Ok(())
    })
    .unwrap();
}
