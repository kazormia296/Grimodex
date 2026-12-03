import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseAgentRunNotifyRequest,
  type AgentRunNotifyRequest,
} from "@/../electron/shared/agentRunLifecycleWire";
import { AGENT_RUN_START_COMMAND_MAX_BYTES } from "@/../electron/shared/agentRunLimits";
import * as chatApi from "@/features/chat/chatApi";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { runAgentLoop } from "@/features/chat/agent/agentLoop";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import { useChatStore } from "@/features/chat/chatStore";
import { setCurrentImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import { useTreeStore } from "@/features/tree/treeStore";
import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { pendingCompletedTurnPersistence } from "./pendingCompletedTurnPersistence";

const gate = vi.hoisted(() => ({ enabled: true }));
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return gate.enabled;
  },
}));
vi.mock("@/lib/agentRunNotifyApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: vi.fn(),
}));
vi.mock("@/features/chat/agent/agentLoop", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/chat/agent/agentLoop")>();
  return { ...actual, runAgentLoop: vi.fn(actual.runAgentLoop) };
});
vi.mock("@/features/chat/contextBuilder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/chat/contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/features/project/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "project", title: "作品", language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: async () => {},
}));

const session = {
  id: "session",
  projectId: "project",
  nodeId: "scene",
  codexAnchorId: null,
  snippetAnchorId: null,
  title: "会話",
  titleManual: 1,
  model: "local-test-model",
  createdAt: "2026-12-03T00:00:00.000Z",
  updatedAt: "2026-12-03T00:00:00.000Z",
};
const reply = {
  blocks: [{ type: "text" as const, content: "応答" }],
  stopReason: "end_turn" as const,
};
const toolReply = {
  blocks: [
    ...reply.blocks,
    {
      type: "tool_use" as const,
      id: "tool",
      name: "undeclared_tool",
      input: {},
    },
  ],
  stopReason: "tool_use" as const,
};
const notify = vi.mocked(notifyAgentRun);
const refreshContextLayers = vi.fn<
  ReturnType<typeof useChatStore.getState>["refreshContextLayers"]
>(async () => null);
registerChatContextPreparation(chatContextPreparationComposition);

beforeEach(() => {
  vi.clearAllMocks();
  gate.enabled = true;
  notify.mockReset().mockResolvedValue("recorded");
  setCurrentImeWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  useTreeStore.setState({ projectId: session.projectId });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai-compatible",
      model: session.model,
      toolProtocolMode: "native",
      openaiCompatibleEndpoints: [
        {
          id: "endpoint",
          label: "接続先",
          baseUrl: "http://127.0.0.1:12345/v1",
          customMaxContext: 16_384,
          customMaxOutput: 1_024,
        },
      ],
      activeOpenaiCompatibleEndpointId: "endpoint",
    },
  });
  useChatStore.setState({
    activeSceneId: "scene",
    activeProjectId: session.projectId,
    activeSessionId: session.id,
    sessions: [session],
    messages: [],
    chatScope: "scene",
    agentMode: true,
    ragEnabled: false,
    refreshContextLayers,
  });
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
  vi.spyOn(chatApi, "saveMessagePrompt").mockResolvedValue(undefined);
  vi.spyOn(chatApi, "abortChatStream").mockResolvedValue({
    abortCommandAcknowledged: true,
    transportTerminationObserved: true,
  });
  vi.spyOn(chatApi, "addMessage").mockImplementation(
    async (sessionId, role, content, options) => ({
      sessionId,
      role,
      content,
      id: options?.id ?? "",
      createdAt: options?.createdAt ?? "",
    }),
  );
  vi.spyOn(chatApi, "sendAgentMessage").mockResolvedValue(reply);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  pendingCompletedTurnPersistence.discard({ kind: "all" });
});

function savedRoles() {
  return vi.mocked(chatApi.addMessage).mock.calls.map(([, role]) => role);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("AgentRun の開始から保存まで", () => {
  it("preflight と文脈準備と実際のループの値を最初の送信の前に一度だけ通知する", async () => {
    const mentions = {
      mentionedSceneIds: ["scene-2"],
      mentionedCodexIds: ["codex"],
    };
    vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce(toolReply);
    await useChatStore
      .getState()
      .sendMessage(" 作者の発言\n続き ", " 命令\n", mentions);
    expect(useChatStore.getState().error).toBeNull();

    const [request] = notify.mock.calls[0]!;
    const [context] = refreshContextLayers.mock.calls[0]!;
    const [loop] = vi.mocked(runAgentLoop).mock.calls[0]!;
    const [user, assistant] = useChatStore.getState().messages;
    expect(context?.mentionedSceneIds).not.toBe(mentions.mentionedSceneIds);
    expect(context?.mentionedCodexIds).not.toBe(mentions.mentionedCodexIds);
    expect(parseAgentRunNotifyRequest(request).ok).toBe(true);
    expect(request).toMatchObject({
      event: "start",
      userMessage: user.content,
      w0: {
        userCreatedAt: user.createdAt,
        assistantCreatedAt: assistant.createdAt,
        turn: {
          activeSceneId: context?.preparationSeed?.activeSceneId,
          effectiveSceneId: context?.preparationSeed?.effectiveSceneId,
          mentionedSceneIds: context?.mentionedSceneIds,
          mentionedCodexIds: context?.mentionedCodexIds,
          commandInstruction: context?.commandInstruction,
        },
        limits: {
          tokenBudget: loop.tokenBudget,
          maxToolCalls: loop.maxToolCalls,
          maxUserQuestions: loop.maxUserQuestions ?? DEFAULT_MAX_USER_QUESTIONS,
        },
      },
    });
    expect(vi.mocked(chatApi.sendAgentMessage)).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
      "start",
      "finalizing",
      "finalized",
    ]);
    expect(notify.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(chatApi.sendAgentMessage).mock.invocationCallOrder[0],
    );
    expect(savedRoles()).toEqual(["user", "assistant"]);
  });

  it.each(["旗閉鎖", "命令の上限超過", "invalid", "unrecorded"] as const)(
    "%s でも生成し、作者の発言・応答の順に保存する",
    async (condition) => {
      gate.enabled = condition !== "旗閉鎖";
      if (condition === "invalid" || condition === "unrecorded") {
        notify.mockResolvedValueOnce(condition);
      }
      const commandInstruction =
        condition === "命令の上限超過"
          ? "猫".repeat(Math.floor(AGENT_RUN_START_COMMAND_MAX_BYTES / 3) + 1)
          : undefined;
      const mentionedSceneIds = ["scene-2"];

      await useChatStore
        .getState()
        .sendMessage("作者の発言", commandInstruction, { mentionedSceneIds });

      expect(chatApi.sendAgentMessage).toHaveBeenCalledOnce();
      if (!gate.enabled) {
        expect(refreshContextLayers.mock.lastCall?.[0]?.mentionedSceneIds).toBe(
          mentionedSceneIds,
        );
      }
      expect(savedRoles()).toEqual(["user", "assistant"]);
      expect(vi.mocked(chatApi.addMessage).mock.calls[0]?.[2]).toBe(
        "作者の発言",
      );
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual(
        condition === "invalid" || condition === "unrecorded" ? ["start"] : [],
      );
    },
  );

  it.each([
    ["完了", ["finalizing", "finalized"], ["user", "assistant"]],
    ["例外", ["closed"], []],
    ["手動停止の保存成功", ["finalizing", "finalized"], ["user"]],
    ["手動停止の保存失敗", ["finalizing"], ["user", "user"]],
    ["プロジェクト切替", ["closed"], ["user"]],
    ["権限喪失による放棄", [], []],
  ] as const)(
    "開始応答が２秒を過ぎた回の %s で、保存と通知を所定の順序で行う",
    async (ending, events, roles) => {
      vi.useFakeTimers();
      const dispatched = deferred();
      const committed = deferred();
      let activeOperation: string | undefined;
      const addMessage = vi.mocked(chatApi.addMessage);
      const saveMessage = addMessage.getMockImplementation()!;
      if (ending === "手動停止の保存失敗") {
        addMessage.mockRejectedValue(new Error("作者の発言の保存に失敗"));
      }
      notify.mockImplementation(async (request: AgentRunNotifyRequest) => {
        if (request.event === "start") {
          dispatched.resolve();
          await committed.promise;
          activeOperation = request.operationId;
        } else {
          await committed.promise;
          if (request.operationId !== activeOperation) return "unrecorded";
          if (request.event !== "finalizing") activeOperation = undefined;
        }
        return "recorded";
      });
      if (ending === "例外") {
        vi.mocked(chatApi.sendAgentMessage).mockRejectedValueOnce(
          new Error("送信エラー"),
        );
      } else if (ending !== "完了") {
        vi.mocked(chatApi.sendAgentMessage)
          .mockResolvedValueOnce(toolReply)
          .mockImplementationOnce(async () => {
            if (ending === "権限喪失による放棄") {
              useChatStore.setState({ activeProjectId: "別のプロジェクト" });
            } else {
              useChatStore
                .getState()
                .stopGeneration(
                  ending === "プロジェクト切替"
                    ? "project_switch"
                    : "author_stop",
                );
            }
            return toolReply;
          });
      }
      const pending = useChatStore.getState().sendMessage("作者の発言");
      await Promise.race([dispatched.promise, pending]);
      expect(notify).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(chatApi.sendAgentMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(chatApi.sendAgentMessage).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      committed.resolve();
      await pending;

      expect(savedRoles()).toEqual(roles);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
        "start",
        ...events,
      ]);
      if (ending !== "完了" && ending !== "例外") {
        await expect(
          vi.mocked(runAgentLoop).mock.results[0]?.value,
        ).resolves.toMatchObject({ stoppedReason: "aborted" });
      }
      const operationId = notify.mock.calls[0]![0].operationId;
      if (ending === "プロジェクト切替") {
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({
            event: "closed",
            word: "project_switch",
          }),
        );
      }
      if (ending === "手動停止の保存成功" || ending === "手動停止の保存失敗") {
        expect(notify).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            event: "finalizing",
            operationId,
            word: "author_stop",
          }),
        );
        expect(notify.mock.invocationCallOrder[1]).toBeLessThan(
          addMessage.mock.invocationCallOrder[0],
        );
        if (ending === "手動停止の保存失敗") {
          expect(activeOperation).toBe(operationId);
          expect(pendingCompletedTurnPersistence.has()).toBe(true);
          addMessage.mockImplementation(saveMessage);
          await pendingCompletedTurnPersistence.retry();
          expect(pendingCompletedTurnPersistence.has()).toBe(false);
          expect(addMessage.mock.lastCall).toEqual(addMessage.mock.calls[0]);
          expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
            "start",
            "finalizing",
            "finalized",
          ]);
        }
        expect(notify.mock.invocationCallOrder[2]).toBeGreaterThan(
          addMessage.mock.invocationCallOrder.at(-1)!,
        );
      }
      expect(activeOperation).toBe(
        ending === "権限喪失による放棄" ? operationId : undefined,
      );
    },
  );
});
