//! Read-only compatibility probes shared by desktop workspace open and MCP.
//!
//! # Gate B2 schema renumbering (append-only)
//!
//! - **v3** — physical invariants (ai_audit, stickies, live-comment repair, …)
//! - **v4** — `narrative_runtime_policy` singleton (Gate B Foundation)
//! - **v5** — `codex_detail_semantic_bindings`
//! - **v6** — project_calendar OCC `version` column
//! - **v7** — Narrative Extraction persistence tables
//! - **v8** — Codex relation directionality / semantic_key / version
//! - **v9** — Detail Definition / Detail Value OCC columns
//! - **v10** — Temporal Constraint Graph tables (Nodes / Constraints / Projections)
//!
//!
//! These probes deliberately avoid exact whole-schema comparison because
//! legitimate upgraded databases can differ from a freshly-created database in
//! column order and normalized DDL while remaining compatible.

use rusqlite::{Connection, OptionalExtension};

use crate::{
    PREVIOUS_COMPATIBLE_SCHEMA_VERSION, PREVIOUS_COMPATIBLE_TARGET_SCHEMA_VERSION, SCHEMA_VERSION,
};

// The generated contract is the canonical, migration-produced definition of
// every SQLite trigger.  The current-schema checkpoint embeds the artifact so
// a same-name trigger with merely plausible fragments cannot make the open
// fast path skip an in-version repair.  `schema-contract` regeneration and its
// parity test keep this read-only authority synchronized with `migrate.rs`.
const GENERATED_SCHEMA_CONTRACT: &str =
    include_str!("../../../../src/db/generated/schema-contract.json");

pub const NIR1_GENERATION_MESSAGE_DELETE_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_generation_invalidate_message_delete AFTER DELETE ON chat_messages
     BEGIN
         UPDATE nir1_generation_message_versions SET invalidated = 1 WHERE message_id = OLD.id;
     END";

pub const NIR1_GENERATION_MESSAGE_INSERT_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_generation_invalidate_message_insert AFTER INSERT ON chat_messages
     BEGIN
         UPDATE nir1_generation_message_versions SET invalidated = 1 WHERE message_id = NEW.id;
     END";

pub const NIR1_GENERATION_MESSAGE_UPDATE_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_generation_invalidate_message_update
     AFTER UPDATE OF id, session_id, role, content, metadata, created_at ON chat_messages
     WHEN OLD.id IS NOT NEW.id OR OLD.session_id IS NOT NEW.session_id
       OR OLD.role IS NOT NEW.role OR OLD.content IS NOT NEW.content
       OR OLD.created_at IS NOT NEW.created_at
       OR (CASE WHEN json_valid(OLD.metadata) THEN json_extract(OLD.metadata, '$.thinking_blocks') ELSE NULL END)
          IS NOT (CASE WHEN json_valid(NEW.metadata) THEN json_extract(NEW.metadata, '$.thinking_blocks') ELSE NULL END)
     BEGIN
         UPDATE nir1_generation_message_versions SET invalidated = 1 WHERE message_id IN (OLD.id, NEW.id);
     END";

pub const NIR1_CHAT_INPUT_CAPTURE_NEW_HUMAN_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_chat_input_capture_new_human_invalidate
     AFTER INSERT ON chat_messages
     WHEN NEW.role = 'user'
     BEGIN
         UPDATE nir1_chat_input_captures
            SET state = 'superseded'
          WHERE chat_session_id = NEW.session_id
            AND message_id <> NEW.id
            AND state = 'current';
     END";

pub const NIR1_CHAT_INPUT_CAPTURE_PROJECT_DELETE_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_chat_input_capture_project_delete
     BEFORE DELETE ON projects
     BEGIN
         DELETE FROM nir1_chat_input_captures WHERE project_id = OLD.id;
     END";

pub const NIR1_CHAT_INPUT_CAPTURE_SESSION_DELETE_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_chat_input_capture_session_delete
     BEFORE DELETE ON chat_sessions
     BEGIN
         DELETE FROM nir1_chat_input_captures WHERE chat_session_id = OLD.id;
     END";

pub const NIR1_CHAT_INPUT_CAPTURE_MESSAGE_DELETE_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_chat_input_capture_message_delete
     BEFORE DELETE ON chat_messages
     BEGIN
         DELETE FROM nir1_chat_input_captures WHERE message_id = OLD.id;
     END";

pub const CHAT_MESSAGE_SOURCE_PROVENANCE_DELETE_TRIGGER_SQL: &str =
    "CREATE TRIGGER chat_message_source_provenance_delete
     BEFORE DELETE ON chat_messages
     BEGIN
         UPDATE codex_entries SET source_chat_message_id = NULL WHERE source_chat_message_id = OLD.id;
         UPDATE snippets SET source_chat_message_id = NULL WHERE source_chat_message_id = OLD.id;
     END";

pub const NIR1_CHAT_INPUT_CAPTURE_TRANSITION_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_chat_input_capture_transition_guard
     BEFORE UPDATE ON nir1_chat_input_captures
     WHEN OLD.state <> 'current'
       OR NEW.state NOT IN ('superseded','cancelled','closed')
       OR NEW.capture_id IS NOT OLD.capture_id
       OR NEW.project_id IS NOT OLD.project_id
       OR NEW.chat_session_id IS NOT OLD.chat_session_id
       OR NEW.scene_id IS NOT OLD.scene_id
       OR NEW.submission_id IS NOT OLD.submission_id
       OR NEW.submission_digest IS NOT OLD.submission_digest
       OR NEW.message_id IS NOT OLD.message_id
       OR NEW.message_version_id IS NOT OLD.message_version_id
       OR NEW.owner_json IS NOT OLD.owner_json
       OR NEW.created_at_ms IS NOT OLD.created_at_ms
     BEGIN
         SELECT RAISE(ABORT, 'NIR1_CHAT_CAPTURE_TRANSITION_INVALID');
     END";

pub const NIR1_CHAT_INPUT_SUBMISSION_KEY_UPDATE_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_chat_input_submission_key_no_update
     BEFORE UPDATE ON nir1_chat_input_submission_keys
     BEGIN
         SELECT RAISE(ABORT, 'NIR1_CHAT_SUBMISSION_KEY_IMMUTABLE');
     END";

pub const NIR1_CHAT_INPUT_SUBMISSION_KEY_DELETE_TRIGGER_SQL: &str =
    "CREATE TRIGGER nir1_chat_input_submission_key_no_delete
     BEFORE DELETE ON nir1_chat_input_submission_keys
     BEGIN
         SELECT RAISE(ABORT, 'NIR1_CHAT_SUBMISSION_KEY_IMMUTABLE');
     END";

/// SCHEMA 42 Decision lookup indexes as `(table, index, key columns)`.
/// `narrative_proposal_decisions` had only its primary key, so reading the
/// Decisions of one Revision, or the latest Decision of one Proposal, scanned
/// every Decision in the workspace. The checkpoint and `migrate.rs` share this
/// definition so the installed shape and the probed shape cannot drift. Both
/// are plain lookups: a Revision or Proposal may carry several Decisions.
pub const NARRATIVE_DECISION_LOOKUP_INDEXES: &[(&str, &str, &[&str])] = &[
    (
        "narrative_proposal_decisions",
        "idx_narrative_decisions_revision_proposal",
        &["revision_id", "proposal_id"],
    ),
    (
        "narrative_proposal_decisions",
        "idx_narrative_decisions_proposal_created_id",
        &["proposal_id", "created_at", "id"],
    ),
];

/// 英語 project 用 `_en` FTS 索引の AFTER DELETE trigger を `(trigger 名, 本体表,
/// `_en` 索引表)` で並べたもの。checkpoint と `migrate.rs` が同じ定義を共有する。
///
/// trigger に言語の WHEN（`projects.language` を引く副照会）を付けてはならない。
/// FK の ON DELETE CASCADE は親行（projects／chat_sessions）を先に消してから子行を
/// 消すので、WHEN の副照会が NULL になって trigger が発火せず、`_en` に孤児の行が残る。
/// 本体の rowid が再利用されると次の INSERT が standalone FTS5 の rowid 重複
/// （constraint failed 1555）で失敗し、削除済みの本文も `_en` の shadow に残る。
/// 存在しない rowid の DELETE は無害なので、削除側に言語の guard は要らない。
pub const EN_FTS_DELETE_TRIGGERS: [(&str, &str, &str); 5] = [
    ("codex_fts_en_ad", "codex_entries", "codex_fts_en"),
    ("snippets_fts_en_ad", "snippets", "snippets_fts_en"),
    (
        "chat_messages_fts_en_ad",
        "chat_messages",
        "chat_messages_fts_en",
    ),
    ("tree_nodes_fts_en_ad", "tree_nodes", "tree_nodes_fts_en"),
    (
        "post_effect_annotations_fts_en_ad",
        "post_effect_annotations",
        "post_effect_annotations_fts_en",
    ),
];

/// [`EN_FTS_DELETE_TRIGGERS`] の 1 本分の `CREATE TRIGGER`（guard なし）。
pub fn en_fts_delete_trigger_sql(trigger: &str, base_table: &str, fts_table: &str) -> String {
    format!(
        "CREATE TRIGGER {trigger} AFTER DELETE ON {base_table} \
         BEGIN DELETE FROM {fts_table} WHERE rowid = old.rowid; END"
    )
}

/// `_en` の AFTER DELETE trigger 5 本が、すべて guard なしの現行の形で入っているか。
///
/// SCHEMA 46 のままの in-version repair 用の不変条件。旧 build が guard 付きの形を
/// 入れた DB や、trigger が欠けた DB は偽になり、同版でも full migration が走って
/// 差し替えと孤児の掃除が行われる。読み取りだけで、接続は変更しない。
pub fn has_en_fts_delete_triggers(conn: &Connection) -> anyhow::Result<bool> {
    for (trigger, base_table, fts_table) in en_fts_delete_triggers_for_shape(conn)? {
        let actual: Option<String> = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?1",
                [trigger],
                |row| row.get(0),
            )
            .optional()?;
        let expected = en_fts_delete_trigger_sql(trigger, base_table, fts_table);
        if actual.as_deref().map(compact_sql) != Some(compact_sql(&expected)) {
            return Ok(false);
        }
    }
    Ok(true)
}

pub fn en_fts_delete_triggers_for_shape(
    conn: &Connection,
) -> rusqlite::Result<impl Iterator<Item = (&'static str, &'static str, &'static str)>> {
    // v55 Codex uses the dirty triggers instead of the old English DELETE trigger.
    Ok(EN_FTS_DELETE_TRIGGERS
        .into_iter()
        .skip(usize::from(codex_fts_has_entry_id(conn)?)))
}

pub const CODEX_FTS_V55_DDL: &str = include_str!("codex_fts_v55.sql");
pub const LEGACY_CODEX_FTS_TRIGGERS: [&str; 6] = [
    "codex_fts_ai",
    "codex_fts_ad",
    "codex_fts_au",
    "codex_fts_en_ai",
    "codex_fts_en_ad",
    "codex_fts_en_au",
];
pub const CODEX_FTS_DIRTY_TRIGGERS: [&str; 4] = [
    "codex_fts_dirty_ai",
    "codex_fts_dirty_au",
    "codex_fts_dirty_ad",
    "codex_fts_dirty_project_language",
];

pub fn codex_fts_has_entry_id(conn: &Connection) -> rusqlite::Result<bool> {
    conn.prepare("SELECT 1 FROM pragma_table_info('codex_fts') WHERE name = 'entry_id'")?
        .exists([])
}

pub fn has_v55_codex_fts(conn: &Connection) -> anyhow::Result<bool> {
    let mut lookup =
        conn.prepare("SELECT sql FROM main.sqlite_schema WHERE name = ?1 AND type = ?2")?;
    for name in LEGACY_CODEX_FTS_TRIGGERS {
        if lookup.exists([name, "trigger"])? {
            return Ok(false);
        }
    }
    let mut definitions = CODEX_FTS_V55_DDL
        .trim_end()
        .trim_end_matches(';')
        .split(";\n\n");
    for (name, kind) in ["codex_fts", "codex_fts_en", "codex_fts_dirty"]
        .into_iter()
        .map(|name| (name, "table"))
        .chain(
            CODEX_FTS_DIRTY_TRIGGERS
                .into_iter()
                .map(|name| (name, "trigger")),
        )
    {
        let Some(ddl) = definitions.next() else {
            return Ok(false);
        };
        let actual: Option<String> = lookup
            .query_row([name, kind], |row| row.get(0))
            .optional()?;
        if actual.as_deref().map(compact_sql) != Some(compact_sql(ddl)) {
            return Ok(false);
        }
    }
    Ok(definitions.next().is_none())
}

pub const CHANGE_EVENTS_SCENE_REF_CAPTURE: &str = "change_events_scene_ref_capture";
pub const CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL: &str =
    "CREATE TRIGGER change_events_scene_ref_capture
    AFTER UPDATE OF scene_id ON change_events
    WHEN OLD.scene_id IS NOT NULL AND NEW.scene_id IS NULL AND NEW.scene_ref IS NULL
     AND (OLD.scene_id < '__grimodex_restore_park_' OR OLD.scene_id >= '__grimodex_restore_park`')
    BEGIN
        UPDATE change_events SET scene_ref = OLD.scene_id WHERE id = OLD.id;
    END";

pub fn has_change_events_scene_ref_capture_trigger(conn: &Connection) -> anyhow::Result<bool> {
    let actual: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?1 COLLATE NOCASE",
            [CHANGE_EVENTS_SCENE_REF_CAPTURE],
            |row| row.get(0),
        )
        .optional()?;
    // Compare word by word: the generated schema contract, and the objects an
    // import rebuilds from it, lay the same statement out on one line. Case
    // stays significant, because the park range in the WHEN clause is. Only
    // ASCII whitespace separates words, as it does for SQLite.
    Ok(actual.is_some_and(|sql| {
        sql.split_ascii_whitespace()
            .eq(CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL.split_ascii_whitespace())
    }))
}

fn has_change_events_scene_ref(conn: &Connection) -> anyhow::Result<bool> {
    let column_matches: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('change_events')
                        WHERE name = 'scene_ref' AND upper(type) = 'TEXT' AND \"notnull\" = 0 AND pk = 0)
            AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_list('change_events')
                            WHERE \"from\" = 'scene_ref' COLLATE NOCASE)",
        [],
        |row| row.get(0),
    )?;
    Ok(column_matches && has_change_events_scene_ref_capture_trigger(conn)?)
}

const AI_AUDIT_COLUMNS: &[(&str, &str, bool, i32)] = &[
    ("id", "INTEGER", false, 1),
    ("scope_id", "TEXT", true, 0),
    ("project_id", "TEXT", false, 0),
    ("sequence", "INTEGER", true, 0),
    ("event_id", "TEXT", true, 0),
    ("execution_id", "TEXT", true, 0),
    ("operation_id", "TEXT", true, 0),
    ("parent_execution_id", "TEXT", false, 0),
    ("path_id", "TEXT", true, 0),
    ("event_type", "TEXT", true, 0),
    ("timestamp", "INTEGER", true, 0),
    ("recorded_at", "INTEGER", true, 0),
    ("payload", "TEXT", true, 0),
    ("payload_sha256", "TEXT", true, 0),
    ("prev_hash", "TEXT", true, 0),
    ("hash", "TEXT", true, 0),
];

const AI_AUDIT_INDEXES: &[(&str, bool, &[&str])] = &[
    ("uq_ai_audit_scope_seq", true, &["scope_id", "sequence"]),
    ("uq_ai_audit_scope_event", true, &["scope_id", "event_id"]),
    (
        "idx_ai_audit_scope_execution",
        false,
        &["scope_id", "execution_id", "sequence"],
    ),
    (
        "idx_ai_audit_scope_execution_event_type",
        false,
        &["scope_id", "execution_id", "event_type"],
    ),
    (
        "idx_ai_audit_scope_operation",
        false,
        &["scope_id", "operation_id", "sequence"],
    ),
    (
        "idx_ai_audit_scope_timestamp",
        false,
        &["scope_id", "timestamp", "sequence"],
    ),
];

/// Whether a released v2 workspace already satisfies every migration added
/// after v2 and can therefore use the v3 open fast path without a schema write.
///
/// This function never mutates the connection. A `false` result asks the
/// caller to run the full idempotent migration; query failures remain errors so
/// corruption is not mistaken for an old-but-repairable schema.
pub fn is_converged_v2_workspace_schema(conn: &Connection) -> anyhow::Result<bool> {
    // The v2 → v3 marker-only fast path is frozen to schema 3. Schema 4+ must
    // run the full migrator so Native-owned tables (e.g. narrative_runtime_policy)
    // are created before the marker advances.
    if SCHEMA_VERSION != 3 || PREVIOUS_COMPATIBLE_TARGET_SCHEMA_VERSION != 3 {
        return Ok(false);
    }
    let user_version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if user_version != 2 {
        return Ok(false);
    }

    has_v3_physical_invariants(conn)
}

/// Whether a workspace carrying the immediately previous marker already
/// satisfies every current physical invariant and can therefore retain write
/// access while the desktop has not yet advanced the marker.
///
/// This function never mutates the connection. A `false` result asks the
/// caller to run the full idempotent migration; query failures remain errors so
/// corruption is not mistaken for an old-but-repairable schema.
pub fn is_previous_workspace_schema_write_compatible(conn: &Connection) -> anyhow::Result<bool> {
    // Fail closed after the next schema bump. The compatibility predicate must
    // always be reviewed together with the new physical checkpoint.
    if SCHEMA_VERSION != PREVIOUS_COMPATIBLE_TARGET_SCHEMA_VERSION {
        return Ok(false);
    }
    let user_version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if user_version != PREVIOUS_COMPATIBLE_SCHEMA_VERSION {
        return Ok(false);
    }

    has_current_schema_checkpoint_invariants(conn)
}

/// Compatibility wrapper used by older call sites／tests that still name the
/// v3 checkpoint explicitly.
pub fn has_v3_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    has_v3_physical_invariants(conn)
}

/// Physical schema and data repairs introduced after v2 that every current
/// schema must still satisfy.
pub fn has_v3_physical_invariants(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "ai_audit_events",
        "post_effect_runs",
        "post_effect_annotations",
        "editor_stickies",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }

    let audit_columns = table_columns(conn, "ai_audit_events")?;
    if audit_columns.len() != AI_AUDIT_COLUMNS.len()
        || audit_columns
            .iter()
            .zip(AI_AUDIT_COLUMNS)
            .any(|(actual, expected)| {
                actual.name != expected.0
                    || actual.declared_type != expected.1
                    || actual.not_null != expected.2
                    || actual.default.is_some()
                    || actual.primary_key != expected.3
            })
    {
        return Ok(false);
    }

    let create_sql = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_audit_events'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )?
        .unwrap_or_default();
    let compact_sql = compact_sql(&create_sql);
    if !compact_sql.contains("idintegerprimarykeyautoincrement")
        || !compact_sql.contains(
            "check((scope_id='workspace'andproject_idisnull)or(project_idisnotnullandscope_id='project:'||project_id))",
        )
    {
        return Ok(false);
    }

    for (name, expected_unique, expected_columns) in AI_AUDIT_INDEXES {
        let properties = conn
            .query_row(
                "SELECT \"unique\", partial
                   FROM pragma_index_list('ai_audit_events')
                  WHERE name = ?1",
                [*name],
                |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
            )
            .optional()?;
        if properties != Some((*expected_unique, false))
            || index_columns(conn, name)? != *expected_columns
        {
            return Ok(false);
        }
    }

    let has_foreign_key: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1
              FROM pragma_foreign_key_list('ai_audit_events')
        )",
        [],
        |row| row.get(0),
    )?;
    if has_foreign_key {
        return Ok(false);
    }

    let has_unrepaired_live_comment: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1
              FROM post_effect_annotations AS annotation
              JOIN post_effect_runs AS run ON run.id = annotation.run_id
             WHERE annotation.category = 'pseudo_comment'
               AND run.prompt_version = 'pseudo_comment_live_v1.0'
               AND COALESCE(
                     CASE
                       WHEN json_valid(annotation.metadata)
                       THEN json_extract(annotation.metadata, '$.live')
                       ELSE NULL
                     END,
                     0
                   ) != 1
             LIMIT 1
        )",
        [],
        |row| row.get(0),
    )?;

    Ok(!has_unrepaired_live_comment)
}

/// SCHEMA 4 checkpoint: Native-owned Narrative runtime policy singleton.
///
/// Does **not** chain to v3 inside itself; callers that need the full stack
/// must invoke [`has_v3_physical_invariants`] (or a later checkpoint that does).
pub fn has_v4_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_runtime_policy")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "narrative_runtime_policy")?;
    // INTEGER PRIMARY KEY reports notnull=0 in pragma_table_info even though it
    // is never NULL; match SQLite's physical report rather than SQL intent.
    let expected = [
        ("singleton_id", "INTEGER", false, 1),
        ("runtime_mode", "TEXT", true, 0),
        ("maintenance_enabled", "INTEGER", true, 0),
        ("generic_import_enabled", "INTEGER", true, 0),
        ("background_ai_enabled", "INTEGER", true, 0),
        ("version", "INTEGER", true, 0),
    ];
    if columns.len() != expected.len() {
        return Ok(false);
    }
    for (actual, (name, ty, not_null, pk)) in columns.iter().zip(expected) {
        if actual.name != name
            || actual.declared_type != ty
            || actual.not_null != not_null
            || actual.primary_key != pk
        {
            return Ok(false);
        }
    }
    let singleton: i64 = conn.query_row(
        "SELECT COUNT(*) FROM narrative_runtime_policy WHERE singleton_id = 1",
        [],
        |row| row.get(0),
    )?;
    Ok(singleton == 1)
}

/// SCHEMA 5 checkpoint: durable Detail semantic bindings on top of every v4
/// (runtime policy) invariant.
pub fn has_v5_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v4_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    if !table_exists(conn, "codex_detail_semantic_bindings")? {
        return Ok(false);
    }

    let columns = table_columns(conn, "codex_detail_semantic_bindings")?;
    let expected = [
        ("id", "TEXT", false, None, 1),
        ("project_id", "TEXT", true, None, 0),
        ("definition_id", "TEXT", true, None, 0),
        ("facet_key", "TEXT", true, None, 0),
        ("projection_kind", "TEXT", true, None, 0),
        ("temporal_policy", "TEXT", true, None, 0),
        ("source", "TEXT", true, None, 0),
        ("confirmed", "INTEGER", true, Some("0"), 0),
        ("version", "INTEGER", true, Some("0"), 0),
        ("created_at", "TEXT", true, Some("datetime('now')"), 0),
        ("updated_at", "TEXT", true, Some("datetime('now')"), 0),
    ];
    if columns.len() != expected.len()
        || columns.iter().zip(expected).any(|(actual, expected)| {
            actual.name != expected.0
                || actual.declared_type != expected.1
                || actual.not_null != expected.2
                || actual.default.as_deref() != expected.3
                || actual.primary_key != expected.4
        })
    {
        return Ok(false);
    }

    for (name, unique, expected_columns) in [
        (
            "uq_codex_detail_semantic_binding_definition_facet",
            true,
            &["definition_id", "facet_key"][..],
        ),
        (
            "idx_codex_detail_semantic_bindings_project_facet",
            false,
            &["project_id", "facet_key"][..],
        ),
    ] {
        let properties = conn
            .query_row(
                "SELECT \"unique\", partial
                   FROM pragma_index_list('codex_detail_semantic_bindings')
                  WHERE name = ?1",
                [name],
                |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
            )
            .optional()?;
        if properties != Some((unique, false)) || index_columns(conn, name)? != expected_columns {
            return Ok(false);
        }
    }

    let owner_index = conn
        .query_row(
            "SELECT \"unique\", partial
               FROM pragma_index_list('codex_detail_definitions')
              WHERE name = 'uq_codex_detail_defs_project_id'",
            [],
            |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
        )
        .optional()?;
    if owner_index != Some((true, false))
        || index_columns(conn, "uq_codex_detail_defs_project_id")? != ["project_id", "id"]
    {
        return Ok(false);
    }

    let create_sql = conn
        .query_row(
            "SELECT sql FROM sqlite_master
              WHERE type = 'table' AND name = 'codex_detail_semantic_bindings'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )?
        .unwrap_or_default();
    let compact = compact_sql(&create_sql);
    for required in [
        "check(projection_kindin('scalar-text','summary-text','enum','entity-reference'))",
        "check(temporal_policyin('base-only','phase-on-durable-change','base-and-phase','derived','manual-only'))",
        "check(sourcein('preset','user','reviewed-ai'))",
        "check(confirmedin(0,1))",
        "check(version>=0)",
        "project_idtextnotnullreferencesprojects(id)ondeletecascade",
        "foreignkey(project_id,definition_id)referencescodex_detail_definitions(project_id,id)ondeletecascade",
    ] {
        if !compact.contains(required) {
            return Ok(false);
        }
    }

    Ok(true)
}

/// SCHEMA 6 checkpoint: Calendar OCC token on top of every v5 invariant.
pub fn has_v6_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v5_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    if !table_exists(conn, "project_calendar")? {
        return Ok(false);
    }

    let columns = table_columns(conn, "project_calendar")?;
    Ok(columns.iter().any(|column| {
        column.name == "version"
            && column.declared_type == "INTEGER"
            && column.not_null
            && column.default.as_deref() == Some("0")
            && column.primary_key == 0
    }))
}

/// SCHEMA 7 checkpoint: Narrative Extraction persistence on top of every v6
/// invariant.
pub fn has_v7_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v6_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    Ok(table_exists(conn, "narrative_extraction_runs")?
        && table_exists(conn, "narrative_proposals")?
        && table_exists(conn, "narrative_apply_commits")?)
}

/// SCHEMA 8 checkpoint: Codex relation directionality / semantic_key / version.
pub fn has_v8_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v7_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    if !table_exists(conn, "codex_relations")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "codex_relations")?;
    let has_directionality = columns.iter().any(|column| {
        column.name == "directionality" && column.declared_type == "TEXT" && column.not_null
    });
    let has_inverse_label = columns.iter().any(|column| column.name == "inverse_label");
    let has_semantic_key = columns.iter().any(|column| {
        column.name == "semantic_key" && column.declared_type == "TEXT" && column.not_null
    });
    let has_version = columns.iter().any(|column| {
        column.name == "version"
            && column.declared_type == "INTEGER"
            && column.not_null
            && column.default.as_deref() == Some("1")
    });
    Ok(has_directionality && has_inverse_label && has_semantic_key && has_version)
}

/// SCHEMA 9 checkpoint: Detail Definition / Detail Value OCC columns on top of
/// every v8 invariant.
pub fn has_v9_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v8_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    if !table_exists(conn, "codex_detail_definitions")?
        || !table_exists(conn, "codex_detail_values")?
    {
        return Ok(false);
    }
    let definitions = table_columns(conn, "codex_detail_definitions")?;
    let values = table_columns(conn, "codex_detail_values")?;
    Ok(has_occ_integer_column(&definitions, "version")
        && has_timestamp_text_column(&definitions, "updated_at")
        && has_occ_integer_column(&values, "version")
        && has_timestamp_text_column(&values, "created_at")
        && has_timestamp_text_column(&values, "updated_at"))
}

/// SCHEMA 10 checkpoint: Temporal Constraint Graph persistence tables on top
/// of every v9 invariant.
pub fn has_v10_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v9_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    for table in [
        "narrative_temporal_nodes",
        "narrative_temporal_constraints",
        "narrative_temporal_projections",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }
    let nodes = table_columns(conn, "narrative_temporal_nodes")?;
    let constraints = table_columns(conn, "narrative_temporal_constraints")?;
    let projections = table_columns(conn, "narrative_temporal_projections")?;
    Ok(has_occ_integer_column(&nodes, "version")
        && has_timestamp_text_column(&nodes, "created_at")
        && has_timestamp_text_column(&nodes, "updated_at")
        && has_occ_integer_column(&constraints, "version")
        && has_timestamp_text_column(&constraints, "created_at")
        && has_timestamp_text_column(&constraints, "updated_at")
        && has_occ_integer_column(&projections, "version")
        && has_timestamp_text_column(&projections, "created_at")
        && has_timestamp_text_column(&projections, "updated_at"))
}

/// SCHEMA 11 checkpoint: Plot Thread OCC on top of every v10 invariant.
pub fn has_v11_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v10_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    let threads = table_columns(conn, "plot_threads")?;
    let links = table_columns(conn, "plot_thread_scene_links")?;
    let branches = table_columns(conn, "plot_thread_branches")?;
    Ok(has_occ_integer_column(&threads, "version")
        && has_occ_integer_column(&links, "version")
        && has_text_column(&links, "semantic_key")
        && has_occ_integer_column(&branches, "version")
        && has_text_column(&branches, "semantic_key"))
}

/// SCHEMA 12 checkpoint: Foreshadow Setup/Payoff aggregate tables with root OCC
/// on top of every v11 invariant.
pub fn has_v12_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v11_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    for table in [
        "foreshadows",
        "foreshadow_setups",
        "foreshadow_payoffs",
        "foreshadow_setup_payoff_links",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }

    let foreshadows = table_columns(conn, "foreshadows")?;
    let setups = table_columns(conn, "foreshadow_setups")?;
    let payoffs = table_columns(conn, "foreshadow_payoffs")?;
    let links = table_columns(conn, "foreshadow_setup_payoff_links")?;

    let has_column = |columns: &[ColumnShape], name: &str, declared_type: &str| {
        columns
            .iter()
            .any(|column| column.name == name && column.declared_type == declared_type)
    };

    Ok(has_occ_integer_column(&foreshadows, "version")
        && has_column(&foreshadows, "mechanism", "TEXT")
        && has_text_column(&setups, "role")
        && has_text_column(&setups, "semantic_key")
        && [
            "id",
            "foreshadow_id",
            "scene_id",
            "from_pos",
            "to_pos",
            "role",
            "confirmed",
            "is_primary",
            "attribution",
            "ai_rationale",
            "is_orphan",
            "evidence_anchor_id",
            "semantic_key",
            "created_at",
            "updated_at",
        ]
        .iter()
        .all(|name| payoffs.iter().any(|column| column.name == *name))
        && [
            "foreshadow_id",
            "setup_id",
            "payoff_id",
            "bridge_kind",
            "explanation",
            "created_at",
        ]
        .iter()
        .all(|name| links.iter().any(|column| column.name == *name)))
}

/// SCHEMA 13 checkpoint: Import Session persistence on top of every v12
/// invariant.
pub fn has_v13_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v12_checkpoint_invariants(conn)? {
        return Ok(false);
    }
    if !table_exists(conn, "import_sessions")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "import_sessions")?;
    Ok([
        "id",
        "state",
        "target_json",
        "extraction_run_ids_json",
        "proposal_set_ids_json",
        "version",
        "created_at",
        "updated_at",
    ]
    .iter()
    .all(|name| columns.iter().any(|column| column.name == *name)))
}

/// Whether the live DB satisfies every checkpoint invariant for the *current*
/// [`SCHEMA_VERSION`]. Version 23 adds the Gate C2-01 Semantic Build Graph
/// (Dependency Edge / Edge State / Consumer Freshness / Application
/// Contribution / Finding Observation / Attention / Semantic Epoch tables),
/// per-entity Run/Task/Attempt status CHECK constraints, and Change Feed
/// consumer cursor reservation columns, while preserving the version 22
/// Foundation schema and every Gate B invariant through v20. Version 24 adds
/// the Gate C2 Run Kind Policy's Semantic Index metadata and Repair lease
/// tables, Dependency Edge State / Consumer Freshness baseline-digest
/// columns for Verify, and widens the Run `run_kind` CHECK to admit
/// `dependency-verify`/`dependency-repair`. Version 28 rewrites Application
/// Contribution target identities into the ratified Object Addressing
/// vocabulary; it changes no table, column, or constraint, so it adds no
/// physical invariant of its own — only the version guard below moves.
/// Version 30 records on each Dependency Edge the Run that declared it, so
/// resolving a `snapshot:<runId>` Source no longer depends on the Consumer
/// key happening to be a Run id. Version 31 adds the bundled Finding Rule
/// identity/digest columns and append-only lifecycle records. Version 32
/// re-keys legacy Backfill Run Edges onto Application Consumers and records
/// the completion marker only after every project passes preflight. Version
/// 33 adds sealed Dependency declaration sets, immutable entries, and
/// optimistic Consumer heads for the NIR-0 D1 storage boundary. Version 34
/// adds C2A's durable stage audit metadata and the structural V2 lineage
/// monotonicity guard. SCHEMA 34 also carries an in-version repair that
/// atomically projects non-empty body creation baselines from the canonical
/// Narrative Change Feed lifecycle event. Version 35 adds NIR-1's semantic
/// index storage. Version 36 adds the NIR-1 A1 scene-scope authority storage
/// and its pre-A1 compatibility backfill boundary. Version 37 adds NIR-1
/// generation attempts and immutable message/input qualification references.
/// Version 38 adds a current Human submission capture; it never backfills
/// legacy chat rows into current-turn authority. Version 39 adds durable,
/// append-only submission-key tombstones so deletion cannot reopen a retry ID.
/// Version 40 atomically retires prior current captures when any Human chat row
/// is inserted, including inserts from another WAL connection. Version 41
/// replaces capture parent cascades with exact Native-owned delete triggers and
/// RESTRICT foreign keys so ordinary renderer chat deletion cannot be denied
/// by the protected capture authorizer. Version 42 adds the plain
/// [`NARRATIVE_DECISION_LOOKUP_INDEXES`] without changing any table, column
/// or row, so Decision reads for one Revision or Proposal stop scanning the
/// workspace. Version 43 adds the two nullable Scene body declaration columns
/// ([`SCENE_BODY_DECLARATION_COLUMNS`]) to `narrative_scene_scope_bindings`; it
/// never promotes or backfills an existing row. Version 44 adds the project
/// Scene Scope default table (`narrative_scope_project_defaults`, SDEF/1); no
/// existing project gets a row. Version 45 has no DDL: it releases the cursor
/// reservation of a Freshness Run that a publication guard race dead-lettered
/// (DR-JF-9 M1), a data repair carried by the marker-only step and the full
/// migration, so the checkpoint here is the same physical shape as version 44.
/// Version 46 adds the write clock (`grimodex_write_clock`), the database
/// lineage row, and one AFTER INSERT/UPDATE/DELETE trigger per real table
/// ([`crate::write_clock`]); it never touches an existing table or row.
/// SCHEMA 46 also carries an in-version repair of the `_en` FTS AFTER DELETE
/// triggers ([`EN_FTS_DELETE_TRIGGERS`]): the language guard they once had is
/// gone, and the repair sweeps the orphaned `_en` rows the guard left behind.
/// Version 47 adds six closed Mastra memory tables and their cascade edges.
/// Version 48 adds the five immutable ERM tables (DR-M3-39).
/// Version 49 records repaired Chronicle events and completion of the date migration.
/// Version 50 adds the closed durable AgentRun and Interaction tables (DR-A3).
/// Version 51 binds private Mastra step parts to their Run, project, and session.
/// Version 52 adds the three session work tables (DR-RB-1).
/// Version 53 extends the immutable identity rule CHECKs (DR-M3-50).
/// v54 は構造の健全性の現在状態と変更履歴を追加する。
/// v55 は Codex の自前 FTS と dirty 表を追加する。
/// v56 は Codex の状態履歴と専用の写しを追加する。
/// v57 は Codex 文脈の文と消去の印を追加する。
/// v58 は出来事の日付の由来と時間軸が未確定の前後関係を追加する。
/// v59 はゴミ箱の紐づけの控え・復元の対応・保留の表を追加する。
/// v60 は場面を指定せずに置けるプロットの予定を追加する。
/// v61 は場面と出来事の結びに種類を追加する。
/// v62 は関係に分類と付けた主体を追加する。
pub fn has_current_schema_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    let relations = table_columns(conn, "codex_relations")?;
    Ok(has_v59_checkpoint_invariants(conn)?
        && has_plot_thread_plan_storage(conn)?
        && ["category", "category_source"].iter().all(|name| {
            relations.iter().any(|column| {
                column.name == *name
                    && column.declared_type == "TEXT"
                    && !column.not_null
                    && column.default.is_none()
            })
        })
        && table_columns(conn, "scene_events")?.iter().any(|column| {
            column.name == "kind"
                && column.declared_type == "TEXT"
                && column.not_null
                && column.default.as_deref() == Some("'unclassified'")
        }))
}

pub fn has_v59_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    Ok(has_v58_checkpoint_invariants(conn)? && has_trash_link_storage(conn)?)
}

pub const PLOT_PHASE_TYPES: [&str; 5] = ["introduce", "develop", "turn", "climax", "resolve"];

pub fn plot_thread_plans_ddl() -> String {
    format!(
        "CREATE TABLE IF NOT EXISTS plot_thread_plans (
            id TEXT PRIMARY KEY NOT NULL,
            thread_id TEXT NOT NULL REFERENCES plot_threads(id) ON DELETE CASCADE,
            note TEXT NOT NULL DEFAULT '',
            phase_type TEXT CHECK(phase_type IN ('{}')),
            after_node_id TEXT REFERENCES tree_nodes(id) ON DELETE SET NULL,
            sort_order TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )",
        PLOT_PHASE_TYPES.join("','")
    )
}

pub fn has_plot_thread_plan_storage(conn: &Connection) -> anyhow::Result<bool> {
    Ok(table_exists(conn, "plot_thread_plans")?
        && table_sql(conn, "plot_thread_plans")?
            .split_ascii_whitespace()
            .eq(plot_thread_plans_ddl()
                .replacen(" IF NOT EXISTS", "", 1)
                .split_ascii_whitespace())
        && has_plain_query_indexes(
            conn,
            &[(
                "plot_thread_plans",
                "idx_plot_thread_plans_thread",
                &["thread_id", "sort_order", "id"],
            )],
        )?)
}

pub fn has_v58_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    // v57 から呼ぶ write clock 検査は新しい実表の trigger も対象にする。
    Ok(has_v57_checkpoint_invariants(conn)?
        && table_columns(conn, "events")?
            .iter()
            .any(|col| col.name == "date_origin")
        && has_author_order_storage(conn)?)
}

pub fn has_v57_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    Ok(has_v56_checkpoint_invariants_without_author_column(conn)?
        && has_author_reveal_scene_column(conn)?
        && has_codex_context_storage(conn)?)
}

pub const TRASH_LINK_TABLES: [(&str, &str); 3] = [
    (
        "trash_link_snapshots",
        "CREATE TABLE IF NOT EXISTS trash_link_snapshots (
        receipt_id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        original_id TEXT NOT NULL,
        item_id TEXT UNIQUE REFERENCES trash_items(id) ON DELETE CASCADE,
        journal_id TEXT,
        rows_json TEXT NOT NULL,
        created_at TEXT NOT NULL
    )",
    ),
    (
        "trash_restored_ids",
        "CREATE TABLE IF NOT EXISTS trash_restored_ids (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        original_id TEXT NOT NULL,
        new_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        receipt_id TEXT,
        wrote_links INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project_id, kind, new_id)
    )",
    ),
    (
        "trash_pending_links",
        "CREATE TABLE IF NOT EXISTS trash_pending_links (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        original_id TEXT NOT NULL,
        rows_json TEXT NOT NULL,
        created_at TEXT NOT NULL
    )",
    ),
];

pub fn has_trash_link_storage(conn: &Connection) -> anyhow::Result<bool> {
    for (table, ddl) in TRASH_LINK_TABLES {
        if !table_exists(conn, table)?
            || !table_sql(conn, table)?.split_ascii_whitespace().eq(ddl
                .replacen(" IF NOT EXISTS", "", 1)
                .split_ascii_whitespace())
        {
            return Ok(false);
        }
    }
    Ok(true)
}

pub const CODEX_CONTEXT_TABLES: [&str; 2] = [
    "narrative_codex_context_texts",
    "narrative_codex_context_clear_marks",
];
pub const NARRATIVE_CODEX_CONTEXT_V57_DDL: &str = include_str!("narrative_codex_context_v57.sql");
pub const NARRATIVE_AUTHOR_ORDERS_V58_DDL: &str = include_str!("narrative_author_orders_v58.sql");

fn has_author_order_storage(conn: &Connection) -> anyhow::Result<bool> {
    const TABLE: &str = "narrative_author_orders";
    const UNIQUE: &str = "uq_narrative_author_orders_semantic_key";
    let names = [
        "order_id",
        "project_id",
        "before_kind",
        "before_id",
        "after_kind",
        "after_id",
        "relation",
        "semantic_key",
        "saved_mark",
        "row_version",
        "created_at",
    ];
    let columns = table_columns(conn, TABLE)?;
    if columns.len() != names.len() || !table_exists(conn, TABLE)? {
        return Ok(false);
    }
    for (col, name) in columns.iter().zip(names) {
        let default = match name {
            "relation" => Some("'before'"),
            "saved_mark" => Some("'undetermined'"),
            "row_version" => Some("0"),
            _ => None,
        };
        let ty = if name == "row_version" {
            "INTEGER"
        } else {
            "TEXT"
        };
        let primary = name == "order_id";
        if col.name != name
            || col.declared_type != ty
            || !col.not_null
            || col.primary_key != i32::from(primary)
            || col.default.as_deref() != default
        {
            return Ok(false);
        }
    }
    Ok(foreign_key_rows(conn, TABLE)?.len() == 1
        && foreign_key_matches(conn, TABLE, "project_id", "projects", "id")?
        && conn
            .prepare(
                "SELECT 1 FROM pragma_index_list(?1) WHERE name=?2 AND [unique]=1 AND partial=0",
            )?
            .exists([TABLE, UNIQUE])?
        && index_columns(conn, UNIQUE)? == ["project_id", "semantic_key"])
}

fn has_codex_context_storage(conn: &Connection) -> anyhow::Result<bool> {
    let [texts, marks] = CODEX_CONTEXT_TABLES;
    for (table, names, keys) in [
        (
            texts,
            &[
                "project_id",
                "run_id",
                "task_id",
                "call_ordinal",
                "item_ordinal",
                "field_name",
                "extraction_kind",
                "text_kind",
                "codex_entry_id",
                "field_text",
                "field_digest",
                "cleared_at",
                "created_at",
            ][..],
            6,
        ),
        (
            marks,
            &[
                "project_id",
                "scope_kind",
                "scope_id",
                "clear_seq",
                "cleared_at",
            ][..],
            3,
        ),
    ] {
        let columns = table_columns(conn, table)?;
        if columns.len() != names.len() || !table_exists(conn, table)? {
            return Ok(false);
        }
        for (i, (col, &name)) in columns.iter().zip(names).enumerate() {
            let ty = match name {
                "call_ordinal" | "item_ordinal" | "clear_seq" => "INTEGER",
                _ => "TEXT",
            };
            let nullable =
                table == texts && matches!(name, "field_text" | "field_digest" | "cleared_at");
            let pk = if i < keys { (i + 1) as i32 } else { 0 };
            if col.name != name
                || col.declared_type != ty
                || col.not_null == nullable
                || col.primary_key != pk
                || col.default.is_some()
            {
                return Ok(false);
            }
        }
        if foreign_key_rows(conn, table)?.len() != if table == texts { 3 } else { 1 }
            || !foreign_key_matches(conn, table, "project_id", "projects", "id")?
        {
            return Ok(false);
        }
    }
    Ok(
        foreign_key_matches(conn, texts, "run_id", "narrative_extraction_runs", "id")?
            && foreign_key_matches(conn, texts, "task_id", "narrative_extraction_tasks", "id")?
            && has_plain_query_indexes(
                conn,
                &[
                    (
                        texts,
                        "idx_narrative_codex_context_texts_entry",
                        &["project_id", "codex_entry_id"],
                    ),
                    (
                        texts,
                        "idx_narrative_codex_context_texts_run",
                        &["project_id", "run_id"],
                    ),
                ],
            )?,
    )
}

/// 版 56 の差分移行用。後から加わった作者の開示場面の列の有無だけは問わない。
pub fn has_v56_checkpoint_invariants_without_author_column(
    conn: &Connection,
) -> anyhow::Result<bool> {
    Ok(
        crate::codex_state_storage::has_v56_codex_state_storage(conn)?
            && has_v55_schema_checkpoint_invariants(conn)?,
    )
}

/// 作者の開示の場面の列（events.author_reveal_scene_id）。版 56 の DB にも後から足す列なので、
/// 版が 56 でも列が無ければ早道を外し、冪等な DDL（migrate の add_column_if_missing）で足す。
pub fn has_author_reveal_scene_column(conn: &Connection) -> anyhow::Result<bool> {
    Ok(table_columns(conn, "events")?
        .iter()
        .any(|column| column.name == "author_reveal_scene_id"))
}

pub fn has_v55_schema_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    Ok(has_v55_codex_fts(conn)?
        && has_v54_structure_health_storage(conn)?
        && has_v53_common_invariants(conn)?)
}

pub fn has_v54_schema_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    Ok(has_v54_structure_health_storage(conn)? && has_v53_schema_checkpoint_invariants(conn)?)
}

/// 健全な v53 は旧マイグレーションのデータ修復を再実行せずに更新できる。
pub fn has_v53_schema_checkpoint_invariants(conn: &Connection) -> anyhow::Result<bool> {
    Ok(!codex_fts_has_entry_id(conn)? && has_v53_common_invariants(conn)?)
}

pub fn has_v53_common_invariants(conn: &Connection) -> anyhow::Result<bool> {
    Ok(has_v3_physical_invariants(conn)?
        && has_v13_checkpoint_invariants(conn)?
        && table_exists(conn, "import_captures")?
        && has_v15_prepared_commit_columns(conn)?
        && has_v16_scene_event_incarnation_column(conn)?
        && has_v17_reconciliation_envelope_columns(conn)?
        && has_v18_projection_freshness_columns(conn)?
        && has_v19_field_authority_columns(conn)?
        && has_v20_retraction_columns(conn)?
        && has_v21_change_feed_columns(conn)?
        && has_v22_change_feed_writer_correlation(conn)?
        && has_change_feed_object_heads(conn)?
        && has_v23_semantic_build_graph_tables(conn)?
        && has_v23_execution_state_check_constraints(conn)?
        && has_v23_change_cursor_reservation_columns(conn)?
        && has_v24_run_kind_policy_tables(conn)?
        && has_v25_attention_occ_columns(conn)?
        && has_v26_run_request_identity_columns(conn)?
        && has_v27_repair_lease_run_binding(conn)?
        && has_v30_dependency_edge_owning_run_column(conn)?
        && has_v31_finding_identity_columns(conn)?
        && has_c2_finding_identity_data_migration_marker(conn)?
        // SCHEMA 28 carries a data migration, so without this both of
        // `migrate_impl`'s fast paths skip it: see
        // `has_c2_identity_data_migration_marker`. This supersedes the
        // row-shape probe this branch briefly carried -- see that function
        // for why current rows cannot answer the question.
        && has_c2_identity_data_migration_marker(conn)?
        // Gate C2-2's Consumer grain re-key is a data migration too, and the
        // same fast paths would skip it.
        && has_c2_consumer_grain_data_migration_marker(conn)?
        // Gate C2-ZB's Application re-key is a data migration too. Its
        // marker is written last inside the schema-owned savepoint.
        && has_c2_application_rekey_data_migration_marker(conn)?
        // D1 stores only complete, sealed Dependency declaration sets. The
        // physical shape is checked here before the schema marker advances;
        // V2 remains a non-authoritative shadow until a later cutover lane.
        && has_v33_dependency_declaration_storage(conn)?
        && has_v34_c2a_stage_storage(conn)?
        && has_v35_nir1_index_storage(conn)?
        && has_v36_scene_scope_storage(conn)?
        && has_v43_scene_body_declaration_columns(conn)?
        && has_v44_scene_scope_project_default_storage(conn)?
        && has_v37_generation_storage(conn)?
        && has_v38_current_human_capture_storage(conn)?
        && has_v39_chat_input_submission_key_storage(conn)?
        && has_v40_chat_input_capture_new_human_trigger(conn)?
        && has_v41_chat_input_capture_lifecycle(conn)?
        && has_plain_query_indexes(conn, NARRATIVE_DECISION_LOOKUP_INDEXES)?
        && has_current_query_indexes(conn)?
        // The durable wake outbox and the V2 pointer monotonicity guard ship
        // as an in-version repair of SCHEMA 34: their absence forces a full
        // idempotent DDL replay rather than a version bump.
        && table_exists(conn, "narrative_maintenance_wake_outbox")?
        && has_timelapse_creation_baseline_triggers(conn)?
        // `_en` FTS の AFTER DELETE trigger は guard なしの現行の形でなければならない。
        // SCHEMA 46 のままの in-version repair で、guard 付きの旧形（cascade 削除で
        // 孤児の索引行が残る）の DB は偽になり、full migration が差し替えと孤児の掃除を
        // 1 つの savepoint で行う。版を上げないので、旧 build でも開ける。
        && has_en_fts_delete_triggers(conn)?
        // Version 46 (DR-DBC-3): the write clock, its lineage row, and one exact
        // AFTER INSERT/UPDATE/DELETE trigger set per real table. Required at the
        // previous marker too, so a marker-only 45 -> 46 step cannot skip the
        // install and an MCP process stays read-only on a DB missing a trigger.
        && crate::write_clock::has_v46_write_clock(conn)?
        && has_v47_mastra_memory_storage(conn)?
        // SCHEMA 48 / DR-M3-39: all five immutable ERM tables, their exact
        // column names, lookup indexes, and unconditional UPDATE guards must
        // exist before either open fast path can advance the marker.
        && has_v48_identity_correction_storage(conn)?
        && has_chronicle_date_migration_marker(conn)?
        && has_chronicle_date_migration_table(conn)?
        && has_v50_agent_run_storage(conn)?
        && has_v51_mastra_step_storage(conn)?
        && has_v52_session_work_storage(conn)?
        && has_v53_identity_correction_rule_checks(conn)?
        && has_identity_correction_application_rule_fk(conn)?
        && has_change_events_scene_ref(conn)?
        && change_event_scene_ref_repair_settled(conn, CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION)?)
}

pub const STRUCTURE_HEALTH_FINDINGS: &str = "narrative_structure_health_findings";
pub const STRUCTURE_HEALTH_CHANGES: &str = "narrative_structure_health_changes";
pub const STRUCTURE_HEALTH_V54_DDL: &str = include_str!("structure_health_v54.sql");

fn has_v54_structure_health_storage(conn: &Connection) -> anyhow::Result<bool> {
    let mut query =
        conn.prepare("SELECT sql FROM main.sqlite_schema WHERE type = ?1 AND name = ?2")?;
    let mut definitions = STRUCTURE_HEALTH_V54_DDL.split_terminator(';');
    for (kind, name) in [
        ("table", STRUCTURE_HEALTH_FINDINGS),
        ("table", STRUCTURE_HEALTH_CHANGES),
        ("index", "idx_narrative_structure_health_findings_state"),
    ] {
        let Some(ddl) = definitions.next() else {
            return Ok(false);
        };
        // 移植時の索引再生成で空白は変わる。CHECK のリテラルの大文字小文字は維持する。
        let expected = ddl.trim().replacen(" IF NOT EXISTS", "", 1);
        let actual: Option<String> = query.query_row([kind, name], |row| row.get(0)).optional()?;
        if !actual.is_some_and(|sql| sql.split_whitespace().eq(expected.split_whitespace())) {
            return Ok(false);
        }
    }
    Ok(definitions.all(|ddl| ddl.trim().is_empty()))
}

pub const CHANGE_EVENTS_SCENE_REF_REPAIR_ID: &str = "change-events-scene-ref-repair";
pub const CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID: &str =
    "change-events-scene-ref-repair-incomplete";
pub const CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION: i64 = 1;

pub fn change_event_scene_ref_repair_settled(
    conn: &Connection,
    required: i64,
) -> anyhow::Result<bool> {
    if !table_exists(conn, "schema_data_migrations")? {
        return Ok(false);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM schema_data_migrations
                        WHERE migration_id IN (?1, ?2) AND contract_version >= ?3)",
        (
            CHANGE_EVENTS_SCENE_REF_REPAIR_ID,
            CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID,
            required,
        ),
        |row| row.get(0),
    )?)
}

pub const CHRONICLE_DATE_MIGRATION_ID: &str = "chronicle-event-date-v49";

pub fn has_chronicle_date_migration_marker(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "schema_data_migrations")? {
        return Ok(false);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM schema_data_migrations
                        WHERE migration_id = ?1 AND contract_version = 1)",
        [CHRONICLE_DATE_MIGRATION_ID],
        |row| row.get(0),
    )?)
}

fn has_chronicle_date_migration_table(conn: &Connection) -> anyhow::Result<bool> {
    let table = "chronicle_date_migration_events";
    if !table_exists(conn, table)? {
        return Ok(false);
    }
    let columns = table_columns(conn, table)?;
    Ok(columns.iter().all(|c| c.not_null && c.declared_type == "TEXT")
        && columns
            .iter()
            .map(|c| (c.name.as_str(), c.primary_key))
            .eq([("project_id", 1), ("event_id", 2), ("recorded_at", 0)])
        && foreign_key_matches(conn, table, "project_id", "projects", "id")?)
}

fn has_v50_agent_run_storage(conn: &Connection) -> anyhow::Result<bool> {
    for (table, columns) in [
        (
            "agent_runs",
            &[
                "run_id",
                "root_run_id",
                "project_id",
                "chat_session_id",
                "turn_id",
                "route",
                "origin_user_message_id",
                "model_provider_id",
                "model_id",
                "endpoint_hash",
                "execution_owner",
                "status",
                "terminal_reason",
                "interrupt_reason",
                "resumable",
                "not_resumable_reason",
                "version",
                "resume_block_detail",
                "resume_blocked_at",
                "finalizing_target_status",
                "finalizing_target_reason",
                "origin_assistant_message_id",
                "activity_at",
                "created_at",
                "updated_at",
                "audit_execution_ids",
                "continuation_of",
                "task_id",
                "checkpoint",
                "checkpoint_step",
                "checkpoint_digest",
                "tool_call_ledger",
                "mastra_memory_turn",
            ][..],
        ),
        (
            "agent_run_interactions",
            &[
                "interaction_id",
                "run_id",
                "root_run_id",
                "chat_session_id",
                "kind",
                "tool_call_id",
                "tool_name",
                "args_digest",
                "request",
                "resolution",
                "target_basis",
                "status",
                "version",
            ][..],
        ),
    ] {
        if !table_exists(conn, table)?
            || !table_columns(conn, table)?
                .iter()
                .map(|column| column.name.as_str())
                .eq(columns.iter().copied())
        {
            return Ok(false);
        }
    }
    for (index, table, column, predicate) in [
        (
            "idx_agent_runs_one_active_session",
            "agent_runs",
            "chat_session_id",
            "wherestatusin('running','waiting_user','waiting_approval','finalizing')",
        ),
        (
            "idx_agent_run_interactions_one_pending_root",
            "agent_run_interactions",
            "root_run_id",
            "wherestatus='pending'",
        ),
    ] {
        let sql: Option<String> = conn.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?1 AND tbl_name = ?2",
            [index, table],
            |row| row.get(0),
        ).optional()?;
        if !sql
            .as_deref()
            .is_some_and(|sql| compact_sql(sql).contains(predicate))
            || index_columns(conn, index)? != [column]
        {
            return Ok(false);
        }
    }
    has_plain_query_indexes(
        conn,
        &[
            (
                "agent_runs",
                "idx_agent_runs_chat_session_id",
                &["chat_session_id"],
            ),
            ("agent_runs", "idx_agent_runs_project_id", &["project_id"]),
            (
                "agent_run_interactions",
                "idx_agent_run_interactions_run_id",
                &["run_id"],
            ),
        ],
    )
}

pub const MASTRA_MEMORY_TURN_COLUMN: &str = "INTEGER NOT NULL DEFAULT 0
    CHECK(mastra_memory_turn IN (0,1) AND (mastra_memory_turn=0 OR route='mastra'))";

pub const MASTRA_MEMORY_TURN_GUARD: &str =
    "CREATE TRIGGER mastra_memory_turn_immutable BEFORE UPDATE OF mastra_memory_turn ON agent_runs
     WHEN NEW.mastra_memory_turn <> OLD.mastra_memory_turn
     BEGIN SELECT RAISE(ABORT, 'Mastra memory admission is immutable'); END";

/// A chat message owns a normal history row. A Run owns a private step row.
/// SQLite rowid tables permit NULL in a TEXT PRIMARY KEY. The CHECK restricts
/// that case to steps, so existing message upserts and history joins still work.
pub const MASTRA_MESSAGE_PARTS_V51_DDL: &str = "CREATE TABLE mastra_message_parts (
    message_id TEXT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
    parts_json TEXT NOT NULL CHECK(json_valid(parts_json)),
    run_id TEXT,
    project_id TEXT,
    chat_session_id TEXT,
    step_number INTEGER,
    sdk_message_id TEXT,
    UNIQUE(run_id, step_number),
    FOREIGN KEY(run_id, project_id, chat_session_id)
        REFERENCES agent_runs(run_id, project_id, chat_session_id) ON DELETE CASCADE,
    FOREIGN KEY(chat_session_id, project_id)
        REFERENCES chat_sessions(id, project_id) ON DELETE CASCADE,
    CHECK (
        (message_id IS NOT NULL AND run_id IS NULL AND project_id IS NULL
            AND chat_session_id IS NULL AND step_number IS NULL AND sdk_message_id IS NULL)
        OR (message_id IS NULL AND run_id IS NOT NULL AND project_id IS NOT NULL
            AND chat_session_id IS NOT NULL AND typeof(step_number) = 'integer'
            AND step_number >= 1 AND sdk_message_id IS NOT NULL AND length(trim(sdk_message_id)) > 0)
    )
)";

// (table, index name, canonical DDL)
pub const MASTRA_STEP_PARENT_INDEXES: &[(&str, &str, &str)] = &[
    ("agent_runs", "idx_agent_runs_step_scope",
     "CREATE UNIQUE INDEX idx_agent_runs_step_scope ON agent_runs(run_id, project_id, chat_session_id)"),
    ("chat_sessions", "idx_chat_sessions_step_scope",
     "CREATE UNIQUE INDEX idx_chat_sessions_step_scope ON chat_sessions(id, project_id)"),
];
pub const MASTRA_STEP_PART_INDEXES: &[(&str, &str, &str)] = &[
    ("mastra_message_parts", "idx_mastra_parts_step_sdk",
     "CREATE INDEX idx_mastra_parts_step_sdk ON mastra_message_parts(sdk_message_id, run_id)
        WHERE run_id IS NOT NULL"),
    ("mastra_message_parts", "idx_mastra_parts_step_session",
     "CREATE INDEX idx_mastra_parts_step_session ON mastra_message_parts(chat_session_id, project_id)
        WHERE chat_session_id IS NOT NULL"),
];

fn has_v51_mastra_step_storage(conn: &Connection) -> anyhow::Result<bool> {
    if compact_sql(&table_sql(conn, "mastra_message_parts")?)
        != compact_sql(MASTRA_MESSAGE_PARTS_V51_DDL)
    {
        return Ok(false);
    }
    let run_sql = compact_sql(&table_sql(conn, "agent_runs")?);
    if !run_sql.contains(&compact_sql(&format!("mastra_memory_turn {MASTRA_MEMORY_TURN_COLUMN}"))) {
        return Ok(false);
    }
    let guard: Option<String> = conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='mastra_memory_turn_immutable' AND tbl_name='agent_runs'",
        [], |row| row.get(0),
    ).optional()?;
    if guard.is_none_or(|sql| compact_sql(&sql) != compact_sql(MASTRA_MEMORY_TURN_GUARD)) {
        return Ok(false);
    }
    for &(table, name, ddl) in MASTRA_STEP_PARENT_INDEXES
        .iter()
        .chain(MASTRA_STEP_PART_INDEXES)
    {
        let sql: Option<String> = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='index' AND name=?1 AND tbl_name=?2",
                [name, table],
                |row| row.get(0),
            )
            .optional()?;
        if sql.is_none_or(|sql| compact_sql(&sql) != compact_sql(ddl)) {
            return Ok(false);
        }
    }
    Ok(true)
}

pub const SESSION_WORK_TABLES: &[(&str, &str)] = &[
    (
        "session_work_plans",
        "CREATE TABLE session_work_plans (
            plan_id TEXT PRIMARY KEY NOT NULL,
            project_id TEXT NOT NULL,
            chat_session_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active','closed')),
            version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            FOREIGN KEY(chat_session_id, project_id)
                REFERENCES chat_sessions(id, project_id) ON DELETE CASCADE
        )",
    ),
    (
        "session_work_tasks",
        "CREATE TABLE session_work_tasks (
            task_id TEXT PRIMARY KEY NOT NULL,
            plan_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            position INTEGER NOT NULL CHECK(position >= 0),
            title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
            criterion TEXT CHECK(criterion IS NULL OR length(criterion) <= 500),
            expects_write INTEGER NOT NULL DEFAULT 0 CHECK(expects_write IN (0,1)),
            status TEXT NOT NULL CHECK(status IN ('ready','in_progress','blocked','review','done','cancelled')),
            status_reason TEXT CHECK(status_reason IS NULL OR length(status_reason) <= 200),
            done_by TEXT CHECK(done_by IS NULL OR done_by IN ('agent','author','main')),
            version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            CHECK ((status = 'done') = (done_by IS NOT NULL)),
            FOREIGN KEY(plan_id, project_id)
                REFERENCES session_work_plans(plan_id, project_id) ON DELETE CASCADE
        )",
    ),
    (
        "session_work_task_links",
        "CREATE TABLE session_work_task_links (
            task_id TEXT NOT NULL REFERENCES session_work_tasks(task_id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK(kind IN ('agent_run','ai_audit_execution','chat_message','tool_call')),
            ref_id TEXT NOT NULL CHECK(length(ref_id) BETWEEN 1 AND 256),
            effect TEXT CHECK(effect IS NULL OR length(effect) <= 32),
            outcome TEXT CHECK(outcome IS NULL OR length(outcome) <= 32),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (task_id, kind, ref_id)
        )",
    ),
];

pub const SESSION_WORK_INDEXES: &[(&str, &str)] = &[
    (
        "idx_session_work_plans_scope",
        "CREATE UNIQUE INDEX idx_session_work_plans_scope ON session_work_plans(plan_id, project_id)",
    ),
    (
        "idx_session_work_plans_one_active_session",
        "CREATE UNIQUE INDEX idx_session_work_plans_one_active_session
            ON session_work_plans(chat_session_id) WHERE status = 'active'",
    ),
    (
        "idx_session_work_plans_chat_session_id",
        "CREATE INDEX idx_session_work_plans_chat_session_id ON session_work_plans(chat_session_id)",
    ),
    (
        "idx_session_work_tasks_plan_position",
        "CREATE INDEX idx_session_work_tasks_plan_position ON session_work_tasks(plan_id, position)",
    ),
];

fn has_v52_session_work_storage(conn: &Connection) -> anyhow::Result<bool> {
    let mut stmt = conn.prepare("SELECT sql FROM sqlite_master WHERE type=?1 AND name=?2")?;
    for (kind, objects) in [
        ("table", SESSION_WORK_TABLES),
        ("index", SESSION_WORK_INDEXES),
    ] {
        for &(name, ddl) in objects {
            let actual: Option<String> =
                stmt.query_row([kind, name], |row| row.get(0)).optional()?;
            if !actual.is_some_and(|sql| {
                sql.split_ascii_whitespace()
                    .eq(ddl.split_ascii_whitespace())
            }) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn has_v47_mastra_memory_storage(conn: &Connection) -> anyhow::Result<bool> {
    let names = [
        "mastra_message_parts",
        "mastra_thread_metadata",
        "mastra_resources",
        "mastra_observational_memory",
        "mastra_memory_vectors",
        "mastra_memory_vector_indexes",
    ];
    for name in names {
        if !table_exists(conn, name)? {
            return Ok(false);
        }
    }

    let has_names = |columns: &[ColumnShape], names: &[&str]| {
        names
            .iter()
            .all(|name| columns.iter().any(|column| column.name == *name))
    };
    let has_pk = |columns: &[ColumnShape], name: &str| {
        columns
            .iter()
            .any(|column| column.name == name && column.primary_key == 1)
    };
    let required_text = |columns: &[ColumnShape], name: &str| {
        columns.iter().any(|column| {
            column.name == name && column.declared_type == "TEXT" && column.not_null
        })
    };

    let message_parts = table_columns(conn, "mastra_message_parts")?;
    let thread_metadata = table_columns(conn, "mastra_thread_metadata")?;
    let resources = table_columns(conn, "mastra_resources")?;
    let observations = table_columns(conn, "mastra_observational_memory")?;
    let vectors = table_columns(conn, "mastra_memory_vectors")?;
    let vector_indexes = table_columns(conn, "mastra_memory_vector_indexes")?;
    let observation_columns = [
        "id",
        "scope",
        "thread_id",
        "project_id",
        "resource_id",
        "created_at",
        "updated_at",
        "last_observed_at",
        "origin_type",
        "generation_count",
        "superseded_by",
        "active_observations",
        "buffered_observation_chunks_json",
        "buffered_observations",
        "buffered_observation_tokens",
        "buffered_message_ids_json",
        "buffered_reflection",
        "buffered_reflection_tokens",
        "buffered_reflection_input_tokens",
        "reflected_observation_line_count",
        "observed_message_ids_json",
        "observed_timezone",
        "total_tokens_observed",
        "observation_token_count",
        "pending_message_tokens",
        "is_reflecting",
        "is_observing",
        "is_buffering_observation",
        "is_buffering_reflection",
        "last_buffered_at_tokens",
        "last_buffered_at_time",
        "config_json",
        "metadata_json",
    ];

    if !has_pk(&message_parts, "message_id")
        || !required_text(&message_parts, "parts_json")
        || !foreign_key_matches(conn, "mastra_message_parts", "message_id", "chat_messages", "id")?
        || !has_pk(&thread_metadata, "session_id")
        || !required_text(&thread_metadata, "metadata_json")
        || !foreign_key_matches(conn, "mastra_thread_metadata", "session_id", "chat_sessions", "id")?
        || !has_pk(&resources, "id")
        || !required_text(&resources, "project_id")
        || !foreign_key_matches(conn, "mastra_resources", "project_id", "projects", "id")?
        || !compact_sql(&table_sql(conn, "mastra_resources")?).contains(
            "project_idtextnotnulluniquereferencesprojects(id)ondeletecascade",
        )
        || !has_pk(&observations, "id")
        || !has_names(&observations, &observation_columns)
        || !foreign_key_matches(conn, "mastra_observational_memory", "thread_id", "chat_sessions", "id")?
        || !foreign_key_matches(conn, "mastra_observational_memory", "project_id", "projects", "id")?
        || !compact_sql(&table_sql(conn, "mastra_observational_memory")?).contains(
            "check((scope='thread'andthread_idisnotnullandproject_idisnull)or(scope='resource'andthread_idisnullandproject_idisnotnull))",
        )
        || !has_names(&vectors, &["index_name", "id", "vector", "metadata_json", "message_id"])
        || !required_text(&vectors, "index_name")
        || !required_text(&vectors, "id")
        || !required_text(&vectors, "message_id")
        || !vectors.iter().any(|column| {
            column.name == "vector" && column.declared_type == "BLOB" && column.not_null
        })
        || !foreign_key_matches(conn, "mastra_memory_vectors", "message_id", "chat_messages", "id")?
        || !has_pk(&vector_indexes, "index_name")
        || !vector_indexes.iter().any(|column| {
            column.name == "dimension" && column.declared_type == "INTEGER" && column.not_null
        })
        || !compact_sql(&table_sql(conn, "mastra_memory_vector_indexes")?)
            .contains("check(dimension>0)")
    {
        return Ok(false);
    }

    let vector_primary_key = vectors
        .iter()
        .filter(|column| column.primary_key > 0)
        .collect::<Vec<_>>();
    if vector_primary_key.len() != 2
        || vector_primary_key[0].name != "index_name"
        || vector_primary_key[1].name != "id"
    {
        return Ok(false);
    }

    let message_vector_index_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index'
           AND name = 'idx_mastra_memory_vectors_message'
           AND tbl_name = 'mastra_memory_vectors')",
        [],
        |row| row.get(0),
    )?;
    let thread_index_exists = index_columns(conn, "idx_mastra_observational_memory_thread")?
        .as_slice()
        == ["thread_id", "updated_at"];
    let project_index_exists = index_columns(conn, "idx_mastra_observational_memory_project")?
        .as_slice()
        == ["project_id", "updated_at"];
    let message_parts_sql = compact_sql(&table_sql(conn, "mastra_message_parts")?);
    let thread_metadata_sql = compact_sql(&table_sql(conn, "mastra_thread_metadata")?);
    Ok(thread_index_exists
        && project_index_exists
        && message_parts_sql.contains("check(json_valid(parts_json))")
        && thread_metadata_sql
            .contains("check(json_valid(metadata_json)andjson_type(metadata_json)='object')")
        && message_vector_index_exists
        && index_columns(conn, "idx_mastra_memory_vectors_message")?.as_slice() == ["message_id"])
}

pub const IDENTITY_CORRECTION_RULES_V53_DDL: &str =
    include_str!("identity_correction_rules_v53.sql");

pub fn has_v53_identity_correction_rule_checks(conn: &Connection) -> anyhow::Result<bool> {
    fn normalized_definition(sql: &str) -> Option<String> {
        let (_, definition) = sql.split_once('(')?;
        // SQLite quotes the table name on RENAME. The definition excludes that
        // name, and normalization preserves the case and spaces of CHECK literals.
        Some(
            definition
                .split('\'')
                .enumerate()
                .map(|(index, part)| {
                    if index % 2 == 0 {
                        compact_sql(part)
                    } else {
                        part.to_owned()
                    }
                })
                .collect::<Vec<_>>()
                .join("'"),
        )
    }

    let sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master
              WHERE type = 'table' AND name = 'identity_correction_rule_revisions'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(sql.as_deref().and_then(normalized_definition)
        == normalized_definition(IDENTITY_CORRECTION_RULES_V53_DDL))
}

pub fn has_identity_correction_application_rule_fk(conn: &Connection) -> anyhow::Result<bool> {
    foreign_key_matches(
        conn,
        "identity_correction_applications",
        "rule_revision_id",
        "identity_correction_rule_revisions",
        "id",
    )
}

fn has_v48_identity_correction_storage(conn: &Connection) -> anyhow::Result<bool> {
    const TABLES: &[(&str, &[&str])] = &[
        (
            "identity_correction_rule_revisions",
            &[
                "id",
                "project_id",
                "rule_id",
                "revision_no",
                "supersedes_revision_id",
                "state",
                "kind",
                "scope_kind",
                "scope_scene_id",
                "surface_text",
                "entry_id",
                "other_entry_id",
                "canonical_name",
                "keep_previous_as_alias",
                "reason",
                "provenance_kind",
                "provenance_ref",
                "actor_id",
                "created_at",
                "request_id",
            ],
        ),
        (
            "identity_lineage_operations",
            &[
                "id",
                "project_id",
                "op_kind",
                "undoes_operation_id",
                "reason",
                "actor_id",
                "created_at",
                "request_id",
                "narrative_commit_id",
                "applied_change_sequence",
                "ai_disclosure_choice",
            ],
        ),
        (
            "identity_lineage_mappings",
            &[
                "operation_id",
                "ordinal",
                "source_entry_id",
                "target_entry_id",
                "source_disposition",
            ],
        ),
        (
            "identity_lineage_reference_assignments",
            &[
                "operation_id",
                "ordinal",
                "reference_kind",
                "reference_id",
                "from_entry_id",
                "to_entry_id",
            ],
        ),
        (
            "identity_correction_applications",
            &[
                "id",
                "project_id",
                "origin_proposal_revision_id",
                "input_proposal_revision_id",
                "output_proposal_revision_id",
                "rule_revision_id",
                "route",
                "outcome",
                "reason_code",
                "reapply_batch_id",
                "created_at",
            ],
        ),
    ];
    for (table, expected_columns) in TABLES {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
        let columns = table_columns(conn, table)?;
        if !columns
            .iter()
            .map(|column| column.name.as_str())
            .eq(expected_columns.iter().copied())
        {
            return Ok(false);
        }
    }

    const TRIGGERS: &[(&str, &str)] = &[
        (
            "identity_correction_rule_revisions_immutable_update",
            "identity_correction_rule_revisions",
        ),
        (
            "identity_lineage_operations_immutable_update",
            "identity_lineage_operations",
        ),
        (
            "identity_lineage_mappings_immutable_update",
            "identity_lineage_mappings",
        ),
        (
            "identity_lineage_reference_assignments_immutable_update",
            "identity_lineage_reference_assignments",
        ),
        (
            "identity_correction_applications_immutable_update",
            "identity_correction_applications",
        ),
    ];
    for (trigger, table) in TRIGGERS {
        let sql = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?1",
                [trigger],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let Some(sql) = sql else {
            return Ok(false);
        };
        let sql = compact_sql(&sql);
        if !sql.contains(&format!("beforeupdateon{table}")) || !sql.contains("selectraise(abort,") {
            return Ok(false);
        }
    }

    const INDEXES: &[(&str, &str, &[&str])] = &[
        (
            "idx_identity_correction_rules_project_kind",
            "identity_correction_rule_revisions",
            &["project_id", "kind"],
        ),
        (
            "idx_identity_correction_rules_project_entry",
            "identity_correction_rule_revisions",
            &["project_id", "entry_id"],
        ),
        (
            "idx_identity_correction_rules_project_other_entry",
            "identity_correction_rule_revisions",
            &["project_id", "other_entry_id"],
        ),
        (
            "idx_identity_correction_rules_project_scope_scene",
            "identity_correction_rule_revisions",
            &["project_id", "scope_scene_id"],
        ),
        (
            "idx_identity_lineage_reference_assignments_reference",
            "identity_lineage_reference_assignments",
            &["reference_kind", "reference_id"],
        ),
        (
            "idx_identity_correction_applications_project_batch",
            "identity_correction_applications",
            &["project_id", "reapply_batch_id"],
        ),
        (
            "idx_identity_correction_applications_origin_revision",
            "identity_correction_applications",
            &["origin_proposal_revision_id"],
        ),
        (
            "idx_identity_correction_applications_input_revision",
            "identity_correction_applications",
            &["input_proposal_revision_id"],
        ),
        (
            "idx_identity_correction_applications_output_revision",
            "identity_correction_applications",
            &["output_proposal_revision_id"],
        ),
        (
            "idx_identity_correction_applications_rule_revision",
            "identity_correction_applications",
            &["rule_revision_id"],
        ),
    ];
    for (index, table, expected_columns) in INDEXES {
        let actual_table = conn
            .query_row(
                "SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?1",
                [index],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if actual_table.as_deref() != Some(*table)
            || !index_columns(conn, index)?
                .iter()
                .map(String::as_str)
                .eq(expected_columns.iter().copied())
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn has_v37_generation_storage(conn: &Connection) -> anyhow::Result<bool> {
    let attempt_columns = [
        ("id", "TEXT", false, 1),
        ("project_id", "TEXT", true, 0),
        ("session_id", "TEXT", true, 0),
        ("binding_json", "TEXT", true, 0),
        ("payload_digest", "TEXT", true, 0),
        ("input_digest", "TEXT", true, 0),
        ("created_at_ms", "INTEGER", true, 0),
        ("expires_at_ms", "INTEGER", true, 0),
        ("claimed_at_ms", "INTEGER", false, 0),
        ("terminal_json", "TEXT", false, 0),
        ("terminal_digest", "TEXT", false, 0),
        ("completed_at_ms", "INTEGER", false, 0),
        ("output_version_id", "TEXT", false, 0),
    ];
    let version_columns = [
        ("id", "TEXT", false, 1),
        ("project_id", "TEXT", true, 0),
        ("session_id", "TEXT", true, 0),
        ("message_id", "TEXT", true, 0),
        ("origin", "TEXT", true, 0),
        ("body_digest", "TEXT", true, 0),
        ("parent_attempt_id", "TEXT", false, 0),
        ("created_at_ms", "INTEGER", true, 0),
        ("invalidated", "INTEGER", true, 0),
    ];
    let reference_columns = [
        ("attempt_id", "TEXT", true, 1),
        ("ordinal", "INTEGER", true, 2),
        ("reference_json", "TEXT", true, 0),
    ];
    for (table, expected) in [
        ("nir1_generation_attempts", attempt_columns.as_slice()),
        (
            "nir1_generation_message_versions",
            version_columns.as_slice(),
        ),
        ("nir1_generation_input_refs", reference_columns.as_slice()),
        (
            "nir1_generation_qualification_refs",
            reference_columns.as_slice(),
        ),
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
        let columns = table_columns(conn, table)?;
        if columns.len() != expected.len()
            || !expected.iter().all(|(name, kind, not_null, primary_key)| {
                columns.iter().any(|column| {
                    column.name == *name
                        && column.declared_type == *kind
                        && column.not_null == *not_null
                        && column.primary_key == *primary_key
                })
            })
        {
            return Ok(false);
        }
    }
    for table in [
        "nir1_generation_attempts",
        "nir1_generation_message_versions",
    ] {
        if !foreign_key_matches(conn, table, "project_id", "projects", "id")? {
            return Ok(false);
        }
    }
    for table in [
        "nir1_generation_input_refs",
        "nir1_generation_qualification_refs",
    ] {
        if !foreign_key_matches(conn, table, "attempt_id", "nir1_generation_attempts", "id")? {
            return Ok(false);
        }
        let sql = compact_sql(&table_sql(conn, table)?);
        if !sql.contains("check(ordinal>=0)") || !sql.contains("check(json_valid(reference_json))")
        {
            return Ok(false);
        }
    }
    for (index, expected) in [
        (
            "idx_nir1_generation_attempts_session",
            &["project_id", "session_id", "id"][..],
        ),
        (
            "idx_nir1_generation_attempts_pending",
            &["project_id", "id"][..],
        ),
        (
            "idx_nir1_generation_message_versions_session",
            &["project_id", "session_id", "id"][..],
        ),
    ] {
        if !index_columns(conn, index)?
            .iter()
            .map(String::as_str)
            .eq(expected.iter().copied())
        {
            return Ok(false);
        }
    }
    let pending_sql: String = conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_nir1_generation_attempts_pending'",
        [],
        |row| row.get(0),
    )?;
    if !compact_sql(&pending_sql).ends_with("whereterminal_jsonisnull") {
        return Ok(false);
    }
    let parent_fk: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list('nir1_generation_message_versions')
          WHERE \"from\" = 'parent_attempt_id' AND \"table\" = 'nir1_generation_attempts'
            AND \"to\" = 'id' AND on_delete = 'NO ACTION')",
        [],
        |row| row.get(0),
    )?;
    let message_unique: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_index_list('nir1_generation_message_versions') i
          WHERE i.\"unique\" = 1 AND i.partial = 0
            AND (SELECT count(*) FROM pragma_index_info(i.name)) = 1
            AND (SELECT name FROM pragma_index_info(i.name)) = 'message_id')",
        [],
        |row| row.get(0),
    )?;
    let attempt_sql = compact_sql(&table_sql(conn, "nir1_generation_attempts")?);
    let version_sql = compact_sql(&table_sql(conn, "nir1_generation_message_versions")?);
    for (name, expected) in [
        (
            "nir1_generation_invalidate_message_delete",
            NIR1_GENERATION_MESSAGE_DELETE_TRIGGER_SQL,
        ),
        (
            "nir1_generation_invalidate_message_update",
            NIR1_GENERATION_MESSAGE_UPDATE_TRIGGER_SQL,
        ),
        (
            "nir1_generation_invalidate_message_insert",
            NIR1_GENERATION_MESSAGE_INSERT_TRIGGER_SQL,
        ),
    ] {
        let actual: Option<String> = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?1",
                [name],
                |row| row.get(0),
            )
            .optional()?;
        if actual.as_deref().map(compact_sql) != Some(compact_sql(expected)) {
            return Ok(false);
        }
    }
    Ok(parent_fk
        && message_unique
        && attempt_sql.contains("check(json_valid(binding_json))")
        && attempt_sql.contains("check(expires_at_ms>created_at_ms)")
        && attempt_sql.contains("check(terminal_jsonisnullorjson_valid(terminal_json))")
        && attempt_sql.contains("check((terminal_jsonisnullandterminal_digestisnullandcompleted_at_msisnull)or(terminal_jsonisnotnullandterminal_digestisnotnullandcompleted_at_msisnotnull))")
        && attempt_sql.contains("check(output_version_idisnullorterminal_jsonisnotnull)")
        && version_sql.contains("check(originin('human','generated'))")
        && version_sql.contains("invalidatedintegernotnulldefault0check(invalidatedin(0,1))")
        && version_sql.contains("check((origin='human'andparent_attempt_idisnull)or(origin='generated'andparent_attempt_idisnotnull))"))
}

fn has_v38_current_human_capture_storage(conn: &Connection) -> anyhow::Result<bool> {
    const EXPECTED: &[(&str, &str, bool, i32)] = &[
        ("capture_id", "TEXT", false, 1),
        ("project_id", "TEXT", true, 0),
        ("chat_session_id", "TEXT", true, 0),
        ("scene_id", "TEXT", true, 0),
        ("submission_id", "TEXT", true, 0),
        ("submission_digest", "TEXT", true, 0),
        ("message_id", "TEXT", true, 0),
        ("message_version_id", "TEXT", true, 0),
        ("owner_json", "TEXT", true, 0),
        ("state", "TEXT", true, 0),
        ("created_at_ms", "INTEGER", true, 0),
    ];
    if !table_exists(conn, "nir1_chat_input_captures")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "nir1_chat_input_captures")?;
    if columns.len() != EXPECTED.len()
        || !EXPECTED.iter().all(|(name, kind, not_null, primary_key)| {
            columns.iter().any(|column| {
                column.name == *name
                    && column.declared_type == *kind
                    && column.not_null == *not_null
                    && column.primary_key == *primary_key
            })
        })
    {
        return Ok(false);
    }
    if !foreign_key_targets(
        conn,
        "nir1_chat_input_captures",
        "project_id",
        "projects",
        "id",
    )? || !foreign_key_targets(
        conn,
        "nir1_chat_input_captures",
        "chat_session_id",
        "chat_sessions",
        "id",
    )? || !foreign_key_targets(
        conn,
        "nir1_chat_input_captures",
        "message_id",
        "chat_messages",
        "id",
    )? {
        return Ok(false);
    }
    let version_fk: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list('nir1_chat_input_captures')
          WHERE \"from\"='message_version_id' AND \"table\"='nir1_generation_message_versions'
            AND \"to\"='id' AND on_delete='RESTRICT')",
        [],
        |row| row.get(0),
    )?;
    let capture_sql = compact_sql(&table_sql(conn, "nir1_chat_input_captures")?);
    let current_index_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='index'
              AND name='idx_nir1_chat_input_captures_current'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let trigger_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='trigger'
              AND name='nir1_chat_input_capture_transition_guard'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(version_fk
        && capture_sql.contains("unique(chat_session_id,submission_id)")
        && capture_sql.contains("check(length(submission_digest)=71andsubmission_digestglob'sha256:*'andsubstr(submission_digest,8)notglob'*[^0-9a-f]*')")
        && capture_sql.contains("message_idtextnotnullunique")
        && capture_sql.contains("message_version_idtextnotnullunique")
        && capture_sql.contains("check(octet_length(owner_json)<=65536andjson_valid(owner_json)andjson_type(owner_json)='object')")
        && capture_sql.contains("check(statein('current','superseded','cancelled','closed'))")
        && current_index_sql.as_deref().is_some_and(|sql| {
            index_columns(conn, "idx_nir1_chat_input_captures_current")
                .is_ok_and(|columns| columns == ["project_id", "chat_session_id"])
                && compact_sql(sql).ends_with("wherestate='current'")
        })
        && trigger_sql.as_deref().map(compact_sql)
            == Some(compact_sql(NIR1_CHAT_INPUT_CAPTURE_TRANSITION_TRIGGER_SQL)))
}

fn has_v40_chat_input_capture_new_human_trigger(conn: &Connection) -> anyhow::Result<bool> {
    let trigger_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='trigger'
              AND name='nir1_chat_input_capture_new_human_invalidate'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(trigger_sql.as_deref().map(compact_sql)
        == Some(compact_sql(NIR1_CHAT_INPUT_CAPTURE_NEW_HUMAN_TRIGGER_SQL)))
}

pub fn has_v41_chat_input_capture_lifecycle(conn: &Connection) -> anyhow::Result<bool> {
    if !has_v38_current_human_capture_storage(conn)?
        || !has_v40_chat_input_capture_new_human_trigger(conn)?
    {
        return Ok(false);
    }

    let foreign_key_count: i64 = conn.query_row(
        "SELECT count(*) FROM pragma_foreign_key_list('nir1_chat_input_captures')",
        [],
        |row| row.get(0),
    )?;
    if foreign_key_count != 4 {
        return Ok(false);
    }

    for (from, parent) in [
        ("project_id", "projects"),
        ("chat_session_id", "chat_sessions"),
        ("message_id", "chat_messages"),
        ("message_version_id", "nir1_generation_message_versions"),
    ] {
        if !foreign_key_matches_action(
            conn,
            "nir1_chat_input_captures",
            from,
            parent,
            "id",
            "RESTRICT",
        )? {
            return Ok(false);
        }
    }

    for (table, from) in [
        ("codex_entries", "source_chat_message_id"),
        ("snippets", "source_chat_message_id"),
    ] {
        if !foreign_key_matches_action(conn, table, from, "chat_messages", "id", "RESTRICT")? {
            return Ok(false);
        }
    }

    for (name, expected) in [
        (
            "nir1_chat_input_capture_project_delete",
            NIR1_CHAT_INPUT_CAPTURE_PROJECT_DELETE_TRIGGER_SQL,
        ),
        (
            "nir1_chat_input_capture_session_delete",
            NIR1_CHAT_INPUT_CAPTURE_SESSION_DELETE_TRIGGER_SQL,
        ),
        (
            "nir1_chat_input_capture_message_delete",
            NIR1_CHAT_INPUT_CAPTURE_MESSAGE_DELETE_TRIGGER_SQL,
        ),
        (
            "chat_message_source_provenance_delete",
            CHAT_MESSAGE_SOURCE_PROVENANCE_DELETE_TRIGGER_SQL,
        ),
    ] {
        let actual: Option<String> = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?1",
                [name],
                |row| row.get(0),
            )
            .optional()?;
        if actual.as_deref().map(compact_sql) != Some(compact_sql(expected)) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn has_v39_chat_input_submission_key_storage(conn: &Connection) -> anyhow::Result<bool> {
    const EXPECTED: &[(&str, &str, bool, i32)] = &[
        ("submission_id", "TEXT", false, 1),
        ("capture_id", "TEXT", true, 0),
        ("submission_digest", "TEXT", true, 0),
        ("created_at_ms", "INTEGER", true, 0),
    ];
    if !table_exists(conn, "nir1_chat_input_submission_keys")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "nir1_chat_input_submission_keys")?;
    if columns.len() != EXPECTED.len()
        || !EXPECTED.iter().all(|(name, kind, not_null, primary_key)| {
            columns.iter().any(|column| {
                column.name == *name
                    && column.declared_type == *kind
                    && column.not_null == *not_null
                    && column.primary_key == *primary_key
            })
        })
    {
        return Ok(false);
    }
    let foreign_keys: i64 = conn.query_row(
        "SELECT count(*) FROM pragma_foreign_key_list('nir1_chat_input_submission_keys')",
        [],
        |row| row.get(0),
    )?;
    let table_sql = compact_sql(&table_sql(conn, "nir1_chat_input_submission_keys")?);
    let trigger_sql = |name: &str| -> anyhow::Result<Option<String>> {
        Ok(conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?1",
                [name],
                |row| row.get(0),
            )
            .optional()?)
    };
    Ok(foreign_keys == 0
        && table_sql.contains("capture_idtextnotnullunique")
        && table_sql.contains("check(length(submission_digest)=71andsubmission_digestglob'sha256:*'andsubstr(submission_digest,8)notglob'*[^0-9a-f]*')")
        && trigger_sql("nir1_chat_input_submission_key_no_update")?
            .as_deref()
            .map(compact_sql)
            == Some(compact_sql(NIR1_CHAT_INPUT_SUBMISSION_KEY_UPDATE_TRIGGER_SQL))
        && trigger_sql("nir1_chat_input_submission_key_no_delete")?
            .as_deref()
            .map(compact_sql)
            == Some(compact_sql(NIR1_CHAT_INPUT_SUBMISSION_KEY_DELETE_TRIGGER_SQL)))
}

/// SCHEMA 43. The two nullable Scene body declaration columns on
/// `narrative_scene_scope_bindings`: a declaration JSON and its token. They
/// are plain `TEXT` with no default and no CHECK; the pair is validated by the
/// reader, so a half-written row is representable (and read as unavailable).
pub const SCENE_BODY_DECLARATION_COLUMNS: [(&str, &str); 2] = [
    ("body_declaration_json", "TEXT"),
    ("body_declaration_token", "TEXT"),
];

/// Presence and declared type of the SCHEMA 43 columns only. The row content
/// of a half-written pair is deliberately not inspected here.
fn has_v43_scene_body_declaration_columns(conn: &Connection) -> anyhow::Result<bool> {
    let columns = table_columns(conn, "narrative_scene_scope_bindings")?;
    Ok(SCENE_BODY_DECLARATION_COLUMNS.iter().all(|(name, kind)| {
        columns.iter().any(|column| {
            column.name == *name
                && column.declared_type == *kind
                && !column.not_null
                && column.default.is_none()
                && column.primary_key == 0
        })
    }))
}

/// SCHEMA 44 (SDEF/1). The project Scene Scope default table: its columns,
/// declared types and the cascade to `projects`. Row content is validated by
/// the Native reader, not here.
fn has_v44_scene_scope_project_default_storage(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_scope_project_defaults")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "narrative_scope_project_defaults")?;
    let expected = [
        ("project_id", "TEXT"),
        ("schema_version", "INTEGER"),
        ("state", "TEXT"),
        ("query_identity_json", "TEXT"),
        ("material_constraint_json", "TEXT"),
        ("version", "INTEGER"),
        ("source_token", "TEXT"),
        ("updated_at", "TEXT"),
    ];
    Ok(expected.iter().all(|(name, kind)| {
        columns
            .iter()
            .any(|column| column.name == *name && column.declared_type == *kind)
    }) && foreign_key_matches(
        conn,
        "narrative_scope_project_defaults",
        "project_id",
        "projects",
        "id",
    )?)
}

fn has_v36_scene_scope_storage(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "narrative_scope_registries",
        "narrative_scene_scope_bindings",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }
    let registry_columns = table_columns(conn, "narrative_scope_registries")?;
    let binding_columns = table_columns(conn, "narrative_scene_scope_bindings")?;
    let registry_expected = [
        ("project_id", "TEXT"),
        ("registry_version", "TEXT"),
        ("timeline_refs_json", "TEXT"),
        ("worldline_refs_json", "TEXT"),
        ("narrative_layer_refs_json", "TEXT"),
        ("version", "INTEGER"),
        ("source_token", "TEXT"),
        ("updated_at", "TEXT"),
    ];
    let binding_expected = [
        ("project_id", "TEXT"),
        ("scene_id", "TEXT"),
        ("scene_incarnation_id", "TEXT"),
        ("compatibility_marker", "TEXT"),
        ("query_identity_json", "TEXT"),
        ("material_constraint_json", "TEXT"),
        ("knowledge_holder_json", "TEXT"),
        ("audience_json", "TEXT"),
        ("version", "INTEGER"),
        ("source_token", "TEXT"),
        ("updated_at", "TEXT"),
    ];
    let has_shape = |columns: &[ColumnShape], expected: &[(&str, &str)]| {
        expected.iter().all(|(name, kind)| {
            columns
                .iter()
                .any(|column| column.name == *name && column.declared_type == *kind)
        })
    };
    Ok(has_shape(&registry_columns, &registry_expected)
        && has_shape(&binding_columns, &binding_expected)
        && foreign_key_matches(
            conn,
            "narrative_scope_registries",
            "project_id",
            "projects",
            "id",
        )?
        && foreign_key_matches(
            conn,
            "narrative_scene_scope_bindings",
            "project_id",
            "projects",
            "id",
        )?
        && foreign_key_matches(
            conn,
            "narrative_scene_scope_bindings",
            "scene_id",
            "tree_nodes",
            "id",
        )?)
}

fn has_v35_nir1_index_storage(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_nir1_chronicle_vectors")? {
        return Ok(false);
    }
    let metadata = table_columns(conn, "narrative_semantic_index_metadata")?;
    if !["producer_id", "producer_version"].iter().all(|name| {
        metadata.iter().any(|column| {
            column.name == *name && column.declared_type == "TEXT" && !column.not_null
        })
    }) {
        return Ok(false);
    }
    let columns = table_columns(conn, "narrative_nir1_chronicle_vectors")?;
    let expected = [
        ("project_id", "TEXT"),
        ("revision_id", "TEXT"),
        ("generation", "INTEGER"),
        ("envelope_digest", "TEXT"),
        ("statement_digest", "TEXT"),
        ("serializer_ref", "TEXT"),
        ("model_id", "TEXT"),
        ("artifact_sha256", "TEXT"),
        ("tokenizer_sha256", "TEXT"),
        ("embedding_dim", "INTEGER"),
        ("chunker_version", "TEXT"),
        ("audit_operation_id", "TEXT"),
        ("audit_execution_id", "TEXT"),
        ("embedding", "BLOB"),
    ];
    let shape = columns.len() == expected.len()
        && columns
            .iter()
            .zip(expected)
            .enumerate()
            .all(|(i, (column, (name, kind)))| {
                column.name == name
                    && column.declared_type == kind
                    && column.not_null
                    && column.primary_key == if i < 2 { (i + 1) as i32 } else { 0 }
            });
    let sql = compact_sql(&table_sql(conn, "narrative_nir1_chronicle_vectors")?);
    Ok(shape
        && sql.contains("check(generation>0)")
        && sql.contains("check(embedding_dim>0)")
        && sql.contains("check(length(embedding)=embedding_dim*4)")
        && foreign_key_matches(
            conn,
            "narrative_nir1_chronicle_vectors",
            "project_id",
            "projects",
            "id",
        )?)
}

/// Keep Timelapse and NIR1 accepted-artifact lookup indexes in the physical
/// checkpoint. Older workspaces repair them through the idempotent migrator
/// instead of repeatedly scanning unrelated projects, Runs and Attempts.
fn has_current_query_indexes(conn: &Connection) -> anyhow::Result<bool> {
    has_plain_query_indexes(
        conn,
        &[
            (
                "change_events",
                "idx_change_events_project_domain_op_entity_seq",
                &["project_id", "domain", "op_type", "entity_id", "sequence"],
            ),
            (
                "state_snapshots",
                "idx_state_snap_project_domain_type_entity_seq",
                &[
                    "project_id",
                    "domain",
                    "entity_id",
                    "entity_type",
                    "anchor_sequence",
                ],
            ),
            (
                "narrative_extraction_tasks",
                "idx_narrative_tasks_run_kind_status",
                &["run_id", "task_kind", "status"],
            ),
            (
                "narrative_extraction_attempts",
                "idx_narrative_attempts_task_number_status",
                &["task_id", "attempt_number", "status"],
            ),
            (
                "narrative_extraction_artifacts",
                "idx_narrative_artifacts_run_task_attempt_kind",
                &[
                    "run_id",
                    "task_id",
                    "attempt_id",
                    "artifact_kind",
                    "payload_storage",
                ],
            ),
        ],
    )
}

/// Every index exists on its own table as a plain (non-unique, non-partial)
/// index over exactly these key columns, in order. `migrate.rs`'s
/// `repair_query_indexes` replaces any other shape by the same criteria, so a
/// repaired workspace always satisfies this probe instead of replaying forever.
fn has_plain_query_indexes(
    conn: &Connection,
    indexes: &[(&str, &str, &[&str])],
) -> anyhow::Result<bool> {
    for &(table, name, expected_columns) in indexes {
        let properties = conn
            .query_row(
                &format!(
                    "SELECT \"unique\", partial
                       FROM pragma_index_list('{table}')
                      WHERE name = ?1"
                ),
                [name],
                |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
            )
            .optional()?;
        if properties != Some((false, false)) || index_columns(conn, name)? != expected_columns {
            return Ok(false);
        }
    }
    Ok(true)
}

fn has_timelapse_creation_baseline_triggers(conn: &Connection) -> anyhow::Result<bool> {
    let generated_contract = serde_json::from_str::<serde_json::Value>(GENERATED_SCHEMA_CONTRACT)?;
    let expected_triggers = generated_contract
        .get("triggers")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| anyhow::anyhow!("generated schema contract has no triggers object"))?;

    for name in [
        "timelapse_scene_creation_baseline",
        "timelapse_codex_creation_baseline",
        "timelapse_snippet_creation_baseline",
    ] {
        let expected = expected_triggers
            .get(name)
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                anyhow::anyhow!("generated schema contract is missing trigger {name}")
            })?;
        let actual = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?1",
                [name],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let actual = actual.as_deref().map(compact_sql);
        let expected = compact_sql(expected);
        if actual.as_deref() != Some(expected.as_str()) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// SCHEMA 34 / NIR-0 C2A: durable, non-authoritative Stage model bindings and
/// terminal receipts. The C1 closure is validated transaction-locally and is
/// intentionally ephemeral (ADR 011 §2.1/plan 34f).
fn has_v34_c2a_stage_storage(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "narrative_extraction_stage_model_bindings",
        "narrative_extraction_stage_receipts",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }

    let binding_table_columns = table_columns(conn, "narrative_extraction_stage_model_bindings")?;
    let receipt_table_columns = table_columns(conn, "narrative_extraction_stage_receipts")?;
    let binding_columns = [
        ("id", "TEXT", true),
        ("project_id", "TEXT", true),
        ("run_id", "TEXT", true),
        ("task_id", "TEXT", true),
        ("attempt_id", "TEXT", true),
        ("stage_execution_id", "TEXT", true),
        ("binding_json", "TEXT", true),
        ("binding_digest", "TEXT", true),
        ("created_at", "TEXT", true),
    ];
    let receipt_columns = [
        ("id", "TEXT", true),
        ("project_id", "TEXT", true),
        ("run_id", "TEXT", true),
        ("task_id", "TEXT", true),
        ("attempt_id", "TEXT", true),
        ("stage_execution_id", "TEXT", true),
        ("receipt_json", "TEXT", true),
        ("receipt_digest", "TEXT", true),
        ("model_binding_digest", "TEXT", true),
        ("terminal_status", "TEXT", true),
        ("created_at", "TEXT", true),
    ];
    let columns_ok = |table_columns: &[ColumnShape], columns: &[(&str, &str, bool)]| {
        table_columns.len() == columns.len()
            && columns
                .iter()
                .enumerate()
                .all(|(index, (name, declared_type, not_null))| {
                    let Some(column) = table_columns.get(index) else {
                        return false;
                    };
                    column.name == *name
                        && column.declared_type == *declared_type
                        && column.not_null == *not_null
                        && (index != 0 || column.primary_key == 1)
                        && (index == 0 || column.primary_key == 0)
                })
    };
    let index_matches = |index: &str, expected: &[&str]| -> anyhow::Result<bool> {
        Ok(index_columns(conn, index)?
            .iter()
            .map(String::as_str)
            .eq(expected.iter().copied()))
    };
    let fk_matches = |table: &str, from: &str, parent: &str, to: &str| {
        foreign_key_matches(conn, table, from, parent, to)
    };
    let binding_sql = compact_sql(&table_sql(
        conn,
        "narrative_extraction_stage_model_bindings",
    )?);
    let receipt_sql = compact_sql(&table_sql(conn, "narrative_extraction_stage_receipts")?);
    let digest_check = |sql: &str, field: &str| {
        sql.contains(&format!(
            "check(length({field})=71and{field}glob'sha256:*'andsubstr({field},8)notglob'*[^0-9a-f]*')"
        ))
    };
    let trigger_sql = conn
        .query_row(
            "SELECT sql FROM sqlite_master
              WHERE type = 'trigger'
                AND name = 'narrative_proposal_revisions_v2_monotonicity_guard'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|sql| compact_sql(&sql));
    let pointer_trigger_sql = conn
        .query_row(
            "SELECT sql FROM sqlite_master
              WHERE type = 'trigger'
                AND name = 'narrative_proposals_v2_pointer_monotonicity_guard'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|sql| compact_sql(&sql));
    let v2_immutable_update_trigger_sql = conn
        .query_row(
            "SELECT sql FROM sqlite_master
              WHERE type = 'trigger'
                AND name = 'narrative_proposal_revisions_v2_immutable_update_guard'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|sql| compact_sql(&sql));

    Ok(columns_ok(&binding_table_columns, &binding_columns)
        && columns_ok(&receipt_table_columns, &receipt_columns)
        && index_matches(
            "sqlite_autoindex_narrative_extraction_stage_model_bindings_1",
            &["id"],
        )?
        && index_matches(
            "sqlite_autoindex_narrative_extraction_stage_model_bindings_2",
            &["project_id", "stage_execution_id"],
        )?
        && index_matches(
            "idx_narrative_stage_model_bindings_owner",
            &["project_id", "run_id", "task_id", "attempt_id"],
        )?
        && index_matches(
            "sqlite_autoindex_narrative_extraction_stage_receipts_1",
            &["id"],
        )?
        && index_matches(
            "sqlite_autoindex_narrative_extraction_stage_receipts_2",
            &["project_id", "stage_execution_id"],
        )?
        && index_matches(
            "idx_narrative_stage_receipts_owner",
            &["project_id", "run_id", "task_id", "attempt_id"],
        )?
        && fk_matches(
            "narrative_extraction_stage_model_bindings",
            "project_id",
            "projects",
            "id",
        )?
        && fk_matches(
            "narrative_extraction_stage_receipts",
            "project_id",
            "projects",
            "id",
        )?
        && binding_sql.contains(
            "check(json_valid(binding_json)andjson_type(binding_json)='object')",
        )
        && digest_check(&binding_sql, "binding_digest")
        && binding_sql.contains("unique(project_id,stage_execution_id)")
        && receipt_sql.contains(
            "check(json_valid(receipt_json)andjson_type(receipt_json)='object')",
        )
        && digest_check(&receipt_sql, "receipt_digest")
        && digest_check(&receipt_sql, "model_binding_digest")
        && receipt_sql.contains(
            "check(terminal_statusin('succeeded','failed','cancelled','skipped'))",
        )
        && receipt_sql.contains("unique(project_id,stage_execution_id)")
        && trigger_sql.is_some_and(|sql| {
            sql.contains("beforeinsertonnarrative_proposal_revisions")
                && sql.contains("whenexists(select1fromnarrative_proposalspjoinnarrative_proposal_revisionscurrent_revision")
                && sql.contains("current_revision.origin_kind='enveloped'")
                && sql.contains("json_extract(current_revision.reconciliation_envelope_json,'$.schemaversion')=2")
                && sql.contains("new.origin_kind<>'enveloped'")
                && sql.contains("new.reconciliation_envelope_jsonisnull")
                && sql.contains("json_extract(new.reconciliation_envelope_json,'$.schemaversion')isnot2")
                && sql.contains("nex_revision_envelope_downgrade_forbidden")
        })
        && pointer_trigger_sql.is_some_and(|sql| {
            sql.contains("beforeupdateofcurrent_revision_idonnarrative_proposals")
                && sql.contains("old_revision.id=old.current_revision_id")
                && sql.contains("old_revision.origin_kind='enveloped'")
                && sql.contains(
                    "json_extract(old_revision.reconciliation_envelope_json,'$.schemaversion')=2",
                )
                && sql.contains("andnotexists(")
                && sql.contains("new_revision.id=new.current_revision_id")
                && sql.contains("new_revision.origin_kind='enveloped'")
                && sql.contains(
                    "json_extract(new_revision.reconciliation_envelope_json,'$.schemaversion')=2",
                )
                && sql.contains("nex_revision_envelope_downgrade_forbidden")
        })
        && v2_immutable_update_trigger_sql.is_some_and(|sql| {
            sql.contains("beforeupdateonnarrative_proposal_revisions")
                && sql.contains("old.origin_kind='enveloped'")
                && sql.contains("json_extract(old.reconciliation_envelope_json,'$.schemaversion')=2")
                && sql.contains("old.payload_jsonisnotnew.payload_json")
                && sql.contains("old.reconciliation_envelope_digestisnotnew.reconciliation_envelope_digest")
                && sql.contains("nex_revision_v2_immutable")
        }))
}

/// SCHEMA 33 / NIR-0 D1: durable Dependency declaration storage is append
/// only at the set/entry level and mutable only at the Consumer head. A set
/// can cross the durable boundary only in the `sealed` state; the writer
/// computes all digests and performs the head CAS inside one transaction.
fn has_v33_dependency_declaration_storage(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "narrative_dependency_declaration_sets",
        "narrative_dependency_declaration_entries",
        "narrative_dependency_declaration_heads",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }

    let has_column = |columns: &[ColumnShape], name: &str, declared_type: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name
                && column.declared_type == declared_type
                && column.not_null == not_null
        })
    };
    let sets = table_columns(conn, "narrative_dependency_declaration_sets")?;
    let entries = table_columns(conn, "narrative_dependency_declaration_entries")?;
    let heads = table_columns(conn, "narrative_dependency_declaration_heads")?;

    let sets_ok = has_column(&sets, "id", "TEXT", true)
        && has_column(&sets, "project_id", "TEXT", true)
        && has_column(&sets, "consumer_kind", "TEXT", true)
        && has_column(&sets, "consumer_key", "TEXT", true)
        && has_column(&sets, "producer_id", "TEXT", true)
        && has_column(&sets, "producer_generation", "INTEGER", true)
        && has_column(&sets, "dependency_set_digest", "TEXT", true)
        && has_column(&sets, "state", "TEXT", true)
        && has_column(&sets, "created_at", "TEXT", true)
        && index_columns(
            conn,
            "sqlite_autoindex_narrative_dependency_declaration_sets_1",
        )?
        .iter()
        .map(String::as_str)
        .eq(["id"])
        && index_columns(
            conn,
            "sqlite_autoindex_narrative_dependency_declaration_sets_2",
        )?
        .iter()
        .map(String::as_str)
        .eq([
            "project_id",
            "consumer_kind",
            "consumer_key",
            "producer_generation",
        ])
        && index_columns(conn, "idx_narrative_dependency_declaration_sets_consumer")?
            .iter()
            .map(String::as_str)
            .eq(["project_id", "consumer_kind", "consumer_key"]);

    let entries_ok = has_column(&entries, "id", "TEXT", true)
        && has_column(&entries, "declaration_set_id", "TEXT", true)
        && has_column(&entries, "source_object_identity", "TEXT", true)
        && has_column(&entries, "dependency_key", "TEXT", true)
        && has_column(&entries, "dependency_role", "TEXT", true)
        && has_column(&entries, "role_contract_version", "TEXT", true)
        && has_column(&entries, "selector_json", "TEXT", true)
        && has_column(&entries, "selector_digest", "TEXT", true)
        && has_column(&entries, "created_at", "TEXT", true)
        && index_columns(
            conn,
            "sqlite_autoindex_narrative_dependency_declaration_entries_1",
        )?
        .iter()
        .map(String::as_str)
        .eq(["id"])
        && index_columns(
            conn,
            "sqlite_autoindex_narrative_dependency_declaration_entries_2",
        )?
        .iter()
        .map(String::as_str)
        .eq([
            "declaration_set_id",
            "source_object_identity",
            "dependency_key",
        ])
        && index_columns(conn, "idx_narrative_dependency_declaration_entries_set")?
            .iter()
            .map(String::as_str)
            .eq(["declaration_set_id"])
        && index_columns(conn, "idx_narrative_dependency_declaration_entries_source")?
            .iter()
            .map(String::as_str)
            .eq(["source_object_identity"]);

    let heads_ok = has_column(&heads, "project_id", "TEXT", true)
        && has_column(&heads, "consumer_kind", "TEXT", true)
        && has_column(&heads, "consumer_key", "TEXT", true)
        && has_column(&heads, "active_declaration_set_id", "TEXT", true)
        && has_column(&heads, "producer_id", "TEXT", true)
        && has_column(&heads, "producer_generation", "INTEGER", true)
        && has_column(&heads, "version", "INTEGER", true)
        && has_column(&heads, "updated_at", "TEXT", true)
        && index_columns(
            conn,
            "sqlite_autoindex_narrative_dependency_declaration_heads_1",
        )?
        .iter()
        .map(String::as_str)
        .eq(["project_id", "consumer_kind", "consumer_key"])
        && index_columns(conn, "idx_narrative_dependency_declaration_heads_set")?
            .iter()
            .map(String::as_str)
            .eq(["active_declaration_set_id"]);

    let sets_sql = compact_sql(&table_sql(conn, "narrative_dependency_declaration_sets")?);
    let entries_sql = compact_sql(&table_sql(
        conn,
        "narrative_dependency_declaration_entries",
    )?);
    let heads_sql = compact_sql(&table_sql(conn, "narrative_dependency_declaration_heads")?);

    Ok(sets_ok
        && entries_ok
        && heads_ok
        && sets_sql.contains("check(state='sealed')")
        && sets_sql.contains("check(producer_generation>=0)")
        && sets_sql.contains("andsubstr(dependency_set_digest,8)notglob'*[^0-9a-f]*'")
        && entries_sql
            .contains("check(json_valid(selector_json)andjson_type(selector_json)='object')")
        && entries_sql.contains("andsubstr(dependency_key,8)notglob'*[^0-9a-f]*'")
        && entries_sql.contains("andsubstr(selector_digest,8)notglob'*[^0-9a-f]*'")
        && heads_sql.contains("check(producer_generation>=0)")
        && heads_sql.contains("check(version>=1)")
        && sets_sql.contains("referencesprojects(id)ondeletecascade")
        && entries_sql
            .contains("referencesnarrative_dependency_declaration_sets(id)ondeletecascade")
        && heads_sql.contains("referencesprojects(id)ondeletecascade")
        && heads_sql.contains("referencesnarrative_dependency_declaration_sets(id)"))
}

fn has_v31_finding_identity_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_maintenance_finding_observations")?
        || !table_exists(conn, "narrative_maintenance_attention")?
        || !table_exists(conn, "narrative_maintenance_finding_lifecycle")?
    {
        return Ok(false);
    }
    let observations = table_columns(conn, "narrative_maintenance_finding_observations")?;
    let attention = table_columns(conn, "narrative_maintenance_attention")?;
    let lifecycle = table_columns(conn, "narrative_maintenance_finding_lifecycle")?;
    let has = |columns: &[ColumnShape], name: &str, ty: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name && column.declared_type == ty && column.not_null == not_null
        })
    };
    let observation_columns = has(&observations, "finding_identity", "TEXT", false)
        && has(&observations, "rule_id", "TEXT", true)
        && has(&observations, "rule_version", "INTEGER", true)
        && has(&observations, "observation_digest", "TEXT", true);
    let attention_columns = has(&attention, "finding_identity", "TEXT", false)
        && has(&attention, "identity_resolution_status", "TEXT", true);
    let lifecycle_columns = has(&lifecycle, "id", "TEXT", true)
        && has(&lifecycle, "project_id", "TEXT", true)
        && has(&lifecycle, "finding_identity", "TEXT", true)
        && has(&lifecycle, "finding_key", "TEXT", true)
        && has(&lifecycle, "rule_id", "TEXT", true)
        && has(&lifecycle, "rule_version", "INTEGER", true)
        && has(&lifecycle, "lifecycle_state", "TEXT", true)
        && has(&lifecycle, "observation_digest", "TEXT", false)
        && has(&lifecycle, "material_basis_digest", "TEXT", false)
        && has(&lifecycle, "run_id", "TEXT", true)
        && has(&lifecycle, "semantic_epoch_id", "TEXT", true)
        && has(&lifecycle, "observed_at", "TEXT", true);
    let lifecycle_sql = compact_sql(&table_sql(conn, "narrative_maintenance_finding_lifecycle")?);
    Ok(observation_columns
        && attention_columns
        && lifecycle_columns
        && lifecycle_sql
            .contains("check(lifecycle_statein('new','recurring','changed','resolved'))")
        && has_c2_finding_identity_data_migration_marker(conn)?)
}

/// SCHEMA 30: a Dependency Edge records the Run that declared it. Nullable by
/// design — an Edge under a Consumer kind this build cannot resolve a Run for
/// carries NULL, and `restore_rebuild` reports that rather than guessing.
fn has_v30_dependency_edge_owning_run_column(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_dependency_edges")? {
        return Ok(false);
    }
    Ok(table_columns(conn, "narrative_dependency_edges")?
        .iter()
        .any(|column| column.name == "owning_run_id" && column.declared_type == "TEXT"))
}

/// SCHEMA 27: a Repair lease names the Run entitled to apply it, so the
/// mutation transaction can compare-and-swap the whole lease row instead of
/// trusting a claim it made before a slow backup. Nullable by design — a
/// lease claimed before this migration carries NULL and fails the CAS,
/// which is the safe direction.
fn has_v27_repair_lease_run_binding(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_maintenance_repair_leases")? {
        return Ok(false);
    }
    Ok(table_columns(conn, "narrative_maintenance_repair_leases")?
        .iter()
        .any(|column| column.name == "active_run_id" && column.declared_type == "TEXT"))
}

/// SCHEMA 26: a system Run records the request that asked for it, kept
/// separate from `work_key`'s work equivalence. Nullable by design —
/// interpretation Runs and every Run created before this have no request
/// identity — so this checks presence and type, not NOT NULL.
fn has_v26_run_request_identity_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_extraction_runs")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "narrative_extraction_runs")?;
    Ok([
        "request_id",
        "idempotency_domain",
        "request_payload_digest",
        "actor_id",
    ]
    .iter()
    .all(|name| {
        columns
            .iter()
            .any(|column| column.name == *name && column.declared_type == "TEXT")
    }))
}

/// SCHEMA 25: Maintenance Attention carries the OCC / request-identity /
/// actor columns its ADR 006 route requires. `set_by` is gone — `actor_id`
/// replaces it and is NOT NULL, so an unattributed disposition cannot be
/// written at all.
fn has_v25_attention_occ_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_maintenance_attention")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "narrative_maintenance_attention")?;
    let has_column = |name: &str, declared_type: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name
                && column.declared_type == declared_type
                && column.not_null == not_null
        })
    };
    Ok(has_column("actor_id", "TEXT", true)
        && has_column("request_id", "TEXT", true)
        && has_column("payload_digest", "TEXT", true)
        && has_column("reason", "TEXT", false)
        && has_column("version", "INTEGER", true)
        && !columns.iter().any(|column| column.name == "set_by"))
}

fn has_v16_scene_event_incarnation_column(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "scene_events")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "scene_events")?;
    Ok(columns.iter().any(|column| {
        column.name == "incarnation_token"
            && column.declared_type == "TEXT"
            && column.not_null
            && column.default.as_deref() == Some("''")
    }))
}

fn has_v15_prepared_commit_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_apply_commits")?
        || !table_exists(conn, "narrative_proposal_revisions")?
    {
        return Ok(false);
    }
    let commit_cols = table_columns(conn, "narrative_apply_commits")?;
    let revision_cols = table_columns(conn, "narrative_proposal_revisions")?;
    let has_text = |cols: &[ColumnShape], name: &str| {
        cols.iter()
            .any(|c| c.name == name && c.declared_type == "TEXT")
    };
    let has_int = |cols: &[ColumnShape], name: &str| {
        cols.iter()
            .any(|c| c.name == name && c.declared_type == "INTEGER")
    };
    Ok(has_text(&commit_cols, "prepared_plan_json")
        && has_int(&commit_cols, "prepared_policy_version")
        && has_text(&commit_cols, "prepared_at")
        && has_text(&commit_cols, "authority_digest")
        && has_text(&revision_cols, "plan_fragment_json")
        && has_text(&revision_cols, "plan_fragment_digest"))
}

fn has_v17_reconciliation_envelope_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_proposal_revisions")?
        || !table_exists(conn, "narrative_revision_source_basis")?
    {
        return Ok(false);
    }
    let revisions = table_columns(conn, "narrative_proposal_revisions")?;
    let source_basis = table_columns(conn, "narrative_revision_source_basis")?;
    let has_text = |columns: &[ColumnShape], name: &str| {
        columns
            .iter()
            .any(|column| column.name == name && column.declared_type == "TEXT")
    };
    Ok(has_text(&revisions, "origin_kind")
        && has_text(&revisions, "reconciliation_envelope_json")
        && has_text(&revisions, "reconciliation_envelope_digest")
        && has_text(&source_basis, "revision_id")
        && has_text(&source_basis, "source_kind")
        && has_text(&source_basis, "source_key")
        && has_text(&source_basis, "revision_token"))
}

fn has_v18_projection_freshness_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_projection_freshness")?
        || !table_exists(conn, "narrative_projection_dependencies")?
    {
        return Ok(false);
    }
    let freshness = table_columns(conn, "narrative_projection_freshness")?;
    let dependencies = table_columns(conn, "narrative_projection_dependencies")?;
    let has_text = |columns: &[ColumnShape], name: &str| {
        columns
            .iter()
            .any(|column| column.name == name && column.declared_type == "TEXT")
    };
    Ok(has_text(&freshness, "application_id")
        && has_text(&freshness, "status")
        && has_text(&freshness, "updated_at")
        && has_text(&dependencies, "application_id")
        && has_text(&dependencies, "source_kind")
        && has_text(&dependencies, "source_key")
        && has_text(&dependencies, "observed_revision_token")
        && has_text(&dependencies, "propagation"))
}

fn has_v19_field_authority_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_field_authority")?
        || !table_exists(conn, "narrative_proposal_decisions")?
    {
        return Ok(false);
    }
    let authority = table_columns(conn, "narrative_field_authority")?;
    let decisions = table_columns(conn, "narrative_proposal_decisions")?;
    let has_text = |columns: &[ColumnShape], name: &str| {
        columns
            .iter()
            .any(|column| column.name == name && column.declared_type == "TEXT")
    };
    let has_int = |columns: &[ColumnShape], name: &str| {
        columns
            .iter()
            .any(|column| column.name == name && column.declared_type == "INTEGER")
    };
    Ok(has_text(&authority, "project_id")
        && has_text(&authority, "entity_kind")
        && has_text(&authority, "entity_id")
        && has_text(&authority, "field_path")
        && has_text(&authority, "owner_kind")
        && has_int(&authority, "explicit_lock")
        && has_int(&authority, "version")
        && has_text(&authority, "updated_at")
        && has_text(&decisions, "actor_kind")
        && has_text(&decisions, "actor_id")
        && has_text(&decisions, "authority_scope")
        && has_text(&decisions, "override_field_paths_json"))
}

fn has_v20_retraction_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_proposal_applications")? {
        return Ok(false);
    }
    let applications = table_columns(conn, "narrative_proposal_applications")?;
    let has_text = |name: &str| {
        applications
            .iter()
            .any(|column| column.name == name && column.declared_type == "TEXT")
    };
    let triggers: i64 = conn.query_row(
        "SELECT COUNT(*)
           FROM sqlite_master
          WHERE type = 'trigger'
            AND name IN (
              'narrative_revision_immutable_after_apply_update',
              'narrative_revision_envelope_immutable_update',
              'narrative_source_basis_immutable_update',
              'narrative_source_basis_immutable_delete',
              'narrative_revision_immutable_after_apply_delete',
              'narrative_decision_immutable_after_apply_update',
              'narrative_decision_immutable_after_apply_delete',
              'narrative_application_immutable_update',
              'narrative_application_immutable_delete',
              'narrative_application_kind_guard',
              'narrative_application_compensation_guard'
            )",
        [],
        |row| row.get(0),
    )?;
    let source_delete_trigger: Option<String> = conn
        .query_row(
            "SELECT sql
               FROM sqlite_master
              WHERE type = 'trigger'
                AND name = 'narrative_source_basis_immutable_delete'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(has_text("application_kind")
        && has_text("compensates_application_id")
        && triggers == 11
        && source_delete_trigger
            .as_deref()
            .map(compact_sql)
            .is_some_and(|sql| {
                sql.contains(
                    "whenexists(select1fromnarrative_proposal_applicationswhererevision_id=old.revision_id)",
                )
            }))
}

fn has_v21_change_feed_columns(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "narrative_change_transactions",
        "narrative_change_events",
        "narrative_change_cursors",
        "narrative_change_sets",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }

    let transactions = table_columns(conn, "narrative_change_transactions")?;
    let events = table_columns(conn, "narrative_change_events")?;
    let cursors = table_columns(conn, "narrative_change_cursors")?;
    let change_sets = table_columns(conn, "narrative_change_sets")?;
    let has_column = |columns: &[ColumnShape], name: &str, declared_type: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name
                && column.declared_type == declared_type
                && column.not_null == not_null
        })
    };

    let required_indexes = [
        (
            "idx_narrative_change_transactions_project_sequence",
            &["project_id", "source_change_event_sequence"][..],
        ),
        (
            "idx_narrative_change_events_project_sequence",
            &["project_id", "canonical_sequence", "event_ordinal"][..],
        ),
        (
            "idx_narrative_change_cursors_project",
            &["project_id", "consumer_id"][..],
        ),
        (
            "idx_narrative_change_sets_project_range",
            &[
                "project_id",
                "from_sequence_exclusive",
                "through_sequence_inclusive",
            ][..],
        ),
    ];
    for (index, expected_columns) in required_indexes {
        let actual_columns = index_columns(conn, index)?;
        if !actual_columns
            .iter()
            .map(String::as_str)
            .eq(expected_columns.iter().copied())
        {
            return Ok(false);
        }
    }

    let transaction_sql = compact_sql(&table_sql(conn, "narrative_change_transactions")?);
    let event_sql = compact_sql(&table_sql(conn, "narrative_change_events")?);

    Ok(has_column(&transactions, "id", "TEXT", true)
        && has_column(&transactions, "project_id", "TEXT", true)
        && has_column(&transactions, "request_id", "TEXT", true)
        && has_column(&transactions, "source_domain", "TEXT", true)
        && has_column(
            &transactions,
            "source_change_event_uid",
            "TEXT",
            true,
        )
        && has_column(
            &transactions,
            "source_change_event_sequence",
            "INTEGER",
            true,
        )
        && has_column(&transactions, "cause_kind", "TEXT", true)
        && has_column(
            &transactions,
            "original_transaction_id",
            "TEXT",
            false,
        )
        && has_column(&transactions, "commit_id", "TEXT", false)
        && has_column(&transactions, "journal_id", "TEXT", false)
        && has_column(&transactions, "application_ids_json", "TEXT", true)
        && has_column(&transactions, "payload_digest", "TEXT", true)
        && has_column(&transactions, "created_at", "TEXT", true)
        && has_column(&events, "id", "TEXT", true)
        && has_column(&events, "project_id", "TEXT", true)
        && has_column(&events, "transaction_id", "TEXT", true)
        && has_column(&events, "canonical_change_event_uid", "TEXT", true)
        && has_column(&events, "canonical_sequence", "INTEGER", true)
        && has_column(&events, "event_ordinal", "INTEGER", true)
        && has_column(&events, "object_key_json", "TEXT", true)
        && has_column(&events, "change_kind", "TEXT", true)
        && has_column(&events, "mutation_kind", "TEXT", true)
        && has_column(&events, "before_version", "INTEGER", false)
        && has_column(&events, "before_digest", "TEXT", false)
        && has_column(&events, "after_version", "INTEGER", false)
        && has_column(&events, "after_digest", "TEXT", false)
        && has_column(&events, "changed_paths_json", "TEXT", true)
        && has_column(&events, "text_impact_json", "TEXT", false)
        && has_column(&events, "structural_impact_json", "TEXT", false)
        && has_column(&events, "occurred_at", "TEXT", true)
        && has_column(&cursors, "project_id", "TEXT", true)
        && has_column(&cursors, "consumer_id", "TEXT", true)
        && has_column(
            &cursors,
            "acknowledged_through_sequence",
            "INTEGER",
            true,
        )
        && has_column(&cursors, "lease_owner", "TEXT", false)
        && has_column(&cursors, "lease_expires_at", "TEXT", false)
        && has_column(&cursors, "last_error", "TEXT", false)
        && has_column(&cursors, "updated_at", "TEXT", true)
        && has_column(&change_sets, "id", "TEXT", true)
        && has_column(&change_sets, "project_id", "TEXT", true)
        && has_column(
            &change_sets,
            "from_sequence_exclusive",
            "INTEGER",
            true,
        )
        && has_column(
            &change_sets,
            "through_sequence_inclusive",
            "INTEGER",
            true,
        )
        && has_column(&change_sets, "event_ids_json", "TEXT", true)
        && has_column(&change_sets, "affected_objects_json", "TEXT", true)
        && has_column(&change_sets, "digest", "TEXT", true)
        && has_column(&change_sets, "created_at", "TEXT", true)
        && transaction_sql.contains(
            "foreignkey(project_id,source_change_event_uid)referenceschange_events(project_id,event_uid)",
        )
        && transaction_sql.contains(
            "foreignkey(project_id,original_transaction_id)referencesnarrative_change_transactions(project_id,id)ondeletecascade",
        )
        && event_sql.contains(
            "foreignkey(project_id,transaction_id)referencesnarrative_change_transactions(project_id,id)",
        )
        && event_sql.contains(
            "foreignkey(project_id,canonical_change_event_uid)referenceschange_events(project_id,event_uid)",
        ))
}

fn has_v22_change_feed_writer_correlation(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_change_transactions")? {
        return Ok(false);
    }
    let transactions = table_columns(conn, "narrative_change_transactions")?;
    let has_required_origin = transactions.iter().any(|column| {
        column.name == "origin"
            && column.declared_type == "TEXT"
            && column.not_null
            && column.default.is_none()
    });
    let has_optional_undo_journal = transactions.iter().any(|column| {
        column.name == "undo_journal_id"
            && column.declared_type == "TEXT"
            && !column.not_null
            && column.default.is_none()
    });
    if !has_required_origin || !has_optional_undo_journal {
        return Ok(false);
    }
    let transaction_sql = compact_sql(&table_sql(conn, "narrative_change_transactions")?);
    Ok(transaction_sql.contains(
        "check(originin('human','ai-apply','import','undo','redo','restore','migration'))",
    ))
}

fn has_change_feed_object_heads(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_change_object_heads")? {
        return Ok(false);
    }
    let columns = table_columns(conn, "narrative_change_object_heads")?;
    let required_columns = [
        ("project_id", "TEXT", true),
        ("object_identity", "TEXT", true),
        ("after_version", "INTEGER", false),
        ("after_digest", "TEXT", false),
        ("event_id", "TEXT", true),
        ("canonical_sequence", "INTEGER", true),
        ("event_ordinal", "INTEGER", true),
        ("updated_at", "TEXT", true),
    ];
    let has_columns = required_columns.iter().all(|(name, declared, not_null)| {
        columns.iter().any(|column| {
            column.name == *name
                && column.declared_type == *declared
                && column.not_null == *not_null
        })
    });
    if !has_columns {
        return Ok(false);
    }
    let identity_index = index_columns(conn, "sqlite_autoindex_narrative_change_object_heads_1")?;
    let sequence_index = index_columns(conn, "idx_narrative_change_object_heads_project_sequence")?;
    Ok(identity_index
        .iter()
        .map(String::as_str)
        .eq(["project_id", "object_identity"])
        && sequence_index.iter().map(String::as_str).eq([
            "project_id",
            "canonical_sequence",
            "event_ordinal",
        ]))
}

fn has_v23_semantic_build_graph_tables(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "narrative_semantic_epochs",
        "narrative_dependency_edges",
        "narrative_dependency_edge_states",
        "narrative_consumer_freshness",
        "narrative_application_contributions",
        "narrative_maintenance_finding_observations",
        "narrative_maintenance_attention",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }

    let has_column = |columns: &[ColumnShape], name: &str, declared_type: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name
                && column.declared_type == declared_type
                && column.not_null == not_null
        })
    };

    let epochs = table_columns(conn, "narrative_semantic_epochs")?;
    let edges = table_columns(conn, "narrative_dependency_edges")?;
    let edge_states = table_columns(conn, "narrative_dependency_edge_states")?;
    let freshness = table_columns(conn, "narrative_consumer_freshness")?;
    let contributions = table_columns(conn, "narrative_application_contributions")?;
    let observations = table_columns(conn, "narrative_maintenance_finding_observations")?;
    let attention = table_columns(conn, "narrative_maintenance_attention")?;

    let epochs_ok = has_column(&epochs, "id", "TEXT", true)
        && has_column(&epochs, "project_id", "TEXT", true)
        && has_column(&epochs, "epoch_number", "INTEGER", true)
        && has_column(&epochs, "reason", "TEXT", true)
        && has_column(&epochs, "triggered_by_change_event_uid", "TEXT", false)
        && has_column(&epochs, "created_at", "TEXT", true);

    let edges_ok = has_column(&edges, "id", "TEXT", true)
        && has_column(&edges, "project_id", "TEXT", true)
        && has_column(&edges, "consumer_kind", "TEXT", true)
        && has_column(&edges, "consumer_key", "TEXT", true)
        && has_column(&edges, "source_object_identity", "TEXT", true)
        && has_column(&edges, "read_set_json", "TEXT", true)
        && has_column(&edges, "generated_by_transaction_id", "TEXT", false)
        && has_column(&edges, "created_at", "TEXT", true);

    let edge_states_ok = has_column(&edge_states, "edge_id", "TEXT", true)
        && has_column(&edge_states, "project_id", "TEXT", true)
        && has_column(&edge_states, "evidence_freshness", "TEXT", true)
        && has_column(&edge_states, "reason_code", "TEXT", false)
        && has_column(&edge_states, "build_action", "TEXT", true)
        && has_column(&edge_states, "evaluated_at_epoch_id", "TEXT", true)
        && has_column(&edge_states, "evaluated_at", "TEXT", true);

    let freshness_ok = has_column(&freshness, "project_id", "TEXT", true)
        && has_column(&freshness, "consumer_kind", "TEXT", true)
        && has_column(&freshness, "consumer_key", "TEXT", true)
        && has_column(&freshness, "evidence_freshness", "TEXT", true)
        && has_column(&freshness, "build_action", "TEXT", true)
        && has_column(&freshness, "semantic_epoch_id", "TEXT", true)
        && has_column(&freshness, "last_evaluated_run_id", "TEXT", false)
        && has_column(&freshness, "updated_at", "TEXT", true);

    let contributions_ok = has_column(&contributions, "id", "TEXT", true)
        && has_column(&contributions, "project_id", "TEXT", true)
        && has_column(&contributions, "application_id", "TEXT", true)
        && has_column(&contributions, "target_object_identity", "TEXT", true)
        && has_column(&contributions, "field_path", "TEXT", true)
        && has_column(&contributions, "target_state", "TEXT", true)
        && has_column(&contributions, "created_at", "TEXT", true)
        // SCHEMA 29: provenance, value baseline, and the Maintenance
        // ownership axis. The three provenance columns are NOT NULL because
        // every Contribution is produced by an Application that has them;
        // the rest are nullable because "not known" is a real answer for a
        // row the Backfill wrote.
        && has_column(&contributions, "commit_id", "TEXT", true)
        && has_column(&contributions, "proposal_id", "TEXT", true)
        && has_column(&contributions, "revision_id", "TEXT", true)
        && has_column(&contributions, "operation_id", "TEXT", false)
        && has_column(&contributions, "maintenance_ownership", "TEXT", true)
        && has_column(&contributions, "baseline_sequence", "INTEGER", false)
        && has_column(&contributions, "target_state_sequence", "INTEGER", false)
        && has_column(&contributions, "target_state_updated_at", "TEXT", false);

    let observations_ok = has_column(&observations, "id", "TEXT", true)
        && has_column(&observations, "project_id", "TEXT", true)
        && has_column(&observations, "run_id", "TEXT", true)
        && has_column(&observations, "semantic_epoch_id", "TEXT", true)
        && has_column(&observations, "edge_id", "TEXT", false)
        && has_column(&observations, "finding_key", "TEXT", true)
        && has_column(&observations, "reason_code", "TEXT", true)
        && has_column(&observations, "evidence_freshness_snapshot", "TEXT", true)
        && has_column(&observations, "material_basis_digest", "TEXT", true)
        && has_column(&observations, "observed_at", "TEXT", true);

    let attention_ok = has_column(&attention, "project_id", "TEXT", true)
        && has_column(&attention, "finding_key", "TEXT", true)
        && has_column(&attention, "disposition", "TEXT", true)
        && has_column(&attention, "material_basis_digest", "TEXT", true)
        && has_column(&attention, "snoozed_until", "TEXT", false)
        && has_column(&attention, "set_at", "TEXT", true);
    // `set_by` deliberately absent: SCHEMA 25 replaced that nullable column
    // with the NOT NULL `actor_id`, checked by
    // `has_v25_attention_occ_columns`. Asserting it here would make the
    // current schema fail its own invariants.

    let attention_sql = compact_sql(&table_sql(conn, "narrative_maintenance_attention")?);
    let freshness_sql = compact_sql(&table_sql(conn, "narrative_consumer_freshness")?);

    Ok(epochs_ok
        && edges_ok
        && edge_states_ok
        && freshness_ok
        && contributions_ok
        && observations_ok
        && attention_ok
        // Attention is a durable, non-epoch-bound, no-backflow typed-writer
        // table: its disposition enum must never include a Freshness value,
        // which would make it look like a second Freshness authority.
        && attention_sql.contains("check(dispositionin('snoozed','dismissed','flagged'))")
        // The one Freshness authority: evidence_freshness stays a closed
        // enum on the canonical current-value table.
        && freshness_sql.contains(
            "check(evidence_freshnessin('fresh','stale','source-missing','anchor-mismatch','read-set-drift','unknown'))",
        ))
}

fn has_v23_execution_state_check_constraints(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "narrative_extraction_runs",
        "narrative_extraction_tasks",
        "narrative_extraction_attempts",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }

    let runs = table_columns(conn, "narrative_extraction_runs")?;
    let attempts = table_columns(conn, "narrative_extraction_attempts")?;
    let has_column = |columns: &[ColumnShape], name: &str, declared_type: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name
                && column.declared_type == declared_type
                && column.not_null == not_null
        })
    };

    let runs_columns_ok = has_column(&runs, "run_kind", "TEXT", true)
        && has_column(&runs, "consumer_id", "TEXT", false)
        && has_column(&runs, "semantic_epoch_id", "TEXT", false)
        && has_column(&runs, "work_key", "TEXT", false)
        && has_column(&runs, "terminal_reason_code", "TEXT", false)
        && has_column(&runs, "superseded_by_run_id", "TEXT", false);

    let attempts_columns_ok = has_column(&attempts, "failure_code", "TEXT", false)
        && has_column(&attempts, "retry_disposition", "TEXT", false)
        && has_column(&attempts, "policy_version", "TEXT", false)
        && has_column(&attempts, "next_attempt_at", "TEXT", false);

    let runs_sql = compact_sql(&table_sql(conn, "narrative_extraction_runs")?);
    let tasks_sql = compact_sql(&table_sql(conn, "narrative_extraction_tasks")?);
    let attempts_sql = compact_sql(&table_sql(conn, "narrative_extraction_attempts")?);

    Ok(runs_columns_ok
        && attempts_columns_ok
        && runs_sql.contains(
            "check(statusin('pending','running','completed','failed','cancelled','superseded'))",
        )
        && tasks_sql.contains(
            "check(statusin('queued','running','completed','failed','cancelled'))",
        )
        && attempts_sql.contains("check(statusin('running','completed','failed'))")
        && attempts_sql.contains("check(failure_codeisnullorfailure_codeglob'nex_*')")
        && attempts_sql.contains(
            "check(retry_dispositionisnullorretry_dispositionin('retryable','terminal','superseded','manual'))",
        ))
}

fn has_v23_change_cursor_reservation_columns(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "narrative_change_cursors")? {
        return Ok(false);
    }
    let cursors = table_columns(conn, "narrative_change_cursors")?;
    let has_column = |columns: &[ColumnShape], name: &str, declared_type: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name
                && column.declared_type == declared_type
                && column.not_null == not_null
        })
    };
    let columns_ok = has_column(&cursors, "semantic_epoch_id", "TEXT", false)
        && has_column(&cursors, "reserved_through_sequence", "INTEGER", false)
        && has_column(&cursors, "active_run_id", "TEXT", false);
    if !columns_ok {
        return Ok(false);
    }
    let cursors_sql = compact_sql(&table_sql(conn, "narrative_change_cursors")?);
    Ok(cursors_sql.contains(
        "check((active_run_idisnullandreserved_through_sequenceisnull)or(active_run_idisnotnullandreserved_through_sequenceisnotnullandsemantic_epoch_idisnotnull))",
    ) && cursors_sql.contains(
        "check(reserved_through_sequenceisnullorreserved_through_sequence>=acknowledged_through_sequence)",
    ))
}

fn has_v24_run_kind_policy_tables(conn: &Connection) -> anyhow::Result<bool> {
    for table in [
        "narrative_semantic_index_metadata",
        "narrative_maintenance_repair_leases",
    ] {
        if !table_exists(conn, table)? {
            return Ok(false);
        }
    }
    if !table_exists(conn, "narrative_dependency_edge_states")?
        || !table_exists(conn, "narrative_consumer_freshness")?
        || !table_exists(conn, "narrative_extraction_runs")?
    {
        return Ok(false);
    }

    let has_column = |columns: &[ColumnShape], name: &str, declared_type: &str, not_null: bool| {
        columns.iter().any(|column| {
            column.name == name
                && column.declared_type == declared_type
                && column.not_null == not_null
        })
    };

    let index_metadata = table_columns(conn, "narrative_semantic_index_metadata")?;
    let repair_leases = table_columns(conn, "narrative_maintenance_repair_leases")?;
    let edge_states = table_columns(conn, "narrative_dependency_edge_states")?;
    let freshness = table_columns(conn, "narrative_consumer_freshness")?;

    let index_metadata_ok = has_column(&index_metadata, "project_id", "TEXT", true)
        && has_column(&index_metadata, "index_key", "TEXT", true)
        && has_column(&index_metadata, "generation", "INTEGER", true)
        && has_column(&index_metadata, "built_at", "TEXT", true)
        && has_column(&index_metadata, "source_digest", "TEXT", true)
        && has_column(&index_metadata, "dependency_set_digest", "TEXT", true)
        && has_column(&index_metadata, "dirty_cache_flag", "INTEGER", true);

    let repair_leases_ok = has_column(&repair_leases, "project_id", "TEXT", true)
        && has_column(&repair_leases, "lease_owner", "TEXT", true)
        && has_column(&repair_leases, "verify_run_id", "TEXT", true)
        && has_column(&repair_leases, "repair_plan_digest", "TEXT", true)
        && has_column(&repair_leases, "semantic_epoch_id", "TEXT", true)
        && has_column(&repair_leases, "claimed_at", "TEXT", true)
        && has_column(&repair_leases, "expires_at", "TEXT", true);

    let baseline_columns_ok =
        has_column(
            &edge_states,
            "observed_source_revision_token",
            "TEXT",
            false,
        ) && has_column(&edge_states, "observed_source_digest", "TEXT", false)
            && has_column(&freshness, "dependency_set_digest", "TEXT", false);

    if !(index_metadata_ok && repair_leases_ok && baseline_columns_ok) {
        return Ok(false);
    }

    let index_metadata_sql = compact_sql(&table_sql(conn, "narrative_semantic_index_metadata")?);
    let repair_leases_sql = compact_sql(&table_sql(conn, "narrative_maintenance_repair_leases")?);
    let runs_sql = compact_sql(&table_sql(conn, "narrative_extraction_runs")?);

    Ok(index_metadata_sql.contains("check(generation>=0)")
        && index_metadata_sql.contains("check(dirty_cache_flagin(0,1))")
        && repair_leases_sql.contains("primarykey(project_id)")
        && runs_sql.contains(
            "check(run_kindin('interpretation','freshness-evaluation','semantic-index-rebuild','manual-rebuild','backfill','dependency-verify','dependency-repair'))",
        ))
}

fn has_occ_integer_column(columns: &[ColumnShape], name: &str) -> bool {
    columns.iter().any(|column| {
        column.name == name
            && column.declared_type == "INTEGER"
            && column.not_null
            && column.default.as_deref() == Some("0")
    })
}

fn has_timestamp_text_column(columns: &[ColumnShape], name: &str) -> bool {
    columns
        .iter()
        .any(|column| column.name == name && column.declared_type == "TEXT" && column.not_null)
}

fn has_text_column(columns: &[ColumnShape], name: &str) -> bool {
    columns
        .iter()
        .any(|column| column.name == name && column.declared_type == "TEXT" && column.not_null)
}

/// Whether this workspace has seen the current revision of the SCHEMA 28 C2
/// identity data migration.
///
/// SCHEMA 28's repair is a data migration, so on physical evidence alone a
/// complete SCHEMA 27 database already satisfies every other clause here --
/// and both of `migrate_impl`'s fast paths would then skip it. This is what
/// makes the repair's completion part of the checkpoint.
///
/// It reads a durable marker rather than inspecting today's rows, because
/// the two questions differ. "Are any repairable identities left?" cannot
/// separate a workspace the migration never touched from one an earlier
/// SCHEMA 28 build already rewrote *without* invalidating the Freshness that
/// had been decided against the identities it replaced. Both look clean; only
/// one is. The evidence that distinguishes them is what that build did, which
/// exists nowhere unless it was written down.
///
/// The marker carries a contract version so the migration can gain a side
/// effect inside one `SCHEMA_VERSION` and still re-run on workspaces that
/// only saw the earlier revision.
fn has_c2_identity_data_migration_marker(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "schema_data_migrations")? {
        return Ok(false);
    }
    let applied: Option<i64> = conn
        .query_row(
            "SELECT contract_version FROM schema_data_migrations WHERE migration_id = ?1",
            [C2_IDENTITY_MIGRATION_ID],
            |row| row.get(0),
        )
        .optional()?;
    Ok(applied.is_some_and(|version| version >= C2_IDENTITY_CONTRACT_VERSION))
}

/// Gate C2-2 moved the live Producer's Dependency Edges from Run grain onto
/// the Proposal Revisions that declared them. Like SCHEMA 28's identity
/// repair this changes rows rather than shape, so nothing physical
/// distinguishes a workspace it has run on from one it has not -- only the
/// marker does.
fn has_c2_consumer_grain_data_migration_marker(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "schema_data_migrations")? {
        return Ok(false);
    }
    let applied: Option<i64> = conn
        .query_row(
            "SELECT contract_version FROM schema_data_migrations WHERE migration_id = ?1",
            [C2_CONSUMER_GRAIN_MIGRATION_ID],
            |row| row.get(0),
        )
        .optional()?;
    Ok(applied.is_some_and(|version| version >= C2_CONSUMER_GRAIN_CONTRACT_VERSION))
}

/// Mirrors `migrate.rs`'s constants of the same name; a test pins them.
pub const C2_CONSUMER_GRAIN_MIGRATION_ID: &str = "narrative-c2-consumer-grain-v30";
/// See [`C2_CONSUMER_GRAIN_MIGRATION_ID`].
pub const C2_CONSUMER_GRAIN_CONTRACT_VERSION: i64 = 1;

/// Mirrors `migrate.rs`'s SCHEMA 31 data migration marker.
pub const C2_FINDING_IDENTITY_MIGRATION_ID: &str = "narrative-c2-finding-identity-v31";
pub const C2_FINDING_IDENTITY_CONTRACT_VERSION: i64 = 1;

fn has_c2_finding_identity_data_migration_marker(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "schema_data_migrations")? {
        return Ok(false);
    }
    let applied: Option<i64> = conn
        .query_row(
            "SELECT contract_version FROM schema_data_migrations WHERE migration_id = ?1",
            [C2_FINDING_IDENTITY_MIGRATION_ID],
            |row| row.get(0),
        )
        .optional()?;
    Ok(applied.is_some_and(|version| version >= C2_FINDING_IDENTITY_CONTRACT_VERSION))
}

/// Mirrors `migrate.rs`'s SCHEMA 32 data migration marker.
pub const C2_APPLICATION_REKEY_MIGRATION_ID: &str = "narrative-c2-application-rekey-v32";
pub const C2_APPLICATION_REKEY_CONTRACT_VERSION: i64 = 1;

fn has_c2_application_rekey_data_migration_marker(conn: &Connection) -> anyhow::Result<bool> {
    if !table_exists(conn, "schema_data_migrations")? {
        return Ok(false);
    }
    let applied: Option<i64> = conn
        .query_row(
            "SELECT contract_version FROM schema_data_migrations WHERE migration_id = ?1",
            [C2_APPLICATION_REKEY_MIGRATION_ID],
            |row| row.get(0),
        )
        .optional()?;
    // Exact-version contract, shared with the C2-ZB migration body: a future
    // marker version is unsupported and must not checkpoint as complete.
    Ok(applied.is_some_and(|version| version == C2_APPLICATION_REKEY_CONTRACT_VERSION))
}

/// Mirrors `migrate.rs`'s constants of the same name; a test pins them.
pub const C2_IDENTITY_MIGRATION_ID: &str = "narrative-c2-identity-v28";
/// See [`C2_IDENTITY_MIGRATION_ID`].
pub const C2_IDENTITY_CONTRACT_VERSION: i64 = 2;

fn table_exists(conn: &Connection, table: &str) -> anyhow::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1
        )",
        [table],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

fn table_sql(conn: &Connection, table: &str) -> anyhow::Result<String> {
    conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

struct ColumnShape {
    name: String,
    declared_type: String,
    not_null: bool,
    default: Option<String>,
    primary_key: i32,
}

fn table_columns(conn: &Connection, table: &str) -> anyhow::Result<Vec<ColumnShape>> {
    let mut statement = conn.prepare(
        "SELECT name, type, \"notnull\", dflt_value, pk
           FROM pragma_table_info(?1)
          ORDER BY cid",
    )?;
    let columns = statement
        .query_map([table], |row| {
            Ok(ColumnShape {
                name: row.get(0)?,
                declared_type: row.get::<_, String>(1)?.to_ascii_uppercase(),
                not_null: row.get(2)?,
                default: row.get(3)?,
                primary_key: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(anyhow::Error::from)?;
    Ok(columns)
}

fn index_columns(conn: &Connection, index: &str) -> anyhow::Result<Vec<String>> {
    let mut statement = conn.prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno")?;
    let columns = statement
        .query_map([index], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(anyhow::Error::from)?;
    Ok(columns)
}

fn foreign_key_matches(
    conn: &Connection,
    table: &str,
    from: &str,
    parent: &str,
    to: &str,
) -> anyhow::Result<bool> {
    foreign_key_matches_action(conn, table, from, parent, to, "CASCADE")
}

fn foreign_key_targets(
    conn: &Connection,
    table: &str,
    from: &str,
    parent: &str,
    to: &str,
) -> anyhow::Result<bool> {
    foreign_key_exists(conn, table, from, parent, to)
}

fn foreign_key_matches_action(
    conn: &Connection,
    table: &str,
    from: &str,
    parent: &str,
    to: &str,
    expected_action: &str,
) -> anyhow::Result<bool> {
    let foreign_keys = foreign_key_rows(conn, table)?;
    Ok(foreign_keys
        .iter()
        .any(|(actual_from, actual_parent, actual_to, on_delete)| {
            actual_from == from
                && actual_parent == parent
                && actual_to == to
                && on_delete.eq_ignore_ascii_case(expected_action)
        }))
}

fn foreign_key_exists(
    conn: &Connection,
    table: &str,
    from: &str,
    parent: &str,
    to: &str,
) -> anyhow::Result<bool> {
    let foreign_keys = foreign_key_rows(conn, table)?;
    Ok(foreign_keys
        .iter()
        .any(|(actual_from, actual_parent, actual_to, _)| {
            actual_from == from && actual_parent == parent && actual_to == to
        }))
}

fn foreign_key_rows(
    conn: &Connection,
    table: &str,
) -> anyhow::Result<Vec<(String, String, String, String)>> {
    let mut statement = conn.prepare(
        "SELECT \"from\", \"table\", \"to\", on_delete
           FROM pragma_foreign_key_list(?1)",
    )?;
    let foreign_keys = statement
        .query_map([table], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(foreign_keys)
}

pub(crate) fn compact_sql(sql: &str) -> String {
    sql.chars()
        .filter(|character| !character.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn author_order_primary_key_refuses_null() -> anyhow::Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("CREATE TABLE projects(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p');")?;
        conn.execute_batch(NARRATIVE_AUTHOR_ORDERS_V58_DDL)?;
        let error = conn
            .execute_batch(
                "INSERT INTO narrative_author_orders
                    (order_id,project_id,before_kind,before_id,after_kind,after_id,semantic_key,created_at)
                 VALUES (NULL,'p','scene','s','event','e','key','now')",
            )
            .expect_err("a NULL order_id must be refused");
        assert!(error.to_string().contains("NOT NULL"), "{error}");
        Ok(())
    }

    #[test]
    fn author_order_storage_requires_exact_columns_keys_and_indexes() -> anyhow::Result<()> {
        let conn = Connection::open_in_memory()?;
        assert!(!has_author_order_storage(&conn)?);
        conn.execute_batch(NARRATIVE_AUTHOR_ORDERS_V58_DDL)?;
        assert!(has_author_order_storage(&conn)?);
        for (original, changed) in [
            ("order_id TEXT PRIMARY KEY NOT NULL", "order_id TEXT PRIMARY KEY"),
            ("order_id TEXT PRIMARY KEY NOT NULL", "order_id TEXT NOT NULL"),
            ("before_id TEXT NOT NULL", "before_id TEXT"),
            ("row_version INTEGER", "row_version REAL"),
            ("DEFAULT 0", "DEFAULT 1"),
            ("ON DELETE CASCADE", "ON DELETE RESTRICT"),
            ("CREATE UNIQUE INDEX", "CREATE INDEX"),
            ("project_id, semantic_key", "semantic_key, project_id"),
            ("(project_id, semantic_key);", "(project_id, semantic_key) WHERE row_version > 0;"),
        ] {
            let db = Connection::open_in_memory()?;
            db.execute_batch(&NARRATIVE_AUTHOR_ORDERS_V58_DDL.replace(original, changed))?;
            assert!(!has_author_order_storage(&db)?, "{changed}");
        }
        Ok(())
    }

    #[test]
    fn context_storage_requires_the_exact_keys_and_column_shapes() -> anyhow::Result<()> {
        let conn = Connection::open_in_memory()?;
        assert!(!has_codex_context_storage(&conn)?);
        conn.execute_batch(NARRATIVE_CODEX_CONTEXT_V57_DDL)?;
        assert!(has_codex_context_storage(&conn)?);
        for (original, changed) in [
            ("field_digest TEXT", "field_digest INTEGER"),
            ("field_text TEXT", "field_text TEXT NOT NULL"),
            ("scope_kind, scope_id", "scope_id, scope_kind"),
            (
                "task_id TEXT NOT NULL REFERENCES narrative_extraction_tasks(id) ON DELETE CASCADE",
                "task_id TEXT NOT NULL",
            ),
        ] {
            let db = Connection::open_in_memory()?;
            db.execute_batch(&NARRATIVE_CODEX_CONTEXT_V57_DDL.replace(original, changed))?;
            assert!(!has_codex_context_storage(&db)?, "{changed}");
        }
        Ok(())
    }

    #[test]
    fn scene_ref_checkpoint_accepts_the_one_line_trigger_and_keeps_case() {
        let one_line = CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let other_case = one_line.replace("__grimodex_", "__GRIMODEX_");
        // SQLite reads U+00A0 as part of a name, so it does not separate words.
        let no_break_space = one_line.replacen("OF scene_id ON", "OF scene_id\u{a0} ON", 1);
        for (trigger, expected) in [
            (one_line, true),
            (other_case, false),
            (no_break_space, false),
        ] {
            let conn = Connection::open_in_memory().expect("open fixture database");
            conn.execute_batch(
                "CREATE TABLE tree_nodes (id TEXT PRIMARY KEY);
                 CREATE TABLE change_events (id INTEGER, scene_id TEXT, scene_ref TEXT);",
            )
            .expect("create fixture tables");
            conn.execute_batch(&trigger).expect("install trigger");
            assert_eq!(
                has_change_events_scene_ref(&conn).expect("probe"),
                expected,
                "{trigger}"
            );
        }
    }

    #[test]
    fn scene_ref_checkpoint_requires_nullable_text_without_a_foreign_key() {
        for (declaration, expected) in [
            ("TEXT", true),
            ("INTEGER", false),
            ("TEXT NOT NULL", false),
            ("TEXT REFERENCES tree_nodes(id)", false),
            ("TEXT PRIMARY KEY", false),
        ] {
            let conn = Connection::open_in_memory().expect("open fixture database");
            conn.execute_batch(&format!(
                "CREATE TABLE tree_nodes (id TEXT PRIMARY KEY);
                 CREATE TABLE change_events (id INTEGER, scene_id TEXT, scene_ref {declaration});"
            ))
            .expect("create fixture tables");
            conn.execute_batch(CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL)
                .expect("install canonical capture trigger");
            assert_eq!(
                has_change_events_scene_ref(&conn).expect("probe"),
                expected,
                "{declaration}"
            );
        }
    }

    fn converged_v2_connection() -> Connection {
        let conn = Connection::open_in_memory().expect("open fixture database");
        conn.execute_batch(
            "PRAGMA user_version = 2;
             CREATE TABLE ai_audit_events (
                id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                scope_id            TEXT NOT NULL,
                project_id          TEXT,
                sequence            INTEGER NOT NULL,
                event_id            TEXT NOT NULL,
                execution_id        TEXT NOT NULL,
                operation_id        TEXT NOT NULL,
                parent_execution_id TEXT,
                path_id             TEXT NOT NULL,
                event_type          TEXT NOT NULL,
                timestamp           INTEGER NOT NULL,
                recorded_at         INTEGER NOT NULL,
                payload             TEXT NOT NULL,
                payload_sha256      TEXT NOT NULL,
                prev_hash           TEXT NOT NULL,
                hash                TEXT NOT NULL,
                CHECK (
                    (scope_id = 'workspace' AND project_id IS NULL)
                    OR
                    (project_id IS NOT NULL AND scope_id = 'project:' || project_id)
                )
             );
             CREATE UNIQUE INDEX uq_ai_audit_scope_seq
                ON ai_audit_events(scope_id, sequence);
             CREATE UNIQUE INDEX uq_ai_audit_scope_event
                ON ai_audit_events(scope_id, event_id);
             CREATE INDEX idx_ai_audit_scope_execution
                ON ai_audit_events(scope_id, execution_id, sequence);
             CREATE INDEX idx_ai_audit_scope_execution_event_type
                ON ai_audit_events(scope_id, execution_id, event_type);
             CREATE INDEX idx_ai_audit_scope_operation
                ON ai_audit_events(scope_id, operation_id, sequence);
             CREATE INDEX idx_ai_audit_scope_timestamp
                ON ai_audit_events(scope_id, timestamp, sequence);
             CREATE TABLE post_effect_runs (
                id TEXT PRIMARY KEY,
                prompt_version TEXT NOT NULL
             );
             CREATE TABLE post_effect_annotations (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                category TEXT NOT NULL,
                metadata TEXT
             );
             CREATE TABLE editor_stickies (
                id TEXT PRIMARY KEY
             );",
        )
        .expect("create converged v2 fixture");
        conn
    }

    #[test]
    fn schema_4_disables_v2_marker_fast_path() {
        let conn = converged_v2_connection();
        assert!(!is_converged_v2_workspace_schema(&conn).expect("inspect fixture"));
        assert!(has_v3_physical_invariants(&conn).expect("v3 physical still holds"));
    }

    #[test]
    fn recognizes_the_historical_v3_checkpoint_but_does_not_skip_v4() {
        let conn = converged_v2_connection();
        assert!(has_v3_checkpoint_invariants(&conn).expect("inspect v3 fixture"));
        // Current is v7; previous-marker write compat needs full current invariants.
        assert!(!is_previous_workspace_schema_write_compatible(&conn)
            .expect("inspect current compatibility"));

        conn.execute_batch("DROP INDEX idx_ai_audit_scope_timestamp")
            .expect("remove required index");
        assert!(!has_v3_checkpoint_invariants(&conn).expect("inspect partial fixture"));
    }

    #[test]
    fn rejects_unrepaired_live_comment_metadata() {
        let conn = converged_v2_connection();
        conn.execute(
            "INSERT INTO post_effect_runs (id, prompt_version)
             VALUES ('live-run', 'pseudo_comment_live_v1.0')",
            [],
        )
        .expect("insert live run");
        conn.execute(
            "INSERT INTO post_effect_annotations (id, run_id, category, metadata)
             VALUES ('live-ann', 'live-run', 'pseudo_comment', '{}')",
            [],
        )
        .expect("insert unrepaired annotation");

        assert!(!has_v3_physical_invariants(&conn).expect("inspect legacy metadata"));
    }

    #[test]
    fn rejects_v2_schema_without_editor_stickies() {
        let conn = converged_v2_connection();
        conn.execute_batch("DROP TABLE editor_stickies")
            .expect("remove editor sticky invariant");

        assert!(!has_v3_physical_invariants(&conn).expect("inspect missing stickies"));
    }

    #[test]
    fn rejects_partial_audit_index() {
        let conn = converged_v2_connection();
        conn.execute_batch(
            "DROP INDEX uq_ai_audit_scope_event;
             CREATE UNIQUE INDEX uq_ai_audit_scope_event
                ON ai_audit_events(scope_id, event_id)
                WHERE 0;",
        )
        .expect("replace required index with partial index");

        assert!(!has_v3_physical_invariants(&conn).expect("inspect partial index"));
    }

    #[test]
    fn rejects_audit_schema_without_scope_constraint() {
        let conn = converged_v2_connection();
        conn.execute_batch(
            "DROP TABLE ai_audit_events;
             CREATE TABLE ai_audit_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scope_id TEXT NOT NULL,
                project_id TEXT,
                sequence INTEGER NOT NULL,
                event_id TEXT NOT NULL,
                execution_id TEXT NOT NULL,
                operation_id TEXT NOT NULL,
                parent_execution_id TEXT,
                path_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                recorded_at INTEGER NOT NULL,
                payload TEXT NOT NULL,
                payload_sha256 TEXT NOT NULL,
                prev_hash TEXT NOT NULL,
                hash TEXT NOT NULL
             );",
        )
        .expect("replace audit table without CHECK");

        assert!(!has_v3_physical_invariants(&conn).expect("inspect missing CHECK"));
    }

    #[test]
    fn v4_checkpoint_requires_singleton_policy_row() {
        let conn = converged_v2_connection();
        assert!(!has_v4_checkpoint_invariants(&conn).expect("missing table"));
        conn.execute_batch(
            "CREATE TABLE narrative_runtime_policy (
                singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
                runtime_mode TEXT NOT NULL,
                maintenance_enabled INTEGER NOT NULL,
                generic_import_enabled INTEGER NOT NULL,
                background_ai_enabled INTEGER NOT NULL,
                version INTEGER NOT NULL DEFAULT 1
             );
             INSERT INTO narrative_runtime_policy (
                singleton_id, runtime_mode, maintenance_enabled,
                generic_import_enabled, background_ai_enabled, version
             ) VALUES (1, 'review-only', 0, 0, 0, 1);",
        )
        .expect("create policy");
        assert!(has_v4_checkpoint_invariants(&conn).expect("policy present"));
    }

    /// `_en` の AFTER DELETE trigger は、guard なしの現行の形が 5 本そろったときだけ
    /// 真になる。guard 付きの旧形（cascade で孤児を残す）と欠落は偽。
    #[test]
    fn en_fts_delete_triggers_probe_requires_the_unguarded_shape() {
        let conn = Connection::open_in_memory().expect("open");
        for (_, base_table, _) in EN_FTS_DELETE_TRIGGERS {
            conn.execute_batch(&format!("CREATE TABLE {base_table} (id TEXT);"))
                .expect("base table");
        }
        let install = |conn: &Connection, trigger: &str, base: &str, fts: &str| {
            conn.execute_batch(&en_fts_delete_trigger_sql(trigger, base, fts))
                .expect("install trigger");
        };
        assert!(!has_en_fts_delete_triggers(&conn).expect("no triggers"));
        for (trigger, base_table, fts_table) in EN_FTS_DELETE_TRIGGERS {
            install(&conn, trigger, base_table, fts_table);
        }
        assert!(has_en_fts_delete_triggers(&conn).expect("all current"));

        // guard 付きの旧形に戻すと偽になる。
        conn.execute_batch(
            "DROP TRIGGER snippets_fts_en_ad;
             CREATE TRIGGER snippets_fts_en_ad AFTER DELETE ON snippets
               WHEN (SELECT language FROM projects WHERE id = old.project_id) LIKE 'en%'
             BEGIN DELETE FROM snippets_fts_en WHERE rowid = old.rowid; END;",
        )
        .expect("legacy guarded");
        assert!(!has_en_fts_delete_triggers(&conn).expect("guarded"));

        // 1 本だけ欠けても偽になる。戻せば真。
        conn.execute_batch("DROP TRIGGER snippets_fts_en_ad;")
            .expect("drop");
        assert!(!has_en_fts_delete_triggers(&conn).expect("missing"));
        install(&conn, "snippets_fts_en_ad", "snippets", "snippets_fts_en");
        assert!(has_en_fts_delete_triggers(&conn).expect("restored"));
    }
}
