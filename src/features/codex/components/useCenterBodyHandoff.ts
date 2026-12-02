import i18next from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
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

function hasCodexConflict(
  conflicts: ReturnType<typeof useExternalWriteStore.getState>["conflicts"],
  entryId: string,
): number {
  return conflicts.filter(
    (conflict) =>
      conflict.documentKey?.kind === "codex" &&
      conflict.documentKey.id === entryId,
  ).length;
}

/**
 * 同じ本文を中央と詳細欄の 2 か所から書かないための受け渡し。欄は mount した
 * まま隠す（unmount の保存が古い本文を書き戻さないようにする）。
 */
export function useCenterBodyHandoff({
  entryId,
  center,
  reloadToken,
  flushOwnDrafts,
  loadBodyAfterCenter,
  onCenterReady,
}: Options) {
  // 中央があった後は、DB を読み直すまで欄の本文は古いかもしれない。
  const [stale, setStale] = useState(false);
  if (center === "mounted" && !stale) setStale(true);

  const conflictCount = useExternalWriteStore((state) =>
    hasCodexConflict(state.conflicts, entryId),
  );
  const [savedWhileBlocked, setSavedWhileBlocked] = useState(0);
  const attempt = `${conflictCount}:${reloadToken}:${savedWhileBlocked}`;
  // 保存できなかった時は今の表示のままにする。保存の成功、競合の解決、
  // 幅の変更のどれかでやり直す。
  const [failedAttempt, setFailedAttempt] = useState<string | null>(null);
  if (center !== "preparing" && failedAttempt !== null) setFailedAttempt(null);
  const preparing = center === "preparing" && failedAttempt !== attempt;
  const bodyWriteBlocked = center === "mounted" || stale;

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
    if (!stale || center === "mounted") return;
    let cancelled = false;
    void (async () => {
      const warn = (step: string) => (error: unknown) => {
        debugLog.warn("CodexDetail", step, errorDetail(error));
      };
      // 中央が外れる時の保存か破棄を待つ。失敗した下書きは AutoSave が持ち続ける。
      await flushAutoSavesForEntity("codex", entryId).catch(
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
        if (!cancelled) toast.error(i18next.t("codex.store.loadFailed"));
        return;
      }
      if (cancelled) return;
      apply();
      setStale(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [stale, center, entryId, reloadToken]);

  const notifyBodySaved = useCallback(() => {
    if (failedRef.current) setSavedWhileBlocked((count) => count + 1);
  }, []);

  return {
    bodyHidden: preparing || bodyWriteBlocked,
    bodyWriteBlocked,
    bodyWriteBlockedRef,
    notifyBodySaved,
  };
}
