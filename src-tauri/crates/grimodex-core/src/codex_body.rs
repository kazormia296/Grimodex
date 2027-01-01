//! MCP の Markdown に手を入れていないブロックは、保存済みの節を一度だけ使う。
use crate::pm_markdown::prosemirror_to_markdown;
use crate::pm_text::walk_pm_text_len;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::ops::Range;

pub struct BodyEdit {
    pub doc: Value,
    pub new_text: Vec<Range<i64>>,
    pub old_unmarked: Vec<Range<i64>>,
}

/// 本文の行と同じく、区切りを含めず text を UTF-16 の位置順にたどる。
pub fn visit_authorship(node: &Value, pos: &mut i64, visit: &mut impl FnMut(Range<i64>, &Value)) {
    if node["type"] == "text" {
        let start = *pos;
        *pos += walk_pm_text_len(node);
        if start < *pos {
            let attrs = node["marks"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|mark| mark["type"] == "authorship")
                .map_or(&Value::Null, |mark| &mark["attrs"]);
            visit(start..*pos, attrs);
        }
    } else {
        for child in node["content"].as_array().into_iter().flatten() {
            visit_authorship(child, pos, visit);
        }
    }
}

// 段落内の LF / CRLF、字下げ、全角空白だけの行はそのまま残す。
fn paragraphs(md: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut start = 0;
    let mut end = 0;
    for line in md.split_inclusive('\n').chain([""]) {
        if line.trim().is_empty() && !line.contains('\u{3000}') {
            if start < end {
                let text = md[start..end].trim_end_matches(['\r', '\n']);
                ranges.push(start..start + text.len());
            }
            start = end + line.len();
        }
        end += line.len();
    }
    ranges
}

fn paragraph(text: &str) -> Value {
    json!({"type":"paragraph", "content":[{"type":"text", "text":text}]})
}

/// 制御文字を除いた Markdown を、作成時と再送の照合に使う従来の文書にする。
pub fn plain_doc(md: &str) -> Value {
    let blocks: Vec<_> = paragraphs(md)
        .into_iter()
        .map(|r| paragraph(&md[r]))
        .collect();
    json!({"type":"doc", "content":blocks})
}

struct Block<'a> {
    index: usize,
    text: &'a str,
    priority: u8,
    // コードや連続した hardBreak の空行で、元の一節が複数の入力段落にまたがることがある。
    width: usize,
}

fn text<'a>(md: &'a str, parts: &[Range<usize>]) -> &'a str {
    &md[parts[0].start..parts[parts.len() - 1].end]
}

const LCS_LIMIT: usize = 4_000_000;

fn lcs(old: &[Block<'_>], md: &str, new: &[Range<usize>], used: &mut [Option<usize>]) {
    // 両側で一度しか出ない一段落の節だけ先に確定する。
    let mut counts = HashMap::new();
    for key in old
        .iter()
        .map(|b| b.text)
        .chain(new.iter().map(|r| &md[r.clone()]))
    {
        *counts.entry(key).or_insert(0usize) += 1;
    }
    let unique = |b: &Block<'_>, r: &Range<usize>| {
        b.width == 1 && b.text == &md[r.clone()] && counts[b.text] == 2
    };
    let mut start = 0;
    let (mut n, mut m) = (old.len(), new.len());
    while start < n.min(m) && unique(&old[start], &new[start]) {
        used[start] = Some(start);
        start += 1;
    }
    while start < n.min(m) && unique(&old[n - 1], &new[m - 1]) {
        n -= 1;
        m -= 1;
        used[n] = Some(m);
    }
    if start == n.min(m) {
        return;
    }

    // 各位置からの最長一致数。積の上限から min(n, m) <= 2000 なので u16 で足りる。
    let stride = m - start + 1;
    let at = |i: usize, j: usize| (i - start) * stride + j - start;
    let matches =
        |b: &Block<'_>, j: usize| j + b.width <= m && text(md, &new[j..j + b.width]) == b.text;
    let mut lengths = vec![0u16; (n - start + 1) * stride];
    for i in (start..n).rev() {
        for j in (start..m).rev() {
            let mut best = lengths[at(i + 1, j)].max(lengths[at(i, j + 1)]);
            if matches(&old[i], j) {
                best = best.max(1 + lengths[at(i + 1, j + old[i].width)]);
            }
            lengths[at(i, j)] = best;
        }
    }

    let (mut i, mut j) = (start, start);
    while i < n && j < m && lengths[at(i, j)] > 0 {
        // 新側の先頭から、後続を含む最長一致数を保てる候補だけを比べる。
        let best = lengths[at(i, j)];
        let mut chosen: Option<usize> = None;
        for k in i..n {
            if lengths[at(k, j)] < best {
                break;
            }
            if matches(&old[k], j)
                && 1 + lengths[at(k + 1, j + old[k].width)] == best
                && chosen
                    .is_none_or(|p| old[k].text == old[p].text && old[k].priority > old[p].priority)
            {
                chosen = Some(k);
            }
        }
        if let Some(k) = chosen {
            used[k] = Some(j);
            i = k + 1;
            j += old[k].width;
        } else {
            j += 1;
        }
    }
}

enum Part<'a> {
    Reuse(usize),
    New(&'a str),
}

fn match_blocks<'a>(old: &[Block<'_>], md: &'a str) -> Vec<Part<'a>> {
    let original = paragraphs(md);
    let normalized = md.replace("\r\n", "\n");
    let new = paragraphs(&normalized);
    let mut used = vec![None; old.len()];
    let align = old.len().saturating_mul(new.len()) <= LCS_LIMIT;
    if align {
        lcs(old, &normalized, &new, &mut used);
    }
    let mut remaining = HashMap::<_, VecDeque<_>>::new();
    let mut widths = BTreeSet::new();
    let mut anchors = Vec::new();
    for (block, position) in old.iter().zip(used) {
        if let Some(position) = position {
            anchors.push((position, Some(block)));
        } else if align || block.width == 1 {
            // 上限を超えたら、幅の組合せも探索せず入力の一段落ずつで照合する。
            widths.insert(block.width);
            remaining.entry(block.text).or_default().push_back(block);
        }
    }
    if align {
        for queue in remaining.values_mut().filter(|q| q.len() > 1) {
            queue
                .make_contiguous()
                .sort_by_key(|b| std::cmp::Reverse(b.priority));
        }
    }

    // LCS の隙間だけで、残った同じ文字列を一対一で使う。
    let mut result = Vec::new();
    let mut at = 0;
    anchors.push((new.len(), None));
    for (end, anchor) in anchors {
        while at < end {
            let found = widths
                .range(..=end - at)
                .filter_map(|&width| {
                    let key = text(&normalized, &new[at..at + width]);
                    Some((remaining.get(key)?.front()?.index, width, key))
                })
                .min_by_key(|&(i, _, _)| i);
            if let Some((index, width, key)) = found {
                remaining.get_mut(key).and_then(VecDeque::pop_front);
                result.push(Part::Reuse(index));
                at += width;
            } else {
                result.push(Part::New(&md[original[at].clone()]));
                at += 1;
            }
        }
        if let Some(block) = anchor {
            result.push(Part::Reuse(block.index));
            at += block.width;
        }
    }
    result
}

/// 比較には読み取りと同じ変換を使い、印の位置だけは保存後の text の UTF-16 座標で返す。
pub fn edit_body(mut doc: Value, md: &str) -> BodyEdit {
    let mut blocks = doc["content"]
        .as_array_mut()
        .map(std::mem::take)
        .unwrap_or_default();
    let rendered: Vec<_> = blocks
        .iter()
        .map(|b| prosemirror_to_markdown(b).replace("\r\n", "\n"))
        .collect();
    let mut old = Vec::new();
    let mut old_unmarked = Vec::new();
    let mut pos = 0;
    for (index, raw) in rendered.iter().enumerate() {
        let mut priority = 0;
        visit_authorship(
            &blocks[index],
            &mut pos,
            &mut |range, attrs| match attrs["source"].as_str() {
                Some("ai") => priority = 2,
                Some("unknown") => priority = priority.max(1),
                Some("human") => {}
                _ => old_unmarked.push(range),
            },
        );
        let parts = paragraphs(raw);
        if !parts.is_empty() {
            old.push(Block {
                index,
                priority,
                text: text(raw, &parts),
                width: parts.len(),
            });
        }
    }
    let matched = match_blocks(&old, md);
    let mut positions = vec![None; blocks.len()];
    for (j, part) in matched.iter().enumerate() {
        if let Part::Reuse(i) = part {
            positions[*i] = Some(j);
        }
    }

    // 不可視の連続部分は直前の元節に付ける。それが消えた時だけ次の生存節か末尾へ。
    let mut gaps = vec![Vec::new(); matched.len() + 1];
    let mut next = matched.len();
    let mut end = blocks.len();
    for block in old.iter().rev() {
        let i = block.index;
        let gap = positions[i].map_or(next, |j| j + 1);
        gaps[gap].extend((i + 1..end).rev());
        next = positions[i].unwrap_or(next);
        end = i;
    }
    gaps[next].extend((0..end).rev());

    let mut result = Vec::new();
    let mut new_text: Vec<Range<i64>> = Vec::new();
    let mut pos = 0;
    for (j, gap) in gaps.into_iter().enumerate() {
        for i in gap.into_iter().rev() {
            pos += walk_pm_text_len(&blocks[i]);
            result.push(blocks[i].take());
        }
        match matched.get(j) {
            None => break,
            Some(Part::Reuse(i)) => {
                pos += walk_pm_text_len(&blocks[*i]);
                result.push(blocks[*i].take());
            }
            Some(Part::New(value)) => {
                let start = pos;
                pos += crate::pm_text::utf16_text_len(value);
                result.push(paragraph(value));
                if let Some(last) = new_text.last_mut().filter(|last| last.end == start) {
                    last.end = pos;
                } else {
                    new_text.push(start..pos);
                }
            }
        }
    }
    doc["content"] = Value::Array(result);
    BodyEdit {
        doc,
        new_text,
        old_unmarked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(source: &str) -> Value {
        json!({"type":"paragraph","content":[{"type":"text","text":"はい。","marks":[
            {"type":"authorship","attrs":{"source":source}}
        ]}]})
    }

    #[test]
    fn only_tied_replies_prefer_ai_then_unknown_then_the_first() {
        for (sources, expected) in [
            (["human", "ai", "unknown"], 1),
            (["human", "unknown", "human"], 1),
            (["human", "human", "human"], 0),
        ] {
            let mut blocks = sources.map(reply);
            blocks[0]["attrs"] = json!({"id":"first"});
            let edit = edit_body(json!({"type":"doc","content":blocks}), "はい。");
            assert_eq!(edit.doc["content"][0], blocks[expected]);
            let edit = edit_body(json!({"type":"doc","content":blocks}), "追加\n\nはい。");
            assert_eq!(edit.doc["content"][1], blocks[expected]);
        }
        let blocks = [
            reply("ai"),
            paragraph("前"),
            reply("human"),
            paragraph("後"),
        ];
        let edit = edit_body(json!({"type":"doc","content":blocks}), "前\n\nはい。\n\n後");
        assert_eq!(edit.doc["content"][1], blocks[2]);
    }

    #[test]
    fn first_duplicate_is_used_only_when_the_following_matches_allow_it() {
        let blocks = [paragraph("前"), reply("human")];
        let doc = json!({"type":"doc","content":blocks});
        let tied = edit_body(doc.clone(), "はい。\n\nはい。");
        assert_eq!(tied.doc["content"][0], blocks[1]);
        let ordered = edit_body(doc, "はい。\n\n前\n\nはい。");
        assert_eq!(ordered.doc["content"][2], blocks[1]);
    }

    #[test]
    fn over_the_limit_reuses_duplicates_in_input_order() {
        let mut blocks = vec![reply("human"), reply("ai")];
        blocks.resize(2000, paragraph("旧"));
        let edit = edit_body(
            json!({"type":"doc","content":blocks}),
            &format!("はい。{}", "\n\n新".repeat(2000)),
        );
        assert_eq!(edit.doc["content"][0], blocks[0]);
    }

    #[test]
    fn crlf_is_normalized_only_for_matching() {
        let old = paragraph("甲\r\n乙");
        let doc = json!({"type":"doc","content":[old,paragraph("丙\n丁")]});
        let edit = edit_body(doc, "甲\n乙\r\n\r\n丙\r\n丁\r\n\r\n新\r\n文");
        assert_eq!(edit.doc["content"][0], old);
        assert_eq!(edit.doc["content"][1], paragraph("丙\n丁"));
        assert_eq!(edit.doc["content"][2], paragraph("新\r\n文"));
        assert_eq!(edit.new_text.len(), 1);
        assert_eq!(edit.new_text[0], 7..11);
    }
}
