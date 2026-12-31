use super::*;

#[test]
fn blank_tag_is_not_a_clear_command() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Test","tags":["First","Second"]}),
    );
    let detail = json!({"entry_id":e["id"]});
    let before = c.ok("get_codex_entry", detail.clone());
    assert_eq!(before[0]["tags"], json!(["First", "Second"]));
    let res = c.call(
        "update_codex_entry",
        json!({"request_id":"change","entry_id":e["id"],"base_version":e["version"],"tags":["　"]}),
    );
    let after = c.ok("get_codex_entry", detail.clone());
    assert_eq!(
        after[0]["tags"],
        before[0]["tags"],
        "success={}, version {} -> {}",
        res.is_ok(),
        e["version"],
        after[0]["version"]
    );
    assert_eq!(after[0]["version"], before[0]["version"]);
    assert_eq!(res.unwrap_err()["code"], -32602);

    let renamed = c.ok(
        "update_codex_entry",
        json!({
            "request_id": "rename", "entry_id": e["id"],
            "base_version": e["version"], "name": "Renamed"
        }),
    );
    let updated = c.ok("get_codex_entry", detail.clone());
    assert_eq!(updated[0]["name"], "Renamed");
    assert_eq!(updated[0]["tags"], before[0]["tags"]);

    let mixed = c.ok(
        "update_codex_entry",
        json!({
            "request_id": "mixed", "entry_id": e["id"],
            "base_version": renamed["version"], "tags": ["　", " Third ", "\t"]
        }),
    );
    let replaced = c.ok("get_codex_entry", detail.clone());
    assert_eq!(replaced[0]["tags"], json!(["Third"]));

    let mut clear = json!({
        "request_id": "clear", "entry_id": e["id"], "base_version": mixed["version"], "tags": []
    });
    c.ok("update_codex_entry", clear.clone());
    let cleared = c.ok("get_codex_entry", detail);
    assert_eq!(cleared[0]["tags"], json!([]));

    // 空白だけの配列を、同じ request_id の全解除の再送としても受け付けない。
    clear["tags"] = json!(["", " \t", "　"]);
    let error = c.call("update_codex_entry", clear).unwrap_err();
    assert_eq!(error["code"], -32602);
}
