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

// 操作を付ける知らせ（関数）、Matrix の稿が残るため操作を外して常駐させる知らせ（"matrix-held"）、
// 文だけの知らせ（undefined）のどれにするかを決める。
type Prepared = (() => Promise<void>) | "matrix-held";

function prepareAction(
  error: unknown,
  retry: () => Promise<unknown> | void,
  attempt: number,
): Prepared | undefined {
  try {
    if (
      attempt !== sequence ||
      !(error instanceof Error && error.name === "StrictQuiescenceError")
    )
      return;
    const binding = getWorkspaceBindingRevision();
    const project = getProjectRevision();
    const revision = getDraftRevision();
    const snapshot = captureSwitchDrafts();
    if (!snapshot) return;
    // ほかに書き出せる稿があるときだけ、Matrix の稿を理由に操作を外して常駐させる。
    if (hasUnresolvedMatrixBeatDrafts()) return "matrix-held";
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
        // 新しい試みが始まっていても、書き出しの失敗は知らせる（破棄と再試行はしない）。
        toast.error(i18next.t("closeSaveFailure.exportFailed"));
        return;
      }
      discardCloseDrafts();
      await retry();
    };
  } catch {
    // 写しが読めないときも切替を拒んだ知らせは出す（操作は付けない）。Matrix の稿があるときも、
    // ほかに書き出せる稿の有無が分からないので、文だけを出す。
    return;
  }
}

/**
 * 作品・作業場の切替が、未保存の分の静止で拒まれた時の知らせ。書き出せる分があれば、終了の画面と
 * 同じ順（書き出し → 破棄）で、切替をやり直す操作を付ける。操作がある間は自動で消えない。
 * Matrix の未確定の稿が残るときは、書き出して破棄の操作を外し、操作なしで常駐させる。
 * どちらの知らせも、次の切替の試みで消える。
 */
export function notifySwitchFailure(
  error: unknown,
  message: string,
  retry: () => Promise<unknown> | void,
  attempt = beginSwitchAttempt(),
): void {
  const prepared = prepareAction(error, retry, attempt);
  if (!prepared) {
    toast.error(message);
    return;
  }
  shownNoticeId = `switch-blocked-by-unsaved:${attempt}`;
  if (prepared === "matrix-held") {
    pendingAction = undefined;
    toast.error(message, { id: shownNoticeId, duration: Infinity });
    return;
  }
  pendingAction = prepared;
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
