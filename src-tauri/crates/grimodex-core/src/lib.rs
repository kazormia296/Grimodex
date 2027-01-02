//! Lightweight shared primitives for Grimodex AI writes (no ort/lindera).

pub const SCHEMA_VERSION: i32 = 62;
/// Last *published* workspace schema (v2.0.10). Gate A2 release fixtures must
/// stamp this marker — not [`PREVIOUS_COMPATIBLE_SCHEMA_VERSION`], which tracks
/// the in-tree previous marker for open fast-path / Schema bump bookkeeping and
/// can diverge from the physical seed after intermediate bumps (e.g. 3→4).
pub const LAST_PUBLIC_RELEASE_SCHEMA_VERSION: i32 = 2;
pub const PREVIOUS_COMPATIBLE_SCHEMA_VERSION: i32 = 61;
pub const PREVIOUS_COMPATIBLE_TARGET_SCHEMA_VERSION: i32 = 62;

/// Commit a manually-opened transaction, rolling back if the COMMIT itself
/// fails. On the shared single connection a failed COMMIT (deferred FK check,
/// SQLITE_BUSY, disk-full, ...) otherwise leaves the transaction open, so the
/// next caller inherits a zombie transaction and its writes silently ride on or
/// get rolled back with it. Always leaves the connection in autocommit state on
/// return.
pub fn commit_or_rollback(conn: &rusqlite::Connection) -> anyhow::Result<()> {
    if let Err(e) = conn.execute_batch("COMMIT") {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(e.into());
    }
    Ok(())
}

/// Millisecond-precision, `Z`-suffixed RFC3339 timestamp for the current
/// instant. Centralizes the `chrono` dependency for crates (e.g.
/// `grimodex-node`) that need a wall-clock stamp but don't otherwise pull in
/// `chrono` directly.
pub fn now_rfc3339_millis() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub mod atomic_file;
pub mod authorship_count;
pub mod authorship_count_html;
pub mod body_mention_index;
pub mod canonical_json;
pub mod change_events;
pub mod chronicle_calendar;
pub mod chronicle_order;
pub mod chronicle_time;
pub mod codex_body;
pub mod codex_matching;
// 旧範囲の診断専用。保存・起動経路には接続しない。
#[cfg_attr(not(test), allow(dead_code))]
mod codex_pm_domain;
#[cfg_attr(not(test), allow(dead_code))]
mod codex_pm_projection;
pub mod codex_state_storage;
pub mod contract_string;
pub mod license;
pub mod narrative_change_review;
pub mod narrative_d4;
pub mod narrative_dependency;
pub mod narrative_identity_diff;
pub mod narrative_ir;
pub mod narrative_nir1;
pub mod narrative_nir1_receipt;
pub mod narrative_object_identity;
pub mod narrative_phase;
pub mod narrative_project_scope_authority;
pub mod narrative_scene_body_declaration;
pub mod narrative_scene_scope;
pub mod narrative_scope_authority_basis;
pub mod narrative_scope_dependency_projection;
pub mod nir1_local_io;
pub mod nir1_local_send_policy;
pub mod nir1_local_wire;
pub mod pm_markdown;
pub mod pm_text;
pub mod policy;
// C2・C3 の診断用。保存・起動経路には接続しない。
#[cfg_attr(not(test), allow(dead_code))]
mod projection_range_plan;
pub mod snapshots;
// 製品の入口には接続せず、後続の投影計画からだけ使う。
#[cfg_attr(not(test), allow(dead_code))]
mod snippet_html_map;
#[cfg_attr(not(test), allow(dead_code))]
mod snippet_html_projection;
pub mod state_change;
pub mod summary_document;
pub mod undo_journal;
pub mod workspace_schema;
pub mod write_clock;
pub mod writes;

pub use canonical_json::{
    canonical_json_bytes, canonical_json_digest, canonical_json_sha256, canonical_json_string,
    CanonicalDigestSink, CanonicalJsonError, CanonicalJsonStream,
};
