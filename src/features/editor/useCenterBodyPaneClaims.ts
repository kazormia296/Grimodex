import { useCallback, useEffect, useRef } from "react";
import { flushAutoSavesForEntity } from "@/hooks/useAutoSave";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  claimCenterBody,
  saveDetailBodies,
  type CenterBodyClaim,
} from "./centerBodyClaims";

interface HeldClaim {
  claim: CenterBodyClaim;
  /** pane がこの項目の読込みに進んだ（前の文書の binding を手放した）。 */
  committed: boolean;
  /** この登録を最後に扱った読込みの試行。 */
  attempt: object;
}

/** 読込みの 1 回の試行が持つ、中央の登録の操作。 */
export interface CenterBodyAttempt {
  /**
   * 詳細欄の未保存の本文を保存し切る。待つものが無ければ null。
   * 保存できなければ false（reject はしない）。
   */
  saveDetailDrafts(): Promise<boolean> | null;
  /** この試行の文書の読込みに進む。pane が手放した項目の登録を下ろす。 */
  commit(): void;
  /** commit せずに終わる試行の登録を下ろす（commit の後は何もしない）。 */
  abandon(): void;
  /** commit の後の読込みの失敗。pane はこの項目の本文を持たない。 */
  fail(): void;
  /**
   * 詳細欄を保存できなかった時の扱い。呼び手はこの項目を読み込まずに戻る。
   * 詳細欄の文と未保存の状態はそのまま残し、この pane の登録を下ろす。
   * 画面に出す案内は、保存した側の通知（または衝突の帯）だけ。
   */
  giveUpUnsavedDetail(): void;
}

/**
 * 中央の pane（タブ）が持つ項目の登録。解除は、中央の保存の完了か破棄の後：
 * 別の項目への切替えでは切替え前の flush の後、pane が外れる時は退いた保存の後。
 *
 * pane の useAutoSave の effect より後に宣言される位置で呼ぶこと。外れる時に、
 * AutoSave が退いてから保存を待つ。
 */
export function useCenterBodyPaneClaims(): (
  codexEntryId: string | null,
) => CenterBodyAttempt {
  const heldRef = useRef(new Map<string, HeldClaim>());

  useEffect(() => {
    const held = heldRef.current;
    return () => {
      for (const [id, entry] of held) {
        // 保存に失敗しても下ろす。失敗した下書きは AutoSave が持ち続ける。
        void flushAutoSavesForEntity("codex", id)
          .catch((error: unknown) => {
            debugLog.warn(
              "CenterBodyClaims",
              "center editor save failed",
              errorDetail(error),
            );
          })
          .then(entry.claim.release);
      }
      held.clear();
    };
  }, []);

  return useCallback((codexEntryId: string | null) => {
    const held = heldRef.current;
    const attempt = {};
    const drop = (id: string) => {
      held.get(id)?.claim.release();
      held.delete(id);
    };
    let mine: HeldClaim | undefined;
    if (codexEntryId !== null) {
      mine = held.get(codexEntryId);
      if (mine) {
        mine.attempt = attempt;
      } else {
        mine = {
          claim: claimCenterBody("codex", codexEntryId),
          committed: false,
          attempt,
        };
        held.set(codexEntryId, mine);
      }
    }
    // この試行より後の試行が扱った登録には触らない。
    const owns = () =>
      codexEntryId !== null &&
      held.get(codexEntryId) === mine &&
      mine?.attempt === attempt;
    return {
      saveDetailDrafts() {
        if (codexEntryId === null) return null;
        return (
          saveDetailBodies("codex", codexEntryId)?.then(
            () => true,
            (error: unknown) => {
              debugLog.warn(
                "CenterBodyClaims",
                "detail body save failed",
                errorDetail(error),
              );
              return false;
            },
          ) ?? null
        );
      },
      commit() {
        for (const id of [...held.keys()]) {
          if (id !== codexEntryId) drop(id);
        }
        if (!mine) return;
        mine.committed = true;
        mine.claim.takeOver();
      },
      abandon() {
        if (owns() && !mine!.committed) drop(codexEntryId!);
      },
      fail() {
        if (owns()) drop(codexEntryId!);
      },
      giveUpUnsavedDetail() {
        for (const id of [...held.keys()]) drop(id);
      },
    };
  }, []);
}
