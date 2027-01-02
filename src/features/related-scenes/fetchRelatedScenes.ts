import { loadSceneContent } from "@/features/tree/api";
import { prosemirrorToSavedQueryText } from "@/lib/prosemirror";
import {
  semanticSearch,
  type SemanticSearchHit,
} from "@/features/semantic-search/api";
import {
  buildSemanticRecallQuery,
  fetchSparseSceneIds,
  recallParamsForLang,
  SEMANTIC_RECALL_RESCUE_MARGIN,
} from "@/features/chat/semanticRecall";
import { computeSceneTimeIndex } from "@/features/codex/phaseResolver";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  getCurrentProjectId,
  getCurrentProjectLanguage,
} from "@/features/project/projectStore";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  selectRelatedPastScenes,
  type RelatedScene,
} from "./selectRelatedScenes";
import { useCodexStore } from "@/features/codex/codexStore";
import { buildRelatedScenesSparseQuery } from "./relatedScenesSparseQuery";
import { fetchNir1RelatedPastScenes } from "./fetchNir1RelatedScenes";
import type {
  Nir1RelatedScenesFetchOptions,
  Nir1RelatedScenesFetchResult,
} from "./nir1RelatedScenesFetchTypes";
import {
  RELATED_SCENES_MAX,
  RELATED_SCENES_FETCH_LIMIT,
  RELATED_SCENES_RELATIVE_GAP,
} from "./relatedScenesConfig";

export {
  RELATED_SCENES_MAX,
  RELATED_SCENES_FETCH_LIMIT,
  RELATED_SCENES_RELATIVE_GAP,
} from "./relatedScenesConfig";

/**
 * 現在編集中シーンに意味的に関連する「読書順で前の (既読) シーン」を取得する。
 *
 * クエリ seed = 現在シーン本文の末尾 (chat の semanticRecall と同じ DB 保存値ベース)。
 * 検索は **hybrid** (dense=semanticSearch + sparse=FTS5/bm25)。dense と sparse の順位を
 * RRF 融合し、固有名詞 (人名・地名) のように密ベクトルが過小評価しがちな語彙一致を
 * sparse で補う。sparse 側のクエリは本文全体から抽出した固有名詞 seed で拡張する
 * (末尾 500 字に主題が無い長いシーン対策、③)。床は言語別 gate 値
 * (recallParamsForLang().gateScore) を per-scene floor として使い団子混入を避けつつ、
 * 二段ガードの相対救済でクエリ内で際立つ床下シーンを拾う (②)。読書順フィルタ・集約・
 * 件数 cap・融合・救済は selectRelatedPastScenes (純関数) が担う。
 *
 * 失敗 (未 index / feature 無効ビルド / IPC) は全て空配列フォールバック — パネルは
 * 静かに「該当なし」を出す。sparse だけ失敗した場合は dense 単独へグレースフルに退避
 * する (= 従来挙動)。chat の semanticRecall と同じ契約。
 */
export function fetchRelatedPastScenes(
  sceneId: string,
): Promise<RelatedScene[]>;
export function fetchRelatedPastScenes(
  sceneId: string,
  options: Nir1RelatedScenesFetchOptions,
): Promise<Nir1RelatedScenesFetchResult>;
export function fetchRelatedPastScenes(
  sceneId: string,
  options?: Nir1RelatedScenesFetchOptions,
): Promise<RelatedScene[] | Nir1RelatedScenesFetchResult>;
export async function fetchRelatedPastScenes(
  sceneId: string,
  options?: Nir1RelatedScenesFetchOptions,
): Promise<RelatedScene[] | Nir1RelatedScenesFetchResult> {
  if (options?.mode === "hybrid")
    return fetchNir1RelatedPastScenes(sceneId, options);
  const projectId = getCurrentProjectId();
  if (!projectId || !sceneId) return [];

  const json = await loadSceneContent(sceneId).catch(() => "");
  const body = prosemirrorToSavedQueryText(json ?? "");
  const query = buildSemanticRecallQuery({ userMessage: "", sceneBody: body });
  if (!query.trim()) return [];

  const language = getCurrentProjectLanguage();
  const params = recallParamsForLang(language);
  // sparse は本文全体の固有名詞 seed で拡張 (③)。日本語は Codex の言及とルビも使い、
  // tail を入れない。英語は従来の文字列のまま。dense は tail seed のまま (低 blast)。
  const sparseQuery = buildRelatedScenesSparseQuery({
    tailQuery: query,
    body,
    docJson: json ?? "",
    language,
    codexTargets: useCodexStore.getState().completionTargets,
  });
  // dense と sparse を並列取得。dense 失敗→空、sparse 失敗→dense 単独へ退避。
  const [hits, sparseSceneIds] = await Promise.all([
    semanticSearch({
      projectId,
      query,
      limit: RELATED_SCENES_FETCH_LIMIT,
    }).catch((e) => {
      debugLog.warn(
        "RelatedScenes",
        "semantic search failed (empty fallback)",
        errorDetail(e),
      );
      return [] as SemanticSearchHit[];
    }),
    fetchSparseSceneIds({ projectId, query: sparseQuery }).catch((e) => {
      debugLog.warn(
        "RelatedScenes",
        "sparse search failed (dense-only fallback)",
        errorDetail(e),
      );
      return [] as string[];
    }),
  ]);

  // Related Scenes の「過去」は一覧の表示・絞り込み用の total order。entry 単位の
  // Codex Phase applicability ではないため、mode 対応の線形 projection を意図的に使う。
  // semantic Phase consumer は SceneTimeIndex + resolveApplicablePhases を使うこと。
  const sceneOrder = computeSceneTimeIndex(
    useTreeStore.getState().nodes,
    usePhaseStore.getState().resolutionMode,
  );
  return selectRelatedPastScenes(hits, {
    currentSceneId: sceneId,
    sceneOrder,
    // per-scene 床 = 言語別 gate。chat 注入の top-1 ゲートは使わず、各シーンが
    // 単独で「明確に関連」のバーを越えるものだけ出す (人間が判断するパネル向け)。
    minScore: params.gateScore,
    maxScenes: RELATED_SCENES_MAX,
    // hybrid: sparse 上位の語彙一致シーンを RRF 融合 + 床ぎりぎり下を救済。
    sparseSceneIds,
    rescueMargin: SEMANTIC_RECALL_RESCUE_MARGIN,
    // ②: 二段ガードの相対救済。browse UI なので recall 寄りを許容。gap は要較正。
    relativeRescue: { gap: RELATED_SCENES_RELATIVE_GAP },
  });
}
