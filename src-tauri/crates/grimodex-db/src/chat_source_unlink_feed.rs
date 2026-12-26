//! Record the source links that a chat deletion clears.
//!
//! Deleting a chat message makes `chat_message_source_provenance_delete` null
//! `source_chat_message_id` on Codex entries and snippets. The column is part of
//! their Change Feed digest, so the deletion records the new state in the same
//! transaction. Without it the object refuses every later write.

use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Value};

use crate::canonical_feed_snapshots::{
    canonical_codex_entry_snapshot, canonical_snippet_snapshot, object_key_identity,
};
use crate::change_events::AppendChangeEvent;
use crate::narrative_extraction::change_feed::{
    append_canonical_and_narrative_change_in_tx, narrative_object_key, narrative_snapshot_digest,
    previous_event_after_state, AppendNarrativeChangeTransactionInput, NarrativeChangeCauseKind,
    NarrativeChangeEventInput, NarrativeChangeOrigin,
};

const NATIVE_SESSION_ID: &str = "native-chat-source-unlink";
const OPERATION: &str = "chat.source-unlink";

/// The messages a writer is about to delete.
pub(crate) enum DoomedMessages<'a> {
    Listed {
        session_id: &'a str,
        message_ids: Vec<&'a str>,
    },
    #[cfg(any(test, feature = "native-current-human-capture"))]
    Session(&'a str),
    #[cfg(any(test, feature = "native-current-human-capture"))]
    Project(&'a str),
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    CodexEntry,
    Snippet,
}

impl Kind {
    fn snapshot(self, conn: &Connection, project_id: &str, id: &str) -> anyhow::Result<Value> {
        match self {
            Self::CodexEntry => canonical_codex_entry_snapshot(conn, project_id, id),
            Self::Snippet => canonical_snippet_snapshot(conn, project_id, id),
        }
    }
}

struct LinkedBefore {
    project_id: String,
    kind: Kind,
    id: String,
    keys: Vec<Value>,
    version: Option<i64>,
    digest: String,
}

#[must_use = "append the unlinked sources after deleting the messages"]
pub(crate) struct SourceUnlink(Vec<LinkedBefore>);

/// Call before the deletion, while the links still exist.
pub(crate) fn collect(
    conn: &Connection,
    doomed: DoomedMessages<'_>,
) -> anyhow::Result<SourceUnlink> {
    let (messages, parameters) = match doomed {
        DoomedMessages::Listed {
            session_id,
            message_ids,
        } => (
            "SELECT id FROM chat_messages
              WHERE session_id = ?1 AND id IN (SELECT value FROM json_each(?2))",
            vec![session_id.to_string(), serde_json::to_string(&message_ids)?],
        ),
        #[cfg(any(test, feature = "native-current-human-capture"))]
        DoomedMessages::Session(session_id) => (
            "SELECT id FROM chat_messages WHERE session_id = ?1",
            vec![session_id.to_string()],
        ),
        #[cfg(any(test, feature = "native-current-human-capture"))]
        DoomedMessages::Project(project_id) => (
            "SELECT message.id FROM chat_messages message
               JOIN chat_sessions session ON session.id = message.session_id
              WHERE session.project_id = ?1",
            vec![project_id.to_string()],
        ),
    };
    // The trigger clears links regardless of project, so group by the owner of
    // each linked row rather than by the project of the chat.
    let mut statement = conn.prepare(&format!(
        "WITH doomed(id) AS ({messages})
         SELECT project_id, 0, id FROM codex_entries
          WHERE source_chat_message_id IN (SELECT id FROM doomed)
         UNION ALL
         SELECT project_id, 1, id FROM snippets
          WHERE source_chat_message_id IN (SELECT id FROM doomed)
         ORDER BY 1, 2, 3"
    ))?;
    let linked = statement
        .query_map(params_from_iter(parameters), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut before = Vec::with_capacity(linked.len());
    for (project_id, table, id) in linked {
        let kind = if table == 0 {
            Kind::CodexEntry
        } else {
            Kind::Snippet
        };
        let snapshot = kind.snapshot(conn, &project_id, &id)?;
        let digest = narrative_snapshot_digest(&snapshot)?;
        let version = snapshot["version"].as_i64();
        let mut keys = vec![match kind {
            Kind::CodexEntry => json!({ "kind": "codex-entry", "entryId": id }),
            Kind::Snippet => narrative_object_key("snippet", &id),
        }];
        if kind == Kind::Snippet {
            let alias = json!({ "kind": "component", "componentId": format!("map-snippet:{id}") });
            // A promotion-only head may already have been left behind by ordinary edits.
            if previous_event_after_state(conn, &project_id, &object_key_identity(&alias)?)?
                == Some((version, Some(digest.clone())))
            {
                keys.push(alias);
            }
        }
        before.push(LinkedBefore {
            project_id,
            kind,
            id,
            keys,
            version,
            digest,
        });
    }
    Ok(SourceUnlink(before))
}

#[derive(Default)]
struct ProjectChanges {
    codex_entry_ids: Vec<String>,
    snippet_ids: Vec<String>,
    events: Vec<NarrativeChangeEventInput>,
}

impl SourceUnlink {
    /// Call after the deletion, inside the same transaction. Writes nothing when
    /// no link was cleared.
    pub(crate) fn append(self, conn: &Connection) -> anyhow::Result<()> {
        let mut projects = std::collections::BTreeMap::<String, ProjectChanges>::new();
        for before in self.0 {
            let after = before.kind.snapshot(conn, &before.project_id, &before.id)?;
            let after_digest = narrative_snapshot_digest(&after)?;
            if after_digest == before.digest {
                continue;
            }
            let changes = projects.entry(before.project_id).or_default();
            match before.kind {
                Kind::CodexEntry => changes.codex_entry_ids.push(before.id),
                Kind::Snippet => changes.snippet_ids.push(before.id),
            }
            for object_key in before.keys {
                changes.events.push(NarrativeChangeEventInput {
                    object_key,
                    change_kind: "association".to_string(),
                    mutation_kind: "update".to_string(),
                    before_version: before.version,
                    before_digest: Some(before.digest.clone()),
                    after_version: after["version"].as_i64(),
                    after_digest: Some(after_digest.clone()),
                    changed_paths: vec!["/sourceChatMessageId".to_string()],
                    text_impact: None,
                    structural_impact: Some(json!({ "changedPaths": ["/sourceChatMessageId"] })),
                });
            }
        }
        let now = chrono::Utc::now();
        for (project_id, changes) in projects {
            let event_uid = uuid::Uuid::new_v4().to_string();
            append_canonical_and_narrative_change_in_tx(
                conn,
                &project_id,
                NATIVE_SESSION_ID,
                &AppendChangeEvent {
                    event_uid: event_uid.clone(),
                    scene_id: None,
                    domain: "narrative".to_string(),
                    op_type: OPERATION.to_string(),
                    entity_type: Some("project".to_string()),
                    entity_id: Some(project_id.clone()),
                    // Identifiers only: no chat or document text.
                    payload: json!({
                        "codexEntryIds": changes.codex_entry_ids,
                        "snippetIds": changes.snippet_ids,
                    })
                    .to_string(),
                    timestamp: now.timestamp_millis(),
                },
                &AppendNarrativeChangeTransactionInput {
                    project_id: project_id.clone(),
                    request_id: format!("{OPERATION}:{event_uid}"),
                    source_domain: OPERATION.to_string(),
                    source_change_event_uid: event_uid,
                    cause_kind: NarrativeChangeCauseKind::Forward,
                    origin: NarrativeChangeOrigin::Human,
                    original_transaction_id: None,
                    commit_id: None,
                    journal_id: None,
                    undo_journal_id: None,
                    application_ids: Vec::new(),
                    occurred_at: now.to_rfc3339(),
                    events: changes.events,
                },
            )?;
        }
        Ok(())
    }
}
