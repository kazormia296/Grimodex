use super::*;

fn store(conn: &Connection, id: &str, content: Value, patch: bool) -> Result<Value> {
    if patch {
        patch_message(
            conn,
            MemoryMessagePatch {
                id: id.into(),
                content: Some(content),
                observation_cycles: Default::default(),
                expected_seed_digest: None,
            },
        )?
    } else {
        let mut message = input(id, "s1", "assistant", "");
        message.content = content;
        write_message(conn, message)?
    }
    .expect("message written");
    Ok(message_value(conn, id)?.unwrap()["content"].take())
}

fn assert_absent(conn: &Connection, id: &str, body: &str) -> Result<()> {
    let columns: [String; 3] = conn.query_row(
        "SELECT p.parts_json, m.content, coalesce(m.metadata, '')
         FROM chat_messages m JOIN mastra_message_parts p ON p.message_id=m.id WHERE m.id=?1",
        [id],
        |row| Ok([row.get(0)?, row.get(1)?, row.get(2)?]),
    )?;
    for column in columns {
        assert!(!column.contains(body));
    }
    Ok(())
}

fn check_legacy_write(state: &str, key: &str) -> Result<()> {
    db().with_conn(|conn| {
        for (patch, body) in [(false, "synthetic-first"), (true, "synthetic-update")] {
            let content = json!({"format":2, "metadata":{"ok":true}, "toolInvocations":[{
                "toolCallId":"a", "toolName":"lookup", "args":{}, "state":state, (key):body
            }]});
            let saved = store(conn, "m", content, patch)?;
            assert_absent(conn, "m", body)?;
            assert_eq!(saved["toolInvocations"][0][key], digest_value(&json!(body)));
        }
        Ok(())
    })
}

#[test]
fn legacy_result_and_output_are_redacted() -> Result<()> {
    check_legacy_write("result", "result")?;
    check_legacy_write("result", "output")
}

#[test]
fn legacy_error_is_redacted() -> Result<()> {
    check_legacy_write("output-error", "errorText")
}

#[test]
fn untyped_parts_inherit_tool_redaction_on_write_and_patch() -> Result<()> {
    db().with_conn(|conn| {
        for (id, mut content) in [
            ("result", json!({"type":"tool-result"})),
            ("invocation", json!({"type":"tool-invocation"})),
            ("key", json!({"toolInvocation":{}})),
        ] {
            for (patch, body) in [(false, "synthetic-write"), (true, "synthetic-patch")] {
                content["parts"] = json!([{"result":body, "output":body}]);
                let saved = store(conn, id, content.clone(), patch)?;
                assert_absent(conn, id, body)?;
                for key in ["result", "output"] {
                    assert_eq!(saved["parts"][0][key], digest_value(&json!(body)));
                }
            }
        }
        Ok(())
    })
}

fn round_trip(content: Value) -> Result<()> {
    db().with_conn(|conn| {
        let first = store(conn, "m", content, false)?;
        let updated = store(conn, "m", first.clone(), true)?;
        assert_eq!(updated, first);
        assert_eq!(store(conn, "m", updated, false)?, first);
        Ok(())
    })
}

#[test]
fn saved_digests_survive_patch_and_save() -> Result<()> {
    let calls = json!([
        {"toolCallId":"a", "state":"result", "result":{"value":1}, "output":"out"},
        {"toolCallId":"b", "state":"output-error", "errorText":"synthetic-error"}
    ]);
    round_trip(json!({"toolInvocations":calls}))?;
    round_trip(json!({"toolInvocations":calls, "parts":[
        {"type":"tool-invocation", "toolInvocation":calls[0]},
        {"type":"tool-invocation", "toolInvocation":calls[1]},
        {"type":"tool-result", "toolCallId":"c", "output":42}
    ]}))
}

#[test]
fn reused_call_id_keeps_both_digests() -> Result<()> {
    round_trip(json!({"parts":[
        {"type":"tool-invocation", "toolInvocation":{"toolCallId":"a", "result":"one"}},
        {"type":"tool-invocation", "toolInvocation":{"toolCallId":"a", "result":"two"}}
    ]}))
}

#[test]
fn digest_shape_alone_does_not_bypass_redaction() -> Result<()> {
    let content = |id: &str, result: &str| {
        json!({"parts":[{"type":"tool-invocation", "toolInvocation":{
            "toolCallId":id, "state":"result", "result":result
        }}]})
    };
    let fake = format!("sha256:{}", "a".repeat(64));
    for patch in [false, true] {
        db().with_conn(|conn| {
            let first = store(conn, "m", content("a", &fake), false)?;
            let digest = digest_value(&json!(fake));
            assert_eq!(first["parts"][0]["toolInvocation"]["result"], digest);
            let other = store(conn, "other", content("a", &digest), false)?;
            assert_eq!(
                other["parts"][0]["toolInvocation"]["result"],
                digest_value(&json!(digest))
            );
            let mut changed = digest.clone();
            changed.pop();
            changed.push(if digest.ends_with('0') { '1' } else { '0' });
            let saved = store(
                conn,
                "m",
                json!({"parts":[
                    content("b", &digest)["parts"][0], content("a", &changed)["parts"][0]
                ]}),
                patch,
            )?;
            for (i, value) in [digest, changed].iter().enumerate() {
                assert_eq!(
                    saved["parts"][i]["toolInvocation"]["result"],
                    digest_value(&json!(value))
                );
            }
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn matching_legacy_plaintext_is_redacted_on_save_and_patch() -> Result<()> {
    db().with_conn(|conn| {
        store(conn, "m", json!({}), false)?;
        let raw = json!({"toolInvocations":[
            {"toolCallId":"a", "result":"synthetic-raw"},
            {"toolCallId":"b", "state":"output-error", "errorText":"synthetic-failure"},
            {"toolCallId":"c", "result":format!("sha256:{}", "A".repeat(64))},
            {"toolCallId":"d", "output":format!("sha256:{}", "0".repeat(65))}
        ]});
        for patch in [false, true] {
            conn.execute(
                "UPDATE mastra_message_parts SET parts_json=?1 WHERE message_id='m'",
                [raw.to_string()],
            )?;
            let content = message_value(conn, "m")?.unwrap()["content"].take();
            let saved = store(conn, "m", content, patch)?;
            for (i, key) in ["result", "errorText", "result", "output"]
                .iter()
                .enumerate()
            {
                let value = &raw["toolInvocations"][i][key];
                assert_absent(conn, "m", value.as_str().unwrap())?;
                assert_eq!(saved["toolInvocations"][i][key], digest_value(value));
            }
        }
        Ok(())
    })
}
