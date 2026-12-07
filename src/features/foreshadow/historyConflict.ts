/**
 * 伏線の取り消し／やり直しが、版の不一致で止まった時の扱い。
 *
 * 再生の最初の書込みが不一致なら、まだ何も書いていないので、履歴の本体が扱う
 * 版の衝突として投げ直す（その段だけが外れる）。最初の書込みより後の失敗は
 * 半分書いた状態なので、包まずに今までどおり知らせる。
 *
 * 同じ伏線の、それより前に積んだ段は、版の表や読み込み済みの版が追いつくと
 * 通ってしまうので、以後は書かずに同じ衝突にする。
 */
import { rootCause } from "@/lib/debugLog";

const MISMATCH = "FORESHADOW_VERSION_MISMATCH";

/** 伏線ごとの、最後に不一致で止まった順番。 */
const stoppedAt = new Map<string, number>();
let order = 0;

/** 履歴の本体は、文の "version conflict" で版の衝突を見分ける。 */
function conflict(detail: string): Error {
  return new Error(`foreshadow history version conflict: ${detail}`);
}

/** 履歴に積む時に 1 つ作り、その段の undo／redo の最初の書込みを包む。 */
export function foreshadowHistoryStep(foreshadowId: string) {
  const pushedAt = ++order;
  return async <T>(firstWrite: () => Promise<T>): Promise<T> => {
    if ((stoppedAt.get(foreshadowId) ?? 0) > pushedAt) {
      throw conflict("an earlier replay found a newer version");
    }
    try {
      return await firstWrite();
    } catch (error) {
      const message = rootCause(error);
      if (!message.includes(MISMATCH)) throw error;
      stoppedAt.set(foreshadowId, ++order);
      throw conflict(message);
    }
  };
}
