// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_APPROVAL_ENABLED } from "@/application/chat/agentApprovalAvailability";
import {
  getPendingAgentApproval,
  subscribePendingAgentApproval,
} from "@/application/chat/agentApprovalRegistry";
import { listenForMastraApprovals } from "@/application/chat/mastraApprovalRegistration";
import { answerAgentApproval, getAgentApproval } from "@/lib/agentApprovalApi";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_CHANGED_EVENT,
  AGENT_APPROVAL_GET_COMMAND,
} from "@/../electron/shared/agentApprovalChannel";
import type { AgentApprovalClosedState } from "@/../electron/shared/agentApprovalWire";
import AgentApprovalSlot from "./AgentApprovalSlot";

vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ja" } }),
}));
vi.mock("@/features/chronicle/api", () => ({
  getProjectCalendar: vi.fn(),
  calendarFromRow: vi.fn(),
}));

const scope = { projectId: "project", interactionId: "i1" };
const event = { ...scope, conversationId: "chat" };
const expiryMs = 60_000;

function installBridge() {
  expect(AGENT_APPROVAL_ENABLED).toBe(false);
  const listeners = new Set<(value: unknown) => void>();
  const notify = (value: unknown) =>
    act(async () => {
      for (const listener of listeners) listener(value);
    });
  const awaiting = {
    kind: "awaiting",
    interactionId: scope.interactionId,
    executionId: "e1",
    chatMessageId: "m1",
    toolCallId: "t1",
    expiresAt: new Date(Date.now() + expiryMs).toISOString(),
    card: {
      layout: "tree",
      toolName: "apply_ai_tree_plan",
      changes: [
        {
          op: "rename",
          node: { id: "scene", label: "old" },
          titleBefore: "old",
          titleAfter: "new",
        },
      ],
    },
  };
  let state: AgentApprovalClosedState | undefined;
  const answer = vi.fn();
  const invoke = vi.fn(async (command: string, args: unknown) => {
    if (command === AGENT_APPROVAL_ANSWER_COMMAND) {
      answer(args);
      return { ok: true, value: "accepted" };
    }
    expect.soft(command).toBe(AGENT_APPROVAL_GET_COMMAND);
    expect.soft(args).toStrictEqual(scope);
    return {
      ok: true,
      value: state
        ? { kind: "closed", interactionId: scope.interactionId, state }
        : awaiting,
    };
  });
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      invoke,
      listen: (channel: string, listener: (value: unknown) => void) => {
        if (channel === AGENT_APPROVAL_CHANGED_EVENT) listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  const stop = listenForMastraApprovals();
  onTestFinished(stop);
  expect(listenForMastraApprovals()).toBe(stop);
  expect(listeners.size).toBe(1);
  return {
    invoke,
    answer,
    notify,
    setClosed(result: AgentApprovalClosedState) {
      state = result;
    },
    async expectCleared() {
      expect(getPendingAgentApproval("chat")).toBeUndefined();
      expect(screen.queryByTestId("agent-approval-card")).toBeNull();
      invoke.mockClear();
      await getAgentApproval(scope);
      await answerAgentApproval({ ...scope, decision: "approved" });
      expect(invoke).not.toHaveBeenCalled();
    },
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.grimodex;
});

it("同じ Mastra の通知を再読しても、登録の通知と書き換えのカードは一つだけ", async () => {
  const { invoke, notify } = installBridge();
  const changed = vi.fn();
  onTestFinished(subscribePendingAgentApproval(changed));
  render(<AgentApprovalSlot conversationId="chat" projectId="project" />);
  await notify(scope);
  expect(invoke).not.toHaveBeenCalled();
  expect(getPendingAgentApproval("chat")).toBeUndefined();
  await notify(event);
  expect(invoke).toHaveBeenNthCalledWith(1, AGENT_APPROVAL_GET_COMMAND, scope);
  const pending = getPendingAgentApproval("chat");
  expect(pending).toEqual(event);
  await screen.findByText("old → new");
  invoke.mockClear();
  await notify({ ...event });
  expect(invoke).toHaveBeenCalledWith(AGENT_APPROVAL_GET_COMMAND, scope);
  expect(getPendingAgentApproval("chat")).toBe(pending);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("agent-approval-card")).toHaveTextContent(
    "old → new",
  );
});

it.each(["approved", "rejected"] as const)(
  "通知の会話だけにカードを出し、共通の回答 API に一度だけ送る: %s",
  async (decision) => {
    const { notify, invoke, answer, setClosed, expectCleared } =
      installBridge();
    await notify(event);
    expect(getPendingAgentApproval("chat")).toEqual(event);
    await getAgentApproval(event);
    expect(invoke).toHaveBeenLastCalledWith(AGENT_APPROVAL_GET_COMMAND, scope);
    invoke.mockClear();
    await getAgentApproval({ ...scope, projectId: "other" });
    await answerAgentApproval({ ...scope, interactionId: "other", decision });
    expect(invoke).not.toHaveBeenCalled();
    const view = render(
      <AgentApprovalSlot conversationId="other" projectId="project" />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    view.rerender(
      <AgentApprovalSlot conversationId="chat" projectId="project" />,
    );
    const button = await screen.findByRole("button", {
      name:
        decision === "approved"
          ? "chat.agentApproval.approve"
          : "chat.agentApproval.reject",
    });
    await notify({ ...scope, interactionId: "other" });
    expect(getPendingAgentApproval("chat")).toEqual(event);
    expect(answer).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(answer).toHaveBeenCalledExactlyOnceWith({ ...scope, decision });
    setClosed(decision);
    await notify(decision === "rejected" ? scope : event);
    await expectCleared();
  },
);

it.each(["suspended", "cancelled"] as const)(
  "期限切れ・取消しの通知で、回答せず登録とカードを外す: %s",
  async (state) => {
    vi.useFakeTimers();
    const { notify, answer, setClosed, expectCleared } = installBridge();
    await notify(event);
    render(<AgentApprovalSlot conversationId="chat" projectId="project" />);
    await act(async () => vi.dynamicImportSettled());
    expect(screen.getByText("old → new")).toBeVisible();
    expect(getPendingAgentApproval("chat")).toEqual(event);
    setClosed(state);
    if (state === "suspended") {
      // 決着通知が遅れても、期限後の再読で回答ボタンは表示されない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(expiryMs + 1_000);
      });
      expect(screen.getByRole("status")).toHaveTextContent(
        "chat.agentApproval.interrupted",
      );
      expect(screen.queryByRole("button")).toBeNull();
    }
    await notify(scope);
    await expectCleared();
    expect(answer).not.toHaveBeenCalled();
  },
);
