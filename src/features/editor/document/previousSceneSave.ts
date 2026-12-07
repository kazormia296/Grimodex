import i18next from "i18next";
import {
  hasRetiringSave,
  subscribeAutoSaveUnsavedState,
} from "@/hooks/useAutoSave";
import { useWorkspaceStore } from "@/features/workspace/store";
import { encodeDocumentKey, type DocumentKey } from "./documentKey";

/** 前の画面の保存を待つ上限。超えたら読込み失敗にし、保存が終わってから読み直す。 */
export const PREVIOUS_SAVE_WAIT_MS = 10_000;

/** 文書ごとの待ちの一続きの期限。読み直しが重なっても延びず、書き終われば消える。 */
const deadlines = new Map<string, number>();

function sharedDeadline(documentKey: DocumentKey): number {
  const key = encodeDocumentKey(documentKey);
  const current = deadlines.get(key);
  if (current !== undefined) return current;
  const deadline = Date.now() + PREVIOUS_SAVE_WAIT_MS;
  deadlines.set(key, deadline);
  const stop = subscribeAutoSaveUnsavedState(() => {
    if (hasRetiringSave(documentKey)) return;
    stop();
    deadlines.delete(key);
  });
  return deadline;
}

/**
 * workspace の切替中は読込みが拒まれる。待ちが切替にずれ込んだ時に、切替が終わるまで
 * 待つ（切り替わればその画面は外れ、signal の abort で抜ける）。切替中でなければ null。
 */
export function workspaceSwitchSettled(
  signal: AbortSignal,
): Promise<void> | null {
  const switching = () =>
    useWorkspaceStore.getState().workspaceSwitchInProgress;
  if (signal.aborted || !switching()) return null;
  return new Promise((resolve) => {
    const done = () => {
      unsubscribe();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const unsubscribe = useWorkspaceStore.subscribe(() => {
      if (!switching()) done();
    });
    signal.addEventListener("abort", done);
  });
}

/**
 * 閉じた画面がこの場面をまだ保存している間は読まない。先に読むと古い本文で入力が
 * 開き、後の保存が版の競合になる。保存が無ければ null（読込みを遅らせない）。
 * 失敗した分の自動の再試行や、待っている間に始まった再試行も待つ。再試行が無ければ
 * 失敗でも resolve し、読み手は確定している行を読む。
 * 上限を超えたら reject する。その後に保存が終われば onLateFinish を呼ぶ。
 * signal の abort（読込みを捨てた）で timer と購読を外し、resolve する。
 */
export function previousSceneSave(
  documentKey: DocumentKey,
  signal: AbortSignal,
  onLateFinish: () => void,
): Promise<void> | null {
  if (signal.aborted || !hasRetiringSave(documentKey)) return null;
  const deadline = sharedDeadline(documentKey);
  return new Promise((resolve, reject) => {
    let late = false;
    const stop = () => {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      stop();
      resolve();
    };
    const unsubscribe = subscribeAutoSaveUnsavedState(() => {
      if (hasRetiringSave(documentKey)) return;
      stop();
      if (late) onLateFinish();
      else resolve();
    });
    const timer = setTimeout(
      () => {
        late = true;
        reject(new Error(i18next.t("sceneLoad.previousSaveRunning")));
      },
      Math.max(0, deadline - Date.now()),
    );
    signal.addEventListener("abort", abort);
  });
}
