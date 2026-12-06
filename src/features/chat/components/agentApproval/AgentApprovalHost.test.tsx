// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import {
  clearPendingAgentApproval,
  setPendingAgentApproval,
} from "@/application/chat/agentApprovalRegistry";
import AgentApprovalHost from "./AgentApprovalHost";
import type { AgentApprovalCardProps } from "./AgentApprovalCard";

const rendered = vi.hoisted(() => ({
  calls: [] as unknown[],
}));

// カード本体は別の試験が見る。ここでは、host が何を渡し、いつ出すかだけを見る。
vi.mock("./AgentApprovalCard", async () => {
  const { createElement } = await import("react");
  return {
    default: (props: AgentApprovalCardProps) => {
      rendered.calls.push(props);
      return createElement("div", {
        "data-testid": "approval-card",
        "data-interaction": props.interactionId,
      });
    },
  };
});

const PENDING = {
  conversationId: "conversation-1",
  projectId: "project-1",
  interactionId: "interaction-1",
} as const;

afterEach(() => {
  cleanup();
  rendered.calls.length = 0;
  clearPendingAgentApproval(PENDING.conversationId, PENDING.interactionId);
  clearPendingAgentApproval(PENDING.conversationId, "interaction-2");
  clearPendingAgentApproval("conversation-2", "interaction-3");
});

function renderHost(
  conversationId: string = PENDING.conversationId,
  projectId: string = "project-1",
) {
  return render(
    <AgentApprovalHost conversationId={conversationId} projectId={projectId} />,
  );
}

describe("承認カードの host", () => {
  it("登録簿が空の間は何も出さない", () => {
    renderHost();
    expect(screen.queryByTestId("approval-card")).toBeNull();
  });

  it("登録簿に待ちが入るとカードを出し、承認の ID と口を渡す", () => {
    renderHost();
    act(() => setPendingAgentApproval(PENDING));

    expect(screen.getByTestId("approval-card").dataset.interaction).toBe(
      "interaction-1",
    );
    const props = rendered.calls.at(-1) as AgentApprovalCardProps;
    expect(props.projectId).toBe("project-1");
    expect(props.interactionId).toBe("interaction-1");
    expect(typeof props.api.get).toBe("function");
    expect(typeof props.api.answer).toBe("function");
    expect(typeof props.api.onChanged).toBe("function");
  });

  it("開く前から入っていた待ちも出す（パネルを開き直した時）", () => {
    setPendingAgentApproval(PENDING);
    renderHost();
    expect(screen.getByTestId("approval-card")).toBeTruthy();
  });

  it("別の会話の待ちは出さない", () => {
    renderHost("conversation-2");
    act(() => setPendingAgentApproval(PENDING));
    expect(screen.queryByTestId("approval-card")).toBeNull();
  });

  it("別の作品の待ちは出さない", () => {
    renderHost(PENDING.conversationId, "project-2");
    act(() => setPendingAgentApproval(PENDING));
    expect(screen.queryByTestId("approval-card")).toBeNull();
  });

  it("関門が待ちを終えて登録簿が空になると、カードを外す", () => {
    renderHost();
    act(() => setPendingAgentApproval(PENDING));
    expect(screen.getByTestId("approval-card")).toBeTruthy();

    act(() =>
      clearPendingAgentApproval(PENDING.conversationId, PENDING.interactionId),
    );
    expect(screen.queryByTestId("approval-card")).toBeNull();
  });

  it("待ちが入れ替わっても、カードに渡す口は同じ object のまま", () => {
    renderHost();
    act(() => setPendingAgentApproval(PENDING));
    act(() =>
      setPendingAgentApproval({ ...PENDING, interactionId: "interaction-2" }),
    );

    expect(screen.getByTestId("approval-card").dataset.interaction).toBe(
      "interaction-2",
    );
    const apis = (rendered.calls as AgentApprovalCardProps[]).map(
      (props) => props.api,
    );
    expect(apis.length).toBeGreaterThanOrEqual(2);
    expect(new Set(apis).size).toBe(1);
  });
});
