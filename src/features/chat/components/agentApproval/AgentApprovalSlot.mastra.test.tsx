// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_APPROVAL_ENABLED } from "@/application/chat/agentApprovalAvailability";
import { getPendingAgentApproval } from "@/application/chat/agentApprovalRegistry";
import { answerAgentApproval, getAgentApproval } from "@/lib/agentApprovalApi";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
} from "@/../electron/shared/agentApprovalChannel";
import AgentApprovalSlot from "./AgentApprovalSlot";

vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ja" } }),
}));
vi.mock("@/features/chronicle/api", () => ({
  getProjectCalendar: vi.fn(),
  calendarFromRow: vi.fn(),
}));

afterEach(() => {
  cleanup();
  delete window.grimodex;
});

it.each(["approved", "rejected", "suspended"])(
  "旗を閉じたまま通知の会話だけにカードを出し、決着で消す: %s",
  async (state) => {
    expect(AGENT_APPROVAL_ENABLED).toBe(false);
    const scope = { projectId: "project", interactionId: "i1" };
    const event = { ...scope, conversationId: "chat" };
    const listeners = new Set<(value: unknown) => void>();
    const notify = (value: unknown) =>
      act(async () => {
        for (const listener of listeners) listener(value);
      });
    let closed = false;
    const invoke = vi.fn(async (command: string, args: unknown) => {
      if (command === AGENT_APPROVAL_ANSWER_COMMAND)
        return { ok: true, value: "accepted" };
      expect(command).toBe(AGENT_APPROVAL_GET_COMMAND);
      expect(args).toStrictEqual(scope);
      return {
        ok: true,
        value: closed
          ? { kind: "closed", interactionId: "i1", state }
          : {
              kind: "awaiting",
              interactionId: "i1",
              executionId: "e1",
              chatMessageId: "m1",
              toolCallId: "t1",
              expiresAt: new Date(Date.now() + 60000).toISOString(),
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
            },
      };
    });
    Object.defineProperty(window, "grimodex", {
      configurable: true,
      value: {
        invoke,
        listen: (_: string, listener: (value: unknown) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const { listenForMastraApprovals } =
      await import("@/application/chat/mastraApprovalRegistration");
    const stop = listenForMastraApprovals();
    onTestFinished(stop);
    expect(listenForMastraApprovals()).toBe(stop);
    expect(listeners.size).toBe(1);
    await notify(scope);
    expect(invoke).not.toHaveBeenCalled();
    expect(getPendingAgentApproval("chat")).toBeUndefined();
    await notify(event);
    expect(getPendingAgentApproval("chat")).toEqual(event);
    await getAgentApproval(event);
    expect(invoke).toHaveBeenLastCalledWith(AGENT_APPROVAL_GET_COMMAND, scope);
    invoke.mockClear();
    await getAgentApproval({ ...scope, projectId: "other" });
    await answerAgentApproval({
      ...scope,
      interactionId: "other",
      decision: "approved",
    });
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
        state === "approved"
          ? "chat.agentApproval.approve"
          : "chat.agentApproval.reject",
    });
    await notify({ ...scope, interactionId: "other" });
    expect(getPendingAgentApproval("chat")).toEqual(event);
    if (state !== "suspended") {
      fireEvent.click(button);
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(AGENT_APPROVAL_ANSWER_COMMAND, {
          ...scope,
          decision: state,
        }),
      );
    }
    closed = true;
    await notify(state === "rejected" ? scope : event);
    expect(getPendingAgentApproval("chat")).toBeUndefined();
    expect(screen.queryByRole("button")).toBeNull();
    invoke.mockClear();
    await getAgentApproval(scope);
    await answerAgentApproval({ ...scope, decision: "approved" });
    expect(invoke).not.toHaveBeenCalled();
  },
);
