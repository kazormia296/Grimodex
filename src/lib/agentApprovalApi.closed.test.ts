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

it("旗が閉じている間も通知を聞き、従来の承認では何も呼ばない", async () => {
  const invoke = vi.fn();
  const listen = vi.fn((_channel: string, _receive: (event: unknown) => void) =>
    vi.fn(),
  );
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: { shell: "electron", invoke, listen },
  });
  const interaction = { projectId: "project", interactionId: "interaction" };

  const handler = vi.fn();
  const unsubscribe = onAgentApprovalChanged(handler);
  expect(listen).toHaveBeenCalledOnce();
  listen.mock.calls[0]![1](interaction);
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
  unsubscribe();
  expect(handler).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});
