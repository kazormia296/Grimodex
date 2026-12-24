//! 控えから写しを作る時の「AI コンテキスト」の設定は、原本の今より渡りやすくしない。
//! 原本は同じ作品の元の番号の項目。消えていれば、同じ番号の新しい削除の控えを今の値とする。

use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::phases;

pub(super) struct Exposure {
    pub context_mode: &'static str,
    /// 段階の設定を下げる時だけ、差し替えた控え。
    pub payload: Option<Value>,
    /// 下げた写しが「手動のみ」になる時は、設定より優先される会話の固定と起点を結ばない。
    pub withhold_sessions: bool,
}

struct Phase {
    id: Option<String>,
    anchor: Option<String>,
    mode: Option<&'static str>,
}

struct Settings {
    mode: &'static str,
    phases: Vec<Phase>,
}

/// 知らない値は隠す側として扱う。
fn known(raw: Option<&str>) -> &'static str {
    match raw {
        Some("always") => "always",
        Some("mentioned") => "mentioned",
        Some("suppress") => "suppress",
        _ => "hidden",
    }
}

fn stricter(left: &'static str, right: &'static str) -> &'static str {
    let rank = |mode| match mode {
        "always" => 0,
        "mentioned" => 1,
        "suppress" => 2,
        _ => 3,
    };
    if rank(right) > rank(left) {
        right
    } else {
        left
    }
}

fn recorded_phase(phase: &Value) -> Phase {
    Phase {
        id: phase["id"].as_str().map(str::to_owned),
        anchor: phase["anchorNodeId"].as_str().map(str::to_owned),
        mode: match phase.get("contextModeOverride") {
            Some(Value::Null) => None,
            raw => Some(known(raw.and_then(Value::as_str))),
        },
    }
}

fn text(value: ValueRef<'_>) -> Option<&str> {
    value.as_str().ok()
}

fn original(conn: &Connection, project: &str, id: &str) -> anyhow::Result<Option<Settings>> {
    let mode = conn
        .query_row(
            "SELECT context_mode FROM codex_entries WHERE id=?1 AND project_id=?2",
            [id, project],
            |row| Ok(known(text(row.get_ref(0)?))),
        )
        .optional()?;
    let Some(mode) = mode else {
        return Ok(None);
    };
    let phases = conn
        .prepare(
            "SELECT id, anchor_node_id, context_mode_override
               FROM codex_entry_phases WHERE entry_id=?1",
        )?
        .query_map([id], |row| {
            Ok(Phase {
                id: text(row.get_ref(0)?).map(str::to_owned),
                anchor: text(row.get_ref(1)?).map(str::to_owned),
                mode: match row.get_ref(2)? {
                    ValueRef::Null => None,
                    value => Some(known(text(value))),
                },
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Some(Settings { mode, phases }))
}

fn newer_record(
    conn: &Connection,
    project: &str,
    item: &str,
    original: &str,
) -> anyhow::Result<Option<Settings>> {
    let raw = conn
        .query_row(
            "SELECT n.payload FROM trash_items t
               JOIN trash_items n ON n.project_id=t.project_id AND n.id<>t.id
              WHERE t.id=?1 AND t.project_id=?2
                AND n.kind='structure-item' AND n.sub_kind='codex-entry'
                AND CASE WHEN json_valid(n.payload)
                         THEN json_extract(n.payload,'$.originalId')=?3 ELSE 0 END
                AND (julianday(n.deleted_at), n.rowid) > (julianday(t.deleted_at), t.rowid)
              ORDER BY julianday(n.deleted_at) DESC, n.rowid DESC LIMIT 1",
            params![item, project, original],
            |row| Ok(text(row.get_ref(0)?).map(str::to_owned)),
        )
        .optional()?
        .flatten();
    let Some(payload) = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
        return Ok(None);
    };
    Ok(Some(Settings {
        mode: known(Some(phases::entry_context_mode(&payload, &mut Vec::new()))),
        phases: payload["phases"]
            .as_array()
            .map(|rows| rows.iter().map(recorded_phase).collect())
            .unwrap_or_default(),
    }))
}

fn same(current: &Phase, recorded: &Phase) -> bool {
    (current.id.is_some() && current.id == recorded.id) || current.anchor == recorded.anchor
}

/// 原本の除外の指定が控えの段階で表せない時は true。
fn hides_more(current: &Settings, recorded: &[Phase]) -> bool {
    let hidden = |phase: &Phase| phase.mode == Some("hidden");
    current.mode == "hidden"
        // 控えにあると言えるのは、同じ段階（番号か場面の起点）が同じ位置で除外の時だけ。
        || current.phases.iter().filter(|c| hidden(c)).any(|c| {
            !recorded.iter().any(|r| {
                hidden(r)
                    && r.anchor == c.anchor
                    && (c.anchor.is_some() || (c.id.is_some() && r.id == c.id))
            })
        })
        // 原本で後の段階が無くなると、除外の段階が続く範囲は広がる。
        || (current.phases.iter().any(hidden)
            && recorded
                .iter()
                .any(|r| !hidden(r) && !current.phases.iter().any(|c| same(c, r))))
}

pub(super) fn reconcile(
    conn: &Connection,
    project: &str,
    item: &str,
    payload: &Value,
    context_mode: &str,
) -> anyhow::Result<Exposure> {
    let recorded_mode = known(Some(context_mode));
    let unchanged = Exposure {
        context_mode: recorded_mode,
        payload: None,
        withhold_sessions: false,
    };
    let Some(id) = payload["originalId"].as_str().filter(|id| !id.is_empty()) else {
        return Ok(unchanged);
    };
    let current = match original(conn, project, id)? {
        Some(settings) => Some(settings),
        None => newer_record(conn, project, item, id)?,
    };
    let Some(current) = current else {
        return Ok(unchanged);
    };
    let recorded: Vec<Phase> = payload["phases"]
        .as_array()
        .map(|rows| rows.iter().map(recorded_phase).collect())
        .unwrap_or_default();
    let exclude = hides_more(&current, &recorded);
    let entry = if exclude {
        "hidden"
    } else {
        stricter(recorded_mode, current.mode)
    };
    let mut withhold_sessions = entry == "suppress" && recorded_mode != "suppress";
    let mut changes = Vec::new();
    for (index, phase) in recorded.iter().enumerate() {
        let before = phase.mode.unwrap_or(recorded_mode);
        let after = if exclude {
            "hidden"
        } else {
            let now = current
                .phases
                .iter()
                .find(|c| c.id.is_some() && c.id == phase.id)
                .map(|c| c.mode.unwrap_or(current.mode))
                .unwrap_or_else(|| {
                    current
                        .phases
                        .iter()
                        .filter(|c| same(c, phase))
                        .map(|c| c.mode.unwrap_or(current.mode))
                        .reduce(stricter)
                        .unwrap_or(current.mode)
                });
            stricter(before, now)
        };
        withhold_sessions |= after == "suppress" && before != "suppress";
        // 除外の写しは、上書きの無い段階にも除外を書く。
        if after != phase.mode.unwrap_or(entry) || (exclude && phase.mode.is_none()) {
            changes.push((index, after));
        }
    }
    let payload = (!changes.is_empty()).then(|| {
        let mut copy = payload.clone();
        for (index, mode) in changes {
            if copy["phases"][index].is_object() {
                copy["phases"][index]["contextModeOverride"] = json!(mode);
            }
        }
        copy
    });
    Ok(Exposure {
        context_mode: entry,
        payload,
        withhold_sessions,
    })
}
