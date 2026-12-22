import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingAgentApproval,
  getPendingAgentApproval,
  setPendingAgentApproval,
  subscribePendingAgentApproval,
} from "./agentApprovalRegistry";

const first = {
  conversationId: "conversation-1",
  projectId: "project",
  interactionId: "interaction-1",
};
const replacement = { ...first, interactionId: "interaction-2" };
const otherConversation = { ...first, conversationId: "conversation-2" };

afterEach(() => {
  clearPendingAgentApproval(first.conversationId, first.interactionId);
  clearPendingAgentApproval(
    replacement.conversationId,
    replacement.interactionId,
  );
  clearPendingAgentApproval(
    otherConversation.conversationId,
    otherConversation.interactionId,
  );
});

describe("承認待ちの登録簿", () => {
  it("会話ごとに一件を持ち、同じ会話では上書きする", () => {
    setPendingAgentApproval(first);
    setPendingAgentApproval(otherConversation);
    setPendingAgentApproval(replacement);
    expect(getPendingAgentApproval(first.conversationId)).toEqual(replacement);
    expect(getPendingAgentApproval(otherConversation.conversationId)).toEqual(
      otherConversation,
    );
  });

  it("同じ内容なら同じ参照を返し、通知しない", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePendingAgentApproval(listener);
    try {
      setPendingAgentApproval(first);
      const snapshot = getPendingAgentApproval(first.conversationId);
      setPendingAgentApproval({ ...first });
      expect(getPendingAgentApproval(first.conversationId)).toBe(snapshot);
      expect(listener).toHaveBeenCalledTimes(1);

      setPendingAgentApproval({ ...first, projectId: "another-project" });
      expect(getPendingAgentApproval(first.conversationId)).not.toBe(snapshot);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("登録・削除を通知し、別の承認の片付けと購読解除後は通知しない", () => {
    const listener = vi.fn(() => getPendingAgentApproval(first.conversationId));
    const unsubscribe = subscribePendingAgentApproval(listener);
    try {
      setPendingAgentApproval(replacement);
      clearPendingAgentApproval(first.conversationId, first.interactionId);
      expect(getPendingAgentApproval(first.conversationId)).toEqual(
        replacement,
      );
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveLastReturnedWith(replacement);

      clearPendingAgentApproval(
        replacement.conversationId,
        replacement.interactionId,
      );
      expect(getPendingAgentApproval(first.conversationId)).toBeUndefined();
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveLastReturnedWith(undefined);
    } finally {
      unsubscribe();
    }

    setPendingAgentApproval(first);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
