//! A foreign key that cascades or clears a column, and a trigger that writes a
//! table, change rows without going through the table's writer. When the changed
//! row is read into a Change Feed digest and nothing reports it, the next save of
//! that object can be refused. Every such path into those tables is pinned here.
//!
//! A new path fails this test. Report the change from the writer that causes it
//! (see `reference_cascade_feed`), or show that nothing refuses a save without a
//! report (see `schema_cascade_feed_run_tests`), then add the line to its group.

use super::*;
use std::collections::BTreeSet;

/// Tables whose rows are read into feed digests.
const DIGEST_TABLES: [&str; 31] = [
    "codex_detail_definitions",
    "codex_detail_semantic_bindings",
    "codex_detail_values",
    "codex_entries",
    "codex_entry_phases",
    "codex_entry_tags",
    "codex_phase_detail_overrides",
    "codex_relations",
    "codex_tags",
    "codex_types",
    "event_participants",
    "event_relations",
    "events",
    "foreshadow_codex_links",
    "foreshadow_payoffs",
    "foreshadow_setup_payoff_links",
    "foreshadow_setups",
    "foreshadows",
    "map_ai_branches",
    "map_boards",
    "map_edges",
    "map_frames",
    "map_node_positions",
    "map_stickies",
    "plot_thread_branches",
    "plot_thread_scene_links",
    "plot_threads",
    "project_calendar",
    "scene_events",
    "snippets",
    "tree_nodes",
];

/// `parent > child.column action`. Foreign keys from `projects` are left out:
/// deleting the project removes every object with its feed.
const PATHS: &[&str] = &[
    // Codex entry delete: `reference_cascade_feed::collect_for_codex` and the
    // delete cascade events report the objects that stay.
    "codex_entries > codex_detail_values.entry_id CASCADE",
    "codex_entries > codex_entries.parent_id SET NULL",
    "codex_entries > codex_entry_phases.entry_id CASCADE",
    "codex_entries > codex_relations.from_codex_id CASCADE",
    "codex_entries > codex_relations.to_codex_id CASCADE",
    "codex_entries > event_participants.codex_entry_id CASCADE",
    "codex_entries > events.location_codex_id SET NULL",
    "codex_entries > events.primary_codex_id SET NULL",
    "codex_entries > foreshadow_codex_links.codex_entry_id CASCADE",
    "codex_entries > tree_nodes.location_id SET NULL",
    "codex_entries > tree_nodes.pov_character_id SET NULL",
    // Tree delete: `reference_cascade_feed::collect_for_tree` and
    // `phase_cascade_feed::collect_anchored_in`.
    "tree_nodes > codex_entry_phases.anchor_node_id SET NULL",
    "tree_nodes > events.reveal_scene_id SET NULL",
    "tree_nodes > events.author_reveal_scene_id SET NULL",
    "tree_nodes > foreshadow_payoffs.scene_id CASCADE",
    "tree_nodes > foreshadow_setups.scene_id CASCADE",
    "tree_nodes > foreshadows.payoff_scene_id SET NULL",
    "tree_nodes > scene_events.scene_id CASCADE",
    "tree_nodes > snippets.scene_id SET NULL",
    // Event delete and creation Undo report the other end of a relation (the Undo
    // through `reference_cascade_feed::collect_for_event_partners`). The rest is
    // part of the deleted event.
    "events > event_participants.event_id CASCADE",
    "events > event_relations.cause_event_id CASCADE",
    "events > event_relations.effect_event_id CASCADE",
    "events > scene_events.event_id CASCADE",
    // Detail definition delete: `phase_cascade_feed::collect_for_definition`.
    "codex_detail_definitions > codex_phase_detail_overrides.definition_id CASCADE",
    // Parts of the deleted foreshadow itself.
    "foreshadows > foreshadow_codex_links.foreshadow_id CASCADE",
    "foreshadows > foreshadow_payoffs.foreshadow_id CASCADE",
    "foreshadows > foreshadow_setup_payoff_links.foreshadow_id CASCADE",
    "foreshadows > foreshadow_setups.foreshadow_id CASCADE",
    // Chat delete into the Map. No product caller stores these two references
    // (the AI branch and the sticky are written with null), so nothing reports
    // them. A caller that starts storing one needs a report here first.
    "chat_messages > map_stickies.source_chat_message_id SET NULL",
    "chat_sessions > map_ai_branches.session_id SET NULL",
    // Run in `schema_cascade_feed_run_tests`: what stays is still writable.
    "codex_detail_definitions > codex_detail_values.definition_id CASCADE",
    "codex_entries > codex_entry_tags.entry_id CASCADE",
    "codex_entry_phases > codex_phase_detail_overrides.phase_id CASCADE",
    "codex_tags > codex_entry_tags.tag_id CASCADE",
    "foreshadow_payoffs > foreshadow_setup_payoff_links.payoff_id CASCADE",
    "foreshadow_setups > foreshadow_setup_payoff_links.setup_id CASCADE",
    "plot_threads > plot_thread_branches.from_thread_id CASCADE",
    "plot_threads > plot_thread_branches.to_thread_id CASCADE",
    "plot_threads > plot_thread_scene_links.thread_id CASCADE",
    "tree_nodes > plot_thread_branches.at_node_id CASCADE",
    "tree_nodes > plot_thread_scene_links.node_id CASCADE",
    // Descendants go with the deleted node (the folder deletion cases of
    // `reference_cascade_feed_tests`).
    "tree_nodes > tree_nodes.parent_id CASCADE",
    // Not run. The Map screen edits and deletes its rows with plain SQL, and no
    // bundle write that compares a feed head acts on a row that stays.
    "codex_entries > map_node_positions.codex_entry_id CASCADE",
    "map_ai_branches > map_node_positions.ai_branch_id CASCADE",
    "map_ai_branches > map_stickies.ai_branch_id SET NULL",
    "map_boards > map_ai_branches.board_id CASCADE",
    "map_boards > map_edges.board_id CASCADE",
    "map_boards > map_frames.board_id CASCADE",
    "map_boards > map_node_positions.board_id CASCADE",
    "map_boards > map_stickies.board_id CASCADE",
    "map_node_positions > map_edges.from_position_id CASCADE",
    "map_node_positions > map_edges.to_position_id CASCADE",
    "map_stickies > map_node_positions.sticky_id CASCADE",
    "snippets > map_node_positions.snippet_id CASCADE",
    "tree_nodes > map_node_positions.tree_node_id CASCADE",
    // Not run. No digest of a row that stays reads the removed binding.
    "codex_detail_definitions > codex_detail_semantic_bindings.definition_id CASCADE",
    "codex_detail_definitions > codex_detail_semantic_bindings.project_id CASCADE",
    // Not run. The thread create and update commands carry neither column.
    "tree_nodes > plot_threads.end_node_id SET NULL",
    "tree_nodes > plot_threads.start_node_id SET NULL",
];

/// `trigger > table written`.
const TRIGGERS: &[&str] = &[
    // Chat delete: `chat_source_unlink_feed` records and reports both tables.
    "chat_message_source_provenance_delete > codex_entries",
    "chat_message_source_provenance_delete > snippets",
    // Rows made with a new project, before any digest of them exists.
    "seed_builtin_codex_types > codex_types",
    "seed_default_map_board > map_boards",
];

fn text_rows<const N: usize>(conn: &rusqlite::Connection, sql: &str) -> Result<Vec<[String; N]>> {
    let mut statement = conn.prepare(sql)?;
    let rows = statement
        .query_map([], |row| {
            let mut values: [String; N] = std::array::from_fn(|_| String::new());
            for (index, value) in values.iter_mut().enumerate() {
                *value = row.get(index)?;
            }
            Ok(values)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Tables that a trigger body inserts into, updates or deletes from.
fn written_tables(sql: &str) -> BTreeSet<&'static str> {
    let upper = sql.to_ascii_uppercase();
    let body = upper.find("BEGIN").map_or("", |start| &sql[start..]);
    let words = body
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>();
    let mut written = BTreeSet::new();
    for (index, word) in words.iter().enumerate() {
        let keyword = word.to_ascii_uppercase();
        let mut next = index + 1;
        match keyword.as_str() {
            // `UPDATE [OR x] table`; `UPDATE OF column` names no table.
            "UPDATE" => {
                if words
                    .get(next)
                    .is_some_and(|w| w.eq_ignore_ascii_case("OR"))
                {
                    next += 2;
                }
            }
            // `INTO table` and `DELETE FROM table`.
            "INTO" => {}
            "DELETE"
                if words
                    .get(next)
                    .is_some_and(|w| w.eq_ignore_ascii_case("FROM")) =>
            {
                next += 1;
            }
            _ => continue,
        }
        if let Some(table) = words
            .get(next)
            .and_then(|name| DIGEST_TABLES.iter().find(|table| name == *table))
        {
            written.insert(*table);
        }
    }
    written
}

#[test]
fn every_schema_path_into_a_feed_digest_table_is_listed() -> Result<()> {
    let db = db()?;
    db.with_conn(|conn| {
        let tables = text_rows::<1>(conn, "SELECT name FROM sqlite_master WHERE type = 'table'")?;
        let names = tables
            .iter()
            .map(|[name]| name.as_str())
            .collect::<BTreeSet<_>>();
        for table in DIGEST_TABLES {
            assert!(names.contains(table), "{table} is no longer a table");
        }

        let mut paths = BTreeSet::new();
        for table in DIGEST_TABLES {
            for [parent, column, action] in text_rows::<3>(
                conn,
                &format!(
                    "SELECT \"table\", \"from\", on_delete FROM pragma_foreign_key_list('{table}')"
                ),
            )? {
                if parent != "projects" && (action == "CASCADE" || action == "SET NULL") {
                    paths.insert(format!("{parent} > {table}.{column} {action}"));
                }
            }
        }
        let listed = PATHS
            .iter()
            .map(|path| path.to_string())
            .collect::<BTreeSet<_>>();
        assert_eq!(listed.len(), PATHS.len(), "a path is listed twice");
        assert_eq!(
            paths, listed,
            "foreign keys that cascade or clear (see the module doc)"
        );

        let mut triggers = BTreeSet::new();
        for [name, sql] in text_rows::<2>(
            conn,
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'",
        )? {
            for table in written_tables(&sql) {
                triggers.insert(format!("{name} > {table}"));
            }
        }
        let listed = TRIGGERS
            .iter()
            .map(|line| line.to_string())
            .collect::<BTreeSet<_>>();
        assert_eq!(triggers, listed, "triggers that write a digest table");
        Ok(())
    })
}
