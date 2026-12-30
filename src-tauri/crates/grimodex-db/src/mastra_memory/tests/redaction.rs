use super::recording_db as db;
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
        write_message(conn, message, Some(("s1", "turn")), Some("owner"), &mut 0)?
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

fn check_array_boundary(content: impl Fn(&str) -> Value) -> Result<()> {
    db().with_conn(|conn| {
        for (patch, body) in [(false, "synthetic-write"), (true, "synthetic-patch")] {
            let input = content(body);
            assert_eq!(
                store(conn, "m", input.clone(), patch)?,
                sanitized_content(input)?
            );
        }
        Ok(())
    })
}

#[test]
fn nested_legacy_array_does_not_mark_output() -> Result<()> {
    check_array_boundary(|body| json!({"toolInvocations":[[{"output":body}]]}))
}

#[test]
fn invocation_array_does_not_mark_error_text() -> Result<()> {
    check_array_boundary(
        |body| json!({"parts":[{"toolInvocation":[{"state":"output-error", "errorText":body}]}]}),
    )
}

// 以下の両関数は比較用に基点 8d3f73da4 の mastra_memory.rs から転記。
fn redact_tool_result(value: &mut Value, in_tool_result: bool) {
    match value {
        Value::Array(items) => {
            for item in items {
                redact_tool_result(item, in_tool_result);
            }
        }
        Value::Object(object) => {
            if let Some(provider) = object
                .get_mut("providerMetadata")
                .and_then(Value::as_object_mut)
            {
                if let Some(mastra) = provider.get_mut("mastra").and_then(Value::as_object_mut) {
                    mastra.remove("modelOutput");
                }
            }
            let type_is_tool_result = matches!(
                object.get("type").and_then(Value::as_str),
                Some("tool-result" | "tool-invocation")
            );
            let tool_invocation = object.get("toolInvocation").is_some();
            for (key, child) in object.iter_mut() {
                let is_result = matches!(key.as_str(), "result" | "output")
                    && (in_tool_result || type_is_tool_result || tool_invocation);
                if is_result && !child.is_null() {
                    *child = Value::String(digest_value(child));
                } else {
                    redact_tool_result(
                        child,
                        in_tool_result || type_is_tool_result || tool_invocation,
                    );
                }
            }
        }
        _ => {}
    }
}

fn sanitized_content(mut content: Value) -> Result<Value> {
    let Some(object) = content.as_object_mut() else {
        return refuse(MemoryRefusal::InvalidRequest);
    };
    object.remove("experimental_attachments");
    if let Some(parts) = object.get_mut("parts").and_then(Value::as_array_mut) {
        parts.retain(|part| {
            !matches!(
                part.get("type").and_then(Value::as_str),
                Some("image" | "file")
            )
        });
        for part in parts {
            if part["type"] == "tool-invocation"
                && part["toolInvocation"]["state"] == "output-error"
            {
                if let Some(error) = part["toolInvocation"]
                    .get_mut("errorText")
                    .filter(|v| v.is_string())
                {
                    *error = Value::String(digest_value(error));
                }
            }
        }
    }
    redact_tool_result(&mut content, false);
    Ok(content)
}

fn changed_paths(
    before: &Value,
    after: &Value,
    path: &str,
    paths: &mut Vec<String>,
    context: &impl Fn() -> String,
) {
    match (before, after) {
        (Value::Object(a), Value::Object(b)) => {
            assert_eq!(a.len(), b.len(), "{path} {}", context());
            for (key, value) in a {
                assert!(b.contains_key(key), "{path}/{key} {}", context());
                changed_paths(value, &b[key], &format!("{path}/{key}"), paths, context);
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{path} {}", context());
            for (i, value) in a.iter().enumerate() {
                changed_paths(value, &b[i], &format!("{path}/{i}"), paths, context);
            }
        }
        _ if before != after => paths.push(path.to_owned()),
        _ => {}
    }
}

fn check_redaction_delta(content: Value) -> Result<()> {
    let before = sanitized_content(content.clone())?;
    let after = super::sanitized_content(content.clone(), &Value::Null)?;
    let mut paths = Vec::new();
    let context = || format!("input={content}");
    changed_paths(&before, &after, "", &mut paths, &context);
    for path in paths {
        let original = content.pointer(&path).unwrap();
        let allowed = match path.as_str() {
            "/toolInvocations/0/result" | "/toolInvocations/0/output" => !original.is_null(),
            "/toolInvocations/0/errorText" | "/parts/0/toolInvocation/errorText" => {
                let (parent, _) = path.rsplit_once('/').unwrap();
                content.pointer(parent).unwrap()["state"] == "output-error"
            }
            _ => false,
        };
        assert!(allowed, "{path}: {content}");
        assert_eq!(before.pointer(&path), Some(original), "{path}: {content}");
        assert_eq!(
            after.pointer(&path).unwrap(),
            &json!(digest_value(original)),
            "{path}: {content}"
        );
    }
    Ok(())
}

#[test]
fn redaction_delta_is_limited_to_invocation_fields() -> Result<()> {
    for root in [
        json!({}),
        json!({"type":"tool-result"}),
        json!({"toolInvocation":{}}),
    ] {
        for container in ["parts", "toolInvocations"] {
            for marker in [
                json!({}),
                json!({"type":"tool-result"}),
                json!({"type":"tool-invocation"}),
                json!({"toolInvocation":{}}),
            ] {
                for state in ["call", "result", "output-error"] {
                    for mut fields in [
                        json!({"args":{"result":"arg"}}),
                        json!({"args":{"output":{"format":"csv"}}}),
                        json!({"args":{"nested":{"result":"nested"}}}),
                        json!({"result":{"value":1}}),
                        json!({"output":"out"}),
                        json!({"errorText":"synthetic-error"}),
                        json!({"result":null, "output":null}),
                    ] {
                        fields["state"] = json!(state);
                        let mut item = fields.clone();
                        for (key, value) in marker.as_object().unwrap() {
                            item[key] = value.clone();
                        }
                        let mut content = root.clone();
                        content[container] = json!([item]);
                        check_redaction_delta(content.clone())?;
                        if container == "parts" {
                            content[container][0]["toolInvocation"] = fields;
                            check_redaction_delta(content)?;
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

struct Generator(u64);

impl Generator {
    fn pick(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1);
        (self.0 >> 32) as usize % n
    }

    fn object(&mut self, depth: usize) -> Value {
        let keys = [
            "parts",
            "toolInvocations",
            "toolInvocation",
            "args",
            "result",
            "output",
            "errorText",
            "state",
            "type",
            "toolCallId",
        ];
        let mut object = json!({});
        for _ in 0..=self.pick(5) {
            let key = keys[self.pick(keys.len())];
            object[key] = self.value(key, depth + 1);
        }
        object
    }

    fn value(&mut self, key: &str, depth: usize) -> Value {
        if matches!(key, "state" | "type") && self.pick(2) == 0 {
            let labels = [
                "call",
                "result",
                "output-error",
                "tool-result",
                "tool-invocation",
            ];
            return json!(labels[self.pick(labels.len())]);
        }
        match self.pick(if depth < 6 { 6 } else { 3 }) {
            0 => Value::Null,
            1 => json!("synthetic"),
            2 => json!(format!("sha256:{}", "a".repeat(64))),
            3 => json!([self.value("", depth + 1), self.value("", depth + 1)]),
            _ => self.object(depth),
        }
    }

    fn content(&mut self) -> Value {
        let mut root = self.object(0);
        // Mix arbitrary trees with calls, including identical fields beyond the array boundary.
        if self.pick(4) != 0 {
            let mut call = self.object(4);
            call["toolCallId"] = json!("a");
            call["state"] = json!("output-error");
            call["errorText"] = self.value("errorText", 5);
            let key = ["result", "output"][self.pick(2)];
            call[key] = self.value(key, 5);
            let mut part = self.object(2);
            part["toolInvocation"] = call.clone();
            let direct = json!({"type":"tool-result", "toolCallId":"a", (key):call[key]});
            root["parts"] = json!([direct, part, {"toolInvocation":[call]}, [direct]]);
            root["toolInvocations"] = json!([self.value("", 2), call, [call]]);
        }
        root
    }
}

#[test]
fn generated_redaction_matches_base_outside_direct_fields() {
    const SEED: u64 = 0x8d3f73da4;
    let mut generator = Generator(SEED);
    let (mut legacy, mut parts, mut oracle, mut nested, mut kept) = (0, 0, 0, 0, 0);
    let mut last = (0, Value::Null);
    for case in 0..3000 {
        let input = generator.content();
        let context = || format!("seed={SEED:#x} case={case} input={input}");
        let input_at = |path: &str| {
            input
                .pointer(path)
                .unwrap_or_else(|| panic!("{path} {}", context()))
        };
        let before = sanitized_content(input.clone())
            .unwrap_or_else(|err| panic!("base: {err:?} {}", context()));
        let after = super::sanitized_content(input.clone(), &Value::Null)
            .unwrap_or_else(|err| panic!("current: {err:?} {}", context()));
        if input["toolInvocations"][2].is_array() {
            nested += 1;
        }
        let mut delta = Vec::new();
        changed_paths(&before, &after, "", &mut delta, &context);
        for path in &delta {
            let original = input_at(path);
            let (parent, key) = path
                .rsplit_once('/')
                .unwrap_or_else(|| panic!("{path} {}", context()));
            let error = key == "errorText"
                && original.is_string()
                && input_at(parent)["state"] == "output-error";
            let result = matches!(key, "result" | "output") && !original.is_null();
            match parent.split('/').collect::<Vec<_>>().as_slice() {
                ["", "toolInvocations", i] if i.parse::<usize>().is_ok() && (error || result) => {
                    legacy += 1
                }
                ["", "parts", i, "toolInvocation"] if i.parse::<usize>().is_ok() && error => {
                    parts += 1
                }
                _ => panic!("{path} {}", context()),
            }
            let digest = json!(digest_value(original));
            assert_eq!(after.pointer(path), Some(&digest), "{path} {}", context());
        }
        let mut paths = Vec::new();
        changed_paths(&input, &before, "", &mut paths, &context);
        for path in paths.drain(..) {
            let digest = json!(digest_value(input_at(&path)));
            assert_eq!(before.pointer(&path), Some(&digest), "{path} {}", context());
            // A newly digested result can replace an entire subtree.
            if !delta.iter().any(|p| path.starts_with(&format!("{p}/"))) {
                assert_eq!(after.pointer(&path), Some(&digest), "{path} {}", context());
                oracle += 1;
            }
        }
        let again = super::sanitized_content(after.clone(), &Value::Null)
            .unwrap_or_else(|err| panic!("again: {err:?} {}", context()));
        for (value, fresh) in [(&input, &after), (&after, &again)] {
            let saved = super::sanitized_content(value.clone(), &after)
                .unwrap_or_else(|err| panic!("previous: {err:?} {}", context()));
            changed_paths(fresh, &saved, "", &mut paths, &context);
            for path in paths.drain(..) {
                let fields = path.split('/').collect::<Vec<_>>();
                let direct = matches!(fields.as_slice(),
                    ["", "parts" | "toolInvocations", i, "result" | "output"]
                    | ["", "toolInvocations", i, "errorText"]
                    | ["", "parts", i, "toolInvocation", "result" | "output" | "errorText"]
                    if i.parse::<usize>().is_ok());
                assert!(direct, "{path} {}", context());
                let original = value
                    .pointer(&path)
                    .unwrap_or_else(|| panic!("{path} {}", context()));
                assert_eq!(saved.pointer(&path), Some(original), "{path} {}", context());
                assert_eq!(after.pointer(&path), Some(original), "{path} {}", context());
                let digest = json!(digest_value(original));
                assert_eq!(fresh.pointer(&path), Some(&digest), "{path} {}", context());
                kept += 1;
            }
        }
        last = (case, input);
    }
    eprintln!(
        "seed={SEED:#x} legacy={legacy} parts={parts} oracle={oracle} nested={nested} kept={kept}"
    );
    let (case, input) = last;
    assert!(
        legacy > 0 && parts > 0 && oracle > 0 && nested > 0 && kept > 0,
        "coverage: last seed={SEED:#x} case={case} input={input}"
    );
}

#[test]
fn legacy_args_survive_write_and_patch() -> Result<()> {
    db().with_conn(|conn| {
        for (patch, body) in [(false, "synthetic-write"), (true, "synthetic-patch")] {
            let args = json!({"output":{"format":"csv"}, "result":body});
            let content = json!({"toolInvocations":[{
                "toolCallId":"a", "toolName":"lookup", "state":"call", "args":args,
                "result":{"value":body}
            }]});
            let expected = digest_value(&content["toolInvocations"][0]["result"]);
            let saved = store(conn, "m", content, patch)?;
            let call = &saved["toolInvocations"][0];
            assert_eq!(call["args"], args);
            assert_eq!(call["result"], expected);
        }
        Ok(())
    })
}

fn round_trip(content: Value, check_first: impl FnOnce(&Value)) -> Result<()> {
    db().with_conn(|conn| {
        let first = store(conn, "m", content, false)?;
        check_first(&first);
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
    round_trip(json!({"toolInvocations":calls}), |_| {})?;
    round_trip(
        json!({"toolInvocations":calls, "parts":[
            {"type":"tool-invocation", "toolInvocation":calls[0]},
            {"type":"tool-invocation", "toolInvocation":calls[1]},
            {"type":"tool-result", "toolCallId":"c", "output":42}
        ]}),
        |first| {
            for (i, key) in [(0, "result"), (0, "output"), (1, "errorText")] {
                assert_eq!(
                    first["toolInvocations"][i][key],
                    digest_value(&calls[i][key])
                );
                assert_eq!(
                    first["parts"][i]["toolInvocation"][key],
                    digest_value(&calls[i][key])
                );
            }
            assert_eq!(first["parts"][2]["output"], digest_value(&json!(42)));
        },
    )
}

#[test]
fn reused_call_id_keeps_both_digests() -> Result<()> {
    round_trip(
        json!({"parts":[
            {"type":"tool-invocation", "toolInvocation":{"toolCallId":"a", "result":"one"}},
            {"type":"tool-invocation", "toolInvocation":{"toolCallId":"a", "result":"two"}}
        ]}),
        |_| {},
    )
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
