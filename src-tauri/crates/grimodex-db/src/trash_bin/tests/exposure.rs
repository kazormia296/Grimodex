//! 控えから写しを作る時の「AI コンテキスト」の設定は、原本の今より渡りやすくしない。

use super::*;

const COPY: &str = "restored-codex-entry:item";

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

fn original(db: &Database, project: &str, mode: &str) -> anyhow::Result<()> {
    db.with_conn(|c| {
        c.execute(
            "INSERT INTO codex_entries(id,project_id,type,context_mode) VALUES('x',?1,'lore',?2)",
            [project, mode],
        )?;
        Ok(())
    })
}

fn newer_record(db: &Database, mode: &str) -> anyhow::Result<()> {
    let mut payload = structure_payload(
        "newer",
        "codex-entry",
        json!({"originalId":"x","name":"項目","category":"lore","contextMode":mode,
               "body":"{}","phases":[]}),
    );
    payload.deleted_at = Some("2026-08-14T00:00:00Z".to_string());
    create(db, payload)?;
    Ok(())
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
}

fn restore_copy(db: &Database) -> anyhow::Result<Copy> {
    let result = restore(db, restore_request("item"))?;
    let (mode, phases) = db.with_conn(|c| {
        let mode = c.query_row(
            "SELECT context_mode FROM codex_entries WHERE id=?1",
            [COPY],
            |r| r.get(0),
        )?;
        let mut statement = c.prepare(
            "SELECT context_mode_override FROM codex_entry_phases WHERE entry_id=?1 ORDER BY id",
        )?;
        let phases = statement
            .query_map([COPY], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok((mode, phases))
    })?;
    Ok(Copy {
        mode,
        phases,
        pinned: count(
            db,
            "SELECT count(*) FROM chat_session_pinned_codex WHERE codex_entry_id='restored-codex-entry:item'",
        )?,
        anchored: count(
            db,
            "SELECT count(*) FROM chat_sessions WHERE codex_anchor_id='restored-codex-entry:item'",
        )?,
        notices: result.broken_links,
    })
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
    assert_eq!(copy.notices, ["entryHidden"]);
    // 除外は固定より優先されるので、紐づけは戻す。
    assert_eq!((copy.pinned, copy.anchored), (1, 1));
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
        assert_eq!((copy.pinned, copy.anchored), (1, 1));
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
    assert_eq!(copy.notices, ["entryHidden"]);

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
    assert_eq!(copy.notices, ["entryHidden"]);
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
    assert_eq!((copy.pinned, copy.anchored), (1, 1));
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
    assert_eq!(copy.notices, ["entryHidden"]);
    Ok(())
}
