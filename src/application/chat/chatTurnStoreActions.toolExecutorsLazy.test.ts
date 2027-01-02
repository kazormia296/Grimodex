import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as chatApi from "@/features/chat/chatApi";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { useChatStore } from "@/features/chat/chatStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { pendingCompletedTurnPersistence } from "./pendingCompletedTurnPersistence";

const mocked = vi.hoisted(() => ({
  loadToolExecutors: vi.fn<() => Promise<unknown>>(() => Promise.resolve({})),
  executeTool: vi.fn(async () => ({ success: true, content: "ok" })),
  executeReadOnlyTool: vi.fn(async () => ({ success: true, content: "ok" })),
}));
vi.mock("@/features/chat/agent/toolExecutorsLazy", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/chat/agent/toolExecutorsLazy")
  >()),
  loadToolExecutors: mocked.loadToolExecutors,
  executeTool: mocked.executeTool,
  executeReadOnlyTool: mocked.executeReadOnlyTool,
}));
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return false;
  },
}));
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

registerChatContextPreparation(chatContextPreparationComposition);

beforeEach(() => {
  vi.clearAllMocks();
  mocked.loadToolExecutors.mockReset().mockResolvedValue({});
  mocked.executeTool
    .mockReset()
    .mockResolvedValue({ success: true, content: "ok" });
  mocked.executeReadOnlyTool
    .mockReset()
    .mockResolvedValue({ success: true, content: "ok" });
  setCurrentImeWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  publishCurrentProjectId(session.projectId);
  useTreeStore.setState({ projectId: session.projectId });
  useAiSettingsStore.setState({
    chatModelOverride: null,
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
    refreshContextLayers: vi.fn(async () => null),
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
  vi.spyOn(chatApi, "sendAgentMessage").mockResolvedValue({
    blocks: [{ type: "text", content: "response" }],
    stopReason: "end_turn",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  pendingCompletedTurnPersistence.discard({ kind: "all" });
});

// 最初の送信は、動的な読み込みの分だけ長くかかる。
const LOAD_WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: 30_000 });

describe("toolExecutors の遅延読み込み中の chat 送信", () => {
  it.each(["停止", "会話切替", "作品切替"] as const)(
    "%s後に読み込みが完了したら、会話の切替だけは元の回を続ける",
    async (transition) => {
      const loading = deferred<unknown>();
      mocked.loadToolExecutors.mockReturnValueOnce(loading.promise);
      const sending = useChatStore.getState().sendMessage("作者の発言");
      await vi.waitFor(
        () => expect(mocked.loadToolExecutors).toHaveBeenCalledOnce(),
        LOAD_WAIT,
      );

      if (transition === "停止") {
        useChatStore.getState().stopGeneration();
      } else if (transition === "会話切替") {
        useChatStore.setState({ activeSessionId: "session-next" });
      } else {
        publishCurrentProjectId("project-next");
        useTreeStore.setState({ projectId: "project-next" });
        useChatStore.setState({ activeProjectId: "project-next" });
      }
      loading.resolve({});
      await sending;

      expect(chatApi.sendAgentMessage).toHaveBeenCalledTimes(
        transition === "会話切替" ? 1 : 0,
      );
      if (transition === "会話切替")
        expect(chatApi.addMessage).toHaveBeenCalledWith(
          session.id,
          "assistant",
          "response",
          expect.anything(),
        );
      expect(mocked.executeTool).not.toHaveBeenCalled();
      expect(mocked.executeReadOnlyTool).not.toHaveBeenCalled();
      expect(useChatStore.getState().isStreaming).toBe(false);
    },
  );

  it.each(["停止", "会話切替", "作品切替"] as const)(
    "%s後に読み込みが失敗しても送信状態を残さない",
    async (transition) => {
      const loading = deferred<unknown>();
      mocked.loadToolExecutors.mockReturnValueOnce(loading.promise);
      const sending = useChatStore.getState().sendMessage("作者の発言");
      await vi.waitFor(
        () => expect(mocked.loadToolExecutors).toHaveBeenCalledOnce(),
        LOAD_WAIT,
      );

      if (transition === "停止") {
        useChatStore.getState().stopGeneration();
      } else if (transition === "会話切替") {
        useChatStore.setState({ activeSessionId: "session-next" });
      } else {
        publishCurrentProjectId("project-next");
        useTreeStore.setState({ projectId: "project-next" });
        useChatStore.setState({ activeProjectId: "project-next" });
      }
      loading.reject(new Error("tool chunk load failed"));
      await sending;

      expect(chatApi.sendAgentMessage).not.toHaveBeenCalled();
      expect(mocked.executeTool).not.toHaveBeenCalled();
      expect(mocked.executeReadOnlyTool).not.toHaveBeenCalled();
      expect(useChatStore.getState().isStreaming).toBe(false);
    },
  );

  it("有効な送信中の読み込み失敗は既存どおりエラー表示し送信状態を解除する", async () => {
    const loading = deferred<unknown>();
    mocked.loadToolExecutors.mockReturnValueOnce(loading.promise);
    const sending = useChatStore.getState().sendMessage("作者の発言");
    await vi.waitFor(
      () => expect(mocked.loadToolExecutors).toHaveBeenCalledOnce(),
      LOAD_WAIT,
    );
    loading.reject(new Error("tool chunk load failed"));
    await sending;

    expect(chatApi.sendAgentMessage).not.toHaveBeenCalled();
    expect(useChatStore.getState().isStreaming).toBe(false);
    expect(useChatStore.getState().error).toBeTruthy();
  });
});
