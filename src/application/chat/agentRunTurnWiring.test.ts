import { describe, expect, it, vi } from "vitest";
import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import {
  createTurnAgentRun,
  createTurnAgentRunFactory,
} from "./agentRunTurnWiring";

vi.mock("@/lib/agentRunNotifyApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: vi.fn(),
}));

const turn = {
  agentPath: true,
  operationId: "operation",
  projectId: "project",
  chatSessionId: "session",
  userMessageId: "user",
  assistantMessageId: "assistant",
  workspacePath: "/workspace",
};

async function expectInert(hooks: ReturnType<typeof createTurnAgentRun>) {
  await expect(hooks.start()).resolves.toBeUndefined();
  await expect(hooks.finalizing("completed")).resolves.toBeUndefined();
  await expect(hooks.finalized()).resolves.toBeUndefined();
  await expect(hooks.closed("provider_error")).resolves.toBeUndefined();
  expect(hooks.recorded()).toBe(false);
}

describe("AgentRun turn hooks", () => {
  it("keeps all hooks inert with the default flag", async () => {
    await expectInert(createTurnAgentRun(turn));
    expect(notifyAgentRun).not.toHaveBeenCalled();
  });

  it.each([
    ["non-agent route", { agentPath: false }],
    ["public web search route", { agentPath: false }],
    ["missing session", { chatSessionId: null }],
    ["missing workspace", { workspacePath: undefined }],
  ] as const)("keeps %s inert with notification enabled", async (_, patch) => {
    const notify = vi.fn<typeof notifyAgentRun>().mockResolvedValue("recorded");
    const forTurn = createTurnAgentRunFactory(true, notify);

    await expectInert(forTurn({ ...turn, ...patch }));
    expect(notify).not.toHaveBeenCalled();
  });

  it("uses each captured workspace and includes only supplied start overrides", async () => {
    const notify = vi.fn<typeof notifyAgentRun>().mockResolvedValue("recorded");
    const forTurn = createTurnAgentRunFactory(true, notify);
    const first = forTurn({ ...turn, overrides: { provider: "openrouter" } });
    const second = forTurn({
      ...turn,
      workspacePath: "/next-workspace",
      operationId: "second",
    });
    expect(first.recorded()).toBe(false);
    await Promise.all([
      first.start(),
      second.start({ model: "model", provider: null, endpointId: "endpoint" }),
      first.start(),
    ]);
    expect(first.recorded()).toBe(true);
    expect(second.recorded()).toBe(true);
    const identity = {
      chatSessionId: turn.chatSessionId,
      projectId: turn.projectId,
      userMessageId: turn.userMessageId,
      assistantMessageId: turn.assistantMessageId,
    };
    expect(notify.mock.calls).toEqual([
      [
        {
          ...identity,
          event: "start",
          operationId: turn.operationId,
          expectedWorkspacePath: turn.workspacePath,
          provider: "openrouter",
        },
      ],
      [
        {
          ...identity,
          event: "start",
          operationId: "second",
          expectedWorkspacePath: "/next-workspace",
          model: "model",
          endpointId: "endpoint",
        },
      ],
    ]);
  });
});
