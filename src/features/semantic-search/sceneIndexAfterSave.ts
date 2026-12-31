import { debugLog, errorDetail } from "@/lib/debugLog";
import { scheduleSceneIndex } from "./scheduler";

/** 確定済みの保存や検索結果の引き渡しを、予約の失敗で取り消さない。 */
export function scheduleCommittedSceneIndex(sceneId: string): void {
  try {
    scheduleSceneIndex(sceneId);
  } catch (error) {
    debugLog.warn(
      "semantic-search",
      "scene scheduling failed",
      errorDetail(error),
    );
  }
}
