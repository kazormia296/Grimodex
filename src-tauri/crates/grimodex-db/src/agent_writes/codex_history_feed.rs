use grimodex_core::undo_journal::{load_undo_journal, UndoJournalRow};
use rusqlite::Connection;
use serde_json::Value;

use super::{
    renderer_cause_kind, snapshot_version, CodexEntryCreateTxResult, RendererCanonicalWriteContext,
};
use crate::canonical_feed_snapshots::canonical_codex_entry_snapshot;
use crate::narrative_extraction::change_feed::{
    event_from_undo_journal_row, narrative_snapshot_digest, NarrativeChangeCauseKind,
    NarrativeChangeEventInput,
};

pub(super) fn create_replay_events(
    conn: &Connection,
    project_id: &str,
    created: &CodexEntryCreateTxResult,
    context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<Option<Vec<NarrativeChangeEventInput>>> {
    let Some(cause_kind) = context
        .map(|context| renderer_cause_kind(context.origin))
        .filter(|cause| *cause != NarrativeChangeCauseKind::Forward)
    else {
        return Ok(None);
    };
    let journal = load_undo_journal(conn, project_id, &created.undo_journal_id)?;
    let after = canonical_codex_entry_snapshot(conn, project_id, &created.entity_id)?;
    Ok(Some(vec![entry_event(&journal, cause_kind, None, &after)?]))
}

pub(super) fn entry_event(
    journal: &UndoJournalRow,
    cause_kind: NarrativeChangeCauseKind,
    before: Option<&Value>,
    after: &Value,
) -> anyhow::Result<NarrativeChangeEventInput> {
    let mut event = event_from_undo_journal_row(journal, cause_kind)?;
    if cause_kind != NarrativeChangeCauseKind::Forward {
        // The object key comes from the journal and the digest from the row, so they must name
        // the same entry.
        anyhow::ensure!(
            journal.entity_kind == "codex_entry"
                && after["id"].as_str() == Some(journal.entity_id.as_str()),
            "Codex history replay journal does not belong to the replayed entry"
        );
        // Replay can write a fresh version or recreate the entry with a new createdAt.
        event.before_version = before.and_then(snapshot_version);
        event.before_digest = before.map(narrative_snapshot_digest).transpose()?;
        event.after_version = snapshot_version(after);
        event.after_digest = Some(narrative_snapshot_digest(after)?);
    }
    Ok(event)
}
