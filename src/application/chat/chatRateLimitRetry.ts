import {
  canScheduleQuiescenceMutation,
  subscribeQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";
import { isPreparingChatSwitch } from "@/features/timelapse/genesisQuiescence";
import { getTreeProjectId } from "@/features/tree/treeProjection";
import { subscribeCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { isCapturedWorkspaceCurrent } from "./chatSessionAuthority";
import type { ChatState } from "./chatStoreTypes";
import type { ChatTurnStoreActionCompositionPorts } from "./chatTurnStoreActions";

type Options = NonNullable<Parameters<ChatState["sendMessage"]>[2]>;

export function createChatRateLimitRetry({
  get,
  set,
  subscribe,
  turnRuntime,
}: ChatTurnStoreActionCompositionPorts) {
  let pending:
    | { cancel: (stopping?: boolean) => boolean; detach(): void }
    | undefined;

  function reserve(
    control: TurnControl,
    text: string,
    instruction?: string,
    options?: Options,
  ) {
    const {
      sessionId,
      request: { projectId, workspace },
    } = control;
    const attempt = (options?._rateLimitRetry ?? 0) + 1;
    const admitted = canScheduleQuiescenceMutation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = false;
    let saved = false;
    let accepted = false;
    let returned = false;
    let awaitingCapture = false;
    const current = () => pending === ticket;
    const sameTarget = () =>
      sessionId !== null &&
      get().activeSessionId === sessionId &&
      get().activeProjectId === projectId &&
      isCapturedWorkspaceCurrent(workspace);
    const allowed = () =>
      sameTarget() &&
      getTreeProjectId() === projectId &&
      getLoadedProjectId() === projectId &&
      canScheduleQuiescenceMutation() &&
      !isPreparingChatSwitch();
    const restore = () => {
      if (returned || saved || !sessionId) return false;
      returned = true;
      try {
        return options?._onCliNoResponse?.(sessionId, { text }) ?? false;
      } catch {
        return false;
      }
    };
    const detach = () => {
      pending = undefined;
      clearTimeout(timer);
      unsubscribe.forEach((off) => off());
    };
    const release = () => {
      if (!current()) return false;
      detach();
      if (get().isRateLimitRetryPending)
        set({ isRateLimitRetryPending: false });
      return true;
    };
    const cancel = (stopping = false) => {
      if (!current()) return false;
      awaitingCapture =
        started &&
        !!turnRuntime.coordinator.current()?.preTransportAdmissionPending;
      release();
      if (started && !stopping) get().stopGeneration();
      if (awaitingCapture) return false;
      return restore();
    };
    const ticket = { cancel, detach };
    const check = () => {
      if (!sameTarget()) cancel();
    };
    const unsubscribe = [
      subscribe(check),
      subscribeCurrentWorkspaceIdentity(check),
      subscribeQuiescenceLease(({ active }) => {
        if (active) cancel();
      }),
    ];
    // 受付前に次の 429 が届いたときも、本文は新しい札だけが持つ。
    pending?.detach();
    pending = ticket;
    const run = async () => {
      if (!current()) return;
      if (!allowed() || get().isStreaming) {
        cancel();
        return;
      }
      started = true;
      try {
        await get().sendMessage(text, instruction, {
          ...options,
          _rateLimitRetry: attempt,
          _retryTurn: {
            current: () => current() && allowed(),
            saved: () => {
              saved = true;
            },
            aborted: () => {
              if (accepted) restore();
            },
          },
          _onAccepted: () => {
            accepted = true;
            if (release()) options?._onAccepted?.();
          },
        });
      } finally {
        if (!accepted && (awaitingCapture || release())) restore();
      }
    };
    return {
      release,
      cancel,
      attempt,
      schedule: () => {
        if (!current()) return;
        if (!admitted || !sameTarget() || !canScheduleQuiescenceMutation()) {
          cancel();
          return;
        }
        timer = setTimeout(() => {
          void run().catch(() => {});
        }, 10_000);
        set({ isRateLimitRetryPending: true });
      },
    };
  }
  return {
    reserve,
    cancel: (stopping = false) => pending?.cancel(stopping) ?? false,
  };
}
