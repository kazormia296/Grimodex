//! MCP の Markdown に手を入れていないブロックは、保存済みの節を一度だけ使う。
use crate::pm_markdown::prosemirror_to_markdown;
use crate::pm_text::walk_pm_text_len;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::ops::Range;

pub struct BodyEdit {
    pub doc: Value,
    pub new_text: Vec<Range<i64>>,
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
    // コードや連続した hardBreak の空行で、元の一節が複数の入力段落にまたがることがある。
    width: usize,
}

fn text<'a>(md: &'a str, parts: &[Range<usize>]) -> &'a str {
    &md[parts[0].start..parts[parts.len() - 1].end]
}

// Hirschberg 法。段落数の積に比例する表を確保せず、前後から分割位置を求める。
fn lengths(old: &[Block<'_>], md: &str, new: &[Range<usize>], reverse: bool) -> Vec<usize> {
    let mut prev = vec![0; new.len() + 1];
    let mut row = prev.clone();
    for i in 0..old.len() {
        let block = &old[if reverse { old.len() - i - 1 } else { i }];
        for j in 1..=new.len() {
            row[j] = prev[j].max(row[j - 1]);
            if j >= block.width {
                let start = if reverse {
                    new.len() - j
                } else {
                    j - block.width
                };
                if text(md, &new[start..start + block.width]) == block.text {
                    row[j] = row[j].max(prev[j - block.width] + 1);
                }
            }
        }
        std::mem::swap(&mut row, &mut prev);
    }
    prev
}

fn lcs(mut old: &[Block<'_>], md: &str, mut new: &[Range<usize>], mut used: &mut [bool]) {
    // 一対一の先頭・末尾だけは先に確定できる。空行を含む節は複数の段落とも競合する。
    while let (Some(first), Some(part)) = (old.first(), new.first()) {
        if first.width != 1 || &md[part.clone()] != first.text {
            break;
        }
        used[0] = true;
        used = &mut used[1..];
        old = &old[1..];
        new = &new[1..];
    }
    while let (Some(last), Some(part)) = (old.last(), new.last()) {
        if last.width != 1 || &md[part.clone()] != last.text {
            break;
        }
        used[old.len() - 1] = true;
        old = &old[..old.len() - 1];
        used = &mut used[..old.len()];
        new = &new[..new.len() - 1];
    }
    if old.is_empty() || new.is_empty() {
        return;
    }
    if old.len() == 1 {
        used[0] = new
            .windows(old[0].width)
            .any(|p| text(md, p) == old[0].text);
        return;
    }
    let mid = old.len() / 2;
    let split = {
        let left = lengths(&old[..mid], md, new, false);
        let right = lengths(&old[mid..], md, new, true);
        (0..=new.len())
            .max_by_key(|&i| left[i] + right[new.len() - i])
            .unwrap_or(0)
    };
    lcs(&old[..mid], md, &new[..split], &mut used[..mid]);
    lcs(&old[mid..], md, &new[split..], &mut used[mid..]);
}

enum Part<'a> {
    Reuse(usize),
    New(&'a str),
}

fn match_blocks<'a>(old: &[Block<'_>], md: &'a str) -> Vec<Part<'a>> {
    let new = paragraphs(md);
    let mut used = vec![false; old.len()];
    lcs(old, md, &new, &mut used);
    let mut remaining = HashMap::<_, VecDeque<_>>::new();
    let mut widths = BTreeSet::new();
    let mut anchors = Vec::new();
    let mut next = 0;
    for (block, used) in old.iter().zip(used) {
        if used {
            // 末尾一致で複製の後ろ側を拾った場合も、同じ LCS の最初の出現を優先する。
            while text(md, &new[next..next + block.width]) != block.text {
                next += 1;
            }
            anchors.push((next, Some(block)));
            next += block.width;
        } else {
            widths.insert(block.width);
            remaining
                .entry(block.text)
                .or_default()
                .push_back(block.index);
        }
    }

    // LCS の隙間だけで、残った同じ文字列を元の順に一対一で使う。
    let mut result = Vec::new();
    let mut at = 0;
    anchors.push((new.len(), None));
    for (end, anchor) in anchors {
        while at < end {
            let found = widths
                .range(..=end - at)
                .filter_map(|&width| {
                    let key = text(md, &new[at..at + width]);
                    Some((*remaining.get(key)?.front()?, width, key))
                })
                .min_by_key(|&(i, _, _)| i);
            if let Some((index, width, key)) = found {
                remaining.get_mut(key).and_then(VecDeque::pop_front);
                result.push(Part::Reuse(index));
                at += width;
            } else {
                result.push(Part::New(&md[new[at].clone()]));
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
    let rendered: Vec<_> = blocks.iter().map(prosemirror_to_markdown).collect();
    let mut old = Vec::new();
    for (index, raw) in rendered.iter().enumerate() {
        let parts = paragraphs(raw);
        if !parts.is_empty() {
            old.push(Block {
                index,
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
    BodyEdit { doc, new_text }
}
