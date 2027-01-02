//! 削除ごとの控えを、ゴミ箱の記録または対応する履歴の操作からだけ参照する。

use std::collections::BTreeMap;

use chrono::Utc;
use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{NarrativeChangeEventInput, SkippedLink};

mod apply;
pub(super) use apply::finish;
pub(crate) mod history;
mod unsaved;

pub(super) use unsaved::deleted_foreshadow;

// delete_cv_on_* の保護条件と同じ。版の本文は削除の応答や履歴には載せない。
const DELETED_VERSIONS: &str = "entity_id=?1
    AND id NOT IN (SELECT version_id FROM project_snapshot_entries)
    AND id NOT IN (SELECT body_version_id FROM project_snapshot_tree_nodes WHERE body_version_id IS NOT NULL)
    AND id NOT IN (SELECT body_version_id FROM project_snapshot_codex_entries WHERE body_version_id IS NOT NULL)
    AND id NOT IN (SELECT body_version_id FROM project_snapshot_snippets WHERE body_version_id IS NOT NULL)";
const VERSION_BYTES: usize = 2 * 1024 * 1024;

const SCENE_DIRECT: [&str; 2] = ["label", "scenePin"];

fn notice_kind(name: &str) -> &str {
    match name {
        "plotBranch" | "plotStart" | "plotEnd" | "planPosition" => "plot",
        _ => name,
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    rows: BTreeMap<String, Vec<Value>>,
    /// 段階 ID → 定義 ID → 値と欄の型。壊れた値は紐づけ全体ではなく個別に見送る。
    #[serde(default, skip_serializing_if = "Value::is_null")]
    phase_values: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    versions_over_limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    discarded: Vec<SkippedLink>,
    unreadable: BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    mismatch: BTreeMap<String, usize>,
    /// 控えない紐づけの種類ごとの件数。この欄の無い控えは、件数を持たない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unsaved: Option<BTreeMap<String, usize>>,
    /// 控えを作った時の最後の履歴。これより後の履歴は、削除の後の編集。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    journal_mark: Option<String>,
}

// 位置を持たない旧控えも読む。型の壊れた行は控え全体でなくその一件だけを見送る。
#[derive(Deserialize)]
pub(super) struct PayoffRange {
    #[serde(default, alias = "payoffFromPos")]
    pub payoff_from_pos: Option<i64>,
    #[serde(default, alias = "payoffToPos")]
    pub payoff_to_pos: Option<i64>,
}

#[derive(Default)]
pub(crate) struct Outcome {
    wrote_links: bool,
    before: BTreeMap<(&'static str, String), Option<crate::reference_cascade_feed::ReferenceCascade>>,
    pub events: Vec<NarrativeChangeEventInput>,
    pub skipped: Vec<SkippedLink>,
    pub expired: bool,
    /// 控えない紐づけの件数を持たない控え。
    pub unrecorded: bool,
}

impl Outcome {
    fn skip(&mut self, kind: &str, reason: &str, count: usize) {
        let kind = notice_kind(kind);
        if let Some(row) = self
            .skipped
            .iter_mut()
            .find(|r| r.kind == kind && r.reason == reason)
        {
            row.count = row.count.saturating_add(count);
        } else {
            self.skipped.push(SkippedLink {
                kind: kind.into(),
                reason: reason.into(),
                count,
                version_counts: None,
            });
        }
    }
}

pub(crate) fn read_row(row: &rusqlite::Row<'_>) -> Option<Value> {
    let mut object = serde_json::Map::new();
    for (i, name) in row.as_ref().column_names().enumerate() {
        let value = match row.get_ref(i).ok()? {
            ValueRef::Null => Value::Null,
            ValueRef::Text(bytes) => Value::from(std::str::from_utf8(bytes).ok()?),
            ValueRef::Integer(n) => Value::from(n),
            ValueRef::Real(n) if n.is_finite() => Value::from(n),
            _ => return None,
        };
        object.insert(name.to_string(), value);
    }
    Some(Value::Object(object))
}

impl Snapshot {
    fn check_project(
        &mut self,
        conn: &Connection,
        project: &str,
        kind: &str,
    ) -> anyhow::Result<()> {
        for (name, rows) in &mut self.rows {
            let (table, column) = match name.as_str() {
                "participant" | "sceneEvent" | "eventPrimary" | "eventLocation" => {
                    ("events", "event_id")
                }
                "foreshadow" | "setups" | "payoffs" | "payoffScene" | "payoffSupport" => {
                    ("foreshadows", "foreshadow_id")
                }
                "plot" | "plotStart" | "plotEnd" | "planPosition" => ("plot_threads", "thread_id"),
                "plotBranch" => ("plot_threads", ""),
                "phaseAnchor" | "childEntry" => ("codex_entries", "entry_id"),
                "snippetScene" => ("snippets", "snippet_id"),
                "povCharacter" | "location" => ("tree_nodes", "scene_id"),
                "detail" => ("codex_detail_definitions", "definition_id"),
                "tag" => ("codex_tags", "tag_id"),
                "label" => ("labels", "label_id"),
                "mapPosition" | "mapEdge" => ("map_boards", "board_id"),
                "scenePin" if kind == "scene" => ("codex_entries", "entry_id"),
                "scenePin" => ("tree_nodes", "scene_id"),
                "relation" | "dismissed" => ("codex_entries", ""),
                _ => continue,
            };
            let mut stmt = conn.prepare(&format!(
                "SELECT 1 FROM {table} WHERE id=?1 AND project_id=?2"
            ))?;
            let mut local = Vec::with_capacity(rows.len());
            for row in rows.drain(..) {
                let mut belongs = |key: &str| stmt.exists(params![row[key].as_str(), project]);
                let matches = match name.as_str() {
                    "plotBranch" => {
                        row["project_id"] == project
                            && belongs("from_thread_id")?
                            && belongs("to_thread_id")?
                    }
                    "relation" => {
                        row["project_id"] == project
                            && belongs("from_codex_id")?
                            && belongs("to_codex_id")?
                    }
                    "dismissed" => belongs("entry_id")? && belongs("dismissed_id")?,
                    _ => belongs(column)?,
                };
                if matches {
                    local.push(row);
                } else {
                    *self.mismatch.entry(name.clone()).or_default() += 1;
                }
            }
            *rows = local;
        }
        Ok(())
    }

    fn scene_versions(&mut self, conn: &Connection, original: &str) -> anyhow::Result<bool> {
        // 種類別の索引を版番号順にたどり、本文全体を並べ替えずに済ませる。
        let mut stmt = conn.prepare(&format!(
            "SELECT * FROM content_versions WHERE entity_type='scene' AND {DELETED_VERSIONS}
             UNION ALL SELECT * FROM content_versions WHERE entity_type='note' AND {DELETED_VERSIONS}
             ORDER BY version_number DESC"
        ))?;
        let mut rows = stmt.query([original])?;
        let mut remaining = VERSION_BYTES;
        let mut seen = 0;
        while let Some(row) = rows.next()? {
            let ValueRef::Text(bytes) = row.get_ref("content")? else {
                *self.unreadable.entry("versions".into()).or_default() += 1;
                seen += 1;
                continue;
            };
            if bytes.len() > remaining {
                // 上限を過ぎた古い版は本文を読まず、件数だけを残す。
                let total: i64 = conn.query_row(
                    &format!("SELECT count(*) FROM content_versions
                              WHERE entity_type IN ('scene','note') AND {DELETED_VERSIONS}"),
                    [original], |r| r.get(0),
                )?;
                self.versions_over_limit = Some(usize::try_from(total)? - seen);
                return Ok(true);
            }
            remaining -= bytes.len();
            seen += 1;
            self.record("versions", row);
        }
        Ok(seen != 0)
    }

    fn record(&mut self, kind: &str, row: &rusqlite::Row<'_>) {
        if let Some(value) = read_row(row) {
            self.rows.entry(kind.into()).or_default().push(value);
        } else {
            *self.unreadable.entry(kind.into()).or_default() += 1;
        }
    }

    fn collect(
        &mut self,
        conn: &Connection,
        kind: &str,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> anyhow::Result<()> {
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query(args)?;
        while let Some(row) = rows.next()? {
            self.record(kind, row);
        }
        Ok(())
    }
}

pub(crate) fn capture(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    journal: &str,
) -> anyhow::Result<Value> {
    let mut snapshot = Snapshot::default();
    match kind {
        "codex-entry" => {
            snapshot.phase_values = super::phases::capture_values(conn, project, original)?;
            for (name, query) in [
                ("childEntry", "SELECT id AS entry_id,parent_id FROM codex_entries WHERE parent_id=?1"),
                ("povCharacter", "SELECT id AS scene_id,pov_character_id FROM tree_nodes WHERE pov_character_id=?1"),
                ("location", "SELECT id AS scene_id,location_id FROM tree_nodes WHERE location_id=?1"),
                ("eventPrimary", "SELECT id AS event_id,primary_codex_id FROM events WHERE primary_codex_id=?1"),
                ("eventLocation", "SELECT id AS event_id,location_codex_id FROM events WHERE location_codex_id=?1"),
                (
                    "detail",
                    "SELECT * FROM codex_detail_values WHERE entry_id=?1",
                ),
                (
                    "relation",
                    "SELECT * FROM codex_relations WHERE from_codex_id=?1 OR to_codex_id=?1",
                ),
                ("tag", "SELECT * FROM codex_entry_tags WHERE entry_id=?1"),
                (
                    "scenePin",
                    "SELECT * FROM scene_codex_pins WHERE entry_id=?1",
                ),
                (
                    "quickPin",
                    "SELECT * FROM codex_quick_pins WHERE entry_id=?1",
                ),
                (
                    "dismissed",
                    "SELECT * FROM codex_dismissed_relations WHERE entry_id=?1 OR dismissed_id=?1",
                ),
                (
                    "participant",
                    "SELECT * FROM event_participants WHERE codex_entry_id=?1",
                ),
                (
                    "foreshadow",
                    "SELECT * FROM foreshadow_codex_links WHERE codex_entry_id=?1",
                ),
            ] {
                snapshot.collect(conn, name, query, [original])?;
            }
        }
        "snippet" => snapshot.collect(
            conn,
            "tag",
            "SELECT * FROM snippet_entry_tags WHERE snippet_id=?1",
            [original],
        )?,
        "scene" => {
            // 行ごと消える紐づけは全列、参照だけが空になる相手は番号と対象の欄だけを控える。
            for (name, query) in [
                ("setups", "SELECT * FROM foreshadow_setups WHERE scene_id=?1"),
                ("payoffs", "SELECT * FROM foreshadow_payoffs WHERE scene_id=?1"),
                ("payoffSupport", "SELECT l.* FROM foreshadow_setup_payoff_links l
                    JOIN foreshadow_setups s ON s.id=l.setup_id AND s.foreshadow_id=l.foreshadow_id
                    JOIN foreshadow_payoffs p ON p.id=l.payoff_id AND p.foreshadow_id=l.foreshadow_id
                    WHERE s.scene_id=?1 OR p.scene_id=?1"),
                ("payoffScene", "SELECT id AS foreshadow_id,payoff_scene_id,payoff_from_pos,payoff_to_pos
                    FROM foreshadows WHERE payoff_scene_id=?1"),
                ("plot", "SELECT * FROM plot_thread_scene_links WHERE node_id=?1"),
                ("plotBranch", "SELECT * FROM plot_thread_branches WHERE at_node_id=?1"),
                ("plotStart", "SELECT id AS thread_id,start_node_id FROM plot_threads WHERE start_node_id=?1"),
                ("plotEnd", "SELECT id AS thread_id,end_node_id FROM plot_threads WHERE end_node_id=?1"),
                ("planPosition", "SELECT id AS plan_id,thread_id,after_node_id,version FROM plot_thread_plans WHERE after_node_id=?1"),
                ("sceneEvent", "SELECT * FROM scene_events WHERE scene_id=?1"),
                ("phaseAnchor", "SELECT id AS phase_id,entry_id,anchor_node_id FROM codex_entry_phases WHERE anchor_node_id=?1"),
                ("snippetScene", "SELECT id AS snippet_id,scene_id FROM snippets WHERE scene_id=?1"),
            ] {
                snapshot.collect(conn, name, query, [original])?;
            }
            snapshot.collect(
                conn,
                "label",
                "SELECT n.*, l.* FROM tree_node_labels n
                 LEFT JOIN labels l ON l.id=n.label_id AND l.project_id=?2 WHERE n.node_id=?1",
                [original, project],
            )?;
            snapshot.collect(
                conn,
                "scenePin",
                "SELECT * FROM scene_codex_pins WHERE scene_id=?1",
                [original],
            )?;
            snapshot.collect(
                conn,
                "reveal",
                "SELECT id AS event_id FROM events WHERE project_id=?1 AND reveal_scene_id=?2",
                [project, original],
            )?;
            snapshot.collect(
                conn,
                "authorReveal",
                "SELECT id AS event_id FROM events WHERE project_id=?1 AND author_reveal_scene_id=?2",
                [project, original],
            )?;
        }
        _ => anyhow::bail!("unsupported link snapshot kind"),
    }
    if kind != "scene" {
        let (target, anchor) = if kind == "snippet" {
            ("snippet_id", "snippet_anchor_id")
        } else {
            ("codex_entry_id", "codex_anchor_id")
        };
        snapshot.collect(
            conn,
            "spotlight",
            &format!(
                "SELECT p.session_id,p.with_children,p.pin_source FROM chat_session_pinned_codex p
             JOIN chat_sessions s ON s.id=p.session_id WHERE s.project_id=?1 AND p.{target}=?2"
            ),
            [project, original],
        )?;
        snapshot.collect(
            conn,
            "anchor",
            &format!(
                "SELECT id AS session_id FROM chat_sessions WHERE project_id=?1 AND {anchor}=?2"
            ),
            [project, original],
        )?;
    }
    let column = match kind {
        "scene" => "tree_node_id",
        "snippet" => "snippet_id",
        _ => "codex_entry_id",
    };
    snapshot.collect(
        conn,
        "mapPosition",
        &format!("SELECT * FROM map_node_positions WHERE {column}=?1"),
        [original],
    )?;
    // 位置番号が同じでも参照先の変わった線を結ばないよう、相手の種類と番号も照合する。
    snapshot.collect(
        conn,
        "mapEdge",
        &format!("SELECT e.*, p.id AS owner_position_id, q.node_ref_type AS peer_type,
                         coalesce(q.tree_node_id,q.codex_entry_id,q.snippet_id,q.sticky_id,q.ai_branch_id) AS peer_id
                    FROM map_node_positions p
                    JOIN map_edges e ON e.from_position_id=p.id OR e.to_position_id=p.id
                    LEFT JOIN map_node_positions q ON q.id=CASE WHEN e.from_position_id=p.id
                        THEN e.to_position_id ELSE e.from_position_id END AND q.board_id=e.board_id
                   WHERE p.{column}=?1"),
        [original],
    )?;
    // 場面のラベルとピンは下の予約件数に含まれる。作品の照合で分ける前に一度だけ数える。
    let mut count = snapshot.rows.iter()
        .filter(|(name, _)| kind != "scene" || !SCENE_DIRECT.contains(&name.as_str()))
        .map(|(_, rows)| rows.len())
        .sum::<usize>();
    snapshot.check_project(conn, project, kind)?;
    let unsaved = unsaved::count(conn, kind, original)?;
    // 本文が空でもピンやラベルがあれば、ゴミ箱への記録を予約する。
    if kind == "scene" {
        count += unsaved.get("scenePin").copied().unwrap_or_default()
            + unsaved.get("label").copied().unwrap_or_default();
        // 版は紐づけの実数には加えず、履歴しかない場面でも記録を予約する。
        if snapshot.scene_versions(conn, original)? {
            count = count.max(1);
        }
    }
    snapshot.unsaved = Some(unsaved);
    snapshot.journal_mark = history::mark(conn, project)?;
    // 同じ履歴で再削除した後は、以前の控えをゴミ箱専用にする。
    conn.execute(
        "UPDATE trash_link_snapshots SET journal_id=NULL
          WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND journal_id IS NOT NULL",
        [project, kind, original],
    )?;
    let receipt = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO trash_link_snapshots
        (receipt_id,project_id,kind,original_id,journal_id,rows_json,created_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![
            receipt,
            project,
            kind,
            original,
            journal,
            serde_json::to_string(&snapshot)?,
            Utc::now().to_rfc3339()
        ],
    )?;
    Ok(json!({
        "receiptId": receipt,
        "count": count,
        "unreadable": snapshot.unreadable.values().sum::<usize>()
    }))
}

pub(super) fn bind(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    item: &str,
    receipt: &str,
) -> anyhow::Result<()> {
    let bound = conn.execute(
        "UPDATE trash_link_snapshots SET item_id=?5
         WHERE receipt_id=?1 AND item_id IS NULL AND project_id=?2 AND kind=?3 AND original_id=?4
           AND journal_id IS NOT NULL AND julianday(created_at) >= julianday('now','-1 day')",
        params![receipt, project, kind, original, item],
    )?;
    if bound == 0 {
        // 長い休止を挟んだ保留は、本文だけを記録して期限の過ぎた控えを破棄する。
        let expired = conn.execute(
            "DELETE FROM trash_link_snapshots
              WHERE receipt_id=?1 AND item_id IS NULL AND project_id=?2 AND kind=?3 AND original_id=?4
                AND journal_id IS NOT NULL AND julianday(created_at) < julianday('now','-1 day')",
            [receipt, project, kind, original],
        )?;
        if expired == 0 {
            // 取り消しや掃除が控えを先に消した場合も、同じ作品・対象の削除応答と合えば記録する。
            let domain = match kind {
                "codex-entry" => "renderer_agent_codex_delete",
                "snippet" => "snippet_delete",
                "scene" => "tree_node_delete",
                _ => anyhow::bail!("unsupported link snapshot kind"),
            };
            let pruned: bool = conn.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM trash_link_snapshots WHERE receipt_id=?1)
                    AND EXISTS(SELECT 1 FROM idempotency_requests
                        WHERE project_id=?2 AND domain=?3
                          AND CASE WHEN domain='tree_node_delete' THEN EXISTS(
                              SELECT 1 FROM json_each(tombstone_json,'$.sceneLinkSnapshots')
                               WHERE value->>'receiptId'=?1 AND value->>'sceneId'=?4)
                          ELSE tombstone_json->>'$.linkSnapshot.receiptId'=?1
                            AND tombstone_json->>'entityId'=?4 END)",
                [receipt, project, domain, original],
                |r| r.get(0),
            )?;
            anyhow::ensure!(pruned, "Trash link receipt does not match this deletion");
        }
    }
    Ok(())
}

/// 再送時は同じ削除に結んだゴミ箱の記録だけを使う。未記録・復元済みは空の控えではない。
pub(crate) fn codex_delete_snapshot(
    conn: &Connection,
    project: &str,
    entry: &str,
    response: &Value,
) -> anyhow::Result<(Vec<Value>, Vec<Value>)> {
    let receipt = super::required_string(&response["linkSnapshot"], "receiptId")?;
    let (raw, deleted_at): (String, String) = conn.query_row(
        "SELECT t.payload, t.deleted_at FROM trash_link_snapshots s
           JOIN trash_items t ON t.id=s.item_id AND t.project_id=s.project_id
          WHERE s.receipt_id=?1 AND s.project_id=?2 AND s.original_id=?3 AND s.journal_id=?4
            AND s.kind='codex-entry' AND t.kind='structure-item' AND t.sub_kind=s.kind",
        params![receipt, project, entry, response["undoJournalId"].as_str()],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut payload: Value = serde_json::from_str(&raw)?;
    anyhow::ensure!(
        payload["originalId"] == entry
            && ["phasesUnreadable", "stickiesUnreadable"]
                .iter()
                .all(|key| { matches!(payload.get(key), None | Some(Value::Bool(false))) }),
        "Incomplete Codex trash record"
    );
    let mut stickies = Vec::new();
    let mut collect = |owner: &mut Value, phase: Option<&str>| -> anyhow::Result<()> {
        let Some(notes) = owner.as_object_mut().and_then(|o| o.remove("stickies")) else {
            return Ok(());
        };
        let Value::Array(notes) = notes else {
            anyhow::bail!("Invalid Codex stickies");
        };
        for note in notes {
            // ゴミ箱に元の付箋の番号・版・日時はない。写しの復元とは別の番号を削除ごとに割り当てる。
            let sticky =
                super::restored_sticky_payload(&note, receipt, stickies.len(), project, "")
                    .ok_or_else(|| anyhow::anyhow!("Invalid Codex sticky"))?;
            crate::editor_stickies::validate_create_content(&sticky)?;
            anyhow::ensure!(
                safe_integer(sticky.color_slot) && safe_integer(sticky.z_index),
                "Invalid sticky position"
            );
            stickies.push(json!({
                "id": sticky.id, "projectId": project, "version": 0,
                "createdAt": deleted_at, "updatedAt": deleted_at,
                "documentKey": {"kind":"codex", "id":entry, "phaseId":phase},
                "body": sticky.body, "paletteId": sticky.palette_id, "colorSlot": sticky.color_slot,
                "inlineOffset": sticky.inline_offset, "blockOffset": sticky.block_offset, "zIndex": sticky.z_index
            }));
        }
        Ok(())
    };
    collect(&mut payload, None)?;
    let Value::Array(mut phases) = payload["phases"].take() else {
        anyhow::bail!("Missing Codex phases");
    };
    for phase in &mut phases {
        let id = super::required_string(phase, "id")?.to_owned();
        // IPC が一覧全体を取り除かないよう、1 件でも読めなければ再送を断る。
        let nullable =
            |value: Option<&Value>| matches!(value, Some(Value::Null | Value::String(_)));
        anyhow::ensure!(
            phase["entryId"] == entry
                && phase["version"].as_i64().is_some_and(safe_integer)
                && ["label", "createdAt", "updatedAt"]
                    .iter()
                    .all(|k| phase[k].is_string())
                && [
                    "anchorNodeId",
                    "summaryOverride",
                    "contentOverride",
                    "contextModeOverride"
                ]
                .iter()
                .all(|k| nullable(phase.get(k)))
                && phase["detailOverrides"].as_array().is_some_and(|rows| rows
                    .iter()
                    .all(|row| { row["definitionId"].is_string() && nullable(row.get("value")) })),
            "Invalid Codex phase"
        );
        collect(phase, Some(&id))?;
    }
    Ok((phases, stickies))
}

fn safe_integer(n: i64) -> bool {
    n.unsigned_abs() < (1 << 53)
}

fn snapshot_json(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<String> {
    // 保存形式が違う場合も JSON の検査で読めない控えとして扱う。
    Ok(row.get_ref(index)?.as_str().unwrap_or_default().to_owned())
}

pub(crate) fn skipped_scene_links(
    conn: &Connection,
    project: &str,
    original: &str,
    journal: &str,
    receipt: &str,
) -> anyhow::Result<Outcome> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT rows_json FROM trash_link_snapshots WHERE project_id=?1 AND kind='scene'
            AND original_id=?2 AND journal_id=?3 AND receipt_id=?4",
            [project, original, journal, receipt],
            |row| snapshot_json(row, 0),
        )
        .optional()?;
    let mut outcome = Outcome::default();
    if let Some(raw) = raw {
        if let Ok(snapshot) = serde_json::from_str::<Snapshot>(&raw) {
            for kind in ["authorReveal", "reveal"] {
                let count = snapshot.rows.get(kind).map_or(0, Vec::len);
                if count > 0 {
                    outcome.skip(kind, "notRestored", count);
                }
            }
        } else {
            outcome.skip("unknown", "unreadable", 1);
        }
    }
    Ok(outcome)
}

pub(crate) fn undo(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    journal: &str,
    receipt: Option<&str>,
) -> anyhow::Result<Outcome> {
    undo_inner(conn, project, kind, original, journal, receipt, false)
}

/// 場面を履歴から作り直した取引だけが、その場面に直接付くラベルとピンを戻せる。
pub(crate) fn undo_scene(
    conn: &Connection,
    project: &str,
    scene: &str,
    journal: &str,
    receipt: &str,
) -> anyhow::Result<Outcome> {
    undo_inner(conn, project, "scene", scene, journal, Some(receipt), true)
}

fn undo_inner(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    journal: &str,
    receipt: Option<&str>,
    recreated_scene: bool,
) -> anyhow::Result<Outcome> {
    let Some(receipt) = receipt else {
        return Ok(Outcome::default());
    };
    let row = conn
        .query_row(
            "SELECT rows_json, item_id IS NULL, julianday(created_at) < julianday('now','-1 day')
           FROM trash_link_snapshots
          WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND journal_id=?4
            AND receipt_id=?5",
            params![project, kind, original, journal, receipt],
            |r| {
                Ok((
                    snapshot_json(r, 0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, Option<bool>>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((raw, unbound, expired)) = row else {
        let wrote_links = conn
            .query_row(
                "SELECT wrote_links FROM trash_restored_ids
                 WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND receipt_id=?4",
                params![project, kind, original, receipt],
                |r| r.get(0),
            )
            .optional()?;
        let mut outcome = Outcome::default();
        match wrote_links {
            // 種類ごとの控えは復元時に消えるため、写しに付いた控え 1 件として知らせる。
            Some(true) => outcome.skip("unknown", "notRestored", 1),
            Some(false) => (),
            None => outcome.expired = true,
        }
        return Ok(outcome);
    };
    let outcome = if unbound && expired != Some(false) {
        Outcome {
            expired: true,
            ..Outcome::default()
        }
    } else {
        let after = if kind == "snippet" {
            None
        } else {
            history::deletion_sequence(conn, project, journal)?
        };
        apply::write(
            conn,
            project,
            kind,
            original,
            original,
            (receipt, &raw),
            apply::Mode::Undo {
                after,
                recreated_scene,
            },
        )?
    };
    if unbound {
        conn.execute(
            "DELETE FROM trash_link_snapshots WHERE receipt_id=?1 AND item_id IS NULL",
            [receipt],
        )?;
    }
    Ok(outcome)
}

pub(crate) fn restored_codex_peer(
    conn: &Connection,
    project: &str,
    original: &str,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT m.new_id FROM trash_restored_ids m
           JOIN codex_entries e ON e.id=m.new_id AND e.project_id=m.project_id
          WHERE m.project_id=?1 AND m.kind='codex-entry' AND m.original_id=?2
            AND NOT EXISTS (SELECT 1 FROM codex_entries WHERE id=?2)
          ORDER BY m.rowid DESC LIMIT 1",
        [project, original],
        |r| r.get(0),
    )
    .optional()
}

pub(super) fn restore(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    item: &str,
    new_id: &str,
    withhold_sessions: bool,
) -> anyhow::Result<Option<Outcome>> {
    let row = conn
        .query_row(
            "SELECT receipt_id,rows_json FROM trash_link_snapshots
        WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND item_id=?4",
            params![project, kind, original, item],
            |r| Ok((r.get::<_, String>(0)?, snapshot_json(r, 1)?)),
        )
        .optional()?;
    let remember = |wrote_links: bool| {
        conn.query_row(
            "INSERT INTO trash_restored_ids
             (project_id,kind,original_id,new_id,created_at,receipt_id,wrote_links)
             VALUES (?1,?2,?3,?4,?5,?6,?7) RETURNING new_id",
            params![
                project, kind, original, new_id, Utc::now().to_rfc3339(),
                row.as_ref().map(|(receipt, _)| receipt), wrote_links
            ],
            |r| r.get::<_, String>(0),
        )
    };
    // 場面は今回の対応行の番号で結ぶ。項目の履歴照合は従来どおり今回の対応を記す前に行う。
    let scene = (kind == "scene").then(|| remember(false)).transpose()?;
    let outcome = row
        .as_ref()
        .map(|(receipt, raw)| {
            apply::write(
                conn,
                project,
                kind,
                original,
                scene.as_deref().unwrap_or(new_id),
                (receipt, raw),
                apply::Mode::Copy { withhold_sessions },
            )
        })
        .transpose()?;
    let wrote_links = outcome.as_ref().is_some_and(|links| links.wrote_links);
    if scene.is_none() {
        remember(wrote_links)?;
    } else if wrote_links {
        conn.execute(
            "UPDATE trash_restored_ids SET wrote_links=1 WHERE project_id=?1 AND kind=?2 AND new_id=?3",
            [project, kind, new_id],
        )?;
    }
    Ok(outcome)
}

/// 保留そのものは期限・件数で破棄し、相手の記録が残る場合にだけ理由と件数を渡す。
pub(super) fn prune_pending(
    conn: &Connection,
    project: &str,
    cutoff: &str,
    limit: i64,
) -> anyhow::Result<()> {
    let mut removed = BTreeMap::<(String, String), Outcome>::new();
    for (reason, condition, bound) in [
        (
            "expired",
            "julianday(created_at)<julianday(?2)",
            cutoff.to_owned(),
        ),
        (
            "limit",
            "rowid IN (SELECT rowid FROM trash_pending_links WHERE project_id=?1
                      ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?2)",
            limit.to_string(),
        ),
    ] {
        let mut stmt = conn.prepare(&format!(
            "DELETE FROM trash_pending_links WHERE project_id=?1 AND {condition}
            RETURNING kind,original_id,CASE WHEN json_valid(rows_json) THEN rows_json->>'name' END"
        ))?;
        let mut rows = stmt.query([project, &bound])?;
        while let Some(row) = rows.next()? {
            let name = snapshot_json(row, 2)?;
            let name = if name.trim().is_empty() { "unknown" } else { &name };
            removed
                .entry((row.get(0)?, row.get(1)?))
                .or_default()
                .skip(name, reason, 1);
        }
    }
    for ((kind, original), counts) in removed {
        let item: Option<String> = conn.query_row(
            "SELECT id FROM trash_items WHERE project_id=?1 AND kind='structure-item' AND sub_kind=?2
            AND CASE WHEN json_valid(payload) THEN payload->>'originalId'=?3 END ORDER BY rowid DESC LIMIT 1",
            [project, &kind, &original], |row| row.get(0)).optional()?;
        let Some(item) = item else {
            continue;
        };
        let raw = conn.query_row(
            "SELECT rows_json FROM trash_link_snapshots WHERE item_id=?1 AND project_id=?2 AND kind=?3 AND original_id=?4",
            [&item,project,&kind,&original], |row| snapshot_json(row,0)).optional()?;
        // 控えのない旧記録や伏線にも、本文や相手の番号は持たず件数だけを記録に結ぶ。
        let mut snapshot = match raw {
            Some(raw) => match serde_json::from_str::<Snapshot>(&raw) {
                Ok(value) => value,
                Err(_) => continue,
            },
            None => Snapshot::default(),
        };
        let mut prior = Outcome {
            skipped: snapshot.discarded,
            ..Default::default()
        };
        for row in counts.skipped {
            prior.skip(&row.kind, &row.reason, row.count);
        }
        snapshot.discarded = prior.skipped;
        conn.execute("INSERT INTO trash_link_snapshots(receipt_id,project_id,kind,original_id,item_id,rows_json,created_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(item_id) DO UPDATE SET rows_json=excluded.rows_json
            WHERE project_id=excluded.project_id AND kind=excluded.kind AND original_id=excluded.original_id",
            params![uuid::Uuid::new_v4().to_string(),project,kind,original,item,serde_json::to_string(&snapshot)?,Utc::now().to_rfc3339()])?;
    }
    Ok(())
}
