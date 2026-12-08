/**
 * 伏線の取り消し／やり直しが、版の不一致で止まった時の扱い。
 *
 * 再生の本文の準備か最初の書込みが不一致なら、まだ何も書いていないので、
 * 履歴の本体が扱う版の衝突として投げ直す（その段だけが外れる）。最初の書込みより後の失敗は
 * 半分書いた状態なので、包まずに今までどおり知らせる。
 *
 * 同じ伏線の、それより前に積んだ段は、版の表や読み込み済みの版が追いつくと
 * 通ってしまうので、以後は書かずに同じ衝突にする。
 */
import { rootCause } from "@/lib/debugLog";
import { hasIpcErrorCode, isUnknownIpcOutcomeError } from "@/lib/ipcOutcome";
import { isVersionConflictError } from "@/lib/versionConflict";

const MISMATCH = "FORESHADOW_VERSION_MISMATCH";

/**
 * 止まった理由。`own-write` はその段の書込みが断られた。`earlier-stop` は同じ
 * 伏線の後の段が先に止まったので、書かずに止めた。
 */
export type ForeshadowHistoryStopReason = "own-write" | "earlier-stop";

export class ForeshadowHistoryConflictError extends Error {
  readonly reason: ForeshadowHistoryStopReason;

  constructor(reason: ForeshadowHistoryStopReason, detail: string) {
    // 履歴の本体は、文の "version conflict" で版の衝突を見分ける。
    super(`foreshadow history version conflict: ${detail}`);
    this.name = "ForeshadowHistoryConflictError";
    this.reason = reason;
  }
}

/** 伏線ごとの、最後に不一致で止まった順番。 */
const stoppedAt = new Map<string, number>();
let order = 0;

/** 作品の切替。履歴も同じ時に消える。 */
export function resetForeshadowHistoryStops(): void {
  stoppedAt.clear();
}

/**
 * 履歴に積む時に 1 つ作り、その段の undo／redo の本文の準備と最初の書込みを
 * 包む。
 */
export function foreshadowHistoryStep(foreshadowId: string) {
  const pushedAt = ++order;
  return async <T>(firstWrite: () => Promise<T>): Promise<T> => {
    if ((stoppedAt.get(foreshadowId) ?? 0) > pushedAt) {
      throw new ForeshadowHistoryConflictError(
        "earlier-stop",
        "an earlier replay found a newer version",
      );
    }
    try {
      return await firstWrite();
    } catch (error) {
      // 履歴の本体が段を残す失敗は、符号を落とさないようにそのまま通す。
      if (
        isUnknownIpcOutcomeError(error) ||
        hasIpcErrorCode(error, "NEX_EXISTENCE_SYNC_FAILED")
      ) {
        throw error;
      }
      const message = rootCause(error);
      // 復元記録を使う再生の不一致は、文が "version N conflict" になる。
      if (!message.includes(MISMATCH) && !isVersionConflictError(error)) {
        throw error;
      }
      stoppedAt.set(foreshadowId, ++order);
      throw new ForeshadowHistoryConflictError("own-write", message);
    }
  };
}
