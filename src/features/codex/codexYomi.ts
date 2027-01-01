/**
 * codexYomi.ts — 漢字を含む Codex 表記の読み(ふりがな)を LLM で推定する (IME連携 Phase1)。
 *
 * candidateJudgment.judgeCandidates と同じ single-shot パターン:
 * resolveRoleSendOverride → getPromptCatalog().codexYomi.buildYomiEstimationPrompt →
 * sendChatMessageWithThinking → extractJsonObject + 型ガード。推定結果は readings 列へ
 * 即保存する (承認フロー無し。誤りは編集 UI で訂正 = docs §3.3)。
 *
 * 推定は「エントリ単位でバッチ」= N エントリを 1 プロンプトに畳む (1件1コールにしない)。
 * 大量件はバックフィル側で MAX_ENTRIES ごとに chunk して逐次 await する。
 */
import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts/index";
import { extractJsonObject } from "@/prompts/shared/jsonContract";
import { useTreeStore } from "@/features/tree/treeStore";
import { getProject } from "@/features/project/api";
import { normalizeReading, isHiraganaReading } from "./reading";
import { isJapaneseProjectLanguage } from "@/features/ime/language";
import i18next from "@/lib/i18n";
import {
  aiAuditContextForOperation,
  captureAiOperationAuthority,
  type AiOperationAuthority,
} from "@/features/ai-audit/projectScope";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { listCodexIdsHiddenFromAi } from "./context/codexHiddenFromAi";

/** 1 表記の推定結果。yomi はひらがな正規化済み。 */
export interface YomiResult {
  surface: string;
  yomi: string;
}

/** 読みを推定したい表記を持つエントリ。surfaces は漢字を含む未確定表記のみ渡す。 */
export interface YomiEstimationEntry {
  id: string;
  /** 表示用カテゴリラベル (読みの曖昧性解消ヒント)。 */
  category: string;
  surfaces: string[];
}

// 1 リクエストの上限。バックフィルはこの単位で chunk する。
export const YOMI_MAX_ENTRIES = 100;

export const CODEX_YOMI_NO_VALID_RESULT = "CODEX_YOMI_NO_VALID_RESULT" as const;

export const CODEX_YOMI_HIDDEN_CHECK_FAILED =
  "CODEX_YOMI_HIDDEN_CHECK_FAILED" as const;

/** hidden（AI に秘匿）の判定に失敗したため、何も送らなかった。 */
export class YomiHiddenCheckFailedError extends Error {
  readonly code = CODEX_YOMI_HIDDEN_CHECK_FAILED;

  constructor() {
    super(i18next.t("codex.readings.estimateFailed"));
    this.name = "YomiHiddenCheckFailedError";
  }
}

export class YomiNoValidResultError extends Error {
  readonly code = CODEX_YOMI_NO_VALID_RESULT;

  constructor() {
    super(i18next.t("codex.readings.estimateNoResult"));
    this.name = "YomiNoValidResultError";
  }
}

/** `listYomiHiddenIds` が 1 回の判定に渡す id の上限。 */
const HIDDEN_CHECK_CHUNK = 500;

/**
 * 読みの推定で AI へ送れない（hidden に倒れる）項目の id を返す。`inferReadings` の送信直前の
 * 判定と同じ（`listCodexIdsHiddenFromAi`。場面は渡さないので、Phase が hidden にする項目も
 * hidden に倒れる：DR-MP4-41）。呼び側が AI を呼ぶ前に「推定できない項目」を利用者へ伝える
 * ために使う（単体推定の表示、一括の対象の事前除外）。判定に失敗したときは fail-closed で
 * `YomiHiddenCheckFailedError`。`projectId` を省くと tree store の現在の project。
 */
export async function listYomiHiddenIds(
  entryIds: readonly string[],
  projectId: string | null = useTreeStore.getState().projectId,
): Promise<Set<string>> {
  try {
    // `resolveCodexForAi` は entries・phases を `inArray` の 1 文で読み、分割しない。一括の
    // 対象が多いと SQLite の変数の上限を超えうるので、500 件ずつに分けて判定する
    // （`tree/api.ts` の `loadScenesFull` と同じ先例）。上限を超える失敗は fail-closed（下）。
    const hidden = new Set<string>();
    for (let i = 0; i < entryIds.length; i += HIDDEN_CHECK_CHUNK) {
      const part = await listCodexIdsHiddenFromAi({
        entryIds: entryIds.slice(i, i + HIDDEN_CHECK_CHUNK),
        projectId,
      });
      for (const id of part) hidden.add(id);
    }
    return hidden;
  } catch (error) {
    debugLog.warn(
      "codex-hidden",
      "hidden 判定に失敗したので読みの推定を送らない",
      errorDetail(error),
    );
    throw new YomiHiddenCheckFailedError();
  }
}

/**
 * エントリ群の漢字表記の読みを一括推定する。
 * 作者が hidden（AI に秘匿）と印した Codex は、一括・単体のどちらの経路でも送らない
 * （送信の直前に再判定して落とす。呼び側が先に除いていても、list 後に hidden へ変わった
 * 項目を含めて守る）。判定は `listCodexIdsHiddenFromAi`（場面は渡さない。DB に無い id も
 * hidden 扱い。場面を解決できないので、Phase が hidden にする項目も hidden に倒す：DR-MP4-41）。判定に失敗したときは fail-closed で何も送らず reject する。
 * policy off / 入力なし / 全件 hidden は空 Map。送信失敗・有効結果なしは reject し、ユーザー操作の
 * 呼び出し側が理由を通知する（既存 readings は常に保持）。
 * 返り値: entry id → [{surface, yomi}]。
 */
export async function inferReadings(
  entries: ReadonlyArray<YomiEstimationEntry>,
): Promise<Map<string, YomiResult[]>> {
  const result = new Map<string, YomiResult[]>();
  const targets = entries
    .map((e) => ({ ...e, surfaces: e.surfaces.filter((s) => s.trim()) }))
    .filter((e) => e.surfaces.length > 0)
    .slice(0, YOMI_MAX_ENTRIES);
  if (targets.length === 0) return result;

  const projectId = useTreeStore.getState().projectId;
  let operation: AiOperationAuthority | undefined;
  let auditError: unknown;
  try {
    operation = captureAiOperationAuthority(projectId, "codex_yomi");
  } catch (error) {
    // 言語・購入・非表示などで送信しない場合は、従来どおり空の結果を返す。
    auditError = error;
  }

  let lang = "ja";
  try {
    const project = await getProject(operation?.projectId ?? projectId);
    lang = project?.language ?? "ja";
  } catch {
    // ignore — ja 既定
  }
  if (!isJapaneseProjectLanguage(lang)) return result;
  await ensurePromptsForLanguage(lang);
  // 読みを Codex へ即書き込むため knowledgeWrite で gate する。
  // 日本語以外では policy toast すら出さず完全に no-op。
  if (
    blockIfPolicyOff("knowledgeWrite") ||
    blockIfUnlicensed("codex-yomi-license-blocked")
  )
    return result;

  // 送信の直前に hidden を再判定する。chunk を逐次送る実行の途中で作者が hidden に
  // 変えた項目も、ここで落ちる。
  const hidden = await listYomiHiddenIds(targets.map((e) => e.id));
  const sendable = targets.filter((e) => !hidden.has(e.id));
  if (sendable.length === 0) return result;
  if (!operation) throw auditError;

  // hallucination 照合先: id → その id で許可された surface 集合。
  const validSurfacesById = new Map<string, Set<string>>(
    sendable.map((e) => [e.id, new Set(e.surfaces)]),
  );

  const prompt = getPromptCatalog(lang).codexYomi.buildYomiEstimationPrompt({
    entries: sendable.map((e) => ({
      id: e.id,
      category: e.category,
      surfaces: e.surfaces,
    })),
  });

  const ov = resolveRoleSendOverride("codex_yomi");
  const response = await sendChatMessageWithThinking(
    [{ role: "user", content: prompt }],
    {
      ...aiAuditContextForOperation(operation, "codex_yomi"),
      pathId: "codex_yomi",
    },
    undefined, // thinkingParams
    undefined, // systemCacheSegments
    ov.apiVariant, // apiVariant（横断割り当て時のみ）
    undefined, // systemVolatileTail
    ov.model,
    ov.provider,
    ov.endpointId,
  );
  void recordAiUsage({
    projectId: operation.projectId,
    surface: "codex_yomi",
    tokensIn: response.inputTokens,
    tokensOut: response.outputTokens,
  });

  const parsed = parseYomiResponse(response.text, validSurfacesById);
  if (parsed.size === 0) throw new YomiNoValidResultError();
  return parsed;
}

/**
 * LLM 応答テキストから読みを抽出・検証して `id → [{surface, yomi}]` にする純関数。
 * **本番経路 (inferReadings) と live 品質テストの双方がこれを使う**ことでパーサの
 * ドリフトを防ぐ。型ガード:
 * - id は入力に在るものだけ (hallucination 棄却)。
 * - surface はその id で許可された表記だけ (捏造・取り違え棄却)。
 * - yomi は normalizeReading でひらがな化。空・漢字残り (表記のエコー) は棄却。
 * - 同一 (id, surface) の重複は最初の 1 件を採用。
 */
export function parseYomiResponse(
  responseText: string,
  validSurfacesById: Map<string, Set<string>>,
): Map<string, YomiResult[]> {
  const result = new Map<string, YomiResult[]>();
  const jsonText = extractJsonObject(responseText);
  if (!jsonText) return result;
  let parsed: { readings?: unknown };
  try {
    parsed = JSON.parse(jsonText) as { readings?: unknown };
  } catch {
    return result;
  }
  if (!Array.isArray(parsed.readings)) return result;

  // (id, surface) 重複の最初勝ち用。id ごとに採用済み surface 集合を持つ
  // (区切り文字連結を避け、キー衝突・制御文字混入のリスクを無くす)。
  const seenByEntry = new Map<string, Set<string>>();
  for (const raw of parsed.readings) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.surface !== "string") continue;
    if (typeof r.yomi !== "string") continue;
    const allowed = validSurfacesById.get(r.id);
    if (!allowed || !allowed.has(r.surface)) continue; // 未知 id / 取り違え surface
    const yomi = normalizeReading(r.yomi);
    // AI 対象 surface は必ず漢字を含む＝正しい読みは常にかな。空・漢字残り(表記
    // エコー)・ローマ字/数字/記号/カタカナ残渣を弾き、きれいなひらがな読みのみ採用。
    if (!isHiraganaReading(yomi)) continue;
    let seen = seenByEntry.get(r.id);
    if (!seen) {
      seen = new Set<string>();
      seenByEntry.set(r.id, seen);
    }
    if (seen.has(r.surface)) continue;
    seen.add(r.surface);
    const list = result.get(r.id) ?? [];
    list.push({ surface: r.surface, yomi });
    result.set(r.id, list);
  }
  return result;
}
