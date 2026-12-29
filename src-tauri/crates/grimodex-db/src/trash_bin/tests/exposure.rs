//! 控えから写しを作る時の「AI コンテキスト」の設定は、原本の今より渡りやすくしない。

use super::*;

fn count(db: &Database, sql: &str) -> anyhow::Result<i64> {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |r| r.get(0))?))
}

fn run(db: &Database, sql: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
}

/// 会話の固定と起点を持つ原本を削除し、削除時の値で控えを作る。
fn deleted_entry(mode: &str, phases: Value) -> anyhow::Result<Database> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch("INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO chat_sessions(id,project_id) VALUES ('pinned','default-project');
        INSERT INTO chat_sessions(id,project_id,codex_anchor_id) VALUES ('anchored','default-project','x');
        INSERT INTO chat_session_pinned_codex(id,session_id,codex_entry_id) VALUES ('p','pinned','x');")?;
        let receipt = super::super::links::capture(c, PROJECT, "codex-entry", "x", "j")?;
        c.execute("DELETE FROM codex_entries WHERE id='x'", [])?;
        Ok(receipt)
    })?;
    let mut request = serde_json::to_value(structure_payload(
        "item",
        "codex-entry",
        json!({"originalId":"x","name":"項目","category":"lore","contextMode":mode,
               "body":"{}","phases":phases}),
    ))?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(&db, serde_json::from_value(request)?)?;
    Ok(db)
}

/// 今の原本を置く。同じ作品の原本は、会話の固定と起点を持ったままにする。
fn original(db: &Database, project: &str, mode: &str) -> anyhow::Result<()> {
    db.with_conn(|c| {
        c.execute(
            "INSERT INTO codex_entries(id,project_id,type,context_mode) VALUES('x',?1,'lore',?2)",
            [project, mode],
        )?;
        if project == PROJECT {
            c.execute_batch(
                "INSERT INTO chat_session_pinned_codex(id,session_id,codex_entry_id)
                   SELECT 'p',id,'x' FROM chat_sessions WHERE id='pinned';
                 UPDATE chat_sessions SET codex_anchor_id='x' WHERE id='anchored';",
            )?;
        }
        Ok(())
    })
}

fn later_record(
    db: &Database,
    item: &str,
    original: &str,
    mode: &str,
    phases: Value,
    deleted_at: &str,
) -> anyhow::Result<()> {
    let mut payload = structure_payload(
        item,
        "codex-entry",
        json!({"originalId":original,"name":"項目","category":"lore","contextMode":mode,
               "body":"{}","phases":phases}),
    );
    payload.deleted_at = Some(deleted_at.to_string());
    create(db, payload)?;
    Ok(())
}

fn newer_record(db: &Database, mode: &str) -> anyhow::Result<()> {
    later_record(db, "newer", "x", mode, json!([]), "2026-08-14T00:00:00Z")
}

/// 今の原本に段階を置く。
fn original_phases(db: &Database, phases: &[(&str, Option<&str>)]) -> anyhow::Result<()> {
    db.with_conn(|c| {
        for (id, mode) in phases {
            c.execute(
                "INSERT INTO codex_entry_phases(id,entry_id,context_mode_override) VALUES(?1,'x',?2)",
                rusqlite::params![id, mode],
            )?;
        }
        Ok(())
    })
}

fn phase(id: &str, mode: Value) -> Value {
    json!({"id":id,"anchorNodeId":null,"label":id,"contextModeOverride":mode})
}

struct Copy {
    mode: String,
    phases: Vec<Option<String>>,
    pinned: i64,
    anchored: i64,
    notices: Vec<String>,
    skipped: Vec<(String, String, usize)>,
}

fn restore_copy(db: &Database) -> anyhow::Result<Copy> {
    restore_item(db, "item")
}

fn restore_item(db: &Database, item: &str) -> anyhow::Result<Copy> {
    let result = restore(db, restore_request(item))?;
    let id = result.new_id;
    let (mode, phases) = db.with_conn(|c| {
        let mode = c.query_row(
            "SELECT context_mode FROM codex_entries WHERE id=?1",
            [&id],
            |r| r.get(0),
        )?;
        let mut statement = c.prepare(
            "SELECT context_mode_override FROM codex_entry_phases WHERE entry_id=?1 ORDER BY id",
        )?;
        let phases = statement
            .query_map([&id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok((mode, phases))
    })?;
    Ok(Copy {
        mode,
        phases,
        pinned: count(
            db,
            &format!("SELECT count(*) FROM chat_session_pinned_codex WHERE codex_entry_id='{id}'"),
        )?,
        anchored: count(
            db,
            &format!("SELECT count(*) FROM chat_sessions WHERE codex_anchor_id='{id}'"),
        )?,
        notices: result.broken_links,
        skipped: result
            .skipped_links
            .into_iter()
            .map(|link| (link.kind, link.reason, link.count))
            .collect(),
    })
}

fn withheld() -> [(String, String, usize); 2] {
    ["anchor", "spotlight"].map(|kind| (kind.to_string(), "withheld".to_string(), 1))
}

fn some(mode: &str) -> Option<String> {
    Some(mode.to_string())
}

#[test]
fn 原本が除外なら項目と段階を除外にして知らせる() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([phase("a", json!("always")), phase("b", Value::Null)]),
    )?;
    original(&db, PROJECT, "hidden")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "hidden");
    assert_eq!(copy.phases, [some("hidden"), some("hidden")]);
    assert_eq!(copy.notices, ["entryExcluded"]);
    // 除外に下がった写しも、会話の固定と起点に結ばない。
    assert_eq!((copy.pinned, copy.anchored), (0, 0));
    assert_eq!(copy.skipped, withheld());
    Ok(())
}

#[test]
fn 原本が手動のみなら下げた写しを会話の固定と起点に結ばない() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([phase("a", json!("always")), phase("b", Value::Null)]),
    )?;
    original(&db, PROJECT, "suppress")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "suppress");
    assert_eq!(copy.phases, [some("suppress"), None]);
    assert!(copy.notices.is_empty());
    assert_eq!((copy.pinned, copy.anchored), (0, 0));
    // 結ばなかった分は件数で知らせる。
    assert_eq!(copy.skipped, withheld());
    Ok(())
}

#[test]
fn 原本の段階だけが手動のみの時もその段階を下げて固定しない() -> anyhow::Result<()> {
    let db = deleted_entry("mentioned", json!([phase("a", Value::Null)]))?;
    original(&db, PROJECT, "mentioned")?;
    run(&db, "INSERT INTO codex_entry_phases(id,entry_id,context_mode_override) VALUES('a','x','suppress')")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "mentioned");
    assert_eq!(copy.phases, [some("suppress")]);
    assert_eq!((copy.pinned, copy.anchored), (0, 0));
    Ok(())
}

#[test]
fn 原本が常に含めるなら控えの値と紐づけを戻す() -> anyhow::Result<()> {
    for recorded in ["always", "suppress"] {
        let db = deleted_entry(recorded, json!([]))?;
        original(&db, PROJECT, "always")?;
        let copy = restore_copy(&db)?;
        assert_eq!(copy.mode, recorded);
        assert!(copy.notices.is_empty());
        // 起点は原本が持ったままなので、写しには結ばない。
        assert_eq!((copy.pinned, copy.anchored), (1, 0));
        assert_eq!(
            copy.skipped,
            [("anchor".to_string(), "occupied".to_string(), 1)]
        );
    }
    Ok(())
}

#[test]
fn 別の作品の同じ番号は原本として扱わない() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([]))?;
    run(&db, "INSERT INTO projects(id,title) VALUES('other','他')")?;
    original(&db, "other", "hidden")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "always");
    assert_eq!((copy.pinned, copy.anchored), (1, 1));
    Ok(())
}

#[test]
fn 原本が消えていれば新しい削除の控えの設定に合わせる() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([]))?;
    newer_record(&db, "hidden")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "hidden");
    assert_eq!(copy.notices, ["entryExcluded"]);

    let db = deleted_entry("always", json!([]))?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "always");
    assert!(copy.notices.is_empty());
    assert_eq!((copy.pinned, copy.anchored), (1, 1));
    Ok(())
}

#[test]
fn 控えに無い原本の除外の段階があれば写し全体を除外にする() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([phase("a", json!("always"))]))?;
    original(&db, PROJECT, "always")?;
    run(&db, "INSERT INTO codex_entry_phases(id,entry_id,context_mode_override) VALUES('new','x','hidden')")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "hidden");
    assert_eq!(copy.phases, [some("hidden")]);
    assert_eq!(copy.notices, ["entryExcluded"]);
    Ok(())
}

#[test]
fn 控えにもある除外の段階だけなら写しを下げない() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([phase("a", json!("hidden"))]))?;
    original(&db, PROJECT, "always")?;
    run(&db, "INSERT INTO codex_entry_phases(id,entry_id,context_mode_override) VALUES('a','x','hidden')")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "always");
    assert_eq!(copy.phases, [some("hidden")]);
    assert!(copy.notices.is_empty());
    assert_eq!((copy.pinned, copy.anchored), (1, 0));
    Ok(())
}

#[test]
fn 原本で後の段階が消えて除外が広がる時も写しを除外にする() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([
            {"id":"a","anchorNodeId":"s1","label":"a","contextModeOverride":"hidden"},
            {"id":"b","anchorNodeId":"s2","label":"b","contextModeOverride":"always"}
        ]),
    )?;
    run(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES('s1','default-project','scene'),('s2','default-project','scene')")?;
    original(&db, PROJECT, "always")?;
    run(&db, "INSERT INTO codex_entry_phases(id,entry_id,anchor_node_id,context_mode_override) VALUES('a','x','s1','hidden')")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "hidden");
    assert_eq!(copy.phases, [some("hidden"), some("hidden")]);
    Ok(())
}

#[test]
fn 起点の無い別の段階の除外は控えにある扱いにしない() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([phase("a", json!("hidden")), phase("b", json!("always"))]),
    )?;
    original(&db, PROJECT, "always")?;
    run(&db, "INSERT INTO codex_entry_phases(id,entry_id,context_mode_override) VALUES('a','x','hidden'),('b','x','hidden')")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "hidden");
    assert_eq!(copy.phases, [some("hidden"), some("hidden")]);
    assert_eq!(copy.notices, ["entryExcluded"]);
    Ok(())
}

#[test]
fn 新しい控えを先に戻しても古い控えの写しは広くならない() -> anyhow::Result<()> {
    for newer in ["hidden", "suppress"] {
        let db = deleted_entry("always", json!([]))?;
        newer_record(&db, newer)?;
        assert_eq!(restore_item(&db, "newer")?.mode, newer);
        let copy = restore_copy(&db)?;
        assert_eq!(copy.mode, newer);
        // 会話の固定と起点は、手動のみに下がった写しに結ばない。
        if newer == "suppress" {
            assert_eq!((copy.pinned, copy.anchored), (0, 0));
        }
    }
    Ok(())
}

#[test]
fn 古い控えを先に戻してから新しい控えを戻しても広くならない() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([]))?;
    newer_record(&db, "suppress")?;
    let old = restore_copy(&db)?;
    assert_eq!(
        (old.mode.as_str(), old.pinned, old.anchored),
        ("suppress", 0, 0)
    );
    assert_eq!(restore_item(&db, "newer")?.mode, "suppress");

    // 先に戻した写しを後から絞った場合も、その設定を今の値にする。
    let db = deleted_entry("always", json!([]))?;
    newer_record(&db, "always")?;
    restore_copy(&db)?;
    run(
        &db,
        "UPDATE codex_entries SET context_mode='suppress' WHERE id='restored-codex-entry:item'",
    )?;
    assert_eq!(restore_item(&db, "newer")?.mode, "suppress");
    Ok(())
}

#[test]
fn 戻した写しを手動のみに変えた後は古い控えもその設定に合わせる() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([]))?;
    newer_record(&db, "always")?;
    restore_item(&db, "newer")?;
    run(
        &db,
        "UPDATE codex_entries SET context_mode='suppress' WHERE id='restored-codex-entry:newer'",
    )?;
    let copy = restore_copy(&db)?;
    assert_eq!(
        (copy.mode.as_str(), copy.pinned, copy.anchored),
        ("suppress", 0, 0)
    );
    Ok(())
}

#[test]
fn 写しを削除した控えと写しの写しの設定にも合わせる() -> anyhow::Result<()> {
    for restored_again in [false, true] {
        let db = deleted_entry("always", json!([]))?;
        newer_record(&db, "always")?;
        restore_item(&db, "newer")?;
        run(
            &db,
            "DELETE FROM codex_entries WHERE id='restored-codex-entry:newer'",
        )?;
        later_record(
            &db,
            "third",
            "restored-codex-entry:newer",
            "suppress",
            json!([]),
            "2026-08-15T00:00:00Z",
        )?;
        if restored_again {
            assert_eq!(restore_item(&db, "third")?.mode, "suppress");
        }
        assert_eq!(restore_copy(&db)?.mode, "suppress");
    }
    Ok(())
}

#[test]
fn 原本だけにある段階の指定は写し全体を下げて固定しない() -> anyhow::Result<()> {
    for only in ["suppress", "mentioned"] {
        let db = deleted_entry("always", json!([phase("a", json!("always"))]))?;
        original(&db, PROJECT, "always")?;
        original_phases(&db, &[("a", Some("always")), ("new", Some(only))])?;
        let copy = restore_copy(&db)?;
        assert_eq!(copy.mode, only);
        assert_eq!(copy.phases, [some(only)]);
        assert_eq!((copy.pinned, copy.anchored), (0, 0));
    }
    Ok(())
}

#[test]
fn 原本の段階が前の指定を引き継ぐ時は控えの段階もその値まで下げる() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([phase("a", json!("always")), phase("b", json!("always"))]),
    )?;
    original(&db, PROJECT, "always")?;
    original_phases(&db, &[("a", Some("suppress")), ("b", None)])?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.phases, [some("suppress"), some("suppress")]);
    assert_eq!((copy.pinned, copy.anchored), (0, 0));
    Ok(())
}

#[test]
fn 指定の無い段階には写しの項目より緩い値を書かない() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([phase("a", json!("suppress")), phase("b", Value::Null)]),
    )?;
    original(&db, PROJECT, "mentioned")?;
    original_phases(&db, &[("a", Some("suppress")), ("b", Some("always"))])?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "mentioned");
    assert_eq!(copy.phases, [some("suppress"), None]);
    Ok(())
}

#[test]
fn 指定の無い段階に写せない原本の指定は写し全体を下げる() -> anyhow::Result<()> {
    let db = deleted_entry(
        "suppress",
        json!([phase("a", json!("always")), phase("b", Value::Null)]),
    )?;
    original(&db, PROJECT, "suppress")?;
    original_phases(&db, &[("a", Some("always")), ("b", Some("suppress"))])?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "suppress");
    assert_eq!(copy.phases, [some("suppress"), None]);
    assert_eq!((copy.pinned, copy.anchored), (0, 0));
    Ok(())
}

#[test]
fn 原本が変わっていなければ引き継ぎの形を保って紐づけも戻す() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([
            phase("a", json!("suppress")),
            phase("b", Value::Null),
            phase("c", json!("always"))
        ]),
    )?;
    original(&db, PROJECT, "always")?;
    original_phases(
        &db,
        &[("a", Some("suppress")), ("b", None), ("c", Some("always"))],
    )?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "always");
    assert_eq!(copy.phases, [some("suppress"), None, some("always")]);
    assert_eq!((copy.pinned, copy.anchored), (1, 0));
    Ok(())
}

#[test]
fn 原本が消えていて新しい控えが引き継ぐ形でも広くならない() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([phase("a", json!("always")), phase("b", json!("always"))]),
    )?;
    later_record(
        &db,
        "newer",
        "x",
        "always",
        json!([phase("a", json!("suppress")), phase("b", Value::Null)]),
        "2026-08-14T00:00:00Z",
    )?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.phases, [some("suppress"), some("suppress")]);
    assert_eq!((copy.pinned, copy.anchored), (0, 0));
    Ok(())
}

#[test]
fn 原本の設定が読めない時は除外にする() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([]))?;
    original(&db, PROJECT, "always")?;
    run(&db, "PRAGMA ignore_check_constraints=1; UPDATE codex_entries SET context_mode=X'00' WHERE id='x'; PRAGMA ignore_check_constraints=0;")?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "hidden");
    // 今の設定を読めない時は、合わせたとは知らせない。
    assert_eq!(copy.notices, ["entryHidden"]);
    Ok(())
}

#[test]
fn 新しい控えを読めない時は除外にする() -> anyhow::Result<()> {
    for (broken, expected) in [
        (r#"{"originalId":"x","contextMode":"always""#, "hidden"),
        (
            r#"{"originalId":"x","contextMode":"always","name":"\ud800"}"#,
            "hidden",
        ),
        // 別の項目の壊れた控えは今の値にしない。
        (r#"{"originalId":"y","contextMode":"always""#, "always"),
    ] {
        let db = deleted_entry("always", json!([]))?;
        newer_record(&db, "always")?;
        db.with_conn(|c| {
            c.execute(
                "UPDATE trash_items SET payload=?1 WHERE id='newer'",
                [broken],
            )?;
            Ok(())
        })?;
        let copy = restore_copy(&db)?;
        assert_eq!(copy.mode, expected, "{broken}");
        assert_eq!(copy.notices.is_empty(), expected == "always", "{broken}");
        assert!(
            !copy.notices.contains(&"entryExcluded".to_string()),
            "{broken}"
        );
    }
    Ok(())
}

#[test]
fn 原本の段階が下がった時は除外の指定の控えの段階に頼らず項目を下げる() -> anyhow::Result<()> {
    let db = deleted_entry("always", json!([phase("b", json!("hidden"))]))?;
    original(&db, PROJECT, "always")?;
    original_phases(&db, &[("b", Some("suppress"))])?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "suppress");
    assert_eq!(copy.phases, [some("hidden")]);
    Ok(())
}

#[test]
fn 指定の無い段階には除外の指定の段階があっても原本の値を書く() -> anyhow::Result<()> {
    let db = deleted_entry(
        "always",
        json!([phase("a", Value::Null), phase("b", json!("hidden"))]),
    )?;
    original(&db, PROJECT, "always")?;
    original_phases(&db, &[("a", Some("suppress")), ("b", Some("hidden"))])?;
    let copy = restore_copy(&db)?;
    assert_eq!(copy.mode, "always");
    assert_eq!(copy.phases, [some("suppress"), some("hidden")]);
    Ok(())
}

/// 段階 2 つまでの全部の組み合わせで、写しは AI の畳み込みの結果が原本の今より広くならない。
/// 1 段の結果は製品の畳み込みと同じ表を読む（aiPhaseModeFold.test.ts が固定する）。
#[test]
fn 段階二つの全部の組み合わせで写しは原本の今より広くならない() -> anyhow::Result<()> {
    let table: Value = serde_json::from_str(include_str!(
        "../../../../../../electron/shared/readDomain/features/codex/aiPhaseModeFold.json"
    ))?;
    let rank = |mode: &str| {
        let order = table["strictness"].as_array().expect("順");
        order.iter().position(|m| m == mode).expect("設定")
    };
    let step = |mode: String, phase: &str| -> String {
        table["step"][&mode][phase].as_str().expect("段").to_owned()
    };
    const ENTRY: [&str; 4] = ["always", "mentioned", "suppress", "hidden"];
    const PHASE: [&str; 5] = ["none", "always", "mentioned", "suppress", "hidden"];
    const ORDERS: [&[usize]; 5] = [&[], &[0], &[1], &[0, 1], &[1, 0]];
    let db = test_db();
    original(&db, PROJECT, "always")?;
    let mut wider = Vec::new();
    db.with_conn(|conn| {
        // 原本の段階の "absent" は、その段階が今は無いことを表す。
        let now_phase = ["absent", "none", "always", "mentioned", "suppress", "hidden"];
        for now_entry in ENTRY {
            for now_a in now_phase {
                for now_b in now_phase {
                    conn.execute_batch("DELETE FROM codex_entry_phases WHERE entry_id='x'")?;
                    conn.execute(
                        "UPDATE codex_entries SET context_mode=?1 WHERE id='x'",
                        [now_entry],
                    )?;
                    for (id, mode) in [("a", now_a), ("b", now_b)] {
                        if mode != "absent" {
                            conn.execute(
                                "INSERT INTO codex_entry_phases(id,entry_id,context_mode_override)
                                 VALUES(?1,'x',?2)",
                                rusqlite::params![id, (mode != "none").then_some(mode)],
                            )?;
                        }
                    }
                    for entry in ENTRY {
                        for a in PHASE {
                            // 控えの段階の "absent" は、控えにその段階が無いことを表す。
                            for b in now_phase {
                                let value = |mode: &str| {
                                    if mode == "none" {
                                        Value::Null
                                    } else {
                                        json!(mode)
                                    }
                                };
                                let has = [a, b].map(|mode| mode != "absent");
                                let phases: Vec<Value> = [("a", a), ("b", b)]
                                    .into_iter()
                                    .filter(|(_, mode)| *mode != "absent")
                                    .map(|(id, mode)| phase(id, value(mode)))
                                    .collect();
                                let payload = json!({"originalId":"x", "phases":phases});
                                let copy = super::super::exposure::reconcile(
                                    conn, PROJECT, "item", &payload, entry,
                                )?;
                                let written = copy.payload.as_ref().unwrap_or(&payload);
                                let after = ["a", "b"].map(|id| {
                                    written["phases"]
                                        .as_array()
                                        .into_iter()
                                        .flatten()
                                        .find(|phase| phase["id"] == id)
                                        .and_then(|phase| phase["contextModeOverride"].as_str())
                                        .unwrap_or("none")
                                        .to_owned()
                                });
                                let before = [now_a, now_b];
                                for order in ORDERS {
                                    let now = order
                                        .iter()
                                        .filter(|&&i| before[i] != "absent")
                                        .fold(now_entry.to_owned(), |m, &i| step(m, before[i]));
                                    let restored = order
                                        .iter()
                                        .filter(|&&i| has[i])
                                        .fold(copy.context_mode.to_owned(), |m, &i| {
                                            step(m, &after[i])
                                        });
                                    if rank(&restored) < rank(&now) {
                                        wider.push(format!(
                                            "原本 {now_entry} {now_a} {now_b}／控え {entry} {a} {b}／順 {order:?}：{restored} < {now}"
                                        ));
                                    }
                                }
                                // 原本が除外の指定にした段階の文は、写しでも AI に渡らない。
                                for (i, now) in before.iter().enumerate() {
                                    if *now == "hidden"
                                        && has[i]
                                        && after[i] != "hidden"
                                        && copy.context_mode != "hidden"
                                    {
                                        wider.push(format!(
                                            "原本 {now_entry} {now_a} {now_b}／控え {entry} {a} {b}：段階 {i} の文"
                                        ));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    })?;
    assert!(
        wider.is_empty(),
        "{} 件：{:#?}",
        wider.len(),
        &wider[..wider.len().min(10)]
    );
    Ok(())
}
