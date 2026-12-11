import { useCallback, useEffect, useRef } from "react";
import {
  flushAutoSavesForEntity,
  flushDetachedAutoSaves,
} from "@/hooks/useAutoSave";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  claimCenterBody,
  saveDetailBodies,
  type CenterBodyClaim,
  type CenterBodyKind,
} from "./centerBodyClaims";

/** 中央の pane が持つ項目。 */
export interface CenterBodyTarget {
  kind: CenterBodyKind;
  id: string;
}

interface HeldClaim {
  target: CenterBodyTarget;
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
}

/**
 * 中央の pane（タブ）が持つ項目の登録。解除は、中央の保存の完了か破棄の後：
 * 別の項目への切替えでは切替え前の flush の後、pane が外れる時は退いた保存の後。
 *
 * pane の useAutoSave の effect より後に宣言される位置で呼ぶこと。外れる時に、
 * AutoSave が退いてから保存を待つ。
 */
export function useCenterBodyPaneClaims(
  flushPane: () => Promise<void>,
): (target: CenterBodyTarget | null) => CenterBodyAttempt {
  const heldRef = useRef(new Map<string, HeldClaim>());

  useEffect(() => {
    const held = heldRef.current;
    return () => {
      for (const entry of held.values()) {
        // 保存に失敗しても下ろす。失敗した下書きは AutoSave が持ち続ける。
        // 断片の分割を閉じても、存続する中央の通常保存で詳細の「保持」に割り込まない。
        const saving =
          entry.target.kind === "snippet"
            ? flushPane()
            : flushAutoSavesForEntity(entry.target.kind, entry.target.id);
        void saving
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
  }, [flushPane]);

  return useCallback((target: CenterBodyTarget | null) => {
    const held = heldRef.current;
    const attempt = {};
    const key = target === null ? null : `${target.kind}:${target.id}`;
    const drop = (heldKey: string) => {
      held.get(heldKey)?.claim.release();
      held.delete(heldKey);
    };
    let mine: HeldClaim | undefined;
    if (target !== null && key !== null) {
      mine = held.get(key);
      if (mine) {
        mine.attempt = attempt;
      } else {
        mine = {
          target,
          claim: claimCenterBody(target.kind, target.id),
          committed: false,
          attempt,
        };
        held.set(key, mine);
      }
    }
    // この試行より後の試行が扱った登録には触らない。
    const owns = () =>
      key !== null && held.get(key) === mine && mine?.attempt === attempt;
    return {
      saveDetailDrafts() {
        if (target === null) return null;
        const registeredSave = saveDetailBodies(target.kind, target.id);
        const detachedSave = flushDetachedAutoSaves(
          `${target.kind}:${target.id}`,
          registeredSave,
        );
        if (!registeredSave && !detachedSave) return null;
        return Promise.allSettled([registeredSave, detachedSave]).then(
          (results) => {
            const failed = results.find(
              (result) => result.status === "rejected",
            );
            if (!failed) return true;
            debugLog.warn(
              "CenterBodyClaims",
              "detail body save failed",
              errorDetail(failed.reason),
            );
            return false;
          },
        );
      },
      commit() {
        for (const heldKey of [...held.keys()]) {
          if (heldKey !== key) drop(heldKey);
        }
        if (!mine) return;
        mine.committed = true;
        mine.claim.takeOver();
      },
      abandon() {
        if (owns() && !mine!.committed) drop(key!);
      },
      fail() {
        if (owns()) drop(key!);
      },
    };
  }, []);
}
