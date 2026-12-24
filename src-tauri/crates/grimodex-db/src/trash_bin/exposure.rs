//! 控えから写しを作る時の「AI コンテキスト」の設定は、原本の今より渡りやすくしない。
//! 原本は同じ作品の元の番号の項目。消えていれば、同じ番号の新しい削除の控えと、
//! 控えから戻した写し（写しの写しも含む）の設定をすべて今の値とする。

use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::phases;

pub(super) struct Exposure {
    pub context_mode: &'static str,
    /// 段階の設定を下げる時だけ、差し替えた控え。
    pub payload: Option<Value>,
    /// 下げた写しが「手動のみ」か除外になる時は、会話の固定と起点を結ばない。
    pub withhold_sessions: bool,
    /// 今の設定に読めない値があった。
    pub unreadable: bool,
}

struct Phase {
    id: Option<String>,
    anchor: Option<String>,
    mode: Option<&'static str>,
}

struct Settings {
    mode: &'static str,
    phases: Vec<Phase>,
    readable: bool,
}

fn is_known(raw: Option<&str>) -> bool {
    matches!(raw, Some("always" | "mentioned" | "suppress" | "hidden"))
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

fn strictest(modes: impl Iterator<Item = &'static str>) -> Option<&'static str> {
    modes.reduce(stricter)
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
            |row| {
                let raw = text(row.get_ref(0)?);
                Ok((known(raw), is_known(raw)))
            },
        )
        .optional()?;
    let Some((mode, mut readable)) = mode else {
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
                    value => {
                        readable &= is_known(text(value));
                        Some(known(text(value)))
                    }
                },
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Some(Settings {
        mode,
        phases,
        readable,
    }))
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
                         THEN json_extract(n.payload,'$.originalId')=?3
                         ELSE instr(n.payload, '\"' || ?3 || '\"') > 0 END
                AND (julianday(n.deleted_at), n.rowid) > (julianday(t.deleted_at), t.rowid)
              ORDER BY julianday(n.deleted_at) DESC, n.rowid DESC LIMIT 1",
            params![item, project, original],
            |row| Ok(text(row.get_ref(0)?).map(str::to_owned)),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    // 同じ項目の新しい控えらしい行を読めない時は、隠す側にする。
    let Some(payload) = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
        return Ok(Some(Settings {
            mode: "hidden",
            phases: Vec::new(),
            readable: false,
        }));
    };
    let mut notices = Vec::new();
    let mode = known(Some(phases::entry_context_mode(&payload, &mut notices)));
    Ok(Some(Settings {
        mode,
        phases: payload["phases"]
            .as_array()
            .map(|rows| rows.iter().map(recorded_phase).collect())
            .unwrap_or_default(),
        readable: !notices.iter().any(|notice| notice == "entryHidden"),
    }))
}

fn same(current: &Phase, recorded: &Phase) -> bool {
    (current.id.is_some() && current.id == recorded.id) || current.anchor == recorded.anchor
}

fn current_settings(
    conn: &Connection,
    project: &str,
    item: &str,
    id: &str,
) -> anyhow::Result<Vec<Settings>> {
    if let Some(settings) = original(conn, project, id)? {
        return Ok(vec![settings]);
    }
    let lineage = conn
        .prepare(
            "WITH RECURSIVE copies(id) AS (
                 VALUES (?2)
                 UNION
                 SELECT m.new_id FROM trash_restored_ids m JOIN copies c ON m.original_id=c.id
                  WHERE m.project_id=?1 AND m.kind='codex-entry')
             SELECT id FROM copies",
        )?
        .query_map([project, id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut current = Vec::new();
    for id in lineage {
        current.extend(match original(conn, project, &id)? {
            Some(settings) => Some(settings),
            None => newer_record(conn, project, item, &id)?,
        });
    }
    Ok(current)
}

/// 段階の順は後から変わるので、指定の無い段階はこの値まで引き継ぎうる。
fn bound(mode: &'static str, phases: &[Phase]) -> &'static str {
    phases.iter().filter_map(|p| p.mode).fold(mode, stricter)
}

/// 同じ段階：番号が同じか、番号で引けなければ同じ場面の起点。
fn matching<'a>(phases: &'a [Phase], target: &Phase) -> Vec<&'a Phase> {
    let by_id: Vec<_> = phases
        .iter()
        .filter(|p| p.id.is_some() && p.id == target.id)
        .collect();
    if !by_id.is_empty() {
        return by_id;
    }
    phases
        .iter()
        .filter(|p| p.anchor.is_some() && p.anchor == target.anchor)
        .collect()
}

/// 控えの段階に書く値。指定の無い段階には、写しの項目より渡りにくい値だけを書く。
fn reconciled_phase(
    phase: &Phase,
    recorded_bound: &'static str,
    current: &[Settings],
    entry: &'static str,
) -> Option<&'static str> {
    let mut named = Vec::new();
    let mut required = Vec::new();
    for now in current {
        let found = matching(&now.phases, phase);
        let own = strictest(found.iter().filter_map(|p| p.mode));
        named.extend(own);
        required.push(match own {
            Some(mode) if found.iter().all(|p| p.mode.is_some()) => mode,
            _ => bound(now.mode, &now.phases),
        });
    }
    let required = strictest(required.into_iter());
    match phase.mode {
        Some(mode) => Some(required.map_or(mode, |now| stricter(mode, now))),
        None => strictest(named.into_iter())
            .filter(|named| stricter(entry, named) != entry)
            .and(required)
            .map(|now| stricter(recorded_bound, now)),
    }
}

/// 控えの段階で表せない原本の指定のうち、写しがそれより渡りやすくなりうるもの。
fn unexpressed(
    current: &[Settings],
    recorded: &[Phase],
    after: &[Option<&'static str>],
    entry: &'static str,
) -> Option<&'static str> {
    // 写しのどの位置でも、少なくともこの値より渡りやすくならない。
    let floor = after.iter().flatten().fold(entry, |floor, &mode| {
        if stricter(floor, mode) == floor {
            mode
        } else {
            floor
        }
    });
    let missed = current.iter().flat_map(|now| &now.phases).filter_map(|c| {
        let mode = c.mode?;
        let covered = recorded.iter().zip(after).any(|(r, written)| {
            let aligned =
                (r.id.is_some() && r.id == c.id) || (r.anchor.is_some() && r.anchor == c.anchor);
            aligned && written.is_some_and(|w| stricter(w, mode) == w)
        });
        (!covered && stricter(floor, mode) != floor).then_some(mode)
    });
    strictest(missed)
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
        unreadable: false,
    };
    let Some(id) = payload["originalId"].as_str().filter(|id| !id.is_empty()) else {
        return Ok(unchanged);
    };
    let current = current_settings(conn, project, item, id)?;
    if current.is_empty() {
        return Ok(unchanged);
    }
    let recorded: Vec<Phase> = payload["phases"]
        .as_array()
        .map(|rows| rows.iter().map(recorded_phase).collect())
        .unwrap_or_default();
    let exclude = current.iter().any(|now| hides_more(now, &recorded));
    let mut entry = current
        .iter()
        .map(|now| now.mode)
        .fold(recorded_mode, stricter);
    if exclude {
        entry = "hidden";
    }
    let recorded_bound = bound(recorded_mode, &recorded);
    let mut after: Vec<_> = recorded
        .iter()
        .map(|phase| {
            if exclude {
                Some("hidden")
            } else {
                reconciled_phase(phase, recorded_bound, &current, entry)
            }
        })
        .collect();
    let level = (!exclude)
        .then(|| unexpressed(&current, &recorded, &after, entry))
        .flatten();
    if let Some(level) = level {
        entry = stricter(entry, level);
        for mode in after.iter_mut().flatten() {
            *mode = stricter(mode, level);
        }
    }
    // 手動のみ・除外に下がった写しには結ばない。
    let lowered =
        |before, after| matches!(after, "suppress" | "hidden") && stricter(after, before) != before;
    let withhold_sessions = level.is_some()
        || lowered(recorded_mode, entry)
        || recorded.iter().zip(&after).any(|(phase, after)| {
            after.is_some_and(|after| lowered(phase.mode.unwrap_or(recorded_mode), after))
        });
    let changes: Vec<_> = recorded
        .iter()
        .zip(&after)
        .enumerate()
        .filter_map(|(index, (phase, &after))| {
            Some((index, after.filter(|_| after != phase.mode)?))
        })
        .collect();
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
        unreadable: current.iter().any(|now| !now.readable),
    })
}
