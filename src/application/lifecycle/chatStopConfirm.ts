import { create } from "zustand";
import {
  captureChatStopScope,
  getActiveTurnStopper,
  type ChatStopCause,
} from "@/lib/activeTurnStopRegistry";

export type ChatStopConfirmKind = "close" | "switch" | "restore";

export interface ChatStopConfirmRequest {
  kind: ChatStopConfirmKind;
  answer: (ok: boolean) => void;
}

export const useChatStopConfirmStore = create<{
  request: ChatStopConfirmRequest | null;
}>(() => ({ request: null }));

type Decision = false | (() => boolean);

export function canProceedAfterChatStop(decision: true | Decision): boolean {
  return decision === true || (decision !== false && decision());
}

let pending: {
  kind: ChatStopConfirmKind;
  decision: Promise<Decision>;
  decline: () => void;
} | null = null;

/** 再確認の描画待ちにも、元の終了要求と一緒に取り消す。 */
export function cancelCloseConfirmation(): void {
  if (pending?.kind === "close") pending.decline();
}

/** 応答が無ければ同期で通す。了承時は、呼び手が静止直前に照合する判定を返す。 */
export function confirmStopActiveTurn(
  kind: ChatStopConfirmKind,
  cause?: ChatStopCause,
): true | Promise<Decision> {
  if (pending) {
    return pending.kind === kind ? pending.decision : Promise.resolve(false);
  }
  if (!getActiveTurnStopper()?.isActive()) return true;

  let resolve!: (result: Decision) => void;
  const decision = new Promise<Decision>((done) => {
    resolve = done;
  });
  function finish(result: Decision) {
    if (pending?.decision !== decision) return;
    pending = null;
    if (useChatStopConfirmStore.getState().request) {
      useChatStopConfirmStore.setState({ request: null });
    }
    resolve(result);
  }
  function ask() {
    if (pending?.decision !== decision) return;
    const { initial, isCurrent, canSwitch } = captureChatStopScope();
    const request: ChatStopConfirmRequest = {
      kind,
      answer(ok) {
        if (useChatStopConfirmStore.getState().request !== request) return;
        if (!ok) return finish(false);
        useChatStopConfirmStore.setState({ request: null });
        if (pending?.decision !== decision) return;
        if (!isCurrent()) {
          if (typeof requestAnimationFrame === "function")
            requestAnimationFrame(ask);
          else setTimeout(ask, 0);
          return;
        }
        const stopper = getActiveTurnStopper();
        try {
          if (stopper?.isActive()) {
            if (stopper.stopAll)
              stopper.stopAll(cause, initial?.controls ?? []);
            else stopper.stop(cause);
          }
        } catch {
          // 停止の途中の失敗では、確認の状態を残さず、断った扱いで終える。
          return finish(false);
        }
        const stopped = () => canSwitch(true);
        finish(stopped() ? stopped : false);
      },
    };
    useChatStopConfirmStore.setState({ request });
  }
  pending = { kind, decision, decline: () => finish(false) };
  ask();
  return decision;
}
