import {
  canProceedAfterChatStop,
  confirmStopActiveTurn,
} from "@/application/lifecycle/chatStopConfirm";
import { guardInlineAiBeforeLeave } from "@/features/editor/inlineAi/pendingGuard";
import {
  blockIfUnlicensed,
  LICENSE_WRITE_RESTRICTED_ERROR,
} from "@/features/license/gate";

/** 作る前に取りやめた。失敗ではないので、呼び手は失敗の知らせを出さない。 */
export class ProjectCreateDeclinedError extends Error {
  constructor() {
    super("Project creation was declined before it started");
    this.name = "ProjectCreateDeclinedError";
  }
}

/**
 * 作成は新しい作品への切替を伴う。生成中の応答があれば、作り始める前に中断を確認する。
 * 作れない・切り替えられないのに応答だけ止めないように、ほかの拒否を確認より先に置く。
 * 提案の差分が未確定のままだと、作品はできても切り替わらず、取り込みが今の作品に入る。
 */
export async function confirmBeforeProjectCreate(): Promise<void> {
  if (blockIfUnlicensed()) throw new Error(LICENSE_WRITE_RESTRICTED_ERROR);
  if (guardInlineAiBeforeLeave()) throw new ProjectCreateDeclinedError();
  const decision = confirmStopActiveTurn("switch", "project_switch");
  if (decision !== true && !canProceedAfterChatStop(await decision)) {
    throw new ProjectCreateDeclinedError();
  }
}
