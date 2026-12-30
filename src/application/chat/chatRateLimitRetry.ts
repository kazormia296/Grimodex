import {
  canScheduleQuiescenceMutation,
  subscribeQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";
import { isPreparingChatSwitch } from "@/features/timelapse/genesisQuiescence";
import { getTreeProjectId } from "@/features/tree/treeProjection";
import { subscribeCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { createRetryRun } from "./chatRateLimitRetryRun";
import { isCapturedWorkspaceCurrent } from "./chatSessionAuthority";
import type { ChatState } from "./chatStoreTypes";
import type { ChatTurnStoreActionCompositionPorts } from "./chatTurnStoreActions";

type Options = NonNullable<Parameters<ChatState["sendMessage"]>[2]>;
type Scope = Pick<ChatState, "activeSceneId" | "chatScope" | "scopeAnchorId">;
export type ChatRetryTarget = Readonly<
  Scope & Pick<ChatState, "activeProjectId" | "activeSessionId">
>;

export function matchesRetryTarget(state: ChatState, target: ChatRetryTarget) {
  return (
    target.activeSessionId !== null &&
    state.activeSessionId === target.activeSessionId &&
    state.activeProjectId === target.activeProjectId &&
    state.activeSceneId === target.activeSceneId &&
    state.chatScope === target.chatScope &&
    state.scopeAnchorId === target.scopeAnchorId
  );
}

export function createChatRateLimitRetry(
  ports: ChatTurnStoreActionCompositionPorts,
) {
  const { get, set, subscribe } = ports;
  const pending = new Map<
    string | null,
    { cancel(stopping?: boolean): boolean; detach(): void; scheduled: boolean }
  >();

  function reserve(
    control: TurnControl,
    text: string,
    instruction: string | undefined,
    options: Options | undefined,
    { activeSceneId, chatScope, scopeAnchorId }: Scope,
  ) {
    const {
      sessionId,
      request: { projectId, workspace },
    } = control;
    const target: ChatRetryTarget = Object.freeze({
      activeSessionId: sessionId,
      activeProjectId: projectId,
      activeSceneId,
      chatScope,
      scopeAnchorId,
    });
    const attempt = (options?._rateLimitRetry ?? 0) + 1;
    const admitted = canScheduleQuiescenceMutation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof createRetryRun> | undefined;
    let returned = false;
    // 対象を移った回の保存判定が終わるまで、停止では札だけを外す。
    let decidingPreservation = true;
    let cancelled = false;
    const current = () => pending.get(sessionId) === ticket;
    const sameTarget = () =>
      matchesRetryTarget(get(), target) &&
      isCapturedWorkspaceCurrent(workspace);
    const allowed = () =>
      sameTarget() &&
      getTreeProjectId() === projectId &&
      getLoadedProjectId() === projectId &&
      canScheduleQuiescenceMutation() &&
      !isPreparingChatSwitch();
    const restore = () => {
      if (returned || !sessionId) return false;
      returned = true;
      try {
        return options?._onCliNoResponse?.(sessionId, { text }) ?? false;
      } catch {
        return false;
      }
    };
    const detach = () => {
      if (current()) pending.delete(sessionId);
      clearTimeout(timer);
      unsubscribe.forEach((off) => off());
    };
    const release = () => {
      if (!current()) return false;
      detach();
      const state = get();
      if (
        state.isRateLimitRetryPending &&
        !pending.get(state.activeSessionId)?.scheduled
      )
        set({ isRateLimitRetryPending: false });
      return true;
    };
    const cancel = (stopping = false) => {
      if (!current()) return false;
      if (retry) return retry.cancel(stopping);
      cancelled = true;
      release();
      return !decidingPreservation && restore();
    };
    const ticket = { cancel, detach, scheduled: false };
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
    pending.get(sessionId)?.detach();
    pending.set(sessionId, ticket);
    return {
      release,
      cancel,
      notPreserved: () => {
        decidingPreservation = false;
        if (cancelled) restore();
      },
      attempt,
      schedule: (error: string) => {
        if (!current()) return;
        if (!admitted || !sameTarget() || !canScheduleQuiescenceMutation()) {
          cancel();
          return;
        }
        const fail = () => {
          if (!current()) return;
          if (!sameTarget()) return cancel();
          detach();
          set({ isRateLimitRetryPending: false, error });
          restore();
        };
        // 読込みは待ち時間内だけ。送信開始は timer の同期判定から動かさない。
        void import("./chatRateLimitRetryRun").then(({ createRetryRun }) => {
          if (!current()) return;
          retry = createRetryRun(
            ports,
            { target, attempt, current, allowed, detach, release, restore },
            text,
            instruction,
            options,
          );
        }, fail);
        timer = setTimeout(() => {
          if (!current()) return;
          if (!retry) return fail();
          void retry.run().catch(() => {});
        }, 10_000);
        ticket.scheduled = true;
        set({ isRateLimitRetryPending: true });
      },
    };
  }
  return {
    reserve,
    cancel: (stopping = false) =>
      pending.get(get().activeSessionId)?.cancel(stopping) ?? false,
  };
}
