//! 「未確定の固有名詞候補」抽出コマンド。
//!
//! 本文(全シーン)を lindera で形態素解析し、**固有名詞 (`pos_major=="名詞"`
//! かつ `pos_sub1=="固有名詞"`)** のうち、既存 Codex の name/alias に無いものを
//! 候補として返す。形態素=決定的な全件列挙、後段の LLM 判定/受理 UI=意味判断、
//! という分業の前半 (B1)。日本語プロジェクト専用 (UniDic 依存)。
//!
//! 戻り値はあくまで候補。自動で Codex には書かない (受理/却下は UI 側)。

use std::collections::{HashMap, HashSet};

#[cfg(test)]
use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use grimodex_db::Database;
#[cfg(test)]
use grimodex_lint::morph::MorphToken;
use rusqlite::{params, Connection};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::chunker::{extract_candidate_ai_text, extract_paragraph_texts};
use crate::entity_seeds::{
    extract_codex_entity_seeds_for_legacy, CanonicalRangeV1, DeterministicEntitySeedV1,
    EntitySeedCanonicalSourceV1, ExtractCodexEntitySeedsRequestV1,
    ExtractCodexEntitySeedsResponseV1, SegmentCache, ENTITY_SEED_NORMALIZER_VERSION_V1,
    ENTITY_SEED_SCHEMA_VERSION_V1,
};

/// UI に返す未確定固有名詞候補。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexCandidate {
    /// 代表表層形 (読書順で最初に出現したときの surface)。
    pub surface: String,
    /// UniDic 語彙素。空なら surface で埋める。
    pub lemma: String,
    /// プロジェクト全体での総出現数。
    pub count: usize,
    /// 読書順で最初に出現したシーン (初出シーンへのジャンプ用)。
    pub first_scene_id: String,
    /// 初出箇所の周辺一文。
    pub context: String,
    pub for_ai: Option<CandidateForAi>,
}

/// Codex の言及を除いた本文での評価用の出現。
#[derive(Debug, Clone, serde::Serialize)]
pub struct CandidateForAi {
    pub surface: String,
    pub lemma: String,
    pub count: usize,
    pub context: String,
}

impl From<&DeterministicEntitySeedV1> for CandidateForAi {
    fn from(seed: &DeterministicEntitySeedV1) -> Self {
        Self {
            surface: seed.legacy_surface().to_string(),
            lemma: seed.legacy_lemma().to_string(),
            count: seed.legacy_count(),
            context: seed.legacy_context().to_string(),
        }
    }
}

/// tree_nodes の 1 行 (読書順 DFS 用の最小情報)。
struct NodeRow {
    id: String,
    parent_id: Option<String>,
    node_type: String,
    sort_order: String,
    content: Option<String>,
}

/// DB phase で固定する候補抽出入力。CPU phase はこの row snapshot だけを読む。
struct CandidateDbRows {
    nodes: Vec<NodeRow>,
    known: HashSet<String>,
}

/// 照合キー正規化。trim → NFC → ASCII 小文字化 (A–Z のみ a–z へ)。NFC を挟むのは、
/// 固有名詞が NFC/NFD (例: 濁点付き仮名や macOS 由来の分解形) で揺れても重複検出が
/// 外れないようにするため。
/// **フロントの `candidateKey` (codexCandidates.ts) と必ず同じ規則に保つこと**
/// (ズレると Rust が出した候補をクライアントが誤って消す/残す)。
///
/// 小文字化を ASCII に限定する理由: 候補生成は日本語プロジェクト専用で固有名詞は
/// 実質 ASCII 折り畳み可能だが、Unicode のフル小文字化は特殊ケース (トルコ語の
/// 点付き/点なし I・末尾シグマ等) で Rust の `char::to_lowercase` と JS の
/// `String.prototype.toLowerCase` が一致する保証がない。両ランタイムで確実に同一な
/// ASCII 折り畳みに絞ることで、受理/却下キーのズレを構造的に防ぐ。
fn normalize_name(s: &str) -> String {
    s.trim()
        .nfc()
        .map(|c| {
            if c.is_ascii_uppercase() {
                c.to_ascii_lowercase()
            } else {
                c
            }
        })
        .collect()
}

/// codex_entries.aliases (JSON 文字列 `["a","b"]`) を配列へ。壊れていれば空。
fn parse_aliases(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

/// ProseMirror JSON 本文を平文へ (段落のみ。sceneBeat 等のプロンプトは除外)。
fn plaintext_of(content_json: &str) -> String {
    if content_json.trim().is_empty() {
        return String::new();
    }
    match serde_json::from_str::<Value>(content_json) {
        Ok(doc) => extract_paragraph_texts(&doc).join("\n"),
        Err(_) => String::new(),
    }
}

/// tree をツリー DFS して **読書順** の (scene_id, content_json) 列を返す。
///
/// フロントの `computeGlobalSceneOrder` (phaseResolver.ts) と同じ規則:
/// 兄弟は sort_order 文字列の辞書順、folder は再帰、scene は leaf、note は除外。
/// フラットな `ORDER BY sort_order` は別フォルダの兄弟を混ぜるため不可。
fn reading_order_scenes(nodes: &[NodeRow]) -> Vec<(String, String)> {
    let mut children: HashMap<Option<String>, Vec<usize>> = HashMap::new();
    for (i, n) in nodes.iter().enumerate() {
        children.entry(n.parent_id.clone()).or_default().push(i);
    }
    for group in children.values_mut() {
        group.sort_by(|&a, &b| {
            nodes[a]
                .sort_order
                .cmp(&nodes[b].sort_order)
                .then_with(|| nodes[a].id.cmp(&nodes[b].id))
        });
    }

    let mut out: Vec<(String, String)> = Vec::new();
    let mut visited: HashSet<usize> = HashSet::new();
    walk_reading_order(&None, nodes, &children, &mut visited, &mut out);
    out
}

fn walk_reading_order(
    parent: &Option<String>,
    nodes: &[NodeRow],
    children: &HashMap<Option<String>, Vec<usize>>,
    visited: &mut HashSet<usize>,
    out: &mut Vec<(String, String)>,
) {
    let Some(idxs) = children.get(parent) else {
        return;
    };
    for &i in idxs {
        // データ不整合 (循環参照) で無限再帰しないようガード。
        if !visited.insert(i) {
            continue;
        }
        let n = &nodes[i];
        match n.node_type.as_str() {
            "scene" => out.push((n.id.clone(), n.content.clone().unwrap_or_default())),
            "folder" => walk_reading_order(&Some(n.id.clone()), nodes, children, visited, out),
            // note 等は読書順に含めない。
            _ => {}
        }
    }
}

/// `plain` 内の `[byte_start, byte_end)` を含む周辺一文を返す (LLM 文脈用)。
/// 文境界 (。！？!?改行) まで広げ、長すぎる場合は前後 `RADIUS` 文字でクランプ。
/// char 単位で走査するのでバイト境界 panic を起こさない。範囲外オフセットは丸める。
#[cfg(test)]
fn context_window(plain: &str, byte_start: usize, byte_end: usize) -> String {
    const RADIUS: usize = 50;
    const TERMINATORS: [char; 6] = ['。', '！', '？', '!', '?', '\n'];

    let chars: Vec<(usize, char)> = plain.char_indices().collect();
    if chars.is_empty() {
        return String::new();
    }
    // start_ci / end_ci: byte_start/byte_end 以上の最初の char index。
    let start_ci = chars
        .iter()
        .position(|&(b, _)| b >= byte_start)
        .unwrap_or(chars.len());
    let end_ci = chars
        .iter()
        .position(|&(b, _)| b >= byte_end)
        .unwrap_or(chars.len());

    // 左へ: 直前文字が終端 or RADIUS 超過まで。
    let mut l = start_ci;
    while l > 0 {
        let (_, c) = chars[l - 1];
        if TERMINATORS.contains(&c) || start_ci.saturating_sub(l - 1) > RADIUS {
            break;
        }
        l -= 1;
    }
    // 右へ: 終端文字を含めて 1 つ先まで or RADIUS 超過まで。
    let mut r = end_ci;
    while r < chars.len() {
        let (_, c) = chars[r];
        r += 1;
        if TERMINATORS.contains(&c) || r.saturating_sub(end_ci) >= RADIUS {
            break;
        }
    }

    let lb = chars.get(l).map(|&(b, _)| b).unwrap_or(0);
    let rb = chars.get(r).map(|&(b, _)| b).unwrap_or(plain.len());
    plain.get(lb..rb).unwrap_or("").trim().to_string()
}

/// 形態素解析済みの 1 シーン: (scene_id, NFC 正規化済み平文, 固有名詞含む全トークン,
/// 既知 Codex 名の出現スパン `[start, end)`)。`aggregate_candidates` の入力単位。
#[cfg(test)]
type SceneTokens = (String, String, Vec<MorphToken>, Vec<(usize, usize)>);

/// `[byte_start, byte_end)` が既知 Codex 名の出現スパン (`spans`) のいずれかに
/// **完全に包含される**か。包含 = その固有名詞トークンは既知名の一部 (lindera が
/// 既知名を過分割して生じたフラグメント) なので候補から落とす。より長い別語
/// (スパンを跨ぐ・はみ出すトークン) は包含されないので残る。
#[cfg(test)]
fn is_fragment_of_known_name(spans: &[(usize, usize)], byte_start: usize, byte_end: usize) -> bool {
    spans.iter().any(|&(s, e)| s <= byte_start && byte_end <= e)
}

/// 読書順に並んだ (scene_id, plain, tokens, name_spans) から固有名詞を集約し、既知
/// Codex 名を差し引いて候補を返す。初出箇所の周辺一文を context に詰める。
/// `name_spans` は本文中で既知 Codex 名 (name/alias) が出現したバイト範囲で、ここに
/// 完全包含される固有名詞トークン (例: 既存「桜井」が `桜`+`井` に分割された `桜`、
/// 「山田太郎」が `山田`+`太郎` に分割された各片) は候補にしない。これにより
/// 「Codex 項目の一部 (一文字) が未確定候補に出る」過分割リークを防ぐ。
/// 純ロジック (DB/lindera 非依存) なのでテスト可能。
#[cfg(test)]
fn aggregate_candidates(
    scenes: &[SceneTokens],
    known: &HashSet<String>,
    min_count: usize,
) -> Vec<CodexCandidate> {
    struct Agg {
        surface: String,
        lemma: String,
        count: usize,
        first_scene_idx: usize,
        first_scene_id: String,
        first_token_idx: usize,
        context: String,
    }

    let mut map: HashMap<String, Agg> = HashMap::new();
    for (scene_idx, (scene_id, plain, tokens, name_spans)) in scenes.iter().enumerate() {
        for (tok_idx, t) in tokens.iter().enumerate() {
            if t.pos_major != "名詞" || t.pos_sub1 != "固有名詞" {
                continue;
            }
            // 既知 Codex 名の出現範囲に丸ごと収まる固有名詞は、その既知名が形態素解析で
            // 過分割されて出た「一部」なので候補にしない (一文字フラグメントの主因)。
            if is_fragment_of_known_name(name_spans, t.byte_start, t.byte_end) {
                continue;
            }
            let key = normalize_name(&t.surface);
            if key.is_empty() || known.contains(&key) {
                continue;
            }
            // 読書順で走査しているので、最初に挿入された時が初出。
            map.entry(key).or_insert_with(|| Agg {
                surface: t.surface.clone(),
                lemma: if t.lemma.is_empty() {
                    t.surface.clone()
                } else {
                    t.lemma.clone()
                },
                count: 0,
                first_scene_idx: scene_idx,
                first_scene_id: scene_id.clone(),
                first_token_idx: tok_idx,
                context: context_window(plain, t.byte_start, t.byte_end),
            });
            // unwrap 不可避を避けるため再取得して加算。
            if let Some(agg) = map.get_mut(&normalize_name(&t.surface)) {
                agg.count += 1;
            }
        }
    }

    let mut aggs: Vec<Agg> = map.into_values().filter(|a| a.count >= min_count).collect();
    // 出現数 desc → 初出シーン順 asc → シーン内トークン順 asc → surface で決定化。
    aggs.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.first_scene_idx.cmp(&b.first_scene_idx))
            .then_with(|| a.first_token_idx.cmp(&b.first_token_idx))
            .then_with(|| a.surface.cmp(&b.surface))
    });
    aggs.into_iter()
        .map(|a| CodexCandidate {
            surface: a.surface,
            lemma: a.lemma,
            count: a.count,
            first_scene_id: a.first_scene_id,
            context: a.context,
            for_ai: None,
        })
        .collect()
}

/// 既知名パターンから ASCII 大小無視の aho-corasick を構築 (空なら None)。
/// `ascii_case_insensitive` なので本文を小文字化せずに走査でき、返るバイトオフセットが
/// 本文の char 境界と一致する (UTF-16 変換も不要)。パターン (= 正規化済み `known`) も
/// 走査対象の本文も NFC に寄せてあるので合成/分解形の揺れで取りこぼさない。
///
/// マスクは best-effort: 構築失敗時は None を返して**マスク無し**に縮退するが、その場合
/// 過分割フラグメントが再び候補に漏れる (本コマンドが直す当の不具合) ので、握り潰さず
/// warn ログを残して原因を追えるようにする。実際には codex 名規模で AC 構築が失敗する
/// ことはまず無い。
#[cfg(test)]
fn build_name_matcher(patterns: &[String]) -> Option<AhoCorasick> {
    if patterns.is_empty() {
        return None;
    }
    match AhoCorasickBuilder::new()
        .ascii_case_insensitive(true)
        .match_kind(MatchKind::Standard)
        .build(patterns)
    {
        Ok(ac) => Some(ac),
        Err(e) => {
            tracing::warn!(
                error = %e,
                pattern_count = patterns.len(),
                "[codex_candidates] 既知名マッチャ構築に失敗; フラグメントマスク無効化"
            );
            None
        }
    }
}

/// 本文 `plain` 内で既知 Codex 名 (AC) が出現したバイトスパン `[start, end)` を集める。
/// `find_overlapping_iter` で重なりも全部拾う (短い別名と長い名前が入れ子でも両方マスク)。
#[cfg(test)]
fn name_occurrence_spans(plain: &str, matcher: Option<&AhoCorasick>) -> Vec<(usize, usize)> {
    match matcher {
        Some(ac) if !plain.is_empty() => ac
            .find_overlapping_iter(plain)
            .map(|m| (m.start(), m.end()))
            .collect(),
        _ => Vec::new(),
    }
}

fn load_project_nodes(conn: &Connection, project_id: &str) -> anyhow::Result<Vec<NodeRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, parent_id, node_type, sort_order, content
           FROM tree_nodes
          WHERE project_id = ?",
    )?;
    let rows = stmt.query_map(params![project_id], |row| {
        Ok(NodeRow {
            id: row.get(0)?,
            parent_id: row.get(1)?,
            node_type: row.get(2)?,
            sort_order: row.get(3)?,
            content: row.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 既知 Codex 名を正規化キー集合 (`normalize_name` = trim + NFC + ASCII 小文字化) で返す。
/// 用途は 2 つ: (1) 固有名詞トークンの**完全一致**除外、(2) 本文マスク用 aho-corasick の
/// パターン。どちらも NFC 済みなので、NFC に寄せた本文と合成/分解形の揺れなく突合できる。
fn load_known_codex_names(conn: &Connection, project_id: &str) -> anyhow::Result<HashSet<String>> {
    let mut stmt =
        conn.prepare("SELECT name, COALESCE(aliases, '') FROM codex_entries WHERE project_id = ?")?;
    let rows = stmt.query_map(params![project_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut known: HashSet<String> = HashSet::new();
    for r in rows {
        let (name, aliases_json) = r?;
        let n = normalize_name(&name);
        if !n.is_empty() {
            known.insert(n);
        }
        for alias in parse_aliases(&aliases_json) {
            let a = normalize_name(&alias);
            if !a.is_empty() {
                known.insert(a);
            }
        }
    }
    Ok(known)
}

/// DB phase: language gate・scene snapshot・known-name snapshot を単一 connection
/// lock 内で取得する。戻った後は形態素解析が終わるまで DB lock を一切保持しない。
fn load_candidate_inputs(
    db: &Database,
    project_id: &str,
) -> anyhow::Result<Option<CandidateDbRows>> {
    db.with_conn(|conn| {
        let language: Option<String> = conn
            .query_row(
                "SELECT language FROM projects WHERE id = ?",
                params![project_id],
                |row| row.get(0),
            )
            .ok();
        if language.unwrap_or_else(|| "ja".to_string()) != "ja" {
            return Ok(None);
        }

        let nodes = load_project_nodes(conn, project_id)?;
        let known = load_known_codex_names(conn, project_id)?;
        Ok(Some(CandidateDbRows { nodes, known }))
    })
}

/// 本文中の未知 (Codex 未登録) 固有名詞候補を抽出する。
///
/// `min_count` 未満の出現はノイズ (誤判定・一回限りの語) として除外する
/// (既定 2)。日本語以外のプロジェクトは空を返す。
pub fn extract_codex_candidates(
    db: &Database,
    project_id: &str,
    min_count: Option<usize>,
) -> anyhow::Result<Vec<CodexCandidate>> {
    let min_count = min_count.unwrap_or(2).max(1);

    // フェーズ 1 (DB connection lock 保持は最小): DB から読書順シーンと既知名だけ
    // 取り出す。形態素解析 (CPU バウンド) は lock の**外**で行い、大規模
    // プロジェクトで DB アクセス全体をブロックしない。
    let Some(CandidateDbRows { nodes, known }) = load_candidate_inputs(db, project_id)? else {
        return Ok(Vec::new());
    };
    // DFS 並べ替えも connection lock 解放後に行う。
    let scenes = reading_order_scenes(&nodes);

    // フェーズ 2 (DB lock 外): 保存済み Scene を canonical source view へ投影し、
    // workspace 非依存の Entity Seed core を compatibility adapter として呼ぶ。
    let mut sources = Vec::with_capacity(scenes.len());
    let mut replacements = Vec::new();
    for (scene_id, content_json) in scenes {
        let text = plaintext_of(&content_json);
        if let Some(ai_text) = ai_replacement(&content_json, &text)? {
            replacements.push((sources.len(), ai_text));
        }
        let text_utf16 = u32::try_from(text.encode_utf16().count())
            .map_err(|_| anyhow::anyhow!("scene {scene_id} text exceeds the UTF-16 range limit"))?;
        sources.push(EntitySeedCanonicalSourceV1 {
            source_ref: scene_id.clone(),
            document_ref: scene_id,
            document_range: CanonicalRangeV1 {
                start: 0,
                end: text_utf16,
            },
            text,
        });
    }

    let mut request = ExtractCodexEntitySeedsRequestV1 {
        schema_version: ENTITY_SEED_SCHEMA_VERSION_V1,
        normalizer_version: ENTITY_SEED_NORMALIZER_VERSION_V1.to_string(),
        language: "ja".to_string(),
        minimum_occurrence_count: u32::try_from(min_count).unwrap_or(u32::MAX),
        sources,
    };
    let mut cache = (!replacements.is_empty()).then(SegmentCache::default);
    let response = extract_codex_entity_seeds_for_legacy(&request, &known, cache.as_mut())?;
    let ai = extract_ai_seeds(&mut request, &known, replacements, cache.as_mut());
    Ok(assemble_candidates(response, ai))
}

fn ai_replacement(content_json: &str, text: &str) -> anyhow::Result<Option<String>> {
    // 平文の言及は必ず @ で始まる。地の文の @ や場面の言及だけなら再解析しない。
    if !text.contains('@') {
        return Ok(None);
    }
    let ai_text = extract_candidate_ai_text(&serde_json::from_str(content_json)?);
    Ok((ai_text != text).then_some(ai_text))
}

fn extract_ai_seeds(
    request: &mut ExtractCodexEntitySeedsRequestV1,
    known: &HashSet<String>,
    replacements: Vec<(usize, String)>,
    cache: Option<&mut SegmentCache>,
) -> Option<anyhow::Result<ExtractCodexEntitySeedsResponseV1>> {
    if replacements.is_empty() {
        return None;
    }
    for (index, text) in replacements {
        let source = &mut request.sources[index];
        // @ とその後の表記を 1 単位に置き換えるため、元の UTF-16 長を超えない。
        source.document_range.end = text.encode_utf16().count() as u32;
        source.text = text;
    }
    request.minimum_occurrence_count = 1;
    Some(extract_codex_entity_seeds_for_legacy(request, known, cache))
}

fn assemble_candidates(
    response: ExtractCodexEntitySeedsResponseV1,
    ai: Option<anyhow::Result<ExtractCodexEntitySeedsResponseV1>>,
) -> Vec<CodexCandidate> {
    // 再解析なしは表示用を共用し、再解析の失敗は評価対象なしとして扱う。
    let mut by_surface = ai.map(|result| {
        let mut map = HashMap::new();
        if let Ok(response) = result {
            for seed in response.seeds {
                let fields = CandidateForAi::from(&seed);
                map.insert(seed.normalized_surface, fields);
            }
        } else {
            tracing::warn!("[codex_candidates] AI candidate extraction failed");
        }
        map
    });
    response
        .seeds
        .into_iter()
        .map(|seed| CodexCandidate {
            surface: seed.legacy_surface().to_string(),
            lemma: seed.legacy_lemma().to_string(),
            count: seed.legacy_count(),
            first_scene_id: seed.legacy_first_source_ref().to_string(),
            context: seed.legacy_context().to_string(),
            for_ai: match &mut by_surface {
                None => Some(CandidateForAi::from(&seed)),
                Some(map) => map.remove(&seed.normalized_surface),
            },
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tok(surface: &str, pos_major: &str, pos_sub1: &str, byte_start: usize) -> MorphToken {
        MorphToken {
            surface: surface.to_string(),
            byte_start,
            byte_end: byte_start + surface.len(),
            pos_major: pos_major.to_string(),
            pos_sub1: pos_sub1.to_string(),
            lemma: String::new(),
        }
    }

    fn node(id: &str, parent: Option<&str>, ty: &str, order: &str) -> NodeRow {
        NodeRow {
            id: id.to_string(),
            parent_id: parent.map(|s| s.to_string()),
            node_type: ty.to_string(),
            sort_order: order.to_string(),
            content: Some(format!("content-of-{id}")),
        }
    }

    #[test]
    fn normalize_name_lowercases_and_trims() {
        assert_eq!(normalize_name("  Alice "), "alice");
        assert_eq!(normalize_name("円明"), "円明");
    }

    #[test]
    fn normalize_name_unifies_nfc_and_nfd() {
        // 「ガ」: NFC = U+30AC 単一 / NFD = U+30AB U+3099 (カ + 結合濁点)。
        // NFC 正規化を挟むので両者は同じキーになる (重複検出が外れない)。
        let nfc = "ガ";
        let nfd = "\u{30AB}\u{3099}";
        assert_ne!(nfc, nfd, "前提: NFC と NFD は元の文字列としては異なる");
        assert_eq!(normalize_name(nfc), normalize_name(nfd));
    }

    #[test]
    fn reading_order_is_dfs_not_flat_sort_order() {
        // root: folderB(a1) と folderA(a0)。各 folder に scene。
        // フラット sort_order だと scene の sort_order だけで並ぶが、
        // 正しい読書順は folderA の中 → folderB の中。
        let nodes = vec![
            node("fB", None, "folder", "a1"),
            node("fA", None, "folder", "a0"),
            node("s2", Some("fB"), "scene", "a0"),
            node("s1", Some("fA"), "scene", "a5"), // sort_order は s2 より後ろでも fA が先
            node("note1", Some("fA"), "note", "a0"), // note は読書順に含めない
        ];
        let order: Vec<String> = reading_order_scenes(&nodes)
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(order, vec!["s1".to_string(), "s2".to_string()]);
    }

    #[test]
    fn aggregate_counts_excludes_known_and_non_proper_nouns() {
        // s1: 円明(固有,2回) + 走る(動詞=無視) ; s2: 円明 + 帝都(固有) + 既知の朱(固有)
        let scenes = vec![
            (
                "s1".to_string(),
                "円明走る円明".to_string(),
                vec![
                    tok("円明", "名詞", "固有名詞", 0),
                    tok("走る", "動詞", "一般", 6),
                    tok("円明", "名詞", "固有名詞", 12),
                ],
                Vec::new(),
            ),
            (
                "s2".to_string(),
                "帝都円明朱".to_string(),
                vec![
                    tok("帝都", "名詞", "固有名詞", 0),
                    tok("円明", "名詞", "固有名詞", 6),
                    tok("朱", "名詞", "固有名詞", 12),
                ],
                Vec::new(),
            ),
        ];
        let mut known = HashSet::new();
        known.insert(normalize_name("朱")); // 既知 Codex 名

        let cands = aggregate_candidates(&scenes, &known, 1);
        // 既知の朱は除外、動詞は無視。円明(3)・帝都(1)。
        assert_eq!(cands.len(), 2);
        // 出現数 desc → 円明が先頭
        assert_eq!(cands[0].surface, "円明");
        assert_eq!(cands[0].count, 3);
        assert_eq!(cands[0].first_scene_id, "s1");
        assert_eq!(cands[1].surface, "帝都");
        assert_eq!(cands[1].count, 1);
        assert_eq!(cands[1].first_scene_id, "s2");
        // 初出箇所の文脈が詰まっている (本文の一部)。
        assert!(cands[0].context.contains("円明"));
    }

    #[test]
    fn aggregate_min_count_filters_one_offs() {
        let scenes = vec![(
            "s1".to_string(),
            "円明円明帝都".to_string(),
            vec![
                tok("円明", "名詞", "固有名詞", 0),
                tok("円明", "名詞", "固有名詞", 6),
                tok("帝都", "名詞", "固有名詞", 12), // 1 回のみ
            ],
            Vec::new(),
        )];
        let cands = aggregate_candidates(&scenes, &HashSet::new(), 2);
        // min_count=2 で帝都(1回)は落ちる。
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].surface, "円明");
    }

    #[test]
    fn context_window_extends_to_sentence_boundaries() {
        // 「円明」を含む文を、前後の句点境界まで切り出す。
        let plain = "朝だった。円明は走った。夜が来た。";
        let start = plain.find("円明").expect("present");
        let ctx = context_window(plain, start, start + "円明".len());
        assert!(ctx.contains("円明は走った"), "ctx={ctx}");
        assert!(!ctx.contains("朝だった"), "前の文は含めない: ctx={ctx}");
    }

    #[test]
    fn context_window_tolerates_out_of_range_offsets() {
        // 範囲外オフセットでも panic せず空などを返す。
        assert_eq!(context_window("", 0, 5), "");
        let _ = context_window("短い", 100, 200);
    }

    // --- 既知名フラグメント除外 (一文字リーク対策) ---

    #[test]
    fn is_fragment_of_known_name_requires_full_containment() {
        let spans = vec![(0usize, 12usize)];
        assert!(is_fragment_of_known_name(&spans, 0, 6)); // 先頭片
        assert!(is_fragment_of_known_name(&spans, 6, 12)); // 末尾片
        assert!(is_fragment_of_known_name(&spans, 3, 9)); // 中間片
        assert!(is_fragment_of_known_name(&spans, 0, 12)); // 完全一致
        assert!(!is_fragment_of_known_name(&spans, 0, 15)); // 末尾はみ出し → 別語
        assert!(!is_fragment_of_known_name(&spans, 12, 18)); // スパン外
        assert!(!is_fragment_of_known_name(&[], 0, 6)); // スパン無し
    }

    #[test]
    fn name_occurrence_spans_finds_known_and_folds_ascii_case() {
        let patterns = vec!["山田太郎".to_string(), "Alice".to_string()];
        let m = build_name_matcher(&patterns);
        let plain = "山田太郎とaliceが来た。";
        let spans = name_occurrence_spans(plain, m.as_ref());
        // 山田太郎は先頭、alice は大文字 Alice パターンに ASCII 大小無視で一致。
        assert!(spans.contains(&(0, "山田太郎".len())));
        let astart = plain.find("alice").unwrap();
        assert!(spans.contains(&(astart, astart + "alice".len())));
    }

    #[test]
    fn name_occurrence_spans_empty_when_no_patterns() {
        let m = build_name_matcher(&[]);
        assert!(m.is_none());
        assert!(name_occurrence_spans("山田太郎", None).is_empty());
    }

    #[test]
    fn nfc_normalization_aligns_pattern_and_plaintext() {
        use unicode_normalization::UnicodeNormalization;
        // 既知名パターンは normalize_name で NFC 合成形。本文が分解形(NFD)だと、
        // NFC のまま検索しても一致しない (= マスク漏れ → フラグメント再リーク)。
        let nfc_pattern = normalize_name("がんも"); // が = U+304C 合成
        let nfd_plain = "\u{304B}\u{3099}んもが笑った。"; // 先頭 が = か+結合濁点 (分解形)
        let m = build_name_matcher(&[nfc_pattern]);
        assert!(
            name_occurrence_spans(nfd_plain, m.as_ref()).is_empty(),
            "分解形のままでは合成形パターンに一致しない"
        );
        // command と同様に本文を NFC へ寄せれば一致し、先頭からのスパンが取れる。
        let nfc_plain: String = nfd_plain.nfc().collect();
        let spans = name_occurrence_spans(&nfc_plain, m.as_ref());
        assert!(!spans.is_empty(), "NFC 化後は一致する");
        assert_eq!(spans[0].0, 0);
    }

    #[test]
    fn aggregate_drops_known_name_fragments() {
        // 既存 Codex 名「山田太郎」「桜井」。本文では過分割されて「山田」「太郎」「桜」
        // 等の固有名詞片が出るが、いずれも既知名スパンに包含されるので候補にしない。
        // 本物の新規名「円明」だけが残る (= 一文字フラグメントリークの再現と修正)。
        let plain = "山田太郎と桜井が来た。円明も笑った。".to_string();
        let patterns = vec!["山田太郎".to_string(), "桜井".to_string()];
        let matcher = build_name_matcher(&patterns);
        let name_spans = name_occurrence_spans(&plain, matcher.as_ref());

        // byte offset は本文から実測してトークン化 (手計算ミス回避)。
        let b = |s: &str| plain.find(s).expect("substring present");
        let tokens = vec![
            tok("山田", "名詞", "固有名詞", b("山田")),
            tok("太郎", "名詞", "固有名詞", b("太郎")),
            tok("桜", "名詞", "固有名詞", b("桜")), // ← 一文字フラグメント
            tok("円明", "名詞", "固有名詞", b("円明")),
        ];
        let mut known = HashSet::new();
        known.insert(normalize_name("山田太郎"));
        known.insert(normalize_name("桜井"));

        let scenes = vec![("s1".to_string(), plain.clone(), tokens, name_spans)];
        let cands = aggregate_candidates(&scenes, &known, 1);
        assert_eq!(
            cands.iter().map(|c| c.surface.as_str()).collect::<Vec<_>>(),
            vec!["円明"]
        );
    }

    #[test]
    fn aggregate_keeps_longer_word_that_only_overlaps_known_name() {
        // 既知名「ナギ」。別人「ナギサ」は「ナギ」を接頭に含むが、トークン「ナギサ」は
        // 既知名スパンを末尾ではみ出すので包含されず候補に残る (誤マスク防止の要)。
        let plain = "ナギサが笑った。".to_string();
        let patterns = vec!["ナギ".to_string()];
        let matcher = build_name_matcher(&patterns);
        let name_spans = name_occurrence_spans(&plain, matcher.as_ref());
        let tokens = vec![tok(
            "ナギサ",
            "名詞",
            "固有名詞",
            plain.find("ナギサ").unwrap(),
        )];
        let mut known = HashSet::new();
        known.insert(normalize_name("ナギ"));
        let scenes = vec![("s1".to_string(), plain.clone(), tokens, name_spans)];
        let cands = aggregate_candidates(&scenes, &known, 1);
        assert_eq!(
            cands.iter().map(|c| c.surface.as_str()).collect::<Vec<_>>(),
            vec!["ナギサ"]
        );
    }

    #[test]
    fn aggregate_counts_only_standalone_occurrences_of_fragment() {
        // 既知「光井」。s1 では「光井」過分割の「光」(=フラグメント・除外)、
        // s2 では独立した新規人物「光」(=残す)。count は s2 の 1 回だけ、初出は s2。
        let s1 = "光井が来た。".to_string();
        let s2 = "光が笑った。".to_string();
        let patterns = vec!["光井".to_string()];
        let matcher = build_name_matcher(&patterns);
        let spans1 = name_occurrence_spans(&s1, matcher.as_ref());
        let spans2 = name_occurrence_spans(&s2, matcher.as_ref());
        let scenes = vec![
            (
                "s1".to_string(),
                s1.clone(),
                vec![tok("光", "名詞", "固有名詞", s1.find("光").unwrap())],
                spans1,
            ),
            (
                "s2".to_string(),
                s2.clone(),
                vec![tok("光", "名詞", "固有名詞", s2.find("光").unwrap())],
                spans2,
            ),
        ];
        let mut known = HashSet::new();
        known.insert(normalize_name("光井"));
        let cands = aggregate_candidates(&scenes, &known, 1);
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].surface, "光");
        assert_eq!(cands[0].count, 1);
        assert_eq!(cands[0].first_scene_id, "s2");
    }

    #[test]
    fn scene_mentions_alone_need_no_second_pass() {
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"京都の"},
            {"type":"mention","attrs":{"kind":"scene","label":"朝"}}]}]}"#;
        let text = plaintext_of(doc);
        assert_eq!(text, "京都の@朝");
        assert!(ai_replacement(doc, &text).unwrap().is_none());
    }

    #[test]
    fn unchanged_sources_skip_reanalysis_and_errors_keep_display_candidates() {
        let mut request = ExtractCodexEntitySeedsRequestV1 {
            schema_version: ENTITY_SEED_SCHEMA_VERSION_V1,
            normalizer_version: ENTITY_SEED_NORMALIZER_VERSION_V1.to_string(),
            language: "ja".into(),
            minimum_occurrence_count: 1,
            sources: vec![EntitySeedCanonicalSourceV1 {
                source_ref: "s".into(),
                document_ref: "s".into(),
                document_range: CanonicalRangeV1 { start: 0, end: 6 },
                text: "京都と東京。".into(),
            }],
        };
        let known = HashSet::new();
        let display = extract_codex_entity_seeds_for_legacy(&request, &known, None).unwrap();
        assert!(extract_ai_seeds(&mut request, &known, vec![], None).is_none());
        let result = assemble_candidates(display, Some(Err(anyhow::anyhow!("test"))));
        assert_eq!(result.len(), 2);
        assert!(result.iter().all(|c| c.for_ai.is_none()));
    }

    #[test]
    fn plaintext_of_keeps_ruby_base_for_candidate_extraction() {
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"ruby","attrs":{"base":"灯里","annotation":"あかり"}},
            {"type":"text","text":"は笑った。"}]}]}"#;
        assert_eq!(plaintext_of(doc), "灯里は笑った。");
    }
}
