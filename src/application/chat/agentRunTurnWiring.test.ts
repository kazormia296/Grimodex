import { describe, expect, it, vi } from "vitest";
import { parseAgentRunNotifyRequest } from "@/../electron/shared/agentRunLifecycleWire";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import {
  createTurnAgentRun,
  createTurnAgentRunFactory,
} from "./agentRunTurnWiring";

vi.mock("@/lib/agentRunNotifyApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: vi.fn(),
}));

const preflight = {
  activeSceneId: "scene",
  effectiveSceneId: "scene",
  userMsg: {
    id: "user",
    sessionId: "session",
    role: "user" as const,
    content: "  作者の発言\n続き  ",
    createdAt: "2026-12-03T00:00:00.000Z",
  },
  assistantMsg: {
    id: "assistant",
    sessionId: "session",
    role: "assistant" as const,
    content: "",
    createdAt: "2026-12-03T00:00:00.001Z",
  },
};
const turn = {
  agentPath: true,
  operationId: "operation",
  projectId: "project",
  chatSessionId: "session",
  preflight,
  commandInstruction: "  命令\n",
  workspacePath: "/workspace",
};

describe("AgentRun のターン配線", () => {
  it("製品の旗が閉じていれば開始入力を読まず通知もしない", () => {
    const readPreflight = vi.fn(() => preflight);
    const input = Object.defineProperty({ ...turn }, "preflight", {
      get: readPreflight,
    });

    expect(createTurnAgentRun(input)).toBeUndefined();
    expect(readPreflight).not.toHaveBeenCalled();
    expect(notifyAgentRun).not.toHaveBeenCalled();
  });

  it.each([
    ["非 Agent または公開 Web 検索", { agentPath: false }],
    ["セッションなし", { chatSessionId: null }],
    ["ワークスペースなし", { workspacePath: undefined }],
  ] as const)("旗が開いていても %s の回は通知しない", (_, patch) => {
    const notify = vi.fn<typeof notifyAgentRun>().mockResolvedValue("recorded");
    const forTurn = createTurnAgentRunFactory(notify);

    expect(forTurn({ ...turn, ...patch })).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it("捕捉した文脈とループ上限を、有効な開始要求として一度だけ送る", async () => {
    const notify = vi.fn<typeof notifyAgentRun>().mockResolvedValue("recorded");
    const forTurn = createTurnAgentRunFactory(notify);
    const first = forTurn(turn)!;
    const second = forTurn({
      ...turn,
      preflight: { ...preflight, activeSceneId: "", effectiveSceneId: "" },
      commandInstruction: undefined,
      workspacePath: "/next-workspace",
      operationId: "second",
    })!;
    const options = {
      mentionedSceneIds: ["mentioned-scene"],
      mentionedCodexIds: ["mentioned-codex"],
    };
    const mentions = first.captureMentions(options);
    expect(mentions).toEqual(options);
    expect(mentions.mentionedSceneIds).not.toBe(options.mentionedSceneIds);
    expect(mentions.mentionedCodexIds).not.toBe(options.mentionedCodexIds);
    options.mentionedSceneIds.push("later-scene");
    options.mentionedCodexIds.push("later-codex");
    const startFirst = first.startFor(37_000, 16);
    const startSecond = second.startFor(82_000, 25);
    expect(first.recorded()).toBe(false);
    expect(notify).not.toHaveBeenCalled();

    await Promise.all([
      startFirst(
        { model: "model", provider: "configured" },
        {
          provider: "resolved",
          resolvedEndpointId: "endpoint",
        },
      ),
      startSecond(),
      startFirst({ model: "later-model" }),
    ]);

    expect(first.recorded()).toBe(true);
    expect(second.recorded()).toBe(true);
    const identity = {
      chatSessionId: turn.chatSessionId,
      projectId: turn.projectId,
      userMessageId: preflight.userMsg.id,
      assistantMessageId: preflight.assistantMsg.id,
      userMessage: preflight.userMsg.content,
    };
    const timestamps = {
      userCreatedAt: preflight.userMsg.createdAt,
      assistantCreatedAt: preflight.assistantMsg.createdAt,
    };
    expect(notify.mock.calls).toEqual([
      [
        {
          ...identity,
          event: "start",
          operationId: turn.operationId,
          expectedWorkspacePath: turn.workspacePath,
          provider: "resolved",
          model: "model",
          endpointId: "endpoint",
          w0: {
            ...timestamps,
            turn: {
              activeSceneId: "scene",
              effectiveSceneId: "scene",
              mentionedSceneIds: ["mentioned-scene"],
              mentionedCodexIds: ["mentioned-codex"],
              commandInstruction: turn.commandInstruction,
            },
            limits: {
              tokenBudget: 37_000,
              maxToolCalls: 16,
              maxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
            },
          },
        },
      ],
      [
        {
          ...identity,
          event: "start",
          operationId: "second",
          expectedWorkspacePath: "/next-workspace",
          w0: {
            ...timestamps,
            turn: {
              activeSceneId: null,
              effectiveSceneId: null,
              mentionedSceneIds: [],
              mentionedCodexIds: [],
              commandInstruction: null,
            },
            limits: {
              tokenBudget: 82_000,
              maxToolCalls: 25,
              maxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
            },
          },
        },
      ],
    ]);
    for (const [request] of notify.mock.calls) {
      expect(parseAgentRunNotifyRequest(request).ok).toBe(true);
    }
  });
});
