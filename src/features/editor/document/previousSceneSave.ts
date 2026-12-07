import i18next from "i18next";
import { pendingRetiringSaves } from "@/hooks/useAutoSave";
import type { DocumentKey } from "./documentKey";

/** 前の画面の保存を待つ上限。超えたら読込み失敗にし、保存が終わってから読み直す。 */
export const PREVIOUS_SAVE_WAIT_MS = 10_000;

/**
 * 閉じた画面がこの場面をまだ保存している間は読まない。先に読むと古い本文で入力が
 * 開き、後の保存が版の競合になる。保存が無ければ null（読込みを遅らせない）。
 * 保存が失敗した時も resolve し、読み手は確定している行を読む。
 * 上限を超えたら reject する。その後に保存が終われば onLateFinish を呼ぶ。
 */
export function previousSceneSave(
  documentKey: DocumentKey,
  onLateFinish: () => void,
): Promise<void> | null {
  const saving = pendingRetiringSaves(documentKey);
  if (!saving) return null;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(i18next.t("sceneLoad.previousSaveRunning")));
      void saving.then(onLateFinish);
    }, PREVIOUS_SAVE_WAIT_MS);
    void saving.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
