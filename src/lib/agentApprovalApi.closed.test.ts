// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  answerAgentApproval,
  beginAgentApproval,
  getAgentApproval,
  onAgentApprovalChanged,
} from "./agentApprovalApi";

afterEach(() => {
  delete window.grimodex;
});

it("keeps every approval channel closed when the flag is off", async () => {
  const invoke = vi.fn();
  const listen = vi.fn();
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: { shell: "electron", invoke, listen },
  });
  const interaction = { projectId: "project", interactionId: "interaction" };

  await expect(
    beginAgentApproval(
      { executionId: "run", toolCallId: "tool-call" },
      new AbortController().signal,
    ),
  ).resolves.toEqual({ kind: "refused", reason: "unavailable" });
  await expect(
    answerAgentApproval({ ...interaction, decision: "rejected" }),
  ).resolves.toBe("unknown");
  await expect(getAgentApproval(interaction)).resolves.toEqual({
    kind: "unavailable",
  });
  const handler = vi.fn();
  const unsubscribe = onAgentApprovalChanged(handler);
  unsubscribe();
  expect(handler).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
});
