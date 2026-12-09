import {
  DEFERRED_PROSE_SETTING_KEY_PREFIX,
  getProjectSetting,
  setProjectSetting,
} from "@/features/settings/api";
import { getCurrentProjectId } from "@/features/project/projectStore";

/**
 * 本文提案「あとで」印の読み書き。格納先は既存の project_settings の 1 行で、
 * 提案 ID ごとに key = "editor.deferredProse.<stagingId>"、value = "1"。
 * 印は自動適用の対象からその提案を外すだけで、場面を開き直せば差分でまた出る。
 */
export function deferredProseKey(stagingId: string): string {
  return `${DEFERRED_PROSE_SETTING_KEY_PREFIX}${stagingId}`;
}

/**
 * 印を保存する。失敗は throw する — 呼び手 (deferWithStaging) は差分を畳まず
 * エラーのトーストを出して終わる (印の無い畳みは再表示で復活するため)。
 */
export async function markProseDeferred(stagingId: string): Promise<void> {
  await setProjectSetting(
    getCurrentProjectId(),
    deferredProseKey(stagingId),
    "1",
  );
}

export async function isProseDeferred(
  projectId: string,
  stagingId: string,
): Promise<boolean> {
  return (
    (await getProjectSetting(projectId, deferredProseKey(stagingId))) !== null
  );
}
