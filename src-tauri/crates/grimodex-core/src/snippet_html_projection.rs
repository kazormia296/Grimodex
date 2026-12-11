//! 一つの断片の旧行を診断するだけで、保存値や旧行には書き戻さない。
use crate::{
    projection_range_plan::{plan, Coverage, Document, Outcome, Row},
    snippet_html_map::{snippet_html_map, stays_string, Region},
};

pub(crate) struct Attributes<'a> {
    pub(crate) source: &'a str,
    pub(crate) timestamp: Option<&'a str>,
    pub(crate) model: Option<&'a str>,
    pub(crate) chat_message_id: Option<&'a str>,
    pub(crate) trace_id: Option<&'a str>,
}

impl Attributes<'_> {
    fn fields(&self) -> [(&str, Option<&str>); 4] {
        [
            ("timestamp", self.timestamp),
            ("model", self.model),
            ("chatmessageid", self.chat_message_id),
            ("traceid", self.trace_id),
        ]
    }

    fn compatible(&self) -> bool {
        matches!(self.source, "human" | "ai" | "unknown")
            && !self
                .model
                .is_some_and(|m| m.starts_with("__lane_") && m.ends_with("__"))
            && self
                .fields()
                .iter()
                .all(|(_, value)| value.is_none_or(stays_string))
    }

    fn start_tag(&self) -> String {
        let mut tag = format!(r#"<span data-authorship="{0}" source="{0}""#, self.source);
        for (key, value) in self.fields() {
            let Some(value) = value else { continue };
            tag.push(' ');
            tag.push_str(key);
            tag.push_str("=\"");
            for c in value.chars() {
                match c {
                    '&' => tag.push_str("&amp;"),
                    '"' => tag.push_str("&quot;"),
                    '<' => tag.push_str("&lt;"),
                    '>' => tag.push_str("&gt;"),
                    _ => tag.push(c),
                }
            }
            tag.push('"');
        }
        tag.push('>');
        tag
    }
}

pub(crate) const COORDINATES: &str = "pm-text-utf16";

/// 対象は呼び手が特定した格納欄とその版。候補なしでは元のバイト列をそのまま使う。
pub(crate) fn project(
    html: &str,
    field: &str,
    version_id: Option<&str>,
    content_digest: Option<&str>,
    rows: &[(Row<'_>, Attributes<'_>)],
) -> (Option<String>, Vec<Outcome>) {
    if rows.is_empty() {
        return (None, Vec::new());
    }
    // 全文で CR/LF（参照も含む）等を排除してから分割する。これなら既存の印と
    // 再結合しても、reader が除去する「改行のみ／改行＋空白二つ」の text は生まれない。
    let Some(letters) = snippet_html_map(html) else {
        return (None, vec![Outcome::DocumentHeld; rows.len()]);
    };
    let mut text = String::new();
    let mut runs = Vec::new();
    for run in letters.chunk_by(|a, b| a.region == b.region) {
        let start = text.len();
        text.extend(run.iter().map(|l| l.text));
        let coverage = match run[0].region {
            Region::Free => Coverage::Writable,
            Region::Covered => Coverage::Marked,
            Region::Excluded => Coverage::Excluded,
        };
        runs.push((start..text.len(), coverage));
    }
    let runs: Vec<_> = runs.into_iter().map(|(r, c)| (&text[r], c)).collect();
    let document = Document {
        field,
        version_id,
        content_digest,
        coordinates: COORDINATES,
        runs: &runs,
    };
    let ranges: Vec<_> = rows
        .iter()
        .map(|(row, attrs)| Row {
            attributes_compatible: row.attributes_compatible && attrs.compatible(),
            ..*row
        })
        .collect();
    let outcomes = plan(Some(&document), &ranges);
    let mut apply: Vec<_> = rows
        .iter()
        .zip(&outcomes)
        .filter_map(|(row, outcome)| {
            matches!(outcome, Outcome::New | Outcome::FillUnmarked).then_some(row)
        })
        .collect();
    if apply.is_empty() {
        return (None, outcomes);
    }
    apply.sort_unstable_by_key(|(row, _)| row.from);
    let mut output = String::with_capacity(html.len());
    let (mut pos, mut copied) = (0, 0);
    for (row, attrs) in apply {
        while pos < letters.len() && letters[pos].legacy.start < row.from as usize {
            pos += 1;
        }
        let start = pos;
        while pos < letters.len() && letters[pos].legacy.start < row.to as usize {
            pos += 1;
        }
        let tag = attrs.start_tag();
        // 生バイトが途切れたら間に元タグかコメントがある。その外へ印を持ち出さない。
        for run in letters[start..pos].chunk_by(|a, b| a.bytes.end == b.bytes.start) {
            if run[0].region != Region::Free {
                continue;
            }
            let bytes = run[0].bytes.start..run[run.len() - 1].bytes.end;
            output.push_str(&html[copied..bytes.start]);
            output.push_str(&tag);
            output.push_str(&html[bytes.clone()]);
            output.push_str("</span>");
            copied = bytes.end;
        }
    }
    output.push_str(&html[copied..]);
    (Some(output), outcomes)
}

#[cfg(test)]
mod tests;
