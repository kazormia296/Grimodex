//! Codex 旧 writer の text 座標。所有者・版・座標方式の推定はしない。
use serde_json::Value;
use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Field {
    Body,
    Basic,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Held {
    Invalid,
    Unsupported,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Run<'a> {
    pub(crate) text: &'a str,
    pub(crate) range: Range<i64>,
    pub(crate) authorship: Option<&'a Value>,
    pub(crate) can_add: bool,
}

// 未対応の登録済み構文でも子と後続を検査し、不正な文書と区別する。
fn allows_child(field: Field, parent: &str, child: &str, index: usize) -> bool {
    let body = field == Field::Body;
    match parent {
        "" => child == "doc",
        "paragraph" | "heading" | "sceneBeat" => {
            matches!(child, "text" | "hardBreak") || body && matches!(child, "mention" | "ruby")
        }
        "codeBlock" => child == "text",
        "bulletList" | "orderedList" => child == "listItem",
        "listItem" if index == 0 => child == "paragraph",
        "table" => child == "tableRow",
        "tableRow" => matches!(child, "tableCell" | "tableHeader"),
        "doc" | "blockquote" | "listItem" | "tableCell" | "tableHeader" | "generatedProseBlock" => {
            matches!(
                child,
                "paragraph"
                    | "codeBlock"
                    | "blockquote"
                    | "heading"
                    | "horizontalRule"
                    | "orderedList"
                    | "bulletList"
            ) || body
                && matches!(
                    child,
                    "sceneBreak" | "sceneBeat" | "generatedProseBlock" | "table"
                )
        }
        _ => false,
    }
}

fn array<'a>(value: &'a Value, key: &str) -> Result<&'a [Value], Held> {
    match value.get(key) {
        None => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        _ => Err(Held::Invalid),
    }
}

fn kind(value: &Value) -> Result<&str, Held> {
    value["type"].as_str().ok_or(Held::Invalid)
}

// reader が未知属性を読み捨てたり、欠けた source を human で補ったりする入力は投影しない。
fn supported_attrs(field: Field, item: &Value) -> Result<bool, Held> {
    let name = kind(item)?;
    let Some(attrs) = item.get("attrs") else {
        return Ok(name != "authorship");
    };
    let attrs = attrs.as_object().ok_or(Held::Invalid)?;
    if name == "authorship" && !attrs.contains_key("source") {
        return Ok(false);
    }
    Ok(attrs.iter().all(|(key, value)| match (name, key.as_str()) {
        ("heading", "level") => matches!(value.as_u64(), Some(1..=6)),
        ("orderedList", "start") => value.as_u64().is_some_and(|n| n < (1 << 53)),
        ("bulletList" | "orderedList", "tight") if field == Field::Body => value.is_boolean(),
        ("paragraph" | "heading" | "listItem" | "blockquote", "lintDisabled")
            if field == Field::Body =>
        {
            value.is_null()
                || value
                    .as_array()
                    .is_some_and(|v| v.iter().all(Value::is_string))
        }
        ("mention", "id" | "label") | ("codeBlock", "language") | ("orderedList", "type") => {
            value.is_null() || value.is_string()
        }
        ("mention", "role") => matches!(value.as_str(), Some("mentioned" | "actor" | "target")),
        ("mention", "kind") => matches!(value.as_str(), Some("codex" | "scene")),
        ("mention", "mentionSuggestionChar") => value.as_str() == Some("@"),
        ("authorship", "source") => matches!(value.as_str(), Some("human" | "ai" | "unknown")),
        (
            "authorship",
            "timestamp" | "model" | "chatMessageId" | "traceId" | "toolName" | "toolVersion",
        ) => value.is_null() || value.is_string(),
        ("authorship", "manualOverride") => value.is_boolean(),
        ("authorship", "originalLength") => {
            value.is_null() || value.as_u64().is_some_and(|n| n < (1 << 53))
        }
        _ => false,
    }))
}

/// 欄と旧 writer は呼び手が確認する。失敗側は部分的な座標を持たない。
pub(crate) fn inspect(field: Field, doc: &Value) -> Result<Vec<Run<'_>>, Held> {
    let mut texts = Vec::new();
    let mut supported = true;
    let mut pending = vec![(doc, "", 0)];
    while let Some((node, parent, index)) = pending.pop() {
        let name = kind(node)?;
        if !allows_child(field, parent, name, index) {
            return Err(Held::Invalid);
        }
        supported &= matches!(
            name,
            "doc"
                | "paragraph"
                | "text"
                | "hardBreak"
                | "mention"
                | "codeBlock"
                | "heading"
                | "bulletList"
                | "orderedList"
                | "listItem"
                | "blockquote"
                | "horizontalRule"
        );
        let object = node.as_object().ok_or(Held::Invalid)?;
        supported &= object.keys().all(|k| {
            matches!(k.as_str(), "type" | "attrs" | "content" | "marks")
                || name == "text" && k == "text"
        });
        supported &= supported_attrs(field, node)?;
        let children = array(node, "content")?;
        if children.is_empty()
            && matches!(
                name,
                "doc"
                    | "blockquote"
                    | "orderedList"
                    | "bulletList"
                    | "listItem"
                    | "table"
                    | "tableCell"
                    | "tableHeader"
                    | "generatedProseBlock"
            )
        {
            return Err(Held::Invalid);
        }
        pending.extend(
            children
                .iter()
                .enumerate()
                .rev()
                .map(|(i, child)| (child, name, i)),
        );

        let marks = array(node, "marks")?;
        // 最上位自身の mark は子への許可規則の外。読めても対象にしない。
        supported &= !parent.is_empty() || marks.is_empty();
        let mut seen = Vec::new();
        let mut authorship = None;
        for mark in marks {
            let ty = kind(mark)?;
            match ty {
                "authorship" => authorship = Some(mark),
                "bold" | "italic" | "strike" | "underline" | "code" => (),
                "link" => supported = false,
                "emphasisDots" | "tcy" | "codexSemanticLink" | "lintDisable" | "comment"
                | "foreshadowSetup" | "foreshadowPayoff" | "peAnnotation"
                    if field == Field::Body =>
                {
                    supported = false
                }
                _ => return Err(Held::Invalid),
            }
            if seen.contains(&ty)
                || ty == "code" && marks.len() != 1
                || !(matches!(parent, "" | "paragraph" | "heading" | "sceneBeat")
                    || parent == "codeBlock" && ty == "authorship")
            {
                return Err(Held::Invalid);
            }
            seen.push(ty);
            supported &= mark
                .as_object()
                .ok_or(Held::Invalid)?
                .keys()
                .all(|k| matches!(k.as_str(), "type" | "attrs"));
            supported &= supported_attrs(field, mark)?;
        }
        if name == "text" {
            let text = node["text"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or(Held::Invalid)?;
            if supported {
                texts.push((
                    text,
                    authorship,
                    authorship.is_none() && !seen.contains(&"code"),
                ));
            }
        }
    }
    if !supported {
        return Err(Held::Unsupported);
    }
    let mut offset = 0;
    Ok(texts
        .into_iter()
        .map(|(text, authorship, can_add)| {
            let start = offset;
            offset += crate::pm_text::utf16_text_len(text);
            Run {
                text,
                range: start..offset,
                authorship,
                can_add,
            }
        })
        .collect())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;
