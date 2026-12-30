import type {
  TurnControl,
  TurnCoordinator,
} from "@/features/chat/turn/turnCoordinator";
import type {
  ChatStoreActionPorts,
  ChatStoreSet,
} from "./chatStoreActionPorts";
import type { ChatState } from "./chatStoreTypes";
import {
  captureSessionMutationAuthority,
  isSessionTargetForAuthority,
} from "./chatSessionAuthority";

type LiveView = Pick<
  ChatState,
  "streamingDraft" | "agentProgress" | "subAgentProgress"
>;
const liveViews = new WeakMap<TurnControl, LiveView>();

export function isTurnVisible(state: ChatState, control: TurnControl): boolean {
  return (
    state.activeSessionId === control.sessionId &&
    (state.activeProjectId === null ||
      state.activeProjectId === control.request.projectId)
  );
}

function streamingChange(state: ChatState, id: string | null, active: boolean) {
  const ids = new Set(state.streamingSessionIds);
  const started = active && !ids.has(id);
  if (active) ids.add(id);
  else ids.delete(id);
  return {
    streamingSessionIds: ids,
    turnStartGeneration: (state.turnStartGeneration ?? 0) + Number(started),
  };
}

/** 選択の変更と表示中の回の投影を同じ通知にする。 */
export function projectTurnSelection(
  set: ChatStoreSet,
  current: TurnCoordinator["current"],
): ChatStoreSet {
  return (update) =>
    set((state) => {
      const patch = typeof update === "function" ? update(state) : update;
      if (patch === state || patch.streamingSessionIds) return patch;
      if (
        patch.activeSessionId !== undefined &&
        patch.activeSessionId !== state.activeSessionId
      ) {
        const control = current(patch.activeSessionId);
        const live = control && liveViews.get(control);
        return {
          ...patch,
          isStreaming: state.streamingSessionIds.has(patch.activeSessionId),
          streamingDraft: live?.streamingDraft ?? null,
          agentProgress: live?.agentProgress ?? null,
          subAgentProgress: live?.subAgentProgress ?? null,
        };
      }
      if (patch.isStreaming === undefined) return patch;
      return {
        ...patch,
        ...streamingChange(state, state.activeSessionId, patch.isStreaming),
      };
    });
}

/** 回の途中で表示を離れても、差分と確定処理は同じ行を参照する。 */
export function createTurnView(
  ports: ChatStoreActionPorts,
  control: TurnControl,
  initial = ports.get(),
): ChatStoreActionPorts {
  let origin = initial;
  const get = () => {
    const state = ports.get();
    return isTurnVisible(state, control) && !state.isLoadingMessages
      ? state
      : origin;
  };
  const set: ChatStoreSet = (update) => {
    const state = ports.get();
    const source = get();
    const patch = typeof update === "function" ? update(source) : update;
    if (patch === source) return;
    const adopting =
      origin.activeSessionId === null &&
      control.sessionId !== null &&
      patch.activeSessionId === control.sessionId;
    const visible = adopting
      ? state.activeSessionId === null
      : isTurnVisible(state, control);
    origin = { ...source, ...patch };
    const { streamingDraft, agentProgress, subAgentProgress } = origin;
    liveViews.set(control, { streamingDraft, agentProgress, subAgentProgress });
    if (patch.messages && control.surface === "chat" && control.rows) {
      const row = patch.messages.find(
        ({ id }) => id === control.assistantMessageId,
      );
      if (row) control.rows.assistant = row;
    }
    const publish: Partial<ChatState> = visible ? { ...patch } : {};
    if (patch.pendingUserQuestionBySession)
      publish.pendingUserQuestionBySession = patch.pendingUserQuestionBySession;
    if (adopting) {
      const created = patch.sessions?.find(
        ({ id }) => id === control.sessionId,
      );
      if (
        !visible &&
        created &&
        isSessionTargetForAuthority(
          created,
          captureSessionMutationAuthority(state),
        ) &&
        !state.sessions.some(({ id }) => id === created.id)
      )
        publish.sessions = [created, ...state.sessions];
      const ids = new Set(state.streamingSessionIds);
      if (ids.delete(null)) ids.add(control.sessionId);
      publish.streamingSessionIds = ids;
    } else if (patch.isStreaming !== undefined) {
      const change = streamingChange(
        state,
        control.sessionId,
        patch.isStreaming,
      );
      Object.assign(publish, change);
      publish.isStreaming = change.streamingSessionIds.has(
        state.activeSessionId,
      );
    }
    if (Object.keys(publish).length) ports.set(publish);
  };
  return { get, set };
}
