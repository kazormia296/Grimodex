//! 復元で戻した参加と参照（主役・場所・開示）を、出来事の編集の履歴の写しにも入れる。
//! 復元は版を付け替えるので、削除と復元の間の編集も取り消せる。写しがそのままだと、
//! その取り消しで参加と参照が写しの値（空）になる。

use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use serde_json::{json, Value};

pub(super) enum Restored<'a> {
    Participant(Option<&'a str>),
    /// 写しの `eventData` の欄の名前。
    EventReferences(&'a [&'a str]),
}

/// 控えを作る時点の、この作品の最後の履歴。
pub(super) fn mark(conn: &Connection, project: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT id FROM undo_journal WHERE project_id=?1 ORDER BY rowid DESC LIMIT 1",
        [project],
        |row| row.get(0),
    )
    .optional()
}

/// やり直しでは同じ履歴番号で新しい控えを作る。直近の削除より後の変更だけを見る。
pub(crate) fn deletion_sequence(
    conn: &Connection,
    project: &str,
    journal: &str,
) -> rusqlite::Result<Option<i64>> {
    conn.query_row(
        "SELECT source_change_event_sequence FROM narrative_change_transactions
          WHERE project_id=?1 AND undo_journal_id=?2 AND cause_kind IN ('forward','redo')
            AND source_domain IN ('tree.node.delete','entry.delete')
          ORDER BY source_change_event_sequence DESC LIMIT 1",
        [project, journal],
        |r| r.get(0),
    )
    .optional()
}

/// やり直した削除では、最初の履歴にある子のうち今回も親から外れたものに限る。
pub(crate) fn detached_child(
    conn: &Connection,
    project: &str,
    deletion: i64,
    child: &str,
) -> rusqlite::Result<bool> {
    let detached: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM codex_entries c JOIN narrative_change_events e
             ON e.project_id=c.project_id AND e.canonical_sequence=?2
            AND e.object_key_json->>'kind'='codex-entry' AND e.object_key_json->>'entryId'=c.id
          WHERE c.project_id=?1 AND c.id=?3 AND c.parent_id IS NULL
            AND EXISTS(SELECT 1 FROM json_each(e.changed_paths_json) WHERE value='/parentId'))",
        params![project, deletion, child],
        |r| r.get(0),
    )?;
    Ok(detached && !reassigned(conn, project, deletion, "codex_entry", child, "/parentId")?)
}

/// 付け替え先の削除でも欄は空になる。単独の出来事・項目の編集は変更の記録が `/` なので、
/// その場合は履歴の前後で対象の欄だけを比較する。取り消した編集は数えないよう、元の編集ごとに
/// まとめ、削除の時点と今とで効いているかどうかが変わったものだけを付け替えとする。
pub(crate) fn reassigned(
    conn: &Connection,
    project: &str,
    after: i64,
    kind: &str,
    target: &str,
    path: &str,
) -> rusqlite::Result<bool> {
    let object = crate::narrative_extraction::change_feed::narrative_object_key(kind, target);
    let field = path.trim_start_matches('/');
    let pointer = if kind == "event" {
        format!("$.eventData.{field}")
    } else {
        format!("$.{field}")
    };
    conn.query_row(
        "WITH touched(root) AS (
           SELECT DISTINCT CASE WHEN t.cause_kind='forward' THEN t.id
                                WHEN o.cause_kind='forward' THEN o.id
                                ELSE o.original_transaction_id END
             FROM narrative_change_events e
           JOIN narrative_change_transactions t ON t.project_id=e.project_id AND t.id=e.transaction_id
           LEFT JOIN narrative_change_transactions o
             ON o.project_id=t.project_id AND o.id=t.original_transaction_id
           LEFT JOIN undo_journal j ON j.project_id=e.project_id AND j.id=t.undo_journal_id
          WHERE e.project_id=?1 AND e.canonical_sequence>?2 AND e.mutation_kind='update'
            AND e.object_key_json=?3
            AND (EXISTS(SELECT 1 FROM json_each(e.changed_paths_json) WHERE value=?4)
              OR (j.op_kind='update' AND json_valid(j.before_json) AND json_valid(j.after_json)
                  AND json_extract(j.before_json,?5) IS NOT json_extract(j.after_json,?5)))),
         states(root,sequence,applied) AS (
           SELECT r.id, x.source_change_event_sequence, x.cause_kind<>'undo'
             FROM touched JOIN narrative_change_transactions r ON r.project_id=?1 AND r.id=touched.root
             JOIN narrative_change_transactions x ON x.project_id=?1
              AND x.source_change_event_sequence>=r.source_change_event_sequence
             LEFT JOIN narrative_change_transactions o
               ON o.project_id=?1 AND o.id=x.original_transaction_id
            WHERE r.id IN (x.id,x.original_transaction_id,o.original_transaction_id))
         SELECT EXISTS(SELECT 1 FROM touched WHERE
           COALESCE((SELECT applied FROM states WHERE root=touched.root
                      ORDER BY sequence DESC LIMIT 1),0)
           <> COALESCE((SELECT applied FROM states WHERE root=touched.root AND sequence<=?2
                         ORDER BY sequence DESC LIMIT 1),0))",
        params![project, after, object.to_string(), path, pointer],
        |r| r.get(0),
    )
}

/// 題だけの編集でも残った位置は消えるので、作者が回収先そのものを空にした履歴だけを見る。
/// 付け替えは経路によって履歴が残らないので、`payoff_moved_away` で見る。
pub(super) fn payoff_released(
    conn: &Connection,
    project: &str,
    foreshadow: &str,
    mark: Option<&str>,
) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM undo_journal j
           JOIN narrative_change_events e ON e.project_id=j.project_id AND e.canonical_change_event_uid=j.change_event_uid
          WHERE j.project_id=?1 AND j.entity_kind='foreshadow' AND j.entity_id=?2
            AND j.surface='manual' AND j.op_kind='update'
            AND (?3 IS NULL OR j.rowid > COALESCE((SELECT rowid FROM undo_journal WHERE project_id=?1 AND id=?3), 0))
            AND CASE WHEN json_valid(j.after_json) THEN json_type(j.after_json,'$.payoffSceneId')='null' END
            AND EXISTS(SELECT 1 FROM json_each(e.changed_paths_json) WHERE value='/payoff/sceneId'))",
        params![project, foreshadow, mark],
        |r| r.get(0),
    )
}

/// 場面の削除の後に回収先が別の場面へ移り、その場面も消えてまだ戻っていないか。
/// 移った先の控えは、本文の印・画面・AI のどの経路で移しても同じ伏線の行を持つ。
pub(super) fn payoff_moved_away(
    conn: &Connection,
    project: &str,
    (scene, receipt): (&str, &str),
    foreshadow: &str,
) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM trash_link_snapshots s
           JOIN json_each(CASE WHEN json_valid(s.rows_json) THEN s.rows_json END,
                          '$.rows.payoffScene') AS r
          WHERE s.project_id=?1 AND s.kind='scene' AND s.original_id<>?2
            AND s.rowid > (SELECT rowid FROM trash_link_snapshots WHERE receipt_id=?4)
            AND NOT EXISTS(SELECT 1 FROM tree_nodes WHERE id=s.original_id)
            AND CASE WHEN r.type='object' THEN r.value->>'foreshadow_id'=?3 END)",
        [project, scene, foreshadow, receipt],
        |r| r.get(0),
    )
}

/// `ids` は元の番号と戻した番号。`mark` が無い控えでは、削除の後を見分けて埋めることはしない。
/// `survives` は原本が残っている場合。原本の名指しは替えず、戻した番号を足すだけにする。
/// 読めない行は、その行の取り消しがもともとできないので飛ばす。
pub(super) fn carry(
    conn: &Connection,
    project: &str,
    event: &str,
    ids: (&str, &str),
    mark: Option<Option<&str>>,
    survives: bool,
    restored: &Restored<'_>,
) -> anyhow::Result<()> {
    // 削除の後の履歴は、目印より後の行。目印の行が無いのは期限の掃除の後なので、残る行を後とする。
    let after: Option<i64> = match mark {
        Some(Some(id)) => conn
            .query_row("SELECT rowid FROM undo_journal WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .optional()?
            .or(Some(0)),
        Some(None) => Some(0),
        None => None,
    };
    // 戻した番号を同じ役で並べる相手と、相手にする履歴の時刻の上限。原本が残る時は原本。
    // 無い時は同じ原本の先の写しで、その写しを戻すより前の履歴でだけ相手にする。
    let peers = match restored {
        Restored::Participant(_) if !survives => conn
            .prepare(
                "SELECT new_id, ifnull(julianday(created_at), 0) FROM trash_restored_ids
                  WHERE project_id=?1 AND kind='codex-entry' AND original_id=?2
                  ORDER BY rowid DESC",
            )?
            .query_map([project, ids.0], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, f64)>>>()?,
        _ => vec![(ids.0.to_owned(), f64::MAX)],
    };
    let text = |value: ValueRef<'_>| value.as_str().ok().map(str::to_owned);
    let rows = conn
        .prepare(
            "SELECT id, entity_kind, before_json, after_json, rowid, julianday(created_at)
               FROM undo_journal
              WHERE project_id=?1
                AND ((entity_kind='event' AND entity_id=?2) OR entity_kind='chronicle_bulk')",
        )?
        .query_map([project, event], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                [text(row.get_ref(2)?), text(row.get_ref(3)?)],
                row.get::<_, i64>(4)?,
                row.get::<_, Option<f64>>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (journal, kind, raw, row, created) in rows {
        let after_deletion = after.is_some_and(|after| row > after);
        // 履歴の時刻は秒までなので、写しを戻した秒の行は前とする。
        let row_peers = peers
            .iter()
            .filter(|(_, until)| created.unwrap_or(f64::MAX) <= *until)
            .map(|(peer, _)| peer.clone())
            .collect::<Vec<_>>();
        let mut sides = raw.map(|raw| raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()));
        let changed = if kind == "chronicle_bulk" {
            patch_bulk(
                &mut sides,
                event,
                ids,
                &row_peers,
                after_deletion,
                survives,
                restored,
            )
        } else {
            let [before, after] = &mut sides;
            patch(
                [before.as_mut(), after.as_mut()],
                ids,
                &row_peers,
                after_deletion,
                survives,
                restored,
            )
        };
        for ((column, side), changed) in ["before_json", "after_json"]
            .into_iter()
            .zip(&sides)
            .zip(changed)
        {
            if let Some(side) = side.as_ref().filter(|_| changed) {
                conn.execute(
                    &format!("UPDATE undo_journal SET {column}=?1 WHERE id=?2"),
                    params![serde_json::to_string(side)?, journal],
                )?;
            }
        }
    }
    Ok(())
}

/// 一括編集では、出来事の写しのほかにレーン割当の欄にも主役がある。
fn patch_bulk(
    sides: &mut [Option<Value>; 2],
    event: &str,
    ids: (&str, &str),
    peers: &[String],
    after_deletion: bool,
    survives: bool,
    restored: &Restored<'_>,
) -> [bool; 2] {
    let mut states = sides.each_mut().map(|side| {
        side.as_mut()?
            .get_mut("events")?
            .as_array_mut()?
            .iter_mut()
            .find(|state| state["eventId"] == event)
    });
    let snapshots = states
        .each_mut()
        .map(|state| state.as_mut()?.get_mut("snapshot"));
    let mut changed = patch(snapshots, ids, peers, after_deletion, survives, restored);
    if matches!(restored, Restored::EventReferences(keys) if keys.contains(&"primaryCodexId")) {
        for (state, changed) in states.into_iter().zip(&mut changed) {
            let Some(fields) = state.and_then(|state| state.get_mut("fields")) else {
                continue;
            };
            if fields["stateKind"] == "lane" {
                *changed |= patch_reference(fields, "primaryCodexId", ids, after_deletion, survives);
            }
        }
    }
    changed
}

/// 前と後は別々に見る。削除後に作者が参照を空にした編集も、やり直すと戻した値になる。
fn patch_reference(
    data: &mut Value,
    key: &str,
    (original, id): (&str, &str),
    after_deletion: bool,
    survives: bool,
) -> bool {
    let Some(data) = data.as_object_mut() else {
        return false;
    };
    let fill = after_deletion && data.get(key).is_none_or(Value::is_null);
    if fill || (!survives && data.get(key).is_some_and(|value| value == original)) {
        data.insert(key.to_owned(), json!(id));
        return true;
    }
    false
}

/// 1 つの操作の前後の写しを直し、直した側を返す。原本が無い時は、元の番号を戻した番号に替える。
/// 参加は、`peers` を名指す側にも同じ役で戻した番号を足す。
/// 削除の後の操作では、参加は前後のどちらも戻した番号を持たない時に足し、
/// 参照は空の側を戻した値で埋める。
fn patch(
    sides: [Option<&mut Value>; 2],
    ids: (&str, &str),
    peers: &[String],
    after_deletion: bool,
    survives: bool,
    restored: &Restored<'_>,
) -> [bool; 2] {
    let mut changed = [false; 2];
    match restored {
        Restored::Participant(role) => {
            let (original, id) = ids;
            let replaced = (!survives).then_some(original);
            let names = |who: &Value| {
                who["codexEntryId"] == id || replaced.is_some_and(|old| who["codexEntryId"] == old)
            };
            let fill = after_deletion
                && !sides.iter().flatten().any(|side| {
                    side["participants"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(names))
                });
            for (side, changed) in sides.into_iter().zip(&mut changed) {
                let Some(rows) = side.and_then(|side| side.get_mut("participants")?.as_array_mut())
                else {
                    continue;
                };
                for who in rows
                    .iter_mut()
                    .filter(|who| replaced.is_some_and(|old| who["codexEntryId"] == old))
                {
                    who["codexEntryId"] = json!(id);
                    *changed = true;
                }
                // 原本か先の写しを名指す側に、同じ役で戻した番号を足す。
                let copied = peers
                    .iter()
                    .find_map(|peer| rows.iter().find(|who| who["codexEntryId"] == peer.as_str()))
                    .map(|who| who["role"].clone());
                let added = if fill { Some(json!(role)) } else { copied };
                if let Some(role) =
                    added.filter(|_| !rows.iter().any(|who| who["codexEntryId"] == id))
                {
                    rows.push(json!({"codexEntryId": id, "role": role}));
                    rows.sort_by(|a, b| {
                        a["codexEntryId"].as_str().cmp(&b["codexEntryId"].as_str())
                    });
                    *changed = true;
                }
            }
        }
        Restored::EventReferences(keys) => {
            for (side, changed) in sides.into_iter().zip(&mut changed) {
                let Some(data) = side.and_then(|side| side.get_mut("eventData")) else {
                    continue;
                };
                for key in *keys {
                    *changed |= patch_reference(data, key, ids, after_deletion, survives);
                }
            }
        }
    }
    changed
}
