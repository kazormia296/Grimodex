/**
 * 削除の確認を開く前の件数の数えを、画面の間で一つの守りにまとめる。
 *
 * 数えは非同期なので、応答が遅れて届くことがある。守りは、画面（グリッド・章のメニュー・
 * フォルダのメニュー）をまたいで、最後に要求した数えの応答だけを採る。古い応答では確認を開かない。
 * 画面ごとの ref にしないのは、同じ場面を別の画面から続けて要求した時も古い応答を捨てるため。
 */
import { useCallback } from "react";
import {
  countBeforeConfirm,
  type CountedForConfirm,
} from "@/features/tree/deleteRevealText";

let nextToken = 0;
let currentToken: number | null = null;

/** 件数を数えて、今の要求の応答が届いた時だけ onCounted を呼ぶ。 */
export function useRevealCountRequest(): (
  ids: readonly string[],
  onCounted: (counted: CountedForConfirm) => void,
) => void {
  return useCallback((ids, onCounted) => {
    nextToken += 1;
    const token = nextToken;
    currentToken = token;
    void countBeforeConfirm(ids).then((counted) => {
      // 数えている間に新しい要求が来たら、この応答は古い。
      if (currentToken !== token) return;
      currentToken = null;
      if (counted) onCounted(counted);
    });
  }, []);
}
