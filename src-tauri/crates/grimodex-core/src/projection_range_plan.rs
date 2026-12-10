//! 一つの保存値に対する旧範囲の診断。欄の探索や本文の生成は行わない。

use std::collections::BTreeMap;

/// 呼び手が確認した識別子。欄は作品・所有者・Phase 等を含む実際の格納先、
/// 版は版 ID または検証済みの内容 digest（本文そのものではない）、座標は旧 writer の方式。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Basis<'a> {
    pub(crate) field: &'a str,
    pub(crate) version: &'a str,
    pub(crate) coordinates: &'a str,
}

impl Basis<'_> {
    fn is_other_stored_value(self, target: Self) -> bool {
        (!self.field.trim().is_empty() && self.field != target.field)
            || (!self.version.trim().is_empty() && self.version != target.version)
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Coverage {
    Writable,
    Marked,
    Excluded,
}

/// 欄の読み手で検証済みの、旧座標を進める text だけを文書順に渡す。
/// Marked は既存の出典、Excluded は出典がなく新しい印を置けない text。
pub(crate) struct Document<'a> {
    pub(crate) basis: Basis<'a>,
    pub(crate) runs: &'a [(&'a str, Coverage)],
}

#[derive(Clone, Copy)]
pub(crate) struct Row<'a> {
    /// 根拠が一つでも欠けたときは None。範囲が収まることは根拠にならない。
    pub(crate) basis: Option<Basis<'a>>,
    pub(crate) from: i64,
    pub(crate) to: i64,
    pub(crate) attributes_compatible: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    New,
    FillUnmarked,
    FullyCovered,
    Empty,
    InvalidRange,
    Overlap,
    Excluded,
    IncompatibleAttributes,
    UnconfirmedBasis,
    DocumentHeld,
}

#[derive(Clone, Copy, Default)]
struct Prefix {
    marked: i64,
    excluded: i64,
}

// 要求された端点にだけ累計を残す。文書の長さや text の分割数に比例する表は作らない。
fn boundaries(doc: &Document<'_>, rows: &[Row<'_>]) -> BTreeMap<i64, Option<Prefix>> {
    let mut points: BTreeMap<_, _> = rows
        .iter()
        .filter(|r| r.basis == Some(doc.basis))
        .flat_map(|r| [(r.from, None), (r.to, None)])
        .collect();
    let mut chars = doc
        .runs
        .iter()
        .flat_map(|&(text, coverage)| text.chars().map(move |c| (c, coverage)));
    let mut pos = 0;
    let mut prefix = Prefix::default();
    for (&offset, point) in &mut points {
        while pos < offset {
            let Some((c, coverage)) = chars.next() else {
                break;
            };
            let len = c.len_utf16() as i64;
            pos += len;
            match coverage {
                Coverage::Writable => (),
                Coverage::Marked => prefix.marked += len,
                Coverage::Excluded => prefix.excluded += len,
            }
        }
        *point = (pos == offset).then_some(prefix);
    }
    points
}

fn conflicts(target: Basis<'_>, rows: &[Row<'_>]) -> Vec<Option<Outcome>> {
    let mut ranges = Vec::new();
    let mut unmapped = false;
    for (i, r) in rows.iter().enumerate().filter(|(_, r)| r.from != r.to) {
        match r.basis {
            // 不正行も同じ座標なら競合し得る。逆順は競合検出だけに両端の間を使う。
            Some(b) if b == target => ranges.push((r.from.min(r.to), r.from.max(r.to), i)),
            Some(b) if b.is_other_stored_value(target) => (),
            // 座標間の対応表はない。対象値の行かもしれなければ、端点で競合を否定しない。
            _ => unmapped = true,
        }
    }
    ranges.sort_unstable();
    let mut conflicts = vec![unmapped.then_some(Outcome::UnconfirmedBasis); rows.len()];
    let mut furthest = i64::MIN;
    for (n, &(start, end, i)) in ranges.iter().enumerate() {
        if start < furthest || ranges.get(n + 1).is_some_and(|next| next.0 < end) {
            conflicts[i] = Some(Outcome::Overlap);
        }
        furthest = furthest.max(end);
    }
    conflicts
}

/// 文書全体の対応が未確定なら None。行を消費せず、元の添字ごとに一つの主結果を返す。
pub(crate) fn plan(document: Option<&Document<'_>>, rows: &[Row<'_>]) -> Vec<Outcome> {
    let Some(doc) = document else {
        return vec![Outcome::DocumentHeld; rows.len()];
    };
    if [doc.basis.field, doc.basis.version, doc.basis.coordinates]
        .iter()
        .any(|id| id.trim().is_empty())
    {
        return vec![Outcome::UnconfirmedBasis; rows.len()];
    }
    let points = boundaries(doc, rows);
    rows.iter()
        .zip(conflicts(doc.basis, rows))
        .map(|(row, conflict)| {
            if row.basis != Some(doc.basis) {
                return Outcome::UnconfirmedBasis;
            }
            let (Some(start), Some(end)) = (points[&row.from], points[&row.to]) else {
                return Outcome::InvalidRange;
            };
            if row.from > row.to {
                Outcome::InvalidRange
            } else if row.from == row.to {
                Outcome::Empty
            } else if !row.attributes_compatible {
                Outcome::IncompatibleAttributes
            } else if let Some(reason) = conflict {
                reason
            } else if end.excluded != start.excluded {
                Outcome::Excluded
            } else if end.marked == start.marked {
                Outcome::New
            } else if end.marked - start.marked == row.to - row.from {
                Outcome::FullyCovered
            } else {
                Outcome::FillUnmarked
            }
        })
        .collect()
}

#[cfg(test)]
mod tests;
