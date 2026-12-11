//! 一つの保存値に対する旧範囲の診断。欄の探索や本文の生成は行わない。

use std::collections::BTreeMap;

/// ID の名前空間、または内容 digest の方式・対象・表記が対象文書と比較可能な根拠だけを渡す。
#[derive(Clone, Copy)]
pub(crate) enum Version<'a> {
    Id(&'a str),
    Digest(&'a str),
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
    /// 作品・所有者・Phase 等を含む実際の格納先と、旧 writer の座標方式。
    pub(crate) field: &'a str,
    pub(crate) coordinates: &'a str,
    /// この保存値について確認できたものだけを渡す。両方あれば同じ版の根拠。
    pub(crate) version_id: Option<&'a str>,
    pub(crate) content_digest: Option<&'a str>,
    pub(crate) runs: &'a [(&'a str, Coverage)],
}

#[derive(Clone, Copy)]
pub(crate) struct Row<'a> {
    /// 確認できた根拠を個別に渡す。不明な項目だけが None。範囲や本文長から補わない。
    pub(crate) field: Option<&'a str>,
    pub(crate) version: Option<Version<'a>>,
    pub(crate) coordinates: Option<&'a str>,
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Binding {
    Target,
    OtherValue,
    UnknownField,
    Unmapped,
}

fn compare(left: Option<&str>, right: Option<&str>) -> Option<bool> {
    let (left, right) = (left?, right?);
    (!left.trim().is_empty() && !right.trim().is_empty()).then_some(left == right)
}

impl Row<'_> {
    fn binding(&self, doc: &Document<'_>) -> Binding {
        let field = compare(self.field, Some(doc.field));
        let version = match self.version {
            Some(Version::Id(id)) => compare(Some(id), doc.version_id),
            Some(Version::Digest(digest)) => compare(Some(digest), doc.content_digest),
            None => None,
        };
        let coordinates = compare(self.coordinates, Some(doc.coordinates));
        match (field, version, coordinates) {
            (Some(false), _, _) | (_, Some(false), _) => Binding::OtherValue,
            (Some(true), Some(true), Some(true)) => Binding::Target,
            (None, Some(true), Some(true)) => Binding::UnknownField,
            _ => Binding::Unmapped,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Prefix {
    marked: i64,
    excluded: i64,
}

// 要求された端点にだけ累計を残す。文書の長さや text の分割数に比例する表は作らない。
fn boundaries(doc: &Document<'_>, rows: &[(&Row<'_>, Binding)]) -> BTreeMap<i64, Option<Prefix>> {
    let mut points: BTreeMap<_, _> = rows
        .iter()
        .filter(|(_, binding)| *binding == Binding::Target)
        .flat_map(|(r, _)| [(r.from, None), (r.to, None)])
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

fn conflicts(rows: &[(&Row<'_>, Binding)]) -> Vec<Option<Outcome>> {
    let mut ranges = Vec::new();
    let mut unknown_fields = Vec::new();
    let mut unmapped = false;
    for (i, (r, binding)) in rows.iter().enumerate() {
        if r.from == r.to {
            continue;
        }
        // 逆順でも競合検出だけには両端の間を使う。
        let (start, end) = (r.from.min(r.to), r.from.max(r.to));
        match binding {
            Binding::Target => ranges.push((start, end, i)),
            Binding::OtherValue => (),
            Binding::UnknownField => unknown_fields.push((start, end)),
            Binding::Unmapped => unmapped = true,
        }
    }
    ranges.sort_unstable();
    unknown_fields.sort_unstable();
    let mut unknown_fields = unknown_fields.into_iter().peekable();
    let mut conflicts = vec![None; rows.len()];
    let mut furthest = i64::MIN;
    for (n, &(start, end, i)) in ranges.iter().enumerate() {
        // 両列とも開始順。対象の開始以前に終わった不明欄は以後も交差しない。
        while unknown_fields.next_if(|&(_, to)| to <= start).is_some() {}
        if start < furthest || ranges.get(n + 1).is_some_and(|next| next.0 < end) {
            conflicts[i] = Some(Outcome::Overlap);
        } else if unmapped || unknown_fields.peek().is_some_and(|&(from, _)| from < end) {
            conflicts[i] = Some(Outcome::UnconfirmedBasis);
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
    let bound: Vec<_> = rows.iter().map(|r| (r, r.binding(doc))).collect();
    let points = boundaries(doc, &bound);
    let conflicts = conflicts(&bound);
    bound
        .into_iter()
        .zip(conflicts)
        .map(|((row, binding), conflict)| {
            if binding == Binding::OtherValue {
                return Outcome::UnconfirmedBasis;
            }
            // 逆順・負値は、どの文書の範囲か分からなくても不正と確定する。
            if row.from > row.to || row.from < 0 {
                return Outcome::InvalidRange;
            }
            if binding != Binding::Target {
                return Outcome::UnconfirmedBasis;
            }
            let (Some(start), Some(end)) = (points[&row.from], points[&row.to]) else {
                return Outcome::InvalidRange;
            };
            if let Some(reason) = conflict {
                reason
            } else if !row.attributes_compatible {
                Outcome::IncompatibleAttributes
            } else if row.from == row.to {
                Outcome::Empty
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
