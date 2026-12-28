// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_APPROVAL_ENABLED } from "@/application/chat/agentApprovalAvailability";
import { getPendingAgentApproval } from "@/application/chat/agentApprovalRegistry";
import { listenForMastraApprovals } from "@/application/chat/mastraApprovalRegistration";
import {
  AGENT_APPROVAL_CHANGED_EVENT,
  AGENT_APPROVAL_GET_COMMAND,
} from "@/../electron/shared/agentApprovalChannel";
import { ChatPanel } from "./ChatPanel";
import { useChatStore } from "./chatStore";

vi.mock("./useChatSessionLifecycle", () => ({
  useChatSessionLifecycle: vi.fn(),
}));
vi.mock("./components/ChatInput", () => ({ ChatInput: () => null }));
vi.mock("./components/agentApproval/AgentApprovalSlot", () => ({
  default: ({ conversationId }: { conversationId: string }) => (
    <div data-testid="approval-slot">{conversationId}</div>
  ),
}));

const scope = { projectId: "project", interactionId: "approval" };
const event = { ...scope, conversationId: "chat" };
function bridge() {
  let notify: ((payload: unknown) => void) | undefined;
  const get = vi.fn().mockResolvedValue({
    ok: true,
    value: {
      kind: "awaiting",
      interactionId: scope.interactionId,
      executionId: "execution",
      chatMessageId: "message",
      toolCallId: "call",
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      card: { layout: "tree", toolName: "apply_ai_tree_plan", changes: [] },
    },
  });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (command: string, args: unknown) =>
      command === AGENT_APPROVAL_GET_COMMAND
        ? get(args)
        : { ok: true, value: { rows: [] } },
    listen: (name: string, listener: (payload: unknown) => void) => {
      if (name === AGENT_APPROVAL_CHANGED_EVENT) notify = listener;
      return () => {};
    },
  });
  return { get, notify: (payload: unknown) => notify!(payload) };
}

afterEach(() => {
  cleanup();
  const stop = listenForMastraApprovals();
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("旗が閉じた ChatPanel は表示中の作品・会話に Mastra の登録がある間だけ承認枠を描く", async () => {
  expect(AGENT_APPROVAL_ENABLED).toBe(false);
  const { notify } = bridge();
  useChatStore.setState({
    activeProjectId: scope.projectId,
    activeSessionId: "chat",
    messages: [
      {
        id: "m",
        sessionId: "chat",
        role: "user",
        content: "質問",
        createdAt: new Date().toISOString(),
      },
    ],
  });
  render(<ChatPanel />);
  await act(async () => vi.dynamicImportSettled());
  const slot = () => screen.queryByTestId("approval-slot");
  expect(slot()).toBeNull();
  await act(async () => notify(event));
  expect(getPendingAgentApproval("chat")).toEqual(event);
  expect(slot()).toHaveTextContent("chat");
  act(() => useChatStore.setState({ activeProjectId: "other" }));
  expect(slot()).toBeNull();
  act(() => useChatStore.setState({ activeProjectId: scope.projectId }));
  expect(slot()).toHaveTextContent("chat");
  act(() => useChatStore.setState({ activeSessionId: "other" }));
  expect(slot()).toBeNull();
});

function failFirstRead() {
  vi.useFakeTimers();
  const { get, notify } = bridge();
  get.mockRejectedValueOnce(new Error("read failed"));
  listenForMastraApprovals();
  notify(event);
  return { get, notify };
}

it("通知直後の get が失敗しても 3 秒後に再読し、登録できたら止める", async () => {
  const { get } = failFirstRead();
  await vi.advanceTimersByTimeAsync(2_999);
  expect(get).toHaveBeenCalledTimes(1);
  expect(getPendingAgentApproval("chat")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(get).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenLastCalledWith(scope);
  expect(getPendingAgentApproval("chat")).toEqual(event);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(get).toHaveBeenCalledTimes(2);
});

it.each(["suspended", "approved", "rejected"])(
  "再読待ちに届いた決着通知で get を止める: %s",
  async (state) => {
    const { get, notify } = failFirstRead();
    get.mockResolvedValueOnce({
      ok: true,
      value: { kind: "closed", interactionId: scope.interactionId, state },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    notify(scope);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(getPendingAgentApproval("chat")).toBeUndefined();
  },
);
