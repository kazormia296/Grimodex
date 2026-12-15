import i18next from "@/lib/i18n";
import { toast } from "sonner";
import {
  captureSwitchDrafts,
  discardCloseDrafts,
} from "@/application/bootstrap/closeUnload";
import { getProjectRevision } from "@/application/project/currentProjectAuthority";
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";
import {
  getDraftRevision,
  hasUnresolvedMatrixBeatDrafts,
} from "@/lib/editorQuiescence";
import { classifyCloseFailure } from "./closeFailureClassification";
import { exportRecoveryDrafts } from "./exportRecoveryDrafts";

let sequence = 0;
let shownNoticeId: string | undefined;
let pendingAction: (() => Promise<void>) | undefined;

export function _resetSwitchBlockedNoticeForTests(): void {
  shownNoticeId = pendingAction = undefined;
  sequence++;
}

/**
 * 新しい切替の試みの前に、前の知らせを消す（古い操作が残って別の知らせと重ならないように）。
 * sonner の dismiss(id) は次のフレームで配信されるので、同じ id を次の知らせに使うと、速く失敗した
 * 新しい知らせが出た直後に消える。知らせごとに id を変える。id の無い dismiss() は全てを消すので呼ばない。
 */
export function beginSwitchAttempt(): number {
  const attempt = ++sequence;
  pendingAction = undefined;
  const previous = shownNoticeId;
  shownNoticeId = undefined;
  if (previous !== undefined) toast.dismiss(previous);
  return attempt;
}

function prepareAction(
  error: unknown,
  retry: () => Promise<unknown> | void,
  attempt: number,
) {
  try {
    if (
      attempt !== sequence ||
      !(error instanceof Error && error.name === "StrictQuiescenceError") ||
      hasUnresolvedMatrixBeatDrafts()
    )
      return;
    const binding = getWorkspaceBindingRevision();
    const project = getProjectRevision();
    const revision = getDraftRevision();
    const snapshot = captureSwitchDrafts();
    if (!snapshot) return;
    const current = () => {
      try {
        return (
          snapshot.same() &&
          attempt === sequence &&
          binding === getWorkspaceBindingRevision() &&
          project === getProjectRevision() &&
          revision === getDraftRevision() &&
          !hasUnresolvedMatrixBeatDrafts()
        );
      } catch {
        return false;
      }
    };
    if (!current()) return;
    return async () => {
      if (!current()) return;
      try {
        const path = await exportRecoveryDrafts(classifyCloseFailure(error), {
          drafts: snapshot.drafts,
          current,
        });
        if (!path || !current()) return;
      } catch {
        if (attempt === sequence)
          toast.error(i18next.t("closeSaveFailure.exportFailed"));
        return;
      }
      discardCloseDrafts();
      await retry();
    };
  } catch {
    // 写しが読めないときも切替を拒んだ知らせは出す。
    return;
  }
}

/**
 * 作品・作業場の切替が、未保存の分の静止で拒まれた時の知らせ。書き出せる分があれば、終了の画面と
 * 同じ順（書き出し → 破棄）で、切替をやり直す操作を付ける。操作がある間は自動で消えない。
 */
export function notifySwitchFailure(
  error: unknown,
  message: string,
  retry: () => Promise<unknown> | void,
  attempt = beginSwitchAttempt(),
): void {
  const action = prepareAction(error, retry, attempt);
  if (!action) {
    toast.error(message);
    return;
  }
  pendingAction = action;
  shownNoticeId = `switch-blocked-by-unsaved:${attempt}`;
  toast.error(message, {
    id: shownNoticeId,
    duration: Infinity,
    action: {
      label: i18next.t("closeSaveFailure.switchExportDiscard"),
      onClick: () => {
        if (attempt !== sequence) return;
        const run = pendingAction;
        pendingAction = undefined;
        void run?.().catch(() => {});
      },
    },
  });
}
