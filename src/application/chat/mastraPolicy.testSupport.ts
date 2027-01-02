import { afterEach, beforeEach, expect, vi } from "vitest";
import { toast } from "sonner";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import * as policy from "@/features/ai-policy/parse";
import * as legacy from "@/features/chat/agent/runAgentLoopLazy";
import { snapshotAgentTools } from "@/features/chat/agent/toolDefinitions";
import * as chatApi from "@/features/chat/chatApi";
import { useChatStore } from "@/features/chat/chatStore";
import type { ChatSummary } from "@/features/chat/chatTypes";
import * as context from "@/features/chat/contextBuilder";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import * as projectApi from "@/features/project/api";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { IpcInvokeError } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { registerChatContextPreparation } from "./chatContextPreparation";
import * as engine from "./chatTurnMastraEngine";
import * as support from "./chatStoreSupport";

export const start = vi.fn();
vi.mock("./mastraAgentTurnResponder", () => ({
  registerMastraAgentTurnResponder: async () => () => {},
  listenMastraAgentTurnProgress: async () => () => {},
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: async () => {},
}));
vi.mock("./mastraTurnAuthorityWatcher", () => ({
  watchMastraTurnAuthority: () => () => {},
}));
vi.mock("@/features/tree/pendingSceneWrites", () => ({
  awaitPendingSceneContentWrite: async () => {},
}));

export const valid = JSON.stringify({
  preset: "full",
  toggles: { chat: true, bodyWrite: true, analysis: true },
});
export const damaged = "not-json";
export const denial = new IpcInvokeError("mastra_agent_turn_start", {
  code: "UNKNOWN",
  message:
    "MASTRA_AI_POLICY_DAMAGED: the AI usage policy is damaged; the turn was stopped before dispatch",
  outcome: "failed",
  retryable: false,
});
export const notice =
  "AI使用ポリシーが壊れているため、Agent の返答を止めました。設定の「AI使用ポリシー」で、チャットを使える設定を選び直すと、また使えます。";
export const closed = { kind: "refused", reason: "gate-closed" };

beforeEach(() => {
  start.mockReset().mockResolvedValue({
    kind: "completed",
    response: { blocks: [{ type: "text", content: "reply" }] },
    loopResult: null,
  });
  return registerChatContextPreparation(chatContextPreparationComposition);
});
afterEach(() => vi.restoreAllMocks());

export function prepare(
  aiPolicy: string | null | undefined,
  mode: "subset" | "all" | "plain" = "subset",
) {
  const id = crypto.randomUUID();
  const projectId = `project-${id}`;
  const createdAt = "2026-01-01T00:00:00.000Z";
  const session = {
    id,
    projectId,
    nodeId: `scene-${id}`,
    codexAnchorId: null,
    snippetAnchorId: null,
    title: "test",
    titleManual: 1,
    model: "gpt-4o",
    createdAt,
    updatedAt: createdAt,
  };
  const project = {
    id: projectId,
    title: "test",
    language: "ja",
    aiPolicy,
  } as projectApi.Project;
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  useProjectStore.setState({
    currentProjectId: projectId,
    projects: aiPolicy === undefined ? [] : [project],
  });
  useTreeStore.setState({ projectId });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai",
      model: session.model,
    },
  });
  const tools = snapshotAgentTools();
  useChatStore.setState({
    activeSceneId: session.nodeId,
    activeProjectId: projectId,
    activeSessionId: id,
    sessions: [session],
    error: null,
    agentMode: mode !== "plain",
    ragEnabled: false,
    messages: Array.from({ length: 12 }, (_, i) => ({
      id: `${id}-${i}`,
      sessionId: id,
      role: i % 2 ? "assistant" : "user",
      content: `history ${i}`,
      createdAt,
    })),
    sessionAgentToolsSnapshot:
      mode === "subset"
        ? tools.filter((t) => t.name === "search_codex")
        : tools,
    refreshContextLayers: async () => null,
  });
  const budgets = context.allocateLayerBudgets;
  vi.spyOn(context, "allocateLayerBudgets").mockImplementation((...args) => ({
    ...budgets(...args),
    l5: 1,
  }));
  const summary = {
    id: `summary-${id}`,
    sessionId: id,
    summary: "previous",
    sourceMessageIds: ["source"],
    generation: 3,
    sourceMsgCount: 1,
    createdAt,
  };
  const getProject = vi
    .spyOn(projectApi, "getProject")
    .mockResolvedValue(project);
  const classify = vi.spyOn(policy, "getAiPolicyClassification");
  const attempt = vi.spyOn(engine, "createMastraTurnAttempt");
  const failure = vi.spyOn(support, "chatFailure");
  const toastError = vi.spyOn(toast, "error").mockReturnValue("test");
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  // DB と同じく、会話の ID で絞り、保存した要約を次の読取りで返す。
  const saved: ChatSummary[] = [summary];
  const list = vi
    .spyOn(chatApi, "listSummaries")
    .mockImplementation(async (sessionId) =>
      saved.filter((row) => row.sessionId === sessionId),
    );
  vi.spyOn(chatApi, "listMessages").mockResolvedValue(
    useChatStore.getState().messages,
  );
  vi.spyOn(chatApi, "addSummary").mockImplementation(
    async (sessionId, text, sourceMessageIds) => {
      const next = {
        ...summary,
        sessionId,
        id: `next-${id}`,
        summary: text,
        sourceMessageIds,
        sourceMsgCount: sourceMessageIds.length,
        generation: 4,
      };
      saved.push(next);
      return next;
    },
  );
  vi.spyOn(chatApi, "markMessagesSummarized").mockResolvedValue(undefined);
  const summarize = vi
    .spyOn(chatApi, "sendChatMessageWithThinking")
    .mockResolvedValue({ text: "summary", thinkingBlocks: [] });
  vi.spyOn(chatApi, "deleteMessage").mockResolvedValue(undefined);
  vi.spyOn(chatApi, "addMessage").mockImplementation(
    async (sessionId, role, content, extra) => ({
      id: extra?.id ?? crypto.randomUUID(),
      sessionId,
      role,
      content,
      createdAt,
      metadata: extra?.metadata,
    }),
  );
  const fallback = vi.spyOn(legacy, "runAgentLoop").mockResolvedValue({
    finalText: "reply",
    toolCallRecords: [],
    finalThinkingBlocks: [],
    citations: [],
    stoppedReason: "completed",
    cost: null,
    tokensIn: null,
    tokensOut: null,
    outputTruncated: false,
  });
  const accepted = vi.fn();
  const send = () =>
    useChatStore
      .getState()
      .sendMessage("draft", undefined, { _onAccepted: accepted });
  return {
    projectId,
    send,
    accepted,
    attempt,
    getProject,
    classify,
    list,
    summarize,
    fallback,
    failure,
    toastError,
  };
}

export async function healthy(aiPolicy: string | null, gateClosed: boolean) {
  const h = prepare(aiPolicy);
  if (gateClosed) start.mockResolvedValue(closed);
  await h.send();
  expect(start).toHaveBeenCalledOnce();
  expect(h.summarize).toHaveBeenCalledOnce();
  expect(h.getProject).toHaveBeenCalledTimes(1);
  expect(h.fallback).toHaveBeenCalledTimes(gateClosed ? 1 : 0);
}
