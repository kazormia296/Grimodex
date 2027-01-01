import type { CodexDetailDefinition } from "./detailApi";
import {
  listDefinitionsByType,
  listValuesByDefinitionIds,
  listPhaseOverrideValuesByDefinitionIds,
  deleteDefinition,
} from "./detailApi";
import { extractPlainText } from "./prosemirrorTextExtractor";

/**
 * デティール値をプレーンテキスト化する。
 * text フィールドは PM JSON で保存されるため、parse できた object は
 * テキスト抽出する。parse できない生文字列（dropdown の選択値・
 * codex_reference の ID）はそのまま返す —
 * extractPlainText は invalid JSON に "" を返すので直接は使えない。
 * AI 文脈への注入（chat/校閲）と空判定の正本。
 */
export function detailValueToPlainText(
  value: string | null,
  extractText = extractPlainText,
): string {
  if (value == null) return "";
  const trimmed = value.trim();
  if (trimmed === "") return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return value;
  }
  if (typeof parsed !== "object" || parsed === null) return value;
  return extractText(trimmed);
}

/** デティール値が「未入力」かを判定する */
export function isDetailValueEmpty(value: string | null): boolean {
  return detailValueToPlainText(value).trim() === "";
}

async function partitionEmptyDefinitions(
  projectId: string,
  typeSlug: string,
): Promise<{ empty: CodexDetailDefinition[]; total: number }> {
  const definitions = await listDefinitionsByType(projectId, typeSlug);
  if (definitions.length === 0) return { empty: [], total: 0 };
  const ids = definitions.map((d) => d.id);
  const [values, overrides] = await Promise.all([
    listValuesByDefinitionIds(ids),
    listPhaseOverrideValuesByDefinitionIds(ids),
  ]);
  // 段階の上書きに値がある欄も、未入力に数えない（基本の値が空でも消さない）。
  const usedIds = new Set(
    [...values, ...overrides]
      .filter((v) => !isDetailValueEmpty(v.value))
      .map((v) => v.definitionId),
  );
  return {
    empty: definitions.filter((d) => !usedIds.has(d.id)),
    total: definitions.length,
  };
}

/** 値が1件も入っていないフィールド定義を列挙する（確認ダイアログ用） */
export async function listEmptyDetailFields(
  projectId: string,
  typeSlug: string,
): Promise<CodexDetailDefinition[]> {
  return (await partitionEmptyDefinitions(projectId, typeSlug)).empty;
}

export interface DeleteEmptyFieldsResult {
  deleted: CodexDetailDefinition[];
  kept: number;
}

/**
 * 未入力のフィールド定義を一括削除する。確認後の実行時に再計算するため
 * 確認表示との間に入力があったフィールドは削除されない。
 */
export async function deleteEmptyDetailFields(
  projectId: string,
  typeSlug: string,
): Promise<DeleteEmptyFieldsResult> {
  const { empty, total } = await partitionEmptyDefinitions(projectId, typeSlug);
  for (const definition of empty) {
    await deleteDefinition(definition.id);
  }
  return { deleted: empty, kept: total - empty.length };
}
