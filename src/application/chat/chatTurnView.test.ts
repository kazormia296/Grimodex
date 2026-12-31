import { describe, expect, it } from "vitest";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";
import type { ChatState } from "./chatStoreTypes";
import {
  createTurnView,
  isTurnVisible,
  projectTurnSelection,
} from "./chatTurnView";

function store() {
  let state = {
    activeSessionId: "a",
    activeProjectId: "p",
    messages: [],
    streamingSessionIds: new Set(),
    turnStartGeneration: 0,
  } as unknown as ChatState;
  const control = {
    sessionId: "a",
    request: { projectId: "p" },
  } as TurnControl;
  const ports = {
    get: () => state,
    set: (
      patch: Partial<ChatState> | ((value: ChatState) => Partial<ChatState>),
    ) => {
      state = {
        ...state,
        ...(typeof patch === "function" ? patch(state) : patch),
      };
    },
  };
  const select = projectTurnSelection(ports.set, (id) =>
    id === "a" ? control : null,
  );
  return { ports, control, select };
}

describe("送信元と表示先", () => {
  it("同じ作品の同じ会話だけが表示先になる", () => {
    const { ports, control } = store();
    expect(isTurnVisible(ports.get(), control)).toBe(true);
    expect(
      isTurnVisible({ ...ports.get(), activeSessionId: "b" }, control),
    ).toBe(false);
    expect(
      isTurnVisible({ ...ports.get(), activeProjectId: "other" }, control),
    ).toBe(false);
  });

  it("道具と子の進捗は表示中の回だけを投影する", () => {
    const { ports, control, select } = store();
    const a = createTurnView(ports, control);
    const progress = {
      totalCalls: 1,
      maxCalls: 8,
      tokensUsed: 5,
      tokenBudget: 10,
    };
    a.set({
      isStreaming: true,
      agentProgress: progress,
      subAgentProgress: progress,
    });
    select({ activeSessionId: "b" });
    expect(ports.get()).toMatchObject({
      agentProgress: null,
      subAgentProgress: null,
    });
    a.set({ agentProgress: { ...progress, totalCalls: 2 } });
    select({ activeSessionId: "a" });
    expect(ports.get()).toMatchObject({
      agentProgress: { totalCalls: 2 },
      subAgentProgress: progress,
    });
  });

  it("選択を戻すと裏で進んだ差分を復元し、別の回の終了は今の表示を消さない", () => {
    const { ports, control, select } = store();
    const a = createTurnView(ports, control);
    a.set({
      isStreaming: true,
      streamingDraft: { messageId: "1", content: "A" },
    });
    select({ activeSessionId: "b" });
    expect(ports.get()).toMatchObject({
      isStreaming: false,
      streamingDraft: null,
    });
    const b = createTurnView(ports, { ...control, sessionId: "b" });
    b.set({
      isStreaming: true,
      streamingDraft: { messageId: "2", content: "B" },
    });
    a.set({ streamingDraft: { messageId: "1", content: "AA" } });
    expect(ports.get().streamingDraft?.content).toBe("B");
    expect(ports.get().streamingSessionIds).toEqual(new Set(["a", "b"]));
    select({ activeSessionId: "a" });
    b.set({ isStreaming: false, streamingDraft: null });
    expect(ports.get()).toMatchObject({
      isStreaming: true,
      streamingDraft: { content: "AA" },
      turnStartGeneration: 2,
    });
    expect(ports.get().streamingSessionIds).toEqual(new Set(["a"]));
  });
});
