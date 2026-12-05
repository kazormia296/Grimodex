import i18next from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  isCenterBodyClaimed,
  subscribeCenterBodyClaims,
  isCenterBodyTakenOver,
  useCenterBodyClaimed,
  useCenterBodyTakenOver,
  type CenterBodyKind,
} from "@/features/editor/centerBodyClaims";
import { flushAutoSavesForEntity } from "@/hooks/useAutoSave";
import { debugLog, errorDetail } from "@/lib/debugLog";

/**
 * 広い表示の中央 editor との関係。
 * - none: 中央は無い（詳細欄が本文を持つ）。
 * - preparing: 広くなった。中央が DB を読む前に、詳細欄の未保存を保存する。
 * - mounted: 中央がある。詳細欄の本文欄は隠し、本文を書かない。
 */
export type CodexCenterState = "none" | "preparing" | "mounted";

interface Options {
  /** 項目の種類。断片と年表には広い表示の中央が無い（center は常に none）。 */
  kind?: CenterBodyKind;
  entryId: string;
  center: CodexCenterState;
  /** 本文の再読込（外部の版の採用）で、失敗した受け渡しをやり直す。 */
  reloadToken: number;
  /** 詳細欄の未保存を保存し切る。本文が保存できなければ reject する。 */
  flushOwnDrafts: () => Promise<void>;
  /** 中央が閉じた後の DB の本文を読む。戻り値は読んだ本文を欄に当てる。 */
  loadBodyAfterCenter: () => Promise<() => void>;
  onCenterReady?: () => void;
}

function countConflicts(
  conflicts: ReturnType<typeof useExternalWriteStore.getState>["conflicts"],
  kind: CenterBodyKind,
  entryId: string,
): number {
  return conflicts.filter(
    (conflict) =>
      conflict.documentKey?.kind === kind &&
      conflict.documentKey.id === entryId,
  ).length;
}

const LOAD_FAILED_KEY = {
  codex: "codex.store.loadFailed",
  snippet: "snippets.store.loadFailed",
  "chronicle-event": "chronicle.detail.loadFailed",
} as const;

/**
 * 同じ本文を中央と詳細欄の 2 か所から書かないための受け渡し。欄は mount した
 * まま隠す（unmount の保存が古い本文を書き戻さないようにする）。
 *
 * 中央はもう 1 つあり得る。中央のタブ（centerBodyClaims の登録）がこの項目を
 * 持つ間は、欄を隠さずに読むだけにする。中央が読んだ後は、どちらの場合も、本文を
 * 書くのは DB を読み直した後から。タブの中央が読まずに登録を下ろした時（詳細欄の
 * 保存の失敗など）は、読み直さずに欄の下書きを残す。
 */
export function useCenterBodyHandoff({
  kind = "codex",
  entryId,
  center,
  reloadToken,
  flushOwnDrafts,
  loadBodyAfterCenter,
  onCenterReady,
}: Options) {
  const claimed = useCenterBodyClaimed(kind, entryId);
  const takenOver = useCenterBodyTakenOver(kind, entryId);
  // 中央があった後は、DB を読み直すまで欄の本文は古いかもしれない。読み直すまで、
  // 広い表示の中央の後は欄を隠し、タブの中央の後は読むだけにする。
  const [staleAfter, setStaleAfter] = useState<"wide" | "tab" | null>(null);
  if (center === "mounted") {
    if (staleAfter !== "wide") setStaleAfter("wide");
  } else if (takenOver && staleAfter !== "tab") {
    setStaleAfter("tab");
  }
  const stale = staleAfter !== null;
  // 再描画の前に解けた登録も、読み直しの対象にする（欄の入力を止めたままにしない）。
  useEffect(
    () =>
      subscribeCenterBodyClaims(() => {
        if (isCenterBodyTakenOver(kind, entryId)) {
          setStaleAfter((current) => current ?? "tab");
        }
      }),
    [kind, entryId],
  );

  const conflictCount = useExternalWriteStore((state) =>
    countConflicts(state.conflicts, kind, entryId),
  );
  const [savedWhileBlocked, setSavedWhileBlocked] = useState(0);
  const attempt = `${conflictCount}:${reloadToken}:${savedWhileBlocked}`;
  // 保存できなかった時は今の表示のままにする。保存の成功、競合の解決、
  // 幅の変更のどれかでやり直す。
  const [failedAttempt, setFailedAttempt] = useState<string | null>(null);
  if (center !== "preparing" && failedAttempt !== null) setFailedAttempt(null);
  const preparing = center === "preparing" && failedAttempt !== attempt;
  const bodyWriteBlocked = center === "mounted" || claimed || stale;

  const callbacksRef = useRef({
    flushOwnDrafts,
    loadBodyAfterCenter,
    onCenterReady,
  });
  callbacksRef.current = { flushOwnDrafts, loadBodyAfterCenter, onCenterReady };
  const failedRef = useRef(false);
  failedRef.current = failedAttempt !== null;
  const bodyWriteBlockedRef = useRef(bodyWriteBlocked);
  bodyWriteBlockedRef.current = bodyWriteBlocked;

  useEffect(() => {
    if (!preparing) return;
    let cancelled = false;
    void callbacksRef.current.flushOwnDrafts().then(
      () => {
        if (!cancelled) callbacksRef.current.onCenterReady?.();
      },
      () => {
        // 失敗の案内は AutoSave（通知）か競合の帯が出している。
        if (!cancelled) setFailedAttempt(attempt);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [preparing, attempt, entryId]);

  useEffect(() => {
    if (!stale || center === "mounted" || claimed) return;
    let cancelled = false;
    void (async () => {
      const warn = (step: string) => (error: unknown) => {
        debugLog.warn("CenterBodyHandoff", step, errorDetail(error));
      };
      // 中央が外れる時の保存か破棄を待つ。失敗した下書きは AutoSave が持ち続ける。
      await flushAutoSavesForEntity(kind, entryId).catch(
        warn("center editor save failed"),
      );
      // 保存に失敗しても DB を読み直す。欄が写しを受けていない間があると、古い
      // 本文に新しい版が付き、保存済みの文を上書きする。
      let apply: () => void;
      try {
        apply = await callbacksRef.current.loadBodyAfterCenter();
      } catch (error) {
        // 読めない時は本文欄を隠して書かないままにする。再読込、幅の往復、
        // 項目の切替えでやり直す。
        warn("body reload failed")(error);
        if (!cancelled) toast.error(i18next.t(LOAD_FAILED_KEY[kind]));
        return;
      }
      // 読む間に中央がまた開いたら、当てない（次に閉じた時に読み直す）。
      if (cancelled || isCenterBodyClaimed(kind, entryId)) return;
      apply();
      setStaleAfter(null);
    })();
    return () => {
      cancelled = true;
    };
  }, [stale, center, claimed, kind, entryId, reloadToken]);

  const notifyBodySaved = useCallback(() => {
    if (failedRef.current) setSavedWhileBlocked((count) => count + 1);
  }, []);

  const bodyHidden = preparing || center === "mounted" || staleAfter === "wide";

  return {
    bodyHidden,
    /** タブの中央の分。欄は見せたまま入力を止める。 */
    bodyReadOnly: claimed || staleAfter === "tab",
    // 欄が隠れている間（広い表示の中央）は、読むだけの理由を出さない。
    openInCentralTab: claimed && !bodyHidden,
    bodyWriteBlocked,
    bodyWriteBlockedRef,
    notifyBodySaved,
  };
}
