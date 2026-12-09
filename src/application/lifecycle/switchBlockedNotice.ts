import i18next from "@/lib/i18n";
import { toast } from "sonner";
import { discardCloseDrafts } from "@/application/bootstrap/closeUnload";
import { classifyCloseFailure } from "./closeFailureClassification";
import {
  exportRecoveryDrafts,
  hasRecoverableDrafts,
} from "./exportRecoveryDrafts";

let noticeSequence = 0;
let shownNoticeId: string | undefined;

export function _resetSwitchBlockedNoticeForTests(): void {
  shownNoticeId = undefined;
}

/**
 * 新しい切替の試みの前に、前の知らせを消す（古い操作が残って別の知らせと重ならないように）。
 * sonner の dismiss(id) は次のフレームで配信されるので、同じ id を次の知らせに使うと、速く失敗した
 * 新しい知らせが出た直後に消える。知らせごとに id を変える。id の無い dismiss() は全てを消すので呼ばない。
 */
export function dismissSwitchBlockedNotice(): void {
  if (shownNoticeId === undefined) return;
  toast.dismiss(shownNoticeId);
  shownNoticeId = undefined;
}

async function exportDiscardAndRetry(
  error: unknown,
  retry: () => Promise<unknown> | void,
): Promise<void> {
  if (hasRecoverableDrafts()) {
    try {
      // 取りやめ（null）も失敗も、何も破棄せず、切替もしない。
      if ((await exportRecoveryDrafts(classifyCloseFailure(error))) === null)
        return;
    } catch {
      toast.error(i18next.t("closeSaveFailure.exportFailed"));
      return;
    }
    discardCloseDrafts();
  }
  await retry();
}

/**
 * 作品・作業場の切替が、未保存の分の静止で拒まれた時の知らせ。書き出せる分があれば、終了の画面と
 * 同じ順（書き出し → 破棄）で、切替をやり直す操作を付ける。操作がある間は自動で消えない。
 */
export function notifySwitchFailure(
  error: unknown,
  message: string,
  retry: () => Promise<unknown> | void,
): void {
  if (
    !(error instanceof Error && error.name === "StrictQuiescenceError") ||
    !hasRecoverableDrafts()
  ) {
    toast.error(message);
    return;
  }
  dismissSwitchBlockedNotice();
  shownNoticeId = `switch-blocked-by-unsaved:${(noticeSequence += 1)}`;
  toast.error(message, {
    id: shownNoticeId,
    duration: Infinity,
    action: {
      label: i18next.t("closeSaveFailure.switchExportDiscard"),
      onClick: () => void exportDiscardAndRetry(error, retry).catch(() => {}),
    },
  });
}
