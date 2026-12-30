//! `codex_state_changes` v56 の行変換、呼び手の取引内での同一性の照合、項目内の履歴の読取り（未接続）。

use crate::chronicle_read::map_live_scenes;
use grimodex_core::state_change::{
    valid_state_id, InvalidStateChange, Occurrence, StateChange, StateValue,
};
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const MAX_STATE_JSON_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct StateHistoryEntry {
    change_id: String,
    entry_id: String,
    version: i64,
    state: StateChange,
}

#[derive(Clone)]
struct StateChangeRow {
    change_id: String,
    entry_id: String,
    occurrence_key: String,
    version: i64,
    state_json: String,
}

impl StateHistoryEntry {
    fn validated_key(&self) -> Result<String, InvalidStateChange> {
        if !valid_state_id(&self.change_id) || !valid_state_id(&self.entry_id) || self.version < 1 {
            return Err(InvalidStateChange);
        }
        self.state.validate()?;
        self.state.first.key()
    }
}

impl TryFrom<StateHistoryEntry> for StateChangeRow {
    type Error = InvalidStateChange;

    fn try_from(entry: StateHistoryEntry) -> Result<Self, Self::Error> {
        let occurrence_key = entry.validated_key()?;
        let state_json = serde_json::to_string(&entry.state).map_err(|_| InvalidStateChange)?;
        if state_json.len() > MAX_STATE_JSON_BYTES {
            return Err(InvalidStateChange);
        }
        Ok(Self {
            change_id: entry.change_id,
            entry_id: entry.entry_id,
            occurrence_key,
            version: entry.version,
            state_json,
        })
    }
}

impl TryFrom<StateChangeRow> for StateHistoryEntry {
    type Error = InvalidStateChange;

    fn try_from(row: StateChangeRow) -> Result<Self, Self::Error> {
        if row.state_json.len() > MAX_STATE_JSON_BYTES {
            return Err(InvalidStateChange);
        }
        // 直接デコードして重複欄を拒む。serde が構造体として受け付ける位置配列も除外する。
        let state = serde_json::from_str(&row.state_json).map_err(|_| InvalidStateChange)?;
        let shape: serde_json::Value =
            serde_json::from_str(&row.state_json).map_err(|_| InvalidStateChange)?;
        if !shape.is_object()
            || !shape["first"].is_object()
            || !shape["before"].is_object()
            || !shape["after"].is_object()
            || !shape["aliases"]
                .as_array()
                .is_some_and(|aliases| aliases.iter().all(|a| a.is_object()))
        {
            return Err(InvalidStateChange);
        }
        let entry = Self {
            change_id: row.change_id,
            entry_id: row.entry_id,
            version: row.version,
            state,
        };
        if entry.validated_key()? != row.occurrence_key {
            return Err(InvalidStateChange);
        }
        Ok(entry)
    }
}

/// Digest only a state value using the Change Feed's existing canonicalization.
/// `None` is represented as JSON null, distinct from every concrete value.
#[allow(dead_code)] // D3-H5 is not issued yet.
fn state_value_digest(value: Option<&StateValue>) -> anyhow::Result<String> {
    crate::narrative_extraction::change_feed::narrative_snapshot_digest(
        &serde_json::to_value(value).map_err(anyhow::Error::from)?,
    )
}

/// Canonical digests for the value-bearing fields only; metadata is deliberately excluded.
#[allow(dead_code)] // D3-H5 is not issued yet.
fn state_change_value_digests(
    change: &StateChange,
) -> anyhow::Result<(String, String)> {
    Ok((
        state_value_digest(Some(&change.before))?,
        state_value_digest(Some(&change.after))?,
    ))
}

#[derive(Debug, PartialEq, Eq)]
#[allow(dead_code)] // D3-H5 is not issued yet.
enum StateValueDigestContinuity {
    Match,
    Mismatch,
    Missing,
}

#[allow(dead_code)] // D3-H5 is not issued yet.
fn check_state_value_digest_continuity(
    previous_after: Option<&str>,
    next_before: Option<&str>,
) -> StateValueDigestContinuity {
    match (previous_after, next_before) {
        (Some(previous), Some(next)) if previous == next => StateValueDigestContinuity::Match,
        (Some(_), Some(_)) => StateValueDigestContinuity::Mismatch,
        _ => StateValueDigestContinuity::Missing,
    }
}

const PAGE_SIZE: i64 = 64;

#[derive(Debug, PartialEq, Eq)]
struct ChangeRef {
    change_id: String,
    version: i64,
    deleted: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Identity {
    Same {
        change: ChangeRef,
        same_values: bool,
    },
    Deleted(ChangeRef),
    Choice(Vec<ChangeRef>),
    New,
}

#[derive(Debug, PartialEq, Eq)]
enum IdentityError {
    MissingEntry,
    WrongProject,
    Unknown,
}

impl From<rusqlite::Error> for IdentityError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Unknown
    }
}

/// 照合の前に観測を検査する。H6 の呼び手は、照合の前に必ずこれを通す。
/// 鍵が作れない観測と、前後の値が同じ変化は照合しない。
#[allow(dead_code)] // D3-06（H6）で呼ぶ。この単位では試験だけが呼ぶ。
fn validate_observation(
    observed: &Occurrence,
    before: &StateValue,
    after: &StateValue,
) -> Result<(), InvalidStateChange> {
    observed.key()?;
    if before == after {
        return Err(InvalidStateChange);
    }
    Ok(())
}

/// 検証済みの観測を取込済みの履歴と照合する。途中の一致だけでは確定しない。
/// 一意な完全一致でも、その変化のどの出現（初出・別名）も属性・場面・引用の 3 つがそろって一致する
/// 出現を区別札の違う別の変化と持つなら、候補をすべて返して選択を求める。
fn identify_change(
    tx: &Transaction<'_>,
    project_id: &str,
    entry_id: &str,
    observed: &Occurrence,
    before: &StateValue,
    after: &StateValue,
) -> Result<Identity, IdentityError> {
    entry_in_project(tx, project_id, entry_id)?;
    let mut candidates = Vec::new();
    let mut exact: Option<Exact> = None;
    let mut ambiguous = false;
    scan_entry_rows::<IdentityError, _>(tx, entry_id, |raw| {
        let entry = raw
            .into_entry(entry_id)
            .map_err(|_| IdentityError::Unknown)?;
        let state = entry.state;
        if state.first.facet_key != observed.facet_key {
            return Ok(());
        }
        let same_values = state.before == *before && state.after == *after;
        let mut related = same_values;
        for known in std::iter::once(&state.first).chain(&state.aliases) {
            let scene = known.scene_id == observed.scene_id;
            let quote = known.quote_digest == observed.quote_digest;
            related |= scene || quote;
            if known == observed {
                ambiguous |= exact.is_some();
                exact = Some(Exact {
                    index: candidates.len(),
                    same_values,
                    occurrences: occurrences_of(&state),
                });
            } else if scene && quote {
                // 同所の別件は、他に完全一致があっても選択を要する。
                ambiguous = true;
            }
        }
        if related {
            candidates.push(ChangeRef {
                change_id: entry.change_id,
                version: entry.version,
                deleted: state.deleted,
            });
        }
        Ok(())
    })?;
    if let Some(found) = exact.filter(|_| !ambiguous) {
        // 組の別件がいれば、初出か別名かにかかわらず、削除の扱いより先に選択を求める。
        let partners = partners_of(tx, entry_id, &found.occurrences)?;
        if !partners.is_empty() {
            for partner in partners {
                if !candidates.iter().any(|c| c.change_id == partner.change_id) {
                    candidates.push(partner);
                }
            }
            return Ok(Identity::Choice(candidates));
        }
        let change = candidates.swap_remove(found.index);
        return Ok(if change.deleted {
            Identity::Deleted(change)
        } else {
            Identity::Same {
                change,
                same_values: found.same_values,
            }
        });
    }
    Ok(if candidates.is_empty() {
        Identity::New
    } else {
        Identity::Choice(candidates)
    })
}

/// 完全一致した変化。組にいる別件を探すための全出現を持つ。
struct Exact {
    index: usize,
    same_values: bool,
    occurrences: Vec<Occurrence>,
}

fn occurrences_of(state: &StateChange) -> Vec<Occurrence> {
    std::iter::once(&state.first)
        .chain(&state.aliases)
        .cloned()
        .collect()
}

/// 区別札が違い、属性・場面・引用の 3 つがそろって一致する出現を持つ別の変化（組の別件）。
fn partners_of(
    tx: &Transaction<'_>,
    entry_id: &str,
    occurrences: &[Occurrence],
) -> Result<Vec<ChangeRef>, IdentityError> {
    let Some(matched) = occurrences.first() else {
        return Ok(Vec::new());
    };
    let mut partners = Vec::new();
    scan_entry_rows::<IdentityError, _>(tx, entry_id, |raw| {
        let entry = raw
            .into_entry(entry_id)
            .map_err(|_| IdentityError::Unknown)?;
        if entry.state.first.discriminator == matched.discriminator {
            return Ok(());
        }
        let shares_location = std::iter::once(&entry.state.first)
            .chain(&entry.state.aliases)
            .any(|known| {
                occurrences.iter().any(|own| {
                    known.facet_key == own.facet_key
                        && known.scene_id == own.scene_id
                        && known.quote_digest == own.quote_digest
                })
            });
        if shares_location {
            partners.push(ChangeRef {
                change_id: entry.change_id,
                version: entry.version,
                deleted: entry.state.deleted,
            });
        }
        Ok(())
    })?;
    Ok(partners)
}

fn entry_in_project(
    tx: &Transaction<'_>,
    project_id: &str,
    entry_id: &str,
) -> Result<(), IdentityError> {
    let belongs: bool = tx
        .query_row(
            "SELECT project_id = ?2 FROM codex_entries WHERE id = ?1",
            [entry_id, project_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or(IdentityError::MissingEntry)?;
    if belongs {
        Ok(())
    } else {
        Err(IdentityError::WrongProject)
    }
}

/// 項目の 1 行を保存型のまま読んだもの。番号と状態は TEXT のときだけ値を持つ。
/// 鍵は並びの比較に使うので、TEXT でなければ読み取り自体を失敗させる。
struct RawRow {
    change_id: Option<Vec<u8>>,
    occurrence_key: Vec<u8>,
    version: Option<i64>,
    state_json: Option<Vec<u8>>,
}

impl RawRow {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            change_id: text_of(row.get_ref(0)?),
            occurrence_key: occurrence_key_of(row)?,
            version: row.get_ref(2)?.as_i64().ok(),
            state_json: text_of(row.get_ref(3)?),
        })
    }

    /// 番号が UTF-8 の文字列でなければ None（TEXT でない場合も None）。
    fn change_id_text(&self) -> Option<String> {
        String::from_utf8(self.change_id.clone()?).ok()
    }

    fn into_entry(self, entry_id: &str) -> Result<StateHistoryEntry, InvalidStateChange> {
        let row = StateChangeRow {
            change_id: String::from_utf8(self.change_id.ok_or(InvalidStateChange)?)
                .map_err(|_| InvalidStateChange)?,
            entry_id: entry_id.into(),
            occurrence_key: String::from_utf8(self.occurrence_key)
                .map_err(|_| InvalidStateChange)?,
            version: self.version.ok_or(InvalidStateChange)?,
            state_json: String::from_utf8(self.state_json.ok_or(InvalidStateChange)?)
                .map_err(|_| InvalidStateChange)?,
        };
        StateHistoryEntry::try_from(row)
    }
}

/// TEXT の値だけを取る。BLOB・NULL・数値は None（拒むか、読めない行にするかは呼び出し元が決める）。
fn text_of(value: ValueRef<'_>) -> Option<Vec<u8>> {
    match value {
        ValueRef::Text(bytes) => Some(bytes.to_vec()),
        _ => None,
    }
}

/// 並びの鍵は TEXT でなければ読まない。BLOB は TEXT より後ろに並び、頁の境目で行を重ねて拾うため。
fn occurrence_key_of(row: &rusqlite::Row<'_>) -> rusqlite::Result<Vec<u8>> {
    match row.get_ref(1)? {
        ValueRef::Text(bytes) => Ok(bytes.to_vec()),
        other => Err(rusqlite::Error::InvalidColumnType(
            1,
            "occurrence_key".into(),
            other.data_type(),
        )),
    }
}

/// 項目の全行を occurrence_key の順に頁ごとに読み、1 行ずつ `visit` に渡す。
/// 頁の境目では前の頁の末尾の鍵から続けるので、行を取りこぼさず、重複もしない。
fn scan_entry_rows<E, F>(tx: &Transaction<'_>, entry_id: &str, mut visit: F) -> Result<(), E>
where
    E: From<rusqlite::Error>,
    F: FnMut(RawRow) -> Result<(), E>,
{
    // 鍵は文字列の比較で読む。バイト列のままでも、UTF-8 でない鍵の行を飛ばさない。
    let mut query = tx.prepare(
        "SELECT change_id, occurrence_key, version, state_json
         FROM codex_state_changes WHERE entry_id = ?1
            AND occurrence_key >= CAST(?2 AS TEXT)
         ORDER BY occurrence_key LIMIT ?3 OFFSET ?4",
    )?;
    let mut after: Option<Vec<u8>> = None;
    loop {
        // 初回は空の鍵から読む（壊れた空キーも読む）。次からは前頁の末尾の 1 行を飛ばす。
        let mut rows = query.query(params![
            entry_id,
            after.as_deref().unwrap_or_default(),
            PAGE_SIZE,
            after.is_some()
        ])?;
        let mut count = 0;
        let mut last = None;
        while let Some(row) = rows.next()? {
            count += 1;
            let raw = RawRow::read(row)?;
            if count == PAGE_SIZE {
                last = Some(raw.occurrence_key.clone());
            }
            visit(raw)?;
        }
        if count < PAGE_SIZE {
            return Ok(());
        }
        after = last;
    }
}

/// 項目の変化を 1 頁読んだ結果。読み取りだけで、呼び出し元は未接続。
#[derive(Debug, PartialEq, Eq)]
struct HistoryPage {
    items: Vec<HistoryItem>,
    next: Option<HistoryCursor>,
}

#[derive(Debug, PartialEq, Eq)]
enum HistoryItem {
    Change {
        entry: Box<StateHistoryEntry>,
        placement: Placement,
    },
    /// 読めない行。番号だけ返し、値や引用は返さない。
    Unreadable { change_id: String },
}

#[derive(Debug, PartialEq, Eq)]
enum Placement {
    /// 現在の根拠の場面が読む順にあり、その順位（0 始まり）。
    InReadingOrder(usize),
    /// 場面が読む順にない（消えた・しまった）。同じ属性の中で読む順の後ろに置く。
    OutsideReadingOrder,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct HistoryCursor {
    project_id: String,
    entry_id: String,
    position: Position,
    /// 読んだ時の並びの指紋。続きを読む時に今の指紋と比べる。
    fingerprint: String,
}

/// 続きの位置。場面は ID で持ち、順位は呼び出しごとに読む順から引き直す。
#[derive(Clone, Debug, PartialEq, Eq)]
enum Position {
    Placed {
        facet_key: String,
        scene_id: String,
        start_utf16: u32,
        change_id: String,
    },
    Unreadable {
        change_id: String,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum HistoryReadError {
    MissingEntry,
    WrongProject,
    InvalidCursor,
    /// 続きを読む時、読んだ時から並びが変わっている（続きの位置が当てにならない）。
    StaleCursor,
    Unknown,
}

/// 件数の下限と上限。範囲外の指定は両端に丸める。
const MIN_PAGE_LIMIT: usize = 1;
const MAX_PAGE_LIMIT: usize = 100;

/// 生きている場面の読む順（場面 ID → 順位）。
type SceneRanks = HashMap<String, usize>;

impl From<IdentityError> for HistoryReadError {
    fn from(error: IdentityError) -> Self {
        match error {
            IdentityError::MissingEntry => Self::MissingEntry,
            IdentityError::WrongProject => Self::WrongProject,
            IdentityError::Unknown => Self::Unknown,
        }
    }
}

impl From<rusqlite::Error> for HistoryReadError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Unknown
    }
}

/// 並びの鍵の場面の部分。読む順にあれば順位、なければ場面 ID で後ろに並べる。
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Slot {
    InReadingOrder { rank: usize, start_utf16: u32 },
    OutsideReadingOrder { scene_id: String, start_utf16: u32 },
}

/// 並びの鍵。属性 → 場面（読む順）→ 場面内の位置 → 番号。読めない行は全体の最後。
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum SortKey {
    Placed {
        facet_key: String,
        slot: Slot,
        change_id: String,
    },
    Unreadable {
        change_id: String,
    },
}

impl Position {
    /// 鍵は呼び出しごとに読む順から作る。続きの位置も同じ方法で比べる。
    fn sort_key(&self, ranks: &SceneRanks) -> SortKey {
        match self {
            Self::Placed {
                facet_key,
                scene_id,
                start_utf16,
                change_id,
            } => {
                let slot = match ranks.get(scene_id.as_str()) {
                    Some(&rank) => Slot::InReadingOrder {
                        rank,
                        start_utf16: *start_utf16,
                    },
                    None => Slot::OutsideReadingOrder {
                        scene_id: scene_id.clone(),
                        start_utf16: *start_utf16,
                    },
                };
                SortKey::Placed {
                    facet_key: facet_key.clone(),
                    slot,
                    change_id: change_id.clone(),
                }
            }
            Self::Unreadable { change_id } => SortKey::Unreadable {
                change_id: change_id.clone(),
            },
        }
    }
}

impl SortKey {
    /// 指紋に入れる並びの鍵（属性・場面・位置）。読めた行の鍵にだけ使う。
    fn push_order(&self, out: &mut Vec<u8>) {
        if let SortKey::Placed {
            facet_key, slot, ..
        } = self
        {
            push_field(out, facet_key.as_bytes());
            match slot {
                Slot::InReadingOrder { rank, start_utf16 } => {
                    push_field(out, b"r");
                    push_field(out, rank.to_string().as_bytes());
                    push_field(out, start_utf16.to_string().as_bytes());
                }
                Slot::OutsideReadingOrder {
                    scene_id,
                    start_utf16,
                } => {
                    push_field(out, b"s");
                    push_field(out, scene_id.as_bytes());
                    push_field(out, start_utf16.to_string().as_bytes());
                }
            }
        }
    }
}

/// 現在の根拠（current_index が指す初出か別名）。
fn current_evidence(state: &StateChange) -> Result<&Occurrence, InvalidStateChange> {
    match usize::from(state.current_index) {
        0 => Ok(&state.first),
        index => state.aliases.get(index - 1).ok_or(InvalidStateChange),
    }
}

/// 生きている場面の読む順。`map_live_scenes` の順をそのまま使う。
fn scene_ranks(tx: &Transaction<'_>, project_id: &str) -> Result<SceneRanks, HistoryReadError> {
    let order = map_live_scenes(tx, project_id, |row| row.get::<_, String>(0))
        .map_err(|_| HistoryReadError::Unknown)?;
    let mut ranks = HashMap::with_capacity(order.len());
    for (rank, scene_id) in order.into_iter().enumerate() {
        ranks.entry(scene_id).or_insert(rank);
    }
    Ok(ranks)
}

/// 並びの指紋の入力の版。入力の形を変えたら上げる。
const ORDER_FINGERPRINT_VERSION: &str = "state-history-order-v1";

/// 指紋の字を、長さ（8 バイトの big endian）つきで足す。字の境目を曖昧にしない。
fn push_field(out: &mut Vec<u8>, field: &[u8]) {
    out.extend_from_slice(&(field.len() as u64).to_be_bytes());
    out.extend_from_slice(field);
}

/// 並びの指紋。版・削除の表示の切替・生きている場面の読む順（順位の昇順）・項目の全行（番号の昇順）を、
/// 長さつきの正準のバイト列にして SHA-256 の 16 進にする。同じ DB の状態なら同じ値になる。
fn order_fingerprint(
    include_deleted: bool,
    ranks: &SceneRanks,
    mut rows: Vec<(String, Vec<u8>)>,
) -> String {
    let mut scenes: Vec<(usize, &str)> = ranks
        .iter()
        .map(|(scene, &rank)| (rank, scene.as_str()))
        .collect();
    scenes.sort_unstable();
    rows.sort();
    let mut out = Vec::new();
    push_field(&mut out, ORDER_FINGERPRINT_VERSION.as_bytes());
    push_field(&mut out, if include_deleted { b"1" } else { b"0" });
    push_field(&mut out, scenes.len().to_string().as_bytes());
    for (rank, scene) in scenes {
        push_field(&mut out, rank.to_string().as_bytes());
        push_field(&mut out, scene.as_bytes());
    }
    push_field(&mut out, rows.len().to_string().as_bytes());
    for (_, bytes) in rows {
        out.extend_from_slice(&bytes);
    }
    hex::encode(Sha256::digest(out))
}

/// 走査で行ごとに残す鍵だけ。状態の全体は残さず、頁に入る行を後で番号で読み直す。
struct KeyRow {
    key: SortKey,
    change_id: String,
    /// 版。整数でない行（読めない行に限る）は None。
    version: Option<i64>,
    /// 発生の鍵の保存された生のバイト列。指紋にだけ使う。
    occurrence_key: Vec<u8>,
    /// 削除の印。読めない行は属性も印も分からないので None。
    deleted: Option<bool>,
}

impl KeyRow {
    /// 指紋の 1 行。読めた行は版・発生の鍵・削除の印・並びの鍵を入れ、読めない行は番号と「u」だけ。
    fn fingerprint_row(&self) -> (String, Vec<u8>) {
        let mut bytes = Vec::new();
        push_field(&mut bytes, self.change_id.as_bytes());
        match (self.version, self.deleted) {
            (Some(version), Some(deleted)) => {
                push_field(&mut bytes, version.to_string().as_bytes());
                push_field(&mut bytes, &self.occurrence_key);
                push_field(&mut bytes, if deleted { b"1" } else { b"0" });
                self.key.push_order(&mut bytes);
            }
            _ => push_field(&mut bytes, b"u"),
        }
        (self.change_id.clone(), bytes)
    }
}

/// 読めた行の位置と配置。走査と読み直しで同じ決め方を使い、並びの鍵を一致させる。
fn place(
    entry: &StateHistoryEntry,
    ranks: &SceneRanks,
) -> Result<(Position, Placement), InvalidStateChange> {
    let scene_id = current_evidence(&entry.state)?.scene_id.clone();
    let placement = match ranks.get(scene_id.as_str()) {
        Some(&rank) => Placement::InReadingOrder(rank),
        None => Placement::OutsideReadingOrder,
    };
    let position = Position::Placed {
        facet_key: entry.state.first.facet_key.clone(),
        scene_id,
        start_utf16: entry.state.start_utf16,
        change_id: entry.change_id.clone(),
    };
    Ok((position, placement))
}

/// 頁に入る行を、同じ取引の中で番号で読み直す。読めない行は読み直さず、番号だけの項目にする。
/// 走査で数えた行と読み直した行が食い違えば、同じ取引では起きないので拒む。
fn reread_row(
    reread: &mut rusqlite::Statement<'_>,
    entry_id: &str,
    row: &KeyRow,
    ranks: &SceneRanks,
) -> Result<(HistoryItem, Position), HistoryReadError> {
    if row.deleted.is_none() {
        let change_id = row.change_id.clone();
        return Ok((
            HistoryItem::Unreadable {
                change_id: change_id.clone(),
            },
            Position::Unreadable { change_id },
        ));
    }
    let raw = reread
        .query_row(params![entry_id, row.change_id], RawRow::read)
        .optional()?
        .ok_or(HistoryReadError::Unknown)?;
    let entry = raw
        .into_entry(entry_id)
        .map_err(|_| HistoryReadError::Unknown)?;
    let (position, placement) = place(&entry, ranks).map_err(|_| HistoryReadError::Unknown)?;
    if position.sort_key(ranks) != row.key
        || Some(entry.version) != row.version
        || Some(entry.state.deleted) != row.deleted
    {
        return Err(HistoryReadError::Unknown);
    }
    Ok((
        HistoryItem::Change {
            entry: Box::new(entry),
            placement,
        },
        position,
    ))
}

/// 項目の変化を、属性 → 読む順 → 場面内の位置 → 番号の順に 1 頁読む（読み取りだけ）。
/// 件数は 1〜100 に丸める。続きは前の頁の末尾の位置より後から読む。
fn read_history_page(
    tx: &Transaction<'_>,
    project_id: &str,
    entry_id: &str,
    include_deleted: bool,
    cursor: Option<&HistoryCursor>,
    limit: usize,
) -> Result<HistoryPage, HistoryReadError> {
    entry_in_project(tx, project_id, entry_id)?;
    if cursor.is_some_and(|c| c.project_id != project_id || c.entry_id != entry_id) {
        return Err(HistoryReadError::InvalidCursor);
    }
    let limit = limit.clamp(MIN_PAGE_LIMIT, MAX_PAGE_LIMIT);
    let ranks = scene_ranks(tx, project_id)?;
    let mut rows: Vec<KeyRow> = Vec::new();
    // 番号が取れない行は、全体を読めないものとして拒む。残りの行は鍵だけを残す。
    scan_entry_rows::<HistoryReadError, _>(tx, entry_id, |raw| {
        let change_id = raw.change_id_text().ok_or(HistoryReadError::Unknown)?;
        let version = raw.version;
        let occurrence_key = raw.occurrence_key.clone();
        // 並びの鍵と削除の印を求めるために状態を一時的に読む。読んだ全体は残さない。
        let read = raw.into_entry(entry_id).ok().and_then(|entry| {
            let (position, _) = place(&entry, &ranks).ok()?;
            Some((position.sort_key(&ranks), entry.state.deleted))
        });
        rows.push(match read {
            Some((key, deleted)) => KeyRow {
                key,
                change_id,
                version,
                occurrence_key,
                deleted: Some(deleted),
            },
            None => KeyRow {
                key: SortKey::Unreadable {
                    change_id: change_id.clone(),
                },
                change_id,
                version,
                occurrence_key,
                deleted: None,
            },
        });
        Ok(())
    })?;
    // 指紋は、削除の行も読めない行も含め、除外より前の全行から作る。
    let fingerprint = order_fingerprint(
        include_deleted,
        &ranks,
        rows.iter().map(KeyRow::fingerprint_row).collect(),
    );
    // 続きは、読んだ時と並びが同じ時だけ読める。最初の頁は比べない（InvalidCursor の検査の後）。
    if cursor.is_some_and(|after| after.fingerprint != fingerprint) {
        return Err(HistoryReadError::StaleCursor);
    }
    // 削除の印のある行は、表示しない限り除く。読めない行は印が分からないので除かない。
    rows.retain(|row| include_deleted || row.deleted != Some(true));
    rows.sort_by(|a, b| a.key.cmp(&b.key));
    let start = cursor.map_or(0, |after| {
        let after = after.position.sort_key(&ranks);
        rows.partition_point(|row| row.key <= after)
    });
    let has_more = rows.len() > start + limit;
    let end = rows.len().min(start + limit);
    // 頁に入る行だけを、同じ取引の中で番号で読み直す。
    let mut reread = tx.prepare(
        "SELECT change_id, occurrence_key, version, state_json
         FROM codex_state_changes WHERE entry_id = ?1 AND change_id = ?2",
    )?;
    let mut page = Vec::with_capacity(end - start);
    for row in &rows[start..end] {
        page.push(reread_row(&mut reread, entry_id, row, &ranks)?);
    }
    let next = match (has_more, page.last()) {
        (true, Some((_, position))) => Some(HistoryCursor {
            project_id: project_id.into(),
            entry_id: entry_id.into(),
            position: position.clone(),
            fingerprint,
        }),
        _ => None,
    };
    let items = page.into_iter().map(|(item, _)| item).collect();
    Ok(HistoryPage { items, next })
}

/// 取引を 1 つ開き、場面の順位と行の読みを同じ取引で行う（読み取りだけ）。
fn read_history_page_in_transaction(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    include_deleted: bool,
    cursor: Option<&HistoryCursor>,
    limit: usize,
) -> Result<HistoryPage, HistoryReadError> {
    let tx = conn.unchecked_transaction()?;
    read_history_page(&tx, project_id, entry_id, include_deleted, cursor, limit)
}

/// 続きの指定（カーソル）の、外向きの文字列の上限（バイト）。これより長い指定は読まずに拒む。
pub const STATE_HISTORY_MAX_CURSOR_BYTES: usize = 4096;

/// 読み取りの公開の入口の失敗。外向きは 5 つだけで、存在しない項目と別作品の項目は区別しない。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateHistoryListError {
    EntryNotFound,
    InvalidArgument,
    InvalidCursor,
    StaleCursor,
    Unavailable,
}

impl From<HistoryReadError> for StateHistoryListError {
    fn from(error: HistoryReadError) -> Self {
        match error {
            HistoryReadError::MissingEntry | HistoryReadError::WrongProject => Self::EntryNotFound,
            HistoryReadError::InvalidCursor => Self::InvalidCursor,
            HistoryReadError::StaleCursor => Self::StaleCursor,
            HistoryReadError::Unknown => Self::Unavailable,
        }
    }
}

/// 続きの指定の、外との往復の形（camelCase）。版は 1 だけを受け、未知の項目は拒む。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireCursor {
    version: u32,
    project_id: String,
    entry_id: String,
    fingerprint: String,
    position: WirePosition,
}

/// 続きの位置の、外との形。`kind` で分ける（内部タグ）。未知の項目は拒む。
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum WirePosition {
    #[serde(rename_all = "camelCase")]
    Placed {
        facet_key: String,
        scene_id: String,
        start_utf16: u32,
        change_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Unreadable { change_id: String },
}

impl HistoryCursor {
    /// 内部の続きの位置を、外向きの形にする。版は 1。
    fn to_wire(&self) -> WireCursor {
        let position = match &self.position {
            Position::Placed {
                facet_key,
                scene_id,
                start_utf16,
                change_id,
            } => WirePosition::Placed {
                facet_key: facet_key.clone(),
                scene_id: scene_id.clone(),
                start_utf16: *start_utf16,
                change_id: change_id.clone(),
            },
            Position::Unreadable { change_id } => WirePosition::Unreadable {
                change_id: change_id.clone(),
            },
        };
        WireCursor {
            version: 1,
            project_id: self.project_id.clone(),
            entry_id: self.entry_id.clone(),
            fingerprint: self.fingerprint.clone(),
            position,
        }
    }

    /// 外から受けた続きの指定を検査して内部の形にする。長さ・形・版・ID・指紋のどれかが外れたら InvalidCursor。
    /// 未知の項目は serde が拒む（外側と位置の両方）。
    fn from_wire(text: &str) -> Result<Self, StateHistoryListError> {
        if text.len() > STATE_HISTORY_MAX_CURSOR_BYTES {
            return Err(StateHistoryListError::InvalidCursor);
        }
        let wire: WireCursor =
            serde_json::from_str(text).map_err(|_| StateHistoryListError::InvalidCursor)?;
        let fingerprint_is_hex = wire.fingerprint.len() == 64
            && wire
                .fingerprint
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if wire.version != 1
            || !valid_state_id(&wire.project_id)
            || !valid_state_id(&wire.entry_id)
            || !fingerprint_is_hex
        {
            return Err(StateHistoryListError::InvalidCursor);
        }
        let position = match wire.position {
            WirePosition::Placed {
                facet_key,
                scene_id,
                start_utf16,
                change_id,
            } if valid_state_id(&facet_key)
                && valid_state_id(&scene_id)
                && valid_state_id(&change_id) =>
            {
                Position::Placed {
                    facet_key,
                    scene_id,
                    start_utf16,
                    change_id,
                }
            }
            WirePosition::Unreadable { change_id } if valid_state_id(&change_id) => {
                Position::Unreadable { change_id }
            }
            _ => return Err(StateHistoryListError::InvalidCursor),
        };
        Ok(Self {
            project_id: wire.project_id,
            entry_id: wire.entry_id,
            position,
            fingerprint: wire.fingerprint,
        })
    }
}

/// 項目の 1 つを外向きの値にする（3.4 の形）。読めた変化の値だけを返し、引用・digest・別名は返さない。
fn item_json(item: &HistoryItem) -> Result<serde_json::Value, StateHistoryListError> {
    match item {
        HistoryItem::Change { entry, placement } => {
            let state = &entry.state;
            let scene_id = &current_evidence(state)
                .map_err(|_| StateHistoryListError::Unavailable)?
                .scene_id;
            let before = serde_json::to_value(&state.before)
                .map_err(|_| StateHistoryListError::Unavailable)?;
            let after = serde_json::to_value(&state.after)
                .map_err(|_| StateHistoryListError::Unavailable)?;
            Ok(serde_json::json!({
                "kind": "change",
                "changeId": entry.change_id,
                "version": entry.version,
                "deleted": state.deleted,
                "facetKey": state.first.facet_key,
                "sceneId": scene_id,
                "startUtf16": state.start_utf16,
                "placement": placement_json(placement),
                "before": before,
                "after": after,
            }))
        }
        HistoryItem::Unreadable { change_id } => {
            Ok(serde_json::json!({ "kind": "unreadable", "changeId": change_id }))
        }
    }
}

fn placement_json(placement: &Placement) -> serde_json::Value {
    match placement {
        Placement::InReadingOrder(rank) => {
            serde_json::json!({ "kind": "inReadingOrder", "rank": rank })
        }
        Placement::OutsideReadingOrder => serde_json::json!({ "kind": "outsideReadingOrder" }),
    }
}

/// 1 頁を外向きの JSON の文字列にする。続きは、続きの指定の JSON を文字列にしたもの（オブジェクトではない）。
fn page_json(page: &HistoryPage) -> Result<String, StateHistoryListError> {
    let items = page
        .items
        .iter()
        .map(item_json)
        .collect::<Result<Vec<_>, _>>()?;
    let next_cursor = match &page.next {
        Some(next) => serde_json::Value::String(
            serde_json::to_string(&next.to_wire())
                .map_err(|_| StateHistoryListError::Unavailable)?,
        ),
        None => serde_json::Value::Null,
    };
    serde_json::to_string(&serde_json::json!({ "items": items, "nextCursor": next_cursor }))
        .map_err(|_| StateHistoryListError::Unavailable)
}

/// 項目の変化を 1 頁読み、外向きの JSON の文字列を返す。読み取りだけで、書込みはしない。
///
/// `conn` は取引の外の接続であること。読みの取引（BEGIN）をこの中で開くため、取引の中の接続を渡すと
/// BEGIN が入れ子で失敗し、`Unavailable` になる（部分的に読まない安全側の失敗）。
/// 件数は 1〜100 の外なら丸めずに `InvalidArgument` にする。続きの指定は、読む前に長さ・形・版・ID・指紋を検査する。
pub fn codex_state_history_list(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    include_deleted: bool,
    limit: u32,
    cursor: Option<&str>,
) -> Result<String, StateHistoryListError> {
    if !valid_state_id(project_id) || !valid_state_id(entry_id) {
        return Err(StateHistoryListError::InvalidArgument);
    }
    let limit = usize::try_from(limit)
        .ok()
        .filter(|limit| (MIN_PAGE_LIMIT..=MAX_PAGE_LIMIT).contains(limit))
        .ok_or(StateHistoryListError::InvalidArgument)?;
    let cursor = cursor.map(HistoryCursor::from_wire).transpose()?;
    let page = read_history_page_in_transaction(
        conn,
        project_id,
        entry_id,
        include_deleted,
        cursor.as_ref(),
        limit,
    )?;
    page_json(&page)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn state_change_value_digests_are_canonical_and_ignore_other_fields() {
        let original = entry().state;
        let mut changed_metadata = original.clone();
        changed_metadata.revision_token.push_str("-changed");
        changed_metadata.updated_at.push_str("-changed");
        changed_metadata.deleted = !changed_metadata.deleted;

        let original_digests = state_change_value_digests(&original).unwrap();
        assert_eq!(
            original_digests,
            state_change_value_digests(&changed_metadata).unwrap()
        );
        assert_eq!(
            state_value_digest(Some(&StateValue::Text { text: "same".into() })).unwrap(),
            state_value_digest(Some(&StateValue::Text { text: "same".into() })).unwrap()
        );
        assert_ne!(
            state_value_digest(None).unwrap(),
            state_value_digest(Some(&StateValue::Text { text: String::new() })).unwrap()
        );
    }

    #[test]
    fn state_value_digest_continuity_has_three_results() {
        assert_eq!(
            check_state_value_digest_continuity(Some("same"), Some("same")),
            StateValueDigestContinuity::Match
        );
        assert_eq!(
            check_state_value_digest_continuity(Some("before"), Some("after")),
            StateValueDigestContinuity::Mismatch
        );
        assert_eq!(
            check_state_value_digest_continuity(None, Some("after")),
            StateValueDigestContinuity::Missing
        );
        assert_eq!(
            check_state_value_digest_continuity(Some("before"), None),
            StateValueDigestContinuity::Missing
        );
    }

    fn entry() -> StateHistoryEntry {
        StateHistoryEntry {
            change_id: "change:1".into(),
            entry_id: "entry:1".into(),
            version: 1,
            state: StateChange {
                schema_version: 1,
                first: Occurrence::from_verified_quote("role.current", "s:1", "一節", "default")
                    .unwrap(),
                aliases: vec![],
                current_index: 0,
                before: StateValue::Unknown {},
                after: StateValue::Ended {},
                start_utf16: 0,
                end_utf16: 2,
                revision_token: "v0@2026-01-01T00:00:00Z".into(),
                proposal_id: "proposal".into(),
                revision_id: "child".into(),
                phase_id: None,
                deleted: false,
                updated_at: "2026-01-02T00:00:00Z".into(),
            },
        }
    }

    fn history(rows: &[StateChangeRow]) -> rusqlite::Connection {
        history_with(rows, "")
    }

    /// 項目・履歴・場面（入れ子のフォルダ、しまった場面、消えた場面）を持つ DB。
    /// `extra` は JSON からは作れない行（UTF-8 でない値など）を書く SQL。
    fn history_with(rows: &[StateChangeRow], extra: &str) -> rusqlite::Connection {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        let data: Vec<_> = rows
            .iter()
            .map(|r| {
                json!([
                    r.change_id,
                    r.entry_id,
                    r.occurrence_key,
                    r.version,
                    r.state_json
                ])
            })
            .collect();
        db.execute(
            "CREATE TEMP TABLE codex_state_changes AS
             SELECT value ->> 0 AS change_id, value ->> 1 AS entry_id,
                    value ->> 2 AS occurrence_key, value ->> 3 AS version,
                    value ->> 4 AS state_json FROM json_each(?1)",
            [json!(data).to_string()],
        )
        .unwrap();
        db.execute_batch(
            "CREATE UNIQUE INDEX by_occurrence ON codex_state_changes(entry_id, occurrence_key);
             CREATE TEMP VIEW codex_entries AS SELECT 'entry:1' AS id, 'p' AS project_id
                UNION ALL SELECT 'entry:2', 'p' UNION ALL SELECT 'entry:3', 'q';
             CREATE TEMP TABLE tree_nodes (
                id TEXT PRIMARY KEY, parent_id TEXT, project_id TEXT NOT NULL,
                node_type TEXT NOT NULL CHECK(node_type IN ('folder','scene','note')),
                title TEXT NOT NULL DEFAULT 'Untitled', archived_at TEXT,
                sort_order TEXT NOT NULL DEFAULT 'a0',
                chronicle_start_time INTEGER, chronicle_end_time INTEGER,
                chronicle_start_minute INTEGER, chronicle_end_minute INTEGER,
                chronicle_start_granularity TEXT NOT NULL DEFAULT 'none',
                chronicle_end_granularity TEXT NOT NULL DEFAULT 'none',
                chronicle_precision TEXT NOT NULL DEFAULT 'exact');
             INSERT INTO tree_nodes (id, parent_id, node_type, project_id, archived_at, sort_order)
             VALUES ('f:1', NULL, 'folder', 'p', NULL, 'a0'),
                    ('s:3', 'f:1', 'scene', 'p', NULL, 'a0'),
                    ('s:1', NULL, 'scene', 'p', NULL, 'a1'),
                    ('s:2', NULL, 'scene', 'p', NULL, 'a2'),
                    ('f:2', NULL, 'folder', 'p', '2026-01-01', 'a3'),
                    ('s:6', 'f:2', 'scene', 'p', NULL, 'a0'),
                    ('s:5', NULL, 'scene', 'p', '2026-01-01', 'a4');",
        )
        .unwrap();
        db.execute_batch(extra).unwrap();
        db.execute_batch("PRAGMA query_only = ON;").unwrap();
        db
    }

    fn lookup(rows: &[StateChangeRow], observed: &StateChange) -> Result<Identity, IdentityError> {
        identify_change(
            &history(rows).transaction().unwrap(),
            "p",
            "entry:1",
            &observed.first,
            &observed.before,
            &observed.after,
        )
    }

    fn reference(item: &StateHistoryEntry) -> ChangeRef {
        ChangeRef {
            change_id: item.change_id.clone(),
            version: item.version,
            deleted: item.state.deleted,
        }
    }

    #[test]
    fn reextraction_checks_both_values_and_retains_inactive_aliases() {
        let mut item = entry();
        item.version = 7;
        let alias =
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap();
        item.state.aliases.push(alias.clone());
        let rows = [StateChangeRow::try_from(item.clone()).unwrap()];
        let same = |same_values| {
            Ok(Identity::Same {
                change: reference(&item),
                same_values,
            })
        };
        let mut observed = entry().state;
        assert_eq!(lookup(&rows, &observed), same(true));
        observed.first = alias;
        assert_eq!(lookup(&rows, &observed), same(true));
        observed.before = StateValue::Text {
            text: "訂正".into(),
        };
        assert_eq!(lookup(&rows, &observed), same(false));
        observed.before = StateValue::Unknown {};
        observed.after = StateValue::Text {
            text: "訂正".into(),
        };
        assert_eq!(lookup(&rows, &observed), same(false));
    }

    #[test]
    fn deleted_match_is_not_restored_and_near_matches_require_choice() {
        let mut item = entry();
        item.state.deleted = true;
        item.state.aliases.push(
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap(),
        );
        let rows = [StateChangeRow::try_from(item.clone()).unwrap()];
        let mut observed = entry().state;
        assert_eq!(
            lookup(&rows, &observed),
            Ok(Identity::Deleted(reference(&item)))
        );
        for (scene, quote, same_values, related) in [
            ("s:1", "改訂", false, true),
            ("s:2", "改訂", false, true),
            ("s:3", "改稿", false, true),
            ("s:3", "別", true, true),
            ("s:3", "別", false, false),
        ] {
            observed.first =
                Occurrence::from_verified_quote("role.current", scene, quote, "default").unwrap();
            observed.after = if same_values {
                StateValue::Ended {}
            } else {
                StateValue::Text { text: "別".into() }
            };
            let expected = if related {
                Identity::Choice(vec![reference(&item)])
            } else {
                Identity::New
            };
            assert_eq!(lookup(&rows, &observed), Ok(expected));
        }
        observed = entry().state;
        observed.first.facet_key = "other".into();
        assert_eq!(lookup(&rows, &observed), Ok(Identity::New));
    }

    #[test]
    fn grouped_discriminators_or_multiple_exact_changes_override_a_single_match() {
        let first = entry();
        let mut other = entry();
        other.change_id = "change:2".into();
        other.version = 3;
        other.state.deleted = true;
        other.state.first.discriminator = "another".into();
        let row = StateChangeRow::try_from(first.clone()).unwrap();
        let tagged = StateChangeRow::try_from(other.clone()).unwrap();
        assert_eq!(
            lookup(&[tagged.clone(), row.clone()], &first.state),
            Ok(Identity::Choice(vec![reference(&other), reference(&first)]))
        );
        assert_eq!(
            lookup(&[tagged], &first.state),
            Ok(Identity::Choice(vec![reference(&other)]))
        );
        other.state.first =
            Occurrence::from_verified_quote("role.current", "s:2", "別", "default").unwrap();
        other.state.aliases.push(first.state.first.clone());
        let aliased = StateChangeRow::try_from(other.clone()).unwrap();
        assert_eq!(
            lookup(&[row, aliased], &first.state),
            Ok(Identity::Choice(vec![reference(&first), reference(&other)]))
        );
    }

    #[test]
    fn only_a_complete_entry_scan_can_establish_identity() {
        let mut rows = Vec::new();
        for n in 1..=2 * PAGE_SIZE + 1 {
            let mut item = entry();
            item.change_id = format!("change:{n}");
            item.state.first.scene_id = format!("s:{n:04}");
            rows.push(StateChangeRow::try_from(item.clone()).unwrap());
            if [PAGE_SIZE - 1, PAGE_SIZE, PAGE_SIZE + 1, 2 * PAGE_SIZE + 1].contains(&n) {
                assert_eq!(
                    lookup(&rows, &item.state),
                    Ok(Identity::Same {
                        change: reference(&item),
                        same_values: true,
                    })
                );
            }
        }
        let mut observed = entry().state;
        observed.first.scene_id = "s:0001".into();
        rows.last_mut().unwrap().version = 0;
        assert_eq!(lookup(&rows, &observed), Err(IdentityError::Unknown));
        rows.last_mut().unwrap().entry_id = "entry:2".into();
        assert!(matches!(
            lookup(&rows, &observed),
            Ok(Identity::Same { .. })
        ));
        rows[0].occurrence_key.clear();
        assert_eq!(lookup(&rows, &observed), Err(IdentityError::Unknown));
    }

    #[test]
    fn empty_history_is_new_only_for_the_requested_project_and_entry() {
        let mut db = history(&[]);
        let tx = db.transaction().unwrap();
        let state = entry().state;
        let check = |project, id| {
            identify_change(&tx, project, id, &state.first, &state.before, &state.after)
        };
        assert_eq!(check("p", "entry:1"), Ok(Identity::New));
        assert_eq!(check("other", "entry:1"), Err(IdentityError::WrongProject));
        assert_eq!(check("p", "missing"), Err(IdentityError::MissingEntry));
        let mut unavailable = rusqlite::Connection::open_in_memory().unwrap();
        assert_eq!(
            identify_change(
                &unavailable.transaction().unwrap(),
                "p",
                "entry:1",
                &state.first,
                &state.before,
                &state.after
            ),
            Err(IdentityError::Unknown)
        );
    }

    #[test]
    fn scene_revision_round_trips_without_reformatting_the_timestamp() {
        for token in [
            "v3@2026-12-15 01:02:03",
            "v3@2026-12-15 01:02:03.123",
            "v3@2026-12-15T01:02:03.123",
            "v3@2026-12-15T01:02:03+00:00",
        ] {
            let mut original = entry();
            original.state.revision_token = token.into();
            let row = StateChangeRow::try_from(original.clone()).unwrap();
            assert_eq!(StateHistoryEntry::try_from(row).unwrap(), original);
        }
    }

    #[test]
    fn rejects_malformed_revision_timestamps() {
        let mut row = StateChangeRow::try_from(entry()).unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        for token in ["v3@abc", "v3@2026-13-40 99:00:00"] {
            value["revisionToken"] = json!(token);
            row.state_json = value.to_string();
            assert!(StateHistoryEntry::try_from(row.clone()).is_err(), "{token}");
        }
    }

    #[test]
    fn rejects_positional_values_on_both_sides() {
        let mut row = StateChangeRow::try_from(entry()).unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        for (side, other) in [("before", "after"), ("after", "before")] {
            value[other] = json!({"kind":"text", "text":"y"});
            for array in [json!(["unknown"]), json!(["ended"]), json!(["text", "x"])] {
                value[side] = array;
                row.state_json = value.to_string();
                assert!(
                    StateHistoryEntry::try_from(row.clone()).is_err(),
                    "accepted {side}: {}",
                    value[side]
                );
            }
        }
    }

    #[test]
    fn returning_to_first_keeps_the_alias_and_occurrence_key() {
        let initial = entry();
        let mut row = StateChangeRow::try_from(initial.clone()).unwrap();
        let key = row.occurrence_key.clone();
        let alias =
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        value["aliases"] = json!([alias]);
        for (index, start, token) in [
            (1, 4, "v1@2026-02-01T00:00:00Z"),
            (0, 0, "v2@2026-03-01T00:00:00Z"),
        ] {
            value["currentIndex"] = json!(index);
            value["startUtf16"] = json!(start);
            value["endUtf16"] = json!(start + 2);
            value["revisionToken"] = json!(token);
            row.state_json = value.to_string();
            row.version += 1;
            let restored = StateHistoryEntry::try_from(row).unwrap();
            assert_eq!(restored.state.first, initial.state.first);
            assert_eq!(restored.state.aliases, std::slice::from_ref(&alias));
            row = StateChangeRow::try_from(restored).unwrap();
            assert_eq!(row.occurrence_key, key);
            value = serde_json::from_str(&row.state_json).unwrap();
            assert_eq!(value["currentIndex"], index);
            assert_eq!(value["startUtf16"], start);
            assert_eq!(value["endUtf16"], start + 2);
            assert_eq!(value["revisionToken"], token);
        }
        value["currentIndex"] = json!(2);
        row.state_json = value.to_string();
        assert!(StateHistoryEntry::try_from(row).is_err());
    }

    #[test]
    fn omitted_phase_round_trips_at_the_json_limit() {
        let mut row = StateChangeRow::try_from(entry()).unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        value.as_object_mut().unwrap().remove("phaseId");
        let base = value.to_string().len();
        for size in [MAX_STATE_JSON_BYTES - 1, MAX_STATE_JSON_BYTES] {
            value["updatedAt"] = json!(format!(
                "2026-01-02T00:00:00.{}Z",
                "0".repeat(size - base - 1)
            ));
            row.state_json = value.to_string();
            assert_eq!(row.state_json.len(), size);
            let restored = StateHistoryEntry::try_from(row.clone()).unwrap();
            let rewritten = StateChangeRow::try_from(restored.clone()).unwrap();
            assert_eq!(rewritten.state_json.len(), size);
            assert_eq!(StateHistoryEntry::try_from(rewritten).unwrap(), restored);
        }
    }

    #[test]
    fn unknown_and_ended_survive_round_trip_and_order_does_not_define_identity() {
        let initial = entry();
        let row = StateChangeRow::try_from(initial.clone()).unwrap();
        let key = row.occurrence_key.clone();
        assert_eq!(StateHistoryEntry::try_from(row).unwrap(), initial);

        let mut corrected = initial.clone();
        corrected.version += 1;
        corrected.state.before = StateValue::Ended {};
        corrected.state.after = StateValue::Text {
            text: "隊長".into(),
        };
        corrected.state.start_utf16 += 4;
        corrected.state.end_utf16 += 4;
        corrected.state.revision_token = "v1@2026-02-01T00:00:00Z".into();
        corrected.state.updated_at = "2026-02-02T00:00:00Z".into();
        corrected.state.phase_id = Some("phase".into());
        let mut other = entry();
        other.state.first =
            Occurrence::from_verified_quote("role.current", "s:2", "一節", "default").unwrap();
        let key_of = |item| StateChangeRow::try_from(item).unwrap().occurrence_key;
        let ordered = [initial, other.clone()].map(key_of);
        let mut reordered = [other, corrected.clone()].map(key_of);
        reordered.reverse();
        assert_eq!(ordered, reordered);
        assert_ne!(ordered[0], ordered[1]);
        let mut row = StateChangeRow::try_from(corrected.clone()).unwrap();
        assert_eq!(row.occurrence_key, key);
        let fields: serde_json::Map<String, Value> = serde_json::from_str(&row.state_json).unwrap();
        row.state_json = Value::Object(fields.into_iter().rev().collect()).to_string();
        assert_eq!(StateHistoryEntry::try_from(row).unwrap(), corrected);

        corrected.state.aliases.push(
            Occurrence::from_verified_quote("role.current", "s:3", "改稿", "default").unwrap(),
        );
        corrected.state.current_index = 1;
        corrected.state.deleted = true;
        let row = StateChangeRow::try_from(corrected.clone()).unwrap();
        assert_eq!(row.occurrence_key, key);
        assert_eq!(StateHistoryEntry::try_from(row).unwrap(), corrected);
    }

    #[test]
    fn rejects_corrupt_columns_and_invalid_typed_changes() {
        let row = StateChangeRow::try_from(entry()).unwrap();
        for bad in [
            StateChangeRow {
                change_id: "".into(),
                ..row.clone()
            },
            StateChangeRow {
                entry_id: "　".into(),
                ..row.clone()
            },
            StateChangeRow {
                version: 0,
                ..row.clone()
            },
            StateChangeRow {
                version: -1,
                ..row.clone()
            },
            StateChangeRow {
                occurrence_key: format!("0{}", row.occurrence_key),
                ..row.clone()
            },
            StateChangeRow {
                state_json: format!("{}{}", " ".repeat(MAX_STATE_JSON_BYTES), row.state_json),
                ..row.clone()
            },
            StateChangeRow {
                state_json: "{".into(),
                ..row.clone()
            },
            StateChangeRow {
                state_json: row.state_json.replacen('{', "{\"deleted\":true,", 1),
                ..row
            },
        ] {
            assert!(StateHistoryEntry::try_from(bad).is_err());
        }
        let mut bad = entry();
        bad.state.after = StateValue::Text {
            text: String::new(),
        };
        assert!(StateChangeRow::try_from(bad).is_err());
    }

    #[test]
    fn rejects_extra_fields_bad_tags_and_inconsistent_values_on_either_side() {
        let row = StateChangeRow::try_from(entry()).unwrap();
        let original: Value = serde_json::from_str(&row.state_json).unwrap();
        let reject = |value: Value| {
            let bad = StateChangeRow {
                state_json: value.to_string(),
                ..row.clone()
            };
            assert!(
                StateHistoryEntry::try_from(bad).is_err(),
                "accepted {value}"
            );
        };
        let mut complete = entry().state;
        complete.phase_id = Some("phase".into());
        let fields = serde_json::to_value(complete).unwrap();
        reject(Value::Array(
            fields.as_object().unwrap().values().cloned().collect(),
        ));
        let mut positional = original.clone();
        positional["first"] = json!([
            "role.current",
            "s:1",
            original["first"]["quoteDigest"],
            "default"
        ]);
        reject(positional);
        let mut alias = original.clone();
        alias["aliases"] = json!([[
            "role.current",
            "s:2",
            original["first"]["quoteDigest"],
            "default"
        ]]);
        reject(alias);
        for field in ["currentIndex", "before", "after"] {
            let mut missing = original.clone();
            missing.as_object_mut().unwrap().remove(field);
            reject(missing);
        }
        for side in ["before", "after"] {
            for invalid in [
                json!(null),
                json!({}),
                json!({"kind":"other"}),
                json!({"kind":0}),
                json!({"kind":"unknown","value":"x"}),
                json!({"kind":"ended","text":null}),
                json!({"kind":"text"}),
                json!({"kind":"text","text":""}),
                json!({"kind":"text","text":"x","extra":false}),
            ] {
                let mut value = original.clone();
                value[side] = invalid;
                reject(value);
            }
        }
        for (path, invalid) in [
            ("schemaVersion", json!(2)),
            ("currentIndex", json!([0])),
            ("currentIndex", json!(1)),
            ("before", original["after"].clone()),
            ("after", json!({"kind":"text", "text":"x".repeat(4097)})),
            ("startUtf16", json!(2)),
            ("endUtf16", json!(-1)),
            ("proposalId", json!("")),
            ("revisionId", json!("\u{feff}")),
            ("phaseId", json!("")),
            ("revisionToken", json!("bad")),
            ("updatedAt", json!("bad")),
            ("deleted", json!(1)),
            ("quote", json!(null)),
            ("aliases", json!([original["first"]])),
        ] {
            let mut value = original.clone();
            value[path] = invalid;
            reject(value);
        }
        for (field, invalid) in [
            ("facetKey", "other"),
            ("discriminator", "other"),
            ("quoteDigest", "bad"),
        ] {
            let mut value = original.clone();
            let mut alias = original["first"].clone();
            alias["sceneId"] = json!("s:2");
            alias[field] = json!(invalid);
            value["aliases"] = json!([alias]);
            reject(value);
        }
        for (field, invalid) in [("sceneId", "s:2"), ("quoteDigest", "bad"), ("quote", "no")] {
            let mut value = original.clone();
            value["first"][field] = json!(invalid);
            reject(value);
        }
    }

    fn occ(facet: &str, scene: &str, quote: &str, discriminator: &str) -> Occurrence {
        Occurrence::from_verified_quote(facet, scene, quote, discriminator).unwrap()
    }

    fn stored(item: &StateHistoryEntry) -> StateChangeRow {
        StateChangeRow::try_from(item.clone()).unwrap()
    }

    /// 同じ項目の別の変化。初出の属性・場面・引用と開始位置だけを変える。
    fn change(change_id: &str, first: Occurrence, start: u32) -> StateHistoryEntry {
        let mut item = entry();
        item.change_id = change_id.into();
        item.state.first = first;
        item.state.start_utf16 = start;
        item.state.end_utf16 = start + 2;
        item
    }

    #[test]
    fn alias_match_inside_a_discriminator_group_returns_both_changes() {
        let mut matched = change("change:1", occ("role.current", "s:1", "一節", "default"), 0);
        matched.version = 7;
        matched
            .state
            .aliases
            .push(occ("role.current", "s:2", "改稿", "default"));
        // 区別札だけが違う別件。観測とは一致せず、値も違うので、組の確認がなければ候補にならない。
        let mut partner = change("change:2", occ("role.current", "s:1", "一節", "another"), 0);
        partner.state.before = StateValue::Text { text: "別".into() };
        partner.state.after = StateValue::Text {
            text: "別の値".into(),
        };
        let mut observed = entry().state;
        observed.first = occ("role.current", "s:2", "改稿", "default");
        let choice: Result<Identity, IdentityError> = Ok(Identity::Choice(vec![
            reference(&matched),
            reference(&partner),
        ]));
        assert_eq!(
            lookup(&[stored(&matched), stored(&partner)], &observed),
            choice
        );
        // 削除済みの変化も、組にいれば削除の扱いより先に選択を求める。
        matched.state.deleted = true;
        let choice: Result<Identity, IdentityError> = Ok(Identity::Choice(vec![
            reference(&matched),
            reference(&partner),
        ]));
        assert_eq!(
            lookup(&[stored(&matched), stored(&partner)], &observed),
            choice
        );
    }

    #[test]
    fn alias_match_stays_same_unless_attribute_scene_and_quote_are_all_shared() {
        let mut matched = change("change:1", occ("role.current", "s:1", "一節", "default"), 0);
        matched
            .state
            .aliases
            .push(occ("role.current", "s:2", "改稿", "default"));
        let mut observed = entry().state;
        observed.first = occ("role.current", "s:2", "改稿", "default");
        let same: Result<Identity, IdentityError> = Ok(Identity::Same {
            change: reference(&matched),
            same_values: true,
        });
        for (facet, scene, quote) in [
            ("role.current", "s:1", "別"),   // 場面だけ同じ
            ("role.current", "s:3", "一節"), // 引用だけ同じ
            ("status.x", "s:1", "一節"),     // 属性だけ同じ
        ] {
            let other = change("change:2", occ(facet, scene, quote, "another"), 0);
            assert_eq!(
                lookup(&[stored(&matched), stored(&other)], &observed),
                same,
                "{facet} {scene} {quote}"
            );
        }
    }

    #[test]
    fn first_occurrence_match_with_a_discriminator_partner_at_an_alias_is_a_choice() {
        let mut matched = entry();
        matched
            .state
            .aliases
            .push(occ("role.current", "s:2", "改稿", "default"));
        let mut partner = change("change:2", occ("role.current", "s:2", "改稿", "another"), 0);
        partner.state.before = StateValue::Text { text: "別".into() };
        partner.state.after = StateValue::Text {
            text: "別の値".into(),
        };
        // 候補は、走査の順に集めた A の後ろに組の相手が加わる。相手の値は観測と違うので走査では集まらない。
        assert_eq!(
            lookup(&[stored(&matched), stored(&partner)], &entry().state),
            Ok(Identity::Choice(vec![
                reference(&matched),
                reference(&partner)
            ]))
        );
    }

    #[test]
    fn deleted_first_occurrence_match_with_a_discriminator_partner_is_a_choice_with_its_mark() {
        let mut matched = entry();
        matched.state.deleted = true;
        matched
            .state
            .aliases
            .push(occ("role.current", "s:2", "改稿", "default"));
        let mut partner = change("change:2", occ("role.current", "s:2", "改稿", "another"), 0);
        partner.state.before = StateValue::Text { text: "別".into() };
        partner.state.after = StateValue::Text {
            text: "別の値".into(),
        };
        // 削除済みでも組にいれば Deleted にはならない。削除の印は残したまま選択を求める。
        assert_eq!(
            lookup(&[stored(&matched), stored(&partner)], &entry().state),
            Ok(Identity::Choice(vec![
                reference(&matched),
                reference(&partner)
            ]))
        );
    }

    #[test]
    fn first_occurrence_match_stays_same_unless_an_alias_shares_all_three_with_another() {
        let mut matched = entry();
        matched
            .state
            .aliases
            .push(occ("role.current", "s:2", "改稿", "default"));
        let same: Result<Identity, IdentityError> = Ok(Identity::Same {
            change: reference(&matched),
            same_values: true,
        });
        // 別名（role.current・s:2・改稿）と 1 つだけ、または 2 つだけ共有する別件は組にしない。
        for (facet, scene, quote) in [
            ("role.current", "s:3", "別"),
            ("status.x", "s:2", "別"),
            ("status.x", "s:3", "改稿"),
            ("role.current", "s:2", "別"),
            ("role.current", "s:3", "改稿"),
            ("status.x", "s:2", "改稿"),
        ] {
            let other = change("change:2", occ(facet, scene, quote, "another"), 0);
            assert_eq!(
                lookup(&[stored(&matched), stored(&other)], &entry().state),
                same,
                "{facet} {scene} {quote}"
            );
        }
    }

    #[test]
    fn sibling_scenes_are_read_in_the_string_order_of_sort_order() {
        // 兄弟の並びは sort_order の文字列の比較で決まる（'a10' は 'a2' より前。数の比較ではない）。
        // 場面の ID は並びと違う順にして、ID 順や数の順では通らないようにする。
        let db = history_with(
            &[],
            "INSERT INTO tree_nodes (id, parent_id, node_type, project_id, archived_at, sort_order)
             VALUES ('f:9', NULL, 'folder', 'p', NULL, 'a5'),
                    ('s:9', 'f:9', 'scene', 'p', NULL, 'a1'),
                    ('s:7', 'f:9', 'scene', 'p', NULL, 'a10'),
                    ('s:8', 'f:9', 'scene', 'p', NULL, 'a2');",
        );
        // 根の並びは f:1・s:1・s:2・f:9。f:9 の下の 3 場面は a1 → a10 → a2 の順に読まれる。
        let order = map_live_scenes(&db, "p", |row| row.get::<_, String>(0)).unwrap();
        assert_eq!(order, ["s:3", "s:1", "s:2", "s:9", "s:7", "s:8"]);
    }

    /// 読み取りの試験の変化。読む順は s:3 → s:1 → s:2（f:1 の中の s:3 が先頭）。
    /// s:4 は消えた場面、s:5 としまったフォルダの下の s:6 は読む順にない場面。
    fn reading_items() -> Vec<StateHistoryEntry> {
        let mut moved = change("change:06", occ("role.current", "s:1", "己", "default"), 4);
        moved
            .state
            .aliases
            .push(occ("role.current", "s:2", "庚", "default"));
        moved.state.current_index = 1;
        let mut deleted = change("change:07", occ("role.current", "s:2", "辛", "default"), 0);
        deleted.state.deleted = true;
        vec![
            change("change:01", occ("role.current", "s:1", "甲", "default"), 5),
            change("change:02", occ("role.current", "s:3", "乙", "default"), 9),
            change("change:03", occ("role.current", "s:3", "丙", "default"), 9),
            change("change:04", occ("role.current", "s:4", "丁", "default"), 0),
            change("change:05", occ("role.current", "s:5", "戊", "default"), 2),
            moved,
            deleted,
            change("change:08", occ("status.x", "s:1", "壬", "default"), 0),
            change("change:11", occ("role.current", "s:6", "癸", "default"), 1),
        ]
    }

    /// 読み取りの試験の DB。読めない行を 2 つ足す（JSON の誤り、UTF-8 でない本文）。
    fn reading_db() -> rusqlite::Connection {
        let mut rows: Vec<StateChangeRow> = reading_items().iter().map(stored).collect();
        rows.push(StateChangeRow {
            change_id: "change:09".into(),
            entry_id: "entry:1".into(),
            occurrence_key: "zz09".into(),
            version: 1,
            state_json: "{broken".into(),
        });
        history_with(
            &rows,
            "INSERT INTO codex_state_changes VALUES
                ('change:10', 'entry:1', 'zz10', 1, CAST(X'7B2262223A22EDA080227D' AS TEXT));",
        )
    }

    fn read_page(
        db: &mut rusqlite::Connection,
        entry_id: &str,
        include_deleted: bool,
        cursor: Option<&HistoryCursor>,
        limit: usize,
    ) -> Result<HistoryPage, HistoryReadError> {
        let tx = db.transaction().unwrap();
        read_history_page(&tx, "p", entry_id, include_deleted, cursor, limit)
    }

    fn numbers(page: &HistoryPage) -> Vec<&str> {
        page.items
            .iter()
            .map(|item| match item {
                HistoryItem::Change { entry, .. } => entry.change_id.as_str(),
                HistoryItem::Unreadable { change_id } => change_id.as_str(),
            })
            .collect()
    }

    fn placement_of(item: &HistoryItem) -> Option<&Placement> {
        match item {
            HistoryItem::Change { placement, .. } => Some(placement),
            HistoryItem::Unreadable { .. } => None,
        }
    }

    /// 次の頁がなくなるまで読み、返った番号を順に集める。
    fn walk(db: &mut rusqlite::Connection, include_deleted: bool, limit: usize) -> Vec<String> {
        let mut seen = Vec::new();
        let mut cursor: Option<HistoryCursor> = None;
        for _ in 0..1000 {
            let page = read_page(db, "entry:1", include_deleted, cursor.as_ref(), limit).unwrap();
            seen.extend(numbers(&page).into_iter().map(str::to_owned));
            match page.next {
                Some(next) => cursor = Some(next),
                None => return seen,
            }
        }
        panic!("the reader must reach the end within the bound");
    }

    #[test]
    fn reader_orders_by_attribute_reading_order_position_and_number() {
        let mut db = reading_db();
        let page = read_page(&mut db, "entry:1", false, None, 100).unwrap();
        assert_eq!(
            numbers(&page),
            [
                "change:02",
                "change:03",
                "change:01",
                "change:06",
                "change:04",
                "change:05",
                "change:11",
                "change:08",
                "change:09",
                "change:10",
            ]
        );
        assert!(page.next.is_none());
        let placed: Vec<Option<&Placement>> = page.items.iter().map(placement_of).collect();
        assert_eq!(placed[0], Some(&Placement::InReadingOrder(0)), "s:3 は先頭");
        assert_eq!(placed[2], Some(&Placement::InReadingOrder(1)), "s:1");
        // 初出は s:1、現在の根拠は別名の s:2。現在の根拠の場面の位置で並ぶ（初出なら 01 より前）。
        assert_eq!(
            placed[3],
            Some(&Placement::InReadingOrder(2)),
            "current s:2"
        );
        assert_eq!(placed[4], Some(&Placement::OutsideReadingOrder), "消えた");
        assert_eq!(placed[6], Some(&Placement::OutsideReadingOrder), "しまった");
        assert_eq!(placed[7], Some(&Placement::InReadingOrder(1)), "status.x");
        assert_eq!(placed[8], None, "読めない行");
        assert_eq!(placed[9], None, "読めない行");
    }

    #[test]
    fn deleted_changes_come_back_only_when_asked_and_carry_the_mark() {
        let mut db = reading_db();
        let page = read_page(&mut db, "entry:1", true, None, 100).unwrap();
        assert_eq!(
            numbers(&page),
            [
                "change:02",
                "change:03",
                "change:01",
                "change:07",
                "change:06",
                "change:04",
                "change:05",
                "change:11",
                "change:08",
                "change:09",
                "change:10",
            ]
        );
        let deleted = page.items.iter().find_map(|item| match item {
            HistoryItem::Change { entry, .. } if entry.change_id == "change:07" => Some(entry),
            _ => None,
        });
        assert!(deleted.is_some_and(|entry| entry.state.deleted));
    }

    #[test]
    fn pages_cover_every_change_once_and_end_exactly_at_the_last_item() {
        let mut db = reading_db();
        let all = walk(&mut db, true, 100);
        assert_eq!(all.len(), 11);
        for limit in 1..=12 {
            assert_eq!(walk(&mut db, true, limit), all, "limit {limit}");
        }
        // N 件ちょうどなら次はない。N-1 件なら次がある。
        let exact = read_page(&mut db, "entry:1", true, None, 11).unwrap();
        assert_eq!(exact.items.len(), 11);
        assert!(exact.next.is_none());
        let short = read_page(&mut db, "entry:1", true, None, 10).unwrap();
        assert_eq!(short.items.len(), 10);
        let rest = read_page(&mut db, "entry:1", true, short.next.as_ref(), 10).unwrap();
        assert_eq!(numbers(&rest), ["change:10"]);
        assert!(rest.next.is_none());
    }

    #[test]
    fn page_limit_is_clamped_to_one_to_one_hundred() {
        let rows: Vec<StateChangeRow> = (0..101)
            .map(|n| {
                let mut item = entry();
                item.change_id = format!("change:{n:03}");
                item.state.first = occ("role.current", &format!("s:{n:03}"), "q", "default");
                stored(&item)
            })
            .collect();
        let mut db = history_with(&rows, "");
        let low = read_page(&mut db, "entry:1", false, None, 0).unwrap();
        assert_eq!(low.items.len(), 1);
        assert!(low.next.is_some());
        let high = read_page(&mut db, "entry:1", false, None, 1000).unwrap();
        assert_eq!(high.items.len(), 100);
        assert!(high.next.is_some());
    }

    #[test]
    fn reader_refuses_other_projects_missing_entries_and_a_cursor_from_another_entry() {
        let mut db = reading_db();
        {
            let tx = db.transaction().unwrap();
            assert_eq!(
                read_history_page(&tx, "p", "entry:3", true, None, 10),
                Err(HistoryReadError::WrongProject)
            );
            assert_eq!(
                read_history_page(&tx, "p", "missing", true, None, 10),
                Err(HistoryReadError::MissingEntry)
            );
        }
        let first = read_page(&mut db, "entry:1", true, None, 2).unwrap();
        let cursor = first.next.expect("more than two changes are read first");
        assert_eq!(
            read_page(&mut db, "entry:2", true, Some(&cursor), 2),
            Err(HistoryReadError::InvalidCursor)
        );
    }

    #[test]
    fn a_change_id_that_is_not_text_fails_the_read_instead_of_being_guessed() {
        // 対照：同じ行だけの DB は読める。番号が文字列でない行を 1 つ足すと全体が失敗する。
        let only = change("change:1", occ("role.current", "s:1", "甲", "default"), 0);
        let mut readable = history_with(&[stored(&only)], "");
        assert_eq!(
            read_page(&mut readable, "entry:1", true, None, 10)
                .unwrap()
                .items
                .len(),
            1
        );
        let mut db = history_with(
            &[stored(&only)],
            "INSERT INTO codex_state_changes
                VALUES (CAST(X'FFFE' AS TEXT), 'entry:1', 'zz', 1, '{}');",
        );
        assert_eq!(
            read_page(&mut db, "entry:1", true, None, 10),
            Err(HistoryReadError::Unknown)
        );
    }

    #[test]
    fn a_deleted_alias_match_inside_a_discriminator_group_is_a_choice_with_its_mark() {
        // 削除済みの変化の別名一致も、組の相手がいれば Choice。削除の印は残す。
        let mut deleted = entry();
        deleted.state.deleted = true;
        deleted.state.aliases.push(
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap(),
        );
        let mut partner = entry();
        partner.change_id = "change:2".into();
        partner.version = 3;
        partner.state.first =
            Occurrence::from_verified_quote("role.current", "s:1", "一節", "another").unwrap();
        // 組の相手は値も違えておき、候補に入るのは組の判定による場合だけにする。
        partner.state.after = StateValue::Text { text: "別".into() };
        let rows = [
            StateChangeRow::try_from(deleted.clone()).unwrap(),
            StateChangeRow::try_from(partner.clone()).unwrap(),
        ];
        let mut observed = entry().state;
        observed.first =
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap();
        assert_eq!(
            lookup(&rows, &observed),
            Ok(Identity::Choice(vec![
                reference(&deleted),
                reference(&partner)
            ]))
        );
    }

    fn identify_in(
        db: &mut rusqlite::Connection,
        observed: &StateChange,
    ) -> Result<Identity, IdentityError> {
        identify_change(
            &db.transaction().unwrap(),
            "p",
            "entry:1",
            &observed.first,
            &observed.before,
            &observed.after,
        )
    }

    #[test]
    fn identity_refuses_a_stored_non_text_column_as_before() {
        // 対照：列を変えない同じ DB は一致する。
        let row = StateChangeRow::try_from(entry()).unwrap();
        let mut control = history_with(std::slice::from_ref(&row), "");
        assert!(identify_in(&mut control, &entry().state).is_ok());
        for column in ["change_id", "occurrence_key", "state_json"] {
            let extra =
                format!("UPDATE codex_state_changes SET {column} = CAST({column} AS BLOB);");
            let mut db = history_with(std::slice::from_ref(&row), &extra);
            assert_eq!(
                identify_in(&mut db, &entry().state),
                Err(IdentityError::Unknown),
                "{column} が BLOB のとき"
            );
        }
        let mut null_id = history_with(&[row], "UPDATE codex_state_changes SET change_id = NULL;");
        assert_eq!(
            identify_in(&mut null_id, &entry().state),
            Err(IdentityError::Unknown)
        );
    }

    #[test]
    fn reader_shows_a_non_text_state_as_unreadable_and_refuses_a_non_text_number_or_key() {
        let only = change("change:1", occ("role.current", "s:1", "甲", "default"), 0);
        let second = change("change:2", occ("role.current", "s:1", "乙", "default"), 0);
        let rows = [stored(&only), stored(&second)];
        // 対照：型を変えない DB は 2 件とも返る。
        let mut control = history_with(&rows, "");
        let page = read_page(&mut control, "entry:1", true, None, 10).unwrap();
        assert_eq!(numbers(&page), vec!["change:1", "change:2"]);
        // 状態だけが BLOB の行は、その行だけ番号つきの読めない行として末尾に返る。
        let mut blob_state = history_with(
            &rows,
            "UPDATE codex_state_changes SET state_json = CAST(state_json AS BLOB)
             WHERE change_id = 'change:2';",
        );
        let page = read_page(&mut blob_state, "entry:1", true, None, 10).unwrap();
        assert_eq!(numbers(&page), vec!["change:1", "change:2"]);
        assert!(matches!(
            page.items.last(),
            Some(HistoryItem::Unreadable { change_id }) if change_id.as_str() == "change:2"
        ));
        // 番号や鍵が TEXT でない（NULL を含む）行があれば、読み取り全体が失敗する。
        for extra in [
            "UPDATE codex_state_changes SET change_id = CAST(change_id AS BLOB)
             WHERE change_id = 'change:2';",
            "UPDATE codex_state_changes SET occurrence_key = CAST(occurrence_key AS BLOB)
             WHERE change_id = 'change:2';",
            "UPDATE codex_state_changes SET change_id = NULL WHERE change_id = 'change:2';",
        ] {
            let mut db = history_with(&rows, extra);
            assert_eq!(
                read_page(&mut db, "entry:1", true, None, 10),
                Err(HistoryReadError::Unknown),
                "{extra}"
            );
        }
    }

    /// 行ごとに場面が別の項目（頁の境界の試験に使う）。
    fn paged_db(count: usize) -> rusqlite::Connection {
        let rows: Vec<StateChangeRow> = (0..count)
            .map(|n| {
                let mut item = entry();
                item.change_id = format!("change:{n:03}");
                item.state.first = occ("role.current", &format!("s:{n:03}"), "q", "default");
                stored(&item)
            })
            .collect();
        history_with(&rows, "")
    }

    /// 1 頁目を読み、続きの位置を返す（続きがあることが前提）。
    fn first_cursor(
        db: &mut rusqlite::Connection,
        include_deleted: bool,
        limit: usize,
    ) -> HistoryCursor {
        read_page(db, "entry:1", include_deleted, None, limit)
            .unwrap()
            .next
            .expect("more changes than one page")
    }

    /// 件数の境界（1・63・64・65・100・101 行）で、件数を変えて全頁を読んでも各行はちょうど 1 回ずつ返る。
    #[test]
    fn pages_at_the_edges_cover_every_change_once() {
        for count in [1, 63, 64, 65, 100, 101] {
            let mut db = paged_db(count);
            let expected: Vec<String> = (0..count).map(|n| format!("change:{n:03}")).collect();
            for limit in [1, 64, 100] {
                let mut seen = walk(&mut db, true, limit);
                seen.sort();
                assert_eq!(seen, expected, "{count} changes, limit {limit}");
            }
        }
    }

    /// 版の変化は、表示する行でも表示しない（削除済みの）行でも、続きを止める。
    #[test]
    fn a_version_change_makes_a_continuation_stale_for_a_shown_or_hidden_row() {
        for change_id in ["change:02", "change:07"] {
            let mut db = reading_db();
            let cursor = first_cursor(&mut db, false, 2);
            assert!(read_page(&mut db, "entry:1", false, Some(&cursor), 2).is_ok());
            db.execute_batch(&format!(
                "PRAGMA query_only = OFF;
                 UPDATE codex_state_changes SET version = version + 1 WHERE change_id = '{change_id}';
                 PRAGMA query_only = ON;"
            ))
            .unwrap();
            assert_eq!(
                read_page(&mut db, "entry:1", false, Some(&cursor), 2),
                Err(HistoryReadError::StaleCursor),
                "{change_id}"
            );
        }
    }

    /// 読む順が変わると続きは止まる。最初の頁は比べないので、同じ変化の後でも読める。
    #[test]
    fn a_reading_order_change_makes_a_continuation_stale_but_not_the_first_page() {
        let mut db = reading_db();
        let cursor = first_cursor(&mut db, true, 2);
        db.execute_batch(
            "PRAGMA query_only = OFF;
             UPDATE tree_nodes SET sort_order = 'a9' WHERE id = 's:1';
             PRAGMA query_only = ON;",
        )
        .unwrap();
        assert!(read_page(&mut db, "entry:1", true, None, 2).is_ok());
        assert_eq!(
            read_page(&mut db, "entry:1", true, Some(&cursor), 2),
            Err(HistoryReadError::StaleCursor)
        );
    }

    /// 削除の表示の切替は、どちら向きでも続きを止める（指紋に表示の切替を含むため）。
    #[test]
    fn the_deleted_switch_makes_a_continuation_stale_in_both_directions() {
        let mut db = reading_db();
        let shown = first_cursor(&mut db, true, 2);
        let hidden = first_cursor(&mut db, false, 2);
        assert_eq!(
            read_page(&mut db, "entry:1", false, Some(&shown), 2),
            Err(HistoryReadError::StaleCursor)
        );
        assert_eq!(
            read_page(&mut db, "entry:1", true, Some(&hidden), 2),
            Err(HistoryReadError::StaleCursor)
        );
    }

    /// 別の作品の続きは、既存の検査で InvalidCursor になる（並びの比べ方より前）。
    #[test]
    fn a_cursor_from_another_project_is_invalid_not_stale() {
        let mut db = reading_db();
        let mut other = first_cursor(&mut db, true, 2);
        other.project_id = "q".into();
        assert_eq!(
            read_page(&mut db, "entry:1", true, Some(&other), 2),
            Err(HistoryReadError::InvalidCursor)
        );
    }

    /// reading_db を include_deleted = true で 1 頁読んだ続きの指紋。入力の形（版・字の枠・順序）を止める。
    const PINNED_ORDER_FINGERPRINT: &str =
        "09a833f5de6896600f4167c216266a69da11cf9f3c0cc7a1ac74eb39126e30c4";

    /// 同じ状態では同じ指紋になり、続きの位置にも入る。固定の状態の値は定数で止める。
    #[test]
    fn the_order_fingerprint_is_stable_and_pinned_for_the_fixed_state() {
        let mut db = reading_db();
        let first = first_cursor(&mut db, true, 2);
        assert_eq!(first.fingerprint.len(), 64);
        assert!(first.fingerprint.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(
            first_cursor(&mut db, true, 2).fingerprint,
            first.fingerprint
        );
        let second = read_page(&mut db, "entry:1", true, Some(&first), 2).unwrap();
        assert_eq!(
            second.next.expect("more than four changes").fingerprint,
            first.fingerprint
        );
        assert_eq!(first.fingerprint, PINNED_ORDER_FINGERPRINT);
    }

    /// 取引の入口は、取引の中で読み手を直接呼んだ結果と同じ（最初の頁と続きの頁）。
    #[test]
    fn the_transaction_entry_point_reads_the_same_pages_as_the_reader() {
        let mut db = reading_db();
        let first = read_page(&mut db, "entry:1", true, None, 4).unwrap();
        let entry_first =
            read_history_page_in_transaction(&db, "p", "entry:1", true, None, 4).unwrap();
        assert_eq!(entry_first, first);
        let cursor = first
            .next
            .clone()
            .expect("more than four changes are read first");
        let direct = read_page(&mut db, "entry:1", true, Some(&cursor), 4).unwrap();
        let entry_next =
            read_history_page_in_transaction(&db, "p", "entry:1", true, Some(&cursor), 4);
        assert_eq!(entry_next.unwrap(), direct);
    }

    /// 読めない行の版だけを変えても、頁の中身と続きの検査は変わらない。読めない行は番号だけで項目になり、
    /// 指紋にも版を入れないため（読めない行の頁の中身は番号だけで決まる）。
    #[test]
    fn an_unreadable_row_version_alone_leaves_the_page_and_the_continuation() {
        let mut db = reading_db();
        let first = read_page(&mut db, "entry:1", true, None, 8).unwrap();
        let cursor = first
            .next
            .clone()
            .expect("more than eight changes are read first");
        let before = read_page(&mut db, "entry:1", true, Some(&cursor), 2).unwrap();
        assert_eq!(numbers(&before), ["change:08", "change:09"]);
        assert!(matches!(
            before.items.last(),
            Some(HistoryItem::Unreadable { change_id }) if change_id.as_str() == "change:09"
        ));
        let next = before.next.clone().expect("change:10 is still to be read");
        let last = read_page(&mut db, "entry:1", true, Some(&next), 2).unwrap();
        db.execute_batch(
            "PRAGMA query_only = OFF;
             UPDATE codex_state_changes SET version = version + 1 WHERE change_id = 'change:09';
             PRAGMA query_only = ON;",
        )
        .unwrap();
        let version: i64 = db
            .query_row(
                "SELECT version FROM codex_state_changes WHERE change_id = 'change:09'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(version, 2, "the version really changed");
        assert_eq!(read_page(&mut db, "entry:1", true, None, 8), Ok(first));
        assert_eq!(
            read_page(&mut db, "entry:1", true, Some(&cursor), 2),
            Ok(before)
        );
        assert_eq!(
            read_page(&mut db, "entry:1", true, Some(&next), 2),
            Ok(last)
        );
    }

    /// 外向きの JSON の値の鍵を並べて返す（鍵の集合を比べる）。
    fn sorted_keys(value: &Value) -> Vec<&str> {
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        keys
    }

    /// 値の中のどこかに、指定の鍵があるか（オブジェクトと配列を再帰で見る）。
    fn has_key(value: &Value, names: &[&str]) -> bool {
        match value {
            Value::Object(map) => map
                .iter()
                .any(|(key, child)| names.contains(&key.as_str()) || has_key(child, names)),
            Value::Array(items) => items.iter().any(|child| has_key(child, names)),
            _ => false,
        }
    }

    /// 入口を呼び、成功した JSON を値にする（失敗は試験の失敗）。
    fn list_json(
        db: &rusqlite::Connection,
        entry_id: &str,
        include_deleted: bool,
        limit: u32,
        cursor: Option<&str>,
    ) -> Value {
        let text =
            codex_state_history_list(db, "p", entry_id, include_deleted, limit, cursor).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    /// 読み取りだけの入口の正常系：全部が 1 頁に入る時は、頁の鍵が items と nextCursor だけで、続きは null。
    /// 項目の鍵は 3.4 の形（変化と読めない行）。
    #[test]
    fn read_only_list_returns_the_documented_shape_with_a_null_next_cursor_for_a_short_page() {
        let db = reading_db();
        let page = list_json(&db, "entry:1", true, 100, None);
        assert_eq!(sorted_keys(&page), ["items", "nextCursor"]);
        assert!(page["nextCursor"].is_null());
        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), 11);
        let change = &items[0];
        assert_eq!(change["changeId"], "change:02");
        assert_eq!(
            sorted_keys(change),
            [
                "after",
                "before",
                "changeId",
                "deleted",
                "facetKey",
                "kind",
                "placement",
                "sceneId",
                "startUtf16",
                "version",
            ]
        );
        assert_eq!(change["kind"], "change");
        assert_eq!(change["version"], 1);
        assert_eq!(change["deleted"], serde_json::json!(false));
        assert_eq!(change["facetKey"], "role.current");
        assert_eq!(change["sceneId"], "s:3");
        assert_eq!(change["startUtf16"], 9);
        assert_eq!(change["placement"]["kind"], "inReadingOrder");
        assert_eq!(sorted_keys(&change["placement"]), ["kind", "rank"]);
        assert_eq!(change["before"], serde_json::json!({"kind": "unknown"}));
        assert_eq!(change["after"], serde_json::json!({"kind": "ended"}));
        let unreadable: Vec<&Value> = items
            .iter()
            .filter(|item| item["kind"] == "unreadable")
            .collect();
        assert_eq!(unreadable.len(), 2);
        assert_eq!(sorted_keys(unreadable[0]), ["changeId", "kind"]);
    }

    /// 読み取りだけの入口の続き：101 件では、1 頁目（100 件）の nextCursor から 2 頁目（1 件）が読め、
    /// どの変化も 1 回ずつ返る。
    #[test]
    fn read_only_list_continues_past_one_hundred_items_and_returns_each_change_once() {
        let db = paged_db(101);
        let first = list_json(&db, "entry:1", true, 100, None);
        let cursor = first["nextCursor"]
            .as_str()
            .expect("the continuation is a JSON string");
        let second = list_json(&db, "entry:1", true, 100, Some(cursor));
        assert!(second["nextCursor"].is_null());
        let mut ids: Vec<String> = Vec::new();
        for page in [&first, &second] {
            for item in page["items"].as_array().unwrap() {
                ids.push(item["changeId"].as_str().unwrap().to_owned());
            }
        }
        ids.sort();
        let expected: Vec<String> = (0..101).map(|n| format!("change:{n:03}")).collect();
        assert_eq!(ids, expected);
    }

    /// 件数：0・101・u32::MAX は丸めずに InvalidArgument。1 と 100 は通る。
    #[test]
    fn read_only_list_refuses_a_limit_outside_one_to_one_hundred_instead_of_clamping_it() {
        let db = reading_db();
        for limit in [0, 101, u32::MAX] {
            assert_eq!(
                codex_state_history_list(&db, "p", "entry:1", true, limit, None),
                Err(StateHistoryListError::InvalidArgument),
                "limit {limit}"
            );
        }
        for limit in [1, 100] {
            assert!(
                codex_state_history_list(&db, "p", "entry:1", true, limit, None).is_ok(),
                "limit {limit}"
            );
        }
    }

    /// ID：空・空白だけ・制御文字・257 バイトの projectId／entryId は InvalidArgument。
    /// 256 バイトは有効な ID なので、項目が無いだけの EntryNotFound になる。
    #[test]
    fn read_only_list_refuses_ids_that_are_not_valid_state_ids() {
        let db = reading_db();
        let too_long = "x".repeat(257);
        let invalid = [
            ("", "entry:1"),
            ("   ", "entry:1"),
            ("p\u{7}", "entry:1"),
            ("p", ""),
            ("p", "entry:1\n"),
            (too_long.as_str(), "entry:1"),
            ("p", too_long.as_str()),
        ];
        for (project, entry) in invalid {
            assert_eq!(
                codex_state_history_list(&db, project, entry, true, 10, None),
                Err(StateHistoryListError::InvalidArgument),
                "{project:?} / {entry:?}"
            );
        }
        let longest = "y".repeat(256);
        assert_eq!(
            codex_state_history_list(&db, &longest, "entry:1", true, 10, None),
            Err(StateHistoryListError::EntryNotFound)
        );
    }

    /// カーソル：4097 バイトは読まずに拒む。JSON でない・版が 2・未知の項目（外側と位置の中）・
    /// 指紋が 63 桁か大文字・別作品のカーソル・未読の位置に未知の項目は、どれも InvalidCursor。
    /// 入口が書いた正しいカーソルは通る。
    #[test]
    fn read_only_list_refuses_bad_cursors_as_invalid_cursor() {
        let db = paged_db(101);
        let first = list_json(&db, "entry:1", true, 100, None);
        let good: Value = serde_json::from_str(first["nextCursor"].as_str().unwrap()).unwrap();
        let read =
            |text: &str| codex_state_history_list(&db, "p", "entry:1", true, 100, Some(text));
        assert!(
            read(good.to_string().as_str()).is_ok(),
            "a cursor the list wrote is accepted"
        );
        let edited = |edit: &dyn Fn(&mut Value)| {
            let mut value = good.clone();
            edit(&mut value);
            value.to_string()
        };
        let cases = [
            ("4097 bytes", "a".repeat(STATE_HISTORY_MAX_CURSOR_BYTES + 1)),
            ("not json", "not json".to_owned()),
            (
                "version 2",
                edited(&|v| v["version"] = serde_json::json!(2)),
            ),
            (
                "unknown top-level field",
                edited(&|v| v["extra"] = serde_json::json!(1)),
            ),
            (
                "unknown field in a placed position",
                edited(&|v| v["position"]["extra"] = serde_json::json!(1)),
            ),
            (
                "fingerprint of 63 digits",
                edited(&|v| v["fingerprint"] = serde_json::json!("0".repeat(63))),
            ),
            (
                "fingerprint in upper case",
                edited(&|v| v["fingerprint"] = serde_json::json!("A".repeat(64))),
            ),
            (
                "another project's cursor",
                edited(&|v| {
                    v["projectId"] = serde_json::json!("q");
                    v["entryId"] = serde_json::json!("entry:3");
                }),
            ),
            (
                "unknown field in an unreadable position",
                serde_json::json!({
                    "version": 1,
                    "projectId": "p",
                    "entryId": "entry:1",
                    "fingerprint": "0".repeat(64),
                    "position": {"kind": "unreadable", "changeId": "change:01", "extra": 1}
                })
                .to_string(),
            ),
        ];
        for (name, text) in cases {
            assert_eq!(
                read(text.as_str()),
                Err(StateHistoryListError::InvalidCursor),
                "{name}"
            );
        }
    }

    /// 未知の項目は、続きの指定の外側と位置（内部タグの enum）の両方で serde が拒む（3.3 の確認）。
    #[test]
    fn the_cursor_wire_types_refuse_unknown_fields_at_both_levels() {
        let placed = serde_json::json!({
            "kind": "placed",
            "facetKey": "role.current",
            "sceneId": "s:1",
            "startUtf16": 0,
            "changeId": "change:01"
        });
        assert!(serde_json::from_value::<WirePosition>(placed.clone()).is_ok());
        let mut extra = placed.clone();
        extra["extra"] = serde_json::json!(1);
        assert!(
            serde_json::from_value::<WirePosition>(extra).is_err(),
            "placed"
        );
        let unreadable = serde_json::json!({"kind": "unreadable", "changeId": "change:01"});
        assert!(serde_json::from_value::<WirePosition>(unreadable.clone()).is_ok());
        let mut extra = unreadable;
        extra["extra"] = serde_json::json!(1);
        assert!(
            serde_json::from_value::<WirePosition>(extra).is_err(),
            "unreadable"
        );
        let wire = serde_json::json!({
            "version": 1,
            "projectId": "p",
            "entryId": "entry:1",
            "fingerprint": "0".repeat(64),
            "position": placed,
            "extra": 1
        });
        assert!(
            serde_json::from_value::<WireCursor>(wire).is_err(),
            "top level"
        );
    }

    /// 版の変化・読む順の変化の後に、古い続きで読むと StaleCursor（I1a の試験と同じ操作）。最初の頁は読める。
    #[test]
    fn read_only_list_reports_a_stale_continuation_after_a_version_or_reading_order_change() {
        for change_id in ["change:02", "change:07"] {
            let db = reading_db();
            let first = list_json(&db, "entry:1", false, 2, None);
            let cursor = first["nextCursor"].as_str().unwrap().to_owned();
            assert!(
                codex_state_history_list(&db, "p", "entry:1", false, 2, Some(cursor.as_str()))
                    .is_ok()
            );
            db.execute_batch(&format!(
                "PRAGMA query_only = OFF;
                 UPDATE codex_state_changes SET version = version + 1 WHERE change_id = '{change_id}';
                 PRAGMA query_only = ON;"
            ))
            .unwrap();
            assert_eq!(
                codex_state_history_list(&db, "p", "entry:1", false, 2, Some(cursor.as_str())),
                Err(StateHistoryListError::StaleCursor),
                "{change_id}"
            );
            assert!(codex_state_history_list(&db, "p", "entry:1", false, 2, None).is_ok());
        }
        let db = reading_db();
        let first = list_json(&db, "entry:1", true, 2, None);
        let cursor = first["nextCursor"].as_str().unwrap().to_owned();
        assert!(
            codex_state_history_list(&db, "p", "entry:1", true, 2, Some(cursor.as_str())).is_ok()
        );
        db.execute_batch(
            "PRAGMA query_only = OFF;
             UPDATE tree_nodes SET sort_order = 'a9' WHERE id = 's:1';
             PRAGMA query_only = ON;",
        )
        .unwrap();
        assert_eq!(
            codex_state_history_list(&db, "p", "entry:1", true, 2, Some(cursor.as_str())),
            Err(StateHistoryListError::StaleCursor)
        );
        assert!(codex_state_history_list(&db, "p", "entry:1", true, 2, None).is_ok());
    }

    /// 存在しない項目と別作品の項目は、同じ EntryNotFound（区別しない）。
    #[test]
    fn read_only_list_answers_a_missing_entry_and_another_projects_entry_the_same_way() {
        let db = reading_db();
        let missing = codex_state_history_list(&db, "p", "entry:9", true, 10, None);
        let other_project = codex_state_history_list(&db, "p", "entry:3", true, 10, None);
        assert_eq!(missing, Err(StateHistoryListError::EntryNotFound));
        assert_eq!(other_project, missing);
    }

    /// 出力に quoteDigest・quote・aliases のキーは無い（3.4 の訂正）。別名のある変化（change:06）を含む頁で確かめる。
    #[test]
    fn read_only_list_output_has_no_quote_digest_quote_or_aliases_keys() {
        let db = reading_db();
        let text = codex_state_history_list(&db, "p", "entry:1", true, 100, None).unwrap();
        assert!(
            text.contains("change:06"),
            "the page holds the change with an alias"
        );
        let page: Value = serde_json::from_str(&text).unwrap();
        assert!(!has_key(&page, &["quoteDigest", "quote", "aliases"]));
        assert!(
            !text.contains("quoteDigest") && !text.contains("aliases") && !text.contains("sha256:")
        );
    }

    /// 読み取りだけ：query_only = ON の同じ接続で入口を呼んでも total_changes は変わらず、query_only を外さずに
    /// 書込みを 1 つ試すと SQLITE_READONLY で失敗する（ガードの確認）。試験の後に query_only を OFF に戻す。
    #[test]
    fn k3_2_読み取りだけ_query_only_の接続で入口を呼んでも_total_changes_は変わらない() {
        let db = reading_db();
        db.execute_batch("PRAGMA query_only = ON;").unwrap();
        let before = db.total_changes();
        let text = codex_state_history_list(&db, "p", "entry:1", true, 100, None).unwrap();
        assert!(text.contains("change:02"), "the read returned the rows");
        assert_eq!(
            db.total_changes(),
            before,
            "the read must not change any row"
        );
        let write = db.execute(
            "UPDATE codex_state_changes SET version = version + 1 WHERE change_id = 'change:02'",
            [],
        );
        assert!(
            matches!(&write, Err(rusqlite::Error::SqliteFailure(error, _)) if error.code == rusqlite::ErrorCode::ReadOnly),
            "a write under query_only must fail with SQLITE_READONLY: {write:?}"
        );
        assert_eq!(
            db.total_changes(),
            before,
            "the refused write changed nothing"
        );
        db.execute_batch("PRAGMA query_only = OFF;").unwrap();
    }

    /// 取引の中の接続では、入口は読まずに Unavailable になる（doc comment の前提の確認）。
    #[test]
    fn list_on_a_connection_inside_a_transaction_is_unavailable_not_a_partial_read() {
        let mut db = reading_db();
        let tx = db.transaction().unwrap();
        assert_eq!(
            codex_state_history_list(&tx, "p", "entry:1", true, 10, None),
            Err(StateHistoryListError::Unavailable)
        );
    }

    /// 計測（手動）。項目の行数を 1・100・1000・2000 にして、1 頁目と中間の頁を 3 回ずつ計る。
    /// 中間の頁は、頁数の半分の番号（0 始まり）の頁。2 頁未満の項目には中間の頁がない。
    /// 本番は change_id に一意の索引がある（codex_state_v56.sql の主キー）。試験の表には無いので、
    /// 索引ありを主に、索引なしを参考に計る。時間では assert しない。走らせ方は `-- --ignored --nocapture`。
    #[test]
    #[ignore]
    fn measure_history_page_time_by_row_count() {
        fn min_and_median(mut millis: Vec<f64>) -> (f64, f64) {
            millis.sort_by(f64::total_cmp);
            (millis[0], millis[millis.len() / 2])
        }
        for indexed in [true, false] {
            for count in [1, 100, 1000, 2000] {
                let db = paged_db(count);
                if indexed {
                    db.execute_batch(
                        "PRAGMA query_only = OFF;
                         CREATE UNIQUE INDEX by_change ON codex_state_changes(change_id);
                         PRAGMA query_only = ON;",
                    )
                    .unwrap();
                }
                let page_of = |cursor: Option<&HistoryCursor>| {
                    read_history_page_in_transaction(&db, "p", "entry:1", false, cursor, 100)
                        .unwrap()
                };
                let timed = |cursor: Option<&HistoryCursor>| {
                    let started = std::time::Instant::now();
                    let items = page_of(cursor).items.len();
                    (started.elapsed().as_secs_f64() * 1000.0, items)
                };
                let pages = count.div_ceil(100);
                let mut to_middle: Option<HistoryCursor> = None;
                if pages >= 2 {
                    for _ in 0..pages / 2 {
                        to_middle = page_of(to_middle.as_ref()).next;
                    }
                }
                let first: Vec<(f64, usize)> = (0..3).map(|_| timed(None)).collect();
                assert!(first.iter().all(|(_, items)| *items == count.min(100)));
                let first_ms: Vec<f64> = first.iter().map(|(ms, _)| *ms).collect();
                let (first_min, first_median) = min_and_median(first_ms.clone());
                let middle = if pages >= 2 {
                    let runs: Vec<(f64, usize)> =
                        (0..3).map(|_| timed(to_middle.as_ref())).collect();
                    assert!(runs.iter().all(|(_, items)| *items == 100));
                    let ms: Vec<f64> = runs.iter().map(|(ms, _)| *ms).collect();
                    let (min, median) = min_and_median(ms.clone());
                    format!("middle_min_ms={min:.1} middle_median_ms={median:.1} middle_runs_ms={ms:.1?}")
                } else {
                    "middle=該当なし".to_owned()
                };
                println!(
                    "MEASURE indexed={indexed} rows={count} first_min_ms={first_min:.1} first_median_ms={first_median:.1} first_runs_ms={first_ms:.1?} {middle}"
                );
            }
        }
    }

    #[test]
    fn unkeyable_observation_is_refused_before_matching() {
        let bad = Occurrence {
            discriminator: String::new(),
            ..entry().state.first
        };
        let (unknown, ended) = (StateValue::Unknown {}, StateValue::Ended {});
        assert!(bad.key().is_err());
        assert!(validate_observation(&bad, &unknown, &ended).is_err());
    }

    #[test]
    fn unchanged_values_are_refused_before_matching() {
        let keyed = entry().state.first;
        let (unknown, text) = (
            StateValue::Unknown {},
            StateValue::Text { text: "x".into() },
        );
        assert!(validate_observation(&keyed, &unknown, &unknown).is_err());
        assert!(validate_observation(&keyed, &text, &text).is_err());
    }

    #[test]
    fn keyed_observation_with_a_changed_value_is_accepted() {
        let keyed = entry().state.first;
        let (unknown, ended) = (StateValue::Unknown {}, StateValue::Ended {});
        assert!(validate_observation(&keyed, &unknown, &ended).is_ok());
    }

    #[test]
    fn a_cursor_from_another_project_is_refused_even_for_the_same_entry() {
        let mut db = reading_db();
        let first = read_page(&mut db, "entry:1", true, None, 2).unwrap();
        let cursor = first.next.expect("more than two changes are read first");
        // 対照：同じ案件の続きは読める。
        assert!(read_page(&mut db, "entry:1", true, Some(&cursor), 2).is_ok());
        // 項目は同じでも、案件の違う続きは拒む。
        let mut other_project = cursor.clone();
        other_project.project_id = "q".into();
        assert_eq!(
            read_page(&mut db, "entry:1", true, Some(&other_project), 2),
            Err(HistoryReadError::InvalidCursor)
        );
    }

    #[test]
    fn a_non_utf8_key_on_the_64th_row_keeps_the_page_boundary_whole() {
        // 鍵はバイト順に並ぶ。UTF-8 の鍵は 0xFF で始まらないので、0xFF で始まる TEXT の鍵は末尾に並ぶ。
        // 読める 63 件の次の 64 件目（0xFF01）が頁の境目になり、その後ろに 10 件続く。
        let rows: Vec<StateChangeRow> = (0..63)
            .map(|n| {
                stored(&change(
                    &format!("change:{n:02}"),
                    occ("role.current", &format!("s:{n:02}"), "q", "default"),
                    0,
                ))
            })
            .collect();
        let extra: String = (1..=11)
            .map(|n| {
                format!(
                    "INSERT INTO codex_state_changes VALUES
                        ('bad:{:02}', 'entry:1', CAST(X'FF{n:02X}' AS TEXT), 1, '{{}}');",
                    n - 1
                )
            })
            .collect();
        let mut db = history_with(&rows, &extra);
        let all = walk(&mut db, true, 100);
        assert_eq!(all.len(), 74);
        let mut unique = all.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), 74, "every change is read exactly once");
        // 読めない行は番号つきで末尾に、番号の順に返る。
        let tail: Vec<String> = (0..11).map(|n| format!("bad:{n:02}")).collect();
        assert_eq!(all[63..], tail[..]);
        // 頁の大きさを変えても同じ並び。
        for limit in [1, 7, 64, 65] {
            assert_eq!(walk(&mut db, true, limit), all, "limit {limit}");
        }
    }
}
