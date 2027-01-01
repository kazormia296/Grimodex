import {
  canProceedAfterChatStop,
  confirmStopActiveTurn,
} from "@/application/lifecycle/chatStopConfirm";
import {
  blockIfUnlicensed,
  LICENSE_WRITE_RESTRICTED_ERROR,
} from "@/features/license/gate";

/** 生成中の応答の中断を断ったので、作らなかった。失敗ではないので、知らせは出さない。 */
export class ProjectCreateDeclinedError extends Error {
  constructor() {
    super("Project creation was declined while a response is active");
    this.name = "ProjectCreateDeclinedError";
  }
}

/**
 * 作成は新しい作品への切替を伴う。生成中の応答があれば、作り始める前に中断を確認する。
 * 作れないのに応答だけ止めないように、ライセンスの拒否を確認より先に置く。
 */
export async function confirmBeforeProjectCreate(): Promise<void> {
  if (blockIfUnlicensed()) throw new Error(LICENSE_WRITE_RESTRICTED_ERROR);
  const decision = confirmStopActiveTurn("switch", "project_switch");
  if (decision !== true && !canProceedAfterChatStop(await decision)) {
    throw new ProjectCreateDeclinedError();
  }
}
