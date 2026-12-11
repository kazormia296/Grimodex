//! 一文書の候補と旧行別の診断だけを作る。保存・再適用はしない。
mod unique_json;

use crate::codex_pm_domain::{inspect, Field, Held, Run};
use crate::projection_range_plan::{plan, Coverage, Document, Outcome, Row};
use serde_json::{json, Value};
use std::ops::Range;
use unique_json::UniqueValue;

pub(crate) struct LegacyRow<'a> {
    pub(crate) range: Row<'a>,
    pub(crate) source: Option<&'a str>,
    pub(crate) timestamp: Option<&'a str>,
    pub(crate) model: Option<&'a str>,
    pub(crate) chat_message_id: Option<&'a str>,
    pub(crate) trace_id: Option<&'a str>,
}

impl LegacyRow<'_> {
    fn compatible(&self) -> bool {
        matches!(self.source, Some("human" | "ai" | "unknown"))
            && !self
                .model
                .is_some_and(|m| m.starts_with("__lane_") && m.ends_with("__"))
    }

    fn mark(&self) -> Value {
        json!({"type": "authorship", "attrs": {
            "source": self.source, "timestamp": self.timestamp, "model": self.model,
            "chatMessageId": self.chat_message_id, "traceId": self.trace_id,
            "toolName": null, "toolVersion": null, "manualOverride": false, "originalLength": null
        }})
    }
}

/// 文書単位の結果（候補・無変更・保留理由）と、入力順の行別結果。
pub(crate) type Projection = (Result<Option<Value>, Held>, Vec<Outcome>);

/// storage_key は作品・所有者を含む確認済みの格納先。欄種別や版を本文から逆算しない。
pub(crate) fn project(
    field: Field,
    storage_key: &str,
    version_id: Option<&str>,
    content_digest: Option<&str>,
    raw: &str,
    rows: &[LegacyRow<'_>],
) -> Projection {
    let held = |reason| (Err(reason), vec![Outcome::DocumentHeld; rows.len()]);
    let Ok(UniqueValue(doc)) = serde_json::from_str(raw) else {
        return held(Held::Invalid);
    };
    let runs = match inspect(field, &doc) {
        Ok(runs) => runs,
        Err(reason) => return held(reason),
    };
    let coverage: Vec<_> = runs
        .iter()
        .map(|r| {
            (
                r.text,
                if r.can_add {
                    Coverage::Writable
                } else if r.authorship.is_some() {
                    Coverage::Marked
                } else {
                    Coverage::Excluded
                },
            )
        })
        .collect();
    let document = Document {
        field: storage_key,
        coordinates: "writer-text-utf16",
        version_id,
        content_digest,
        runs: &coverage,
    };
    let ranges: Vec<_> = rows
        .iter()
        .map(|r| Row {
            attributes_compatible: r.range.attributes_compatible && r.compatible(),
            ..r.range
        })
        .collect();
    let outcomes = plan(Some(&document), &ranges);
    let mut writes: Vec<_> = rows
        .iter()
        .zip(&outcomes)
        .filter(|(_, o)| matches!(o, Outcome::New | Outcome::FillUnmarked))
        .map(|(r, _)| (r.range.from..r.range.to, r.mark()))
        .collect();
    if writes.is_empty() {
        return (Ok(None), outcomes);
    }
    writes.sort_unstable_by_key(|(r, _)| r.start);
    // 同じ属性の隣接行は、行別結果を残し、text の切れ目にはしない。
    writes.dedup_by(|(next, b), (prev, a)| {
        if next.start != prev.end || a != b {
            return false;
        }
        prev.end = next.end;
        true
    });
    let mut candidate = doc.clone();
    if rewrite(
        &mut candidate,
        &mut runs.into_iter(),
        &mut writes.as_slice(),
    )
    .is_none()
    {
        return held(Held::Invalid);
    }
    if let Err(reason) = inspect(field, &candidate) {
        return held(reason);
    }
    (Ok(Some(candidate)), outcomes)
}

type Write = (Range<i64>, Value);

fn rewrite<'a>(
    node: &mut Value,
    runs: &mut impl Iterator<Item = Run<'a>>,
    writes: &mut &[Write],
) -> Option<()> {
    if let Some(children) = node.get_mut("content").and_then(Value::as_array_mut) {
        for mut child in std::mem::take(children) {
            if child["type"] == "text" {
                split(child, runs.next()?, writes, children)?;
            } else {
                rewrite(&mut child, runs, writes)?;
                children.push(child);
            }
        }
    }
    Some(())
}

// 検査済み UTF-16 端点まで前進する。各片で元の text 全体を読み直さない。
fn take_units<'a>(remaining: &mut &'a str, mut units: i64) -> Option<&'a str> {
    let mut chars = remaining.chars();
    while units > 0 {
        units -= chars.next()?.len_utf16() as i64;
    }
    let (piece, rest) = remaining.split_at(remaining.len() - chars.as_str().len());
    *remaining = rest;
    (units == 0).then_some(piece)
}

fn split(mut node: Value, run: Run<'_>, writes: &mut &[Write], out: &mut Vec<Value>) -> Option<()> {
    while writes
        .first()
        .is_some_and(|(r, _)| r.end <= run.range.start)
    {
        *writes = &writes[1..];
    }
    if !run.can_add || writes.first().is_none_or(|(r, _)| r.start >= run.range.end) {
        out.push(node);
        return Some(());
    }
    // 本文を含まない雛形だけを各片に複製する。
    node["text"].take();
    let mut emit = |text: &str, mark: Option<&Value>| -> Option<()> {
        if !text.is_empty() {
            let mut piece = node.clone();
            piece["text"] = Value::from(text);
            if let Some(mark) = mark {
                let marks = piece
                    .as_object_mut()?
                    .entry("marks")
                    .or_insert_with(|| json!([]));
                marks.as_array_mut()?.push(mark.clone());
            }
            out.push(piece);
        }
        Some(())
    };
    let mut rest = run.text;
    let mut pos = run.range.start;
    while let Some(((range, mark), tail)) = writes.split_first() {
        if range.start >= run.range.end {
            break;
        }
        let start = range.start.max(pos);
        let end = range.end.min(run.range.end);
        emit(take_units(&mut rest, start - pos)?, None)?;
        emit(take_units(&mut rest, end - start)?, Some(mark))?;
        pos = end;
        if range.end > end {
            break;
        }
        *writes = tail;
    }
    emit(rest, None)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;
