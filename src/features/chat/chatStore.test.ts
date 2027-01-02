import {
  describe,
  it,
  expect,
  assert,
  beforeEach,
  afterEach,
  beforeAll,
  onTestFinished,
  vi,
} from "vitest";
import { loadToolCatalog } from "./agent/toolCatalog";
import { chatInputDraftKey } from "./chatInputDraftStorage";
import {
  queuedInputReturn,
  resetChatInputReturnsForTests,
} from "./chatInputReturns";

// 道具の一覧は送信の前に読み込まれる。この試験は読み込み後の状態で、送信と同じ道具を使う。
beforeAll(async () => {
  await loadToolCatalog();
});
import { useWorkspaceStore } from "@/features/workspace/store";
import { getActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { useTreeStore } from "@/features/tree/treeStore";
import { generateSessionTitle } from "./chatContentGeneration";
import {
  __discardPendingCompletedChatTurnsForTests,
  awaitChatComposerAuthority,
  captureChatComposerAuthority,
  contextPromptKey,
  useChatStore,
} from "./chatStore";
import {
  getChatInputDraftPurges,
  resetChatInputDraftPurgesForTests,
  hashChatInputDraftWorkspace,
} from "./chatInputDraftPurge";
import { useAiSettingsStore, DEFAULT_AI_SETTINGS } from "./store";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { codexPhaseRead } from "./context/sources/codexPhaseRead.testSupport";
import { useProjectStore } from "@/features/project/projectStore";
import { useTabStore } from "@/features/editor/tabStore";
import {
  getCurrentImeWorkspaceIdentity,
  setCurrentImeWorkspaceIdentity,
} from "@/features/ime/workspaceScope";
import type { ChatState } from "@/application/chat/chatStoreTypes";
import type { ChatMessage, ChatSession, ChatSummary } from "./chatTypes";
import type { AiModel } from "./types";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { collectQuiescenceProviderRecovery } from "@/lib/quiescenceProviders";
import { registerChatContextPreparation } from "@/application/chat/chatContextPreparation";
import { enqueueSessionMutation } from "@/application/chat/chatSessionAuthority";
import {
  createChatUserQuestionRuntime,
  createChatUserQuestionStoreActions,
} from "@/application/chat/chatUserQuestionRuntime";
import { trackSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { IpcInvokeError } from "@/lib/tauri";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { D2A_RESTRICTED_DB_EXECUTE_DENIAL } from "@/lib/d2aRestrictedGenericSql.testSupport";
import { rootCause } from "@/lib/debugLog";
import { createCliLineAdapter } from "@/../electron/main/cliAdapters";
import { AGENT_RUN_NOTIFY_COMMAND } from "@/../electron/shared/agentRunLifecycleWire";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import {
  LIFECYCLE_TRACE_OPT_IN_KEY,
  activateLifecycleTransition,
  beginLifecycleTransition,
  subscribeLifecycleTrace,
  type LifecycleTraceEvent,
} from "@/application/lifecycle/lifecycleTrace";
import {
  flushStrictQuiescence,
  type QuiescenceDependencies,
} from "@/application/lifecycle/quiescenceCoordinator";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
  isQuiescenceLeaseActive,
} from "@/application/lifecycle/quiescenceLease";
import {
  canProceedAfterChatStop,
  confirmStopActiveTurn,
  useChatStopConfirmStore,
} from "@/application/lifecycle/chatStopConfirm";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import {
  isChatSceneTransitionBlocked,
  tryAcquireChatAnchorDeletionLease,
  tryAcquireTreeCreationLease,
  tryAcquireTreeNavigationLease,
} from "@/lib/chatNavigationGuard";
import {
  createQuiescenceProviderId,
  flushQuiescenceProviderStage,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { reserveChatMessageAdds } from "@/features/timelapse/captureChat";
import {
  _resetTimelapseGenesisBarriersForTests,
  beginTimelapseGenesisBarrier,
  registerTimelapseGenesisRetry,
  settleCurrentTimelapseGenesisBeforeQuiescence,
} from "@/features/timelapse/genesisBarrier";

const agentRun = vi.hoisted(() => ({ enabled: false }));
// Mastra の回を作るのは、各試験が明示的に有効にした時だけにする。既定では従来の経路で送る
// （製品の門は閉じていて、Main の拒否は従来の経路へ回る）。
const mastraTurnEngine = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/application/chat/chatTurnMastraEngine", async (original) => {
  const actual =
    await original<typeof import("@/application/chat/chatTurnMastraEngine")>();
  return {
    ...actual,
    createMastraTurnAttempt: (
      ...args: Parameters<typeof actual.createMastraTurnAttempt>
    ) =>
      mastraTurnEngine.enabled ? actual.createMastraTurnAttempt(...args) : null,
  };
});
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return agentRun.enabled;
  },
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock("@/features/timelapse/captureChat", () => ({
  recordChatMessageAdd: vi.fn(),
  reserveChatMessageAdds: vi.fn(() => ({
    commit: vi.fn(),
    discard: vi.fn(),
  })),
}));

vi.mock("./chatApi", () => ({
  sendChatMessage: vi.fn(),
  sendChatMessageWithThinking: vi.fn(),
  sendChatMessageStream: vi.fn(),
  sendAgentMessage: vi.fn(),
  abortChatStream: vi.fn(() => Promise.resolve()),
  listSessions: vi.fn(),
  getSessionForProject: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  clearProjectChatHistory: vi.fn(),
  listMessages: vi.fn(),
  listSummaries: vi.fn(),
  addSummary: vi.fn(),
  markMessagesSummarized: vi.fn(() => Promise.resolve()),
  addMessage: vi.fn(),
  deleteMessage: vi.fn(() => Promise.resolve()),
  deleteMessages: vi.fn(() => Promise.resolve()),
  saveMessagePrompt: vi.fn(() => Promise.resolve()),
  getMessagePrompt: vi.fn(() => Promise.resolve(null)),
  updateSessionTitle: vi.fn(),
  updateSessionTitleIfAutomatic: vi.fn(),
  generateSessionTitle: vi.fn(() => Promise.resolve(null)),
  listPinnedCodexEntries: vi.fn(() => Promise.resolve([])),
  listPinnedSnippetEntries: vi.fn(() => Promise.resolve([])),
  listPinnedStickyEntries: vi.fn(() => Promise.resolve([])),
  pinCodexEntry: vi.fn(),
  unpinCodexEntry: vi.fn(),
}));

vi.mock("./api", () => ({
  listAiModels: vi.fn(),
}));

vi.mock("./codexAppApi", () => ({
  sendCodexAppTurn: vi.fn(),
  advanceCodexHistoryRevision: vi.fn(),
  abortCodexAppTurn: vi.fn(() => Promise.resolve()),
  setCodexSessionThreadName: vi.fn(() => Promise.resolve()),
  archiveCodexSessionThread: vi.fn(() => Promise.resolve()),
}));

vi.mock("./contextBuilder", () => ({
  buildSystemPrompt: vi.fn(() => ({
    prompt: "mock system prompt",
    totalTokens: 42,
    layers: [],
  })),
  buildStorySoFar: vi.fn(() => ""),
  countTokens: vi.fn(() => 42),
  allocateLayerBudgets: vi.fn(() => ({
    responseReservation: 10_000,
    l1: 4_000,
    l2: 19_000,
    l3: 76_000,
    l4: 38_000,
    l5: 38_000,
    degraded: false,
  })),
  ensureTokenizer: vi.fn(() => Promise.resolve()),
  getTokenEstimatorFamily: vi.fn(() => "o200k_base"),
}));

vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/features/codex/prosemirrorTextExtractor", () => ({
  extractPlainText: vi.fn(() => ""),
  extractTextNodesOnly: vi.fn(() => ""),
}));

vi.mock("@/features/tree/treeStore", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/tree/treeStore")>();
  return {
    ...actual,
    useTreeStore: Object.assign(
      vi.fn(() => ({ nodes: [] })),
      {
        getState: vi.fn(() => ({ nodes: [] })),
        subscribe: actual.useTreeStore.subscribe,
      },
    ),
  };
});

vi.mock("@/features/tree/api", () => {
  const loadSceneContent = vi.fn((_id: string) =>
    Promise.resolve("シーン本文"),
  );
  const loadSceneFull = vi.fn((_id: string) =>
    Promise.resolve({
      content: "{}",
      unplacedBeatsDoc: "[]",
      projectId: "proj-1",
      version: 0,
    }),
  );
  return {
    loadSceneContent,
    // Batch consumers preserve successfully loaded rows when a fixture marks
    // another id as unavailable, matching loadSceneContents' sparse Map.
    loadSceneContents: vi.fn(async (ids: string[]) => {
      const settled = await Promise.allSettled(
        ids.map((id) => loadSceneContent(id)),
      );
      const map = new Map<string, string>();
      for (let i = 0; i < ids.length; i++) {
        const result = settled[i];
        if (result.status === "fulfilled") map.set(ids[i], result.value);
      }
      return map;
    }),
    loadSceneFull,
    // バッチ版は per-scene の loadSceneFull mock に fan-out させ、既存テストの
    // mockImplementation / mockResolvedValue / call-count アサートをそのまま活かす。
    loadScenesFull: vi.fn(async (ids: string[]) => {
      const map = new Map<
        string,
        { content: string; unplacedBeatsDoc: string }
      >();
      for (const id of ids) map.set(id, await loadSceneFull(id));
      return map;
    }),
    getNode: vi.fn(() =>
      Promise.resolve({
        id: "scene-1",
        title: "テストシーン",
      }),
    ),
  };
});

vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() =>
    Promise.resolve({
      id: "proj-1",
      title: "テストプロジェクト",
      genre: "ファンタジー",
      language: "ja",
    }),
  ),
}));

vi.mock("@/features/codex/api", () => {
  const listCodexEntriesForContext = vi.fn(
    async (_projectId?: string): Promise<Array<Record<string, unknown>>> => [],
  );
  const withoutContent = (entry: Record<string, unknown>) => {
    const { content: _content, ...metadata } = entry;
    return metadata;
  };
  const pickMatchTarget = (entry: Record<string, unknown>) => ({
    id: entry.id,
    name: entry.name,
    type: entry.type,
    aliases: entry.aliases,
    excludedAliases: entry.excludedAliases,
  });
  return {
    listCodexEntries: vi.fn(() => Promise.resolve([])),
    listCodexEntriesForContext,
    listCodexContextMetadata: vi.fn(async (projectId: string) =>
      (await listCodexEntriesForContext(projectId)).map(withoutContent),
    ),
    listCodexContextSnapshot: vi.fn(async (projectId: string) => ({
      entries: (await listCodexEntriesForContext(projectId)).map(
        withoutContent,
      ),
      phases: [],
    })),
    listCodexEntriesForContextByIds: vi.fn(
      async (projectId: string, ids: readonly string[]) => {
        const byId = new Map(
          (await listCodexEntriesForContext(projectId)).map((entry) => [
            entry.id,
            entry,
          ]),
        );
        return [...new Set(ids)].flatMap((id) => {
          const entry = byId.get(id);
          return entry ? [entry] : [];
        });
      },
    ),
    listCodexMatchTargets: vi.fn(async (projectId: string) =>
      (await listCodexEntriesForContext(projectId)).map(pickMatchTarget),
    ),
  };
});

vi.mock("@/features/snippets/api", () => ({
  getSnippet: vi.fn(() => Promise.resolve(undefined)),
}));

const { mockAgentCreateSnippet } = vi.hoisted(() => ({
  mockAgentCreateSnippet: vi.fn(),
}));
vi.mock("@/features/agent-writes/snippet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/agent-writes/snippet")>()),
  agentCreateSnippet: mockAgentCreateSnippet,
}));

vi.mock("@/features/map/mapApi", () => ({
  getMapBoard: vi.fn(() => Promise.resolve(null)),
  listStickies: vi.fn(() => Promise.resolve([])),
  listUserEdges: vi.fn(() => Promise.resolve([])),
  listFrames: vi.fn(() => Promise.resolve([])),
  listNodePositions: vi.fn(() => Promise.resolve([])),
  listAiBranches: vi.fn(() => Promise.resolve([])),
}));

vi.mock("@/features/codex/codexMatcher", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/codexMatcher")>()),
  findMentionedEntries: vi.fn(() => []),
}));

// phase/detail API は drizzle (db_execute IPC) 直なので test 環境では失敗する。
// 「フェーズ・詳細なし」の素通り挙動をモックで再現する。
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: vi.fn(() => Promise.resolve([])),
  listDetailOverridesByPhaseIds: vi.fn(() => Promise.resolve([])),
}));

vi.mock("@/features/codex/detailApi", () => ({
  listContextDetailsByEntryIds: vi.fn(() => Promise.resolve([])),
  listRawDetailValuesByEntryIds: vi.fn(() => Promise.resolve([])),
}));

vi.mock("@/features/codex/rustMatcher", () => ({
  findMentionedEntriesAsync: vi.fn(() => Promise.resolve([])),
}));

// 意味検索は既定で空。プレビューとコピーでは pastSceneHit で照合できる候補を用意する。
vi.mock("@/features/semantic-search/api", () => ({
  semanticSearch: vi.fn(() => Promise.resolve([])),
  verifySemanticRecall: vi.fn(),
  semanticIndexStatus: vi.fn(() => Promise.resolve(null)),
  semanticReindexAll: vi.fn(() => Promise.resolve(0)),
  chatMessageSearch: vi.fn(() => Promise.resolve([])),
  chatIndexMessage: vi.fn(() => Promise.resolve(0)),
  chatIndexStatus: vi.fn(() => Promise.resolve(null)),
  chatReindexAll: vi.fn(() => Promise.resolve(0)),
}));

import * as chatApi from "./chatApi";
import * as aiApi from "./api";
import * as codexAppApi from "./codexAppApi";
import { cliFailureCases } from "./cliFailure.testSupport";
import type { ChatMessageResult, StreamCallbacks } from "./chatApi";
import * as contextBuilder from "./contextBuilder";
import {
  __resetDynamicModelCapsForTests,
  registerDynamicModelCaps,
} from "./agent/dynamicModelCaps";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { getAgentControlPrompts } from "@/prompts/index";
import * as projectApi from "@/features/project/api";
const mockSendChatMessageStream = vi.mocked(chatApi.sendChatMessageStream);

async function pastSceneHit(score: number) {
  const { loadSceneContents } = await import("@/features/tree/api");
  const { verifySemanticRecall } =
    await import("@/features/semantic-search/api");
  const sceneId = "other-scene";
  const chunkText = "関連する過去の抜粋";
  const content = JSON.stringify({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: chunkText }] },
    ],
  });
  vi.mocked(loadSceneContents).mockResolvedValueOnce(
    new Map([[sceneId, content]]),
  );
  vi.mocked(verifySemanticRecall).mockImplementationOnce(async () => ({
    sceneIds: getCurrentImeWorkspaceIdentity() ? [sceneId] : [],
    messageIds: [],
    repairSceneIds: [],
  }));
  return {
    sceneId,
    indexKey: {
      sceneId,
      modelId: "m",
      embeddingDim: 2,
      chunkerVersion: "v1",
      contentHash: "a".repeat(64),
    },
    sceneTitle: "過去シーン",
    chunkText,
    charStart: 0,
    charEnd: [...chunkText].length,
    score,
    dialogueRatio: 0,
  };
}
const mockListAiModels = vi.mocked(aiApi.listAiModels);
const mockSendCodexAppTurn = vi.mocked(codexAppApi.sendCodexAppTurn);
const mockAdvanceCodexHistoryRevision = vi.mocked(
  codexAppApi.advanceCodexHistoryRevision,
);
const mockSendAgentMessage = vi.mocked(chatApi.sendAgentMessage);
const mockGenerateSessionTitle = vi.mocked(chatApi.generateSessionTitle);
const mockUpdateSessionTitle = vi.mocked(chatApi.updateSessionTitle);
const mockUpdateSessionTitleIfAutomatic = vi.mocked(
  chatApi.updateSessionTitleIfAutomatic,
);
const mockBuildSystemPrompt = vi.mocked(contextBuilder.buildSystemPrompt);
const mockCountTokens = vi.mocked(contextBuilder.countTokens);
const mockRecordAiUsage = vi.mocked(recordAiUsage);
const mockGetProject = vi.mocked(projectApi.getProject);
const mockReserveChatMessageAdds = vi.mocked(reserveChatMessageAdds);

registerChatContextPreparation(chatContextPreparationComposition);

/**
 * Helper: set up sendChatMessageStream mock to immediately call onTextDelta + onDone.
 */
function mockStreamResponse(
  text: string,
  completion = { stopReason: "end_turn" },
) {
  mockSendChatMessageStream.mockImplementation(
    async (_messages, _params, callbacks: StreamCallbacks) => {
      callbacks.onTextDelta(text);
      callbacks.onDone(completion);
      return () => {};
    },
  );
}

/**
 * Helper: set up sendChatMessageStream mock to call onError.
 */
function mockStreamError(message: string) {
  mockSendChatMessageStream.mockImplementation(
    async (_messages, _params, callbacks: StreamCallbacks) => {
      callbacks.onError(message);
      return () => {};
    },
  );
}

const mockListSessions = vi.mocked(chatApi.listSessions);
const mockGetSessionForProject = vi.mocked(chatApi.getSessionForProject);
const mockCreateSession = vi.mocked(chatApi.createSession);
const mockDeleteSession = vi.mocked(chatApi.deleteSession);
const mockClearProjectChatHistory = vi.mocked(chatApi.clearProjectChatHistory);
const mockListMessages = vi.mocked(chatApi.listMessages);
const mockAddMessage = vi.mocked(chatApi.addMessage);

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function chatQuiescenceDependencies(options?: {
  onScopedMutations?: () => void;
}): QuiescenceDependencies {
  return {
    awaitAiExecutions: async () => {},
    flushAutoSaves: async () => {},
    flushParticipants: async () => {},
    flushExternalWriteBacks: async () => {},
    awaitEditorWrites: async () => {},
    awaitScopedMutations: () => {
      options?.onScopedMutations?.();
      return flushQuiescenceProviderStage("scoped-mutations");
    },
    awaitSceneWrites: async () => {},
    hasUnresolvedEditorChanges: () => false,
    flushTimelapse: async () => {},
    awaitIpcActualTasks: async () => {},
  };
}

/**
 * 終了や切替の入口と同じ順番（確認 → 停止 → 静止の lease と flush）で project を
 * 切り替える。確認は直ちに了承する。
 */
function switchAfterConfirmingStop(): {
  switching: Promise<void>;
  isSwitched: () => boolean;
} {
  let switched = false;
  const switching = (async () => {
    const decision = confirmStopActiveTurn("switch");
    if (decision !== true && !canProceedAfterChatStop(await decision)) return;
    const lease = acquireQuiescenceLease("project-load", {
      transition: {
        kind: "project",
        from: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-1",
        },
        to: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-2",
        },
      },
    });
    try {
      await flushStrictQuiescence(chatQuiescenceDependencies());
      switched = true;
    } finally {
      lease.release();
    }
  })();
  useChatStopConfirmStore.getState().request?.answer(true);
  return { switching, isSwitched: () => switched };
}

function resetStore() {
  useChatStore.setState({
    sessions: [],
    activeSessionId: null,
    isLoadingSessions: false,
    isLoadingMessages: false,
    messages: [],
    streamingDraft: null,
    isStreaming: false,
    streamingSessionIds: new Set(),
    error: null,
    activeSceneId: "scene-1",
    activeProjectId: "proj-1",
    contextTokenCount: 0,
    contextWindowUsage: null,
    contextWindowSize: null,
    contextModel: null,
    contextProvider: null,
    contextPlan: null,
    chatScope: "scene",
    scopeAnchorId: null,
    scopeAnchor: null,
    agentMode: false,
    includeBodies: true,
    includeMapBoard: false,
    mapBoardId: null,
    // prefix cache バッジ系も毎テスト初期化する。これらは resetStore で戻さないと
    // sendMessage 冒頭のモデル一致判定が前テストの残留値で分岐し、後続テストへ
    // 漏れる (cache badge テスト群の afterEach だけに依存させない)。
    _lastCachedModel: null,
    cacheInvalidatedReason: null,
  });
}

function makeMessage(
  role: "user" | "assistant",
  content: string,
  id: string = crypto.randomUUID(),
): ChatMessage {
  return {
    id,
    sessionId: "session-1",
    role,
    content,
    createdAt: new Date().toISOString(),
  };
}

const session1: ChatSession = {
  id: "session-1",
  projectId: "proj-1",
  nodeId: "scene-1",
  codexAnchorId: null,
  snippetAnchorId: null,
  title: "会話1",
  titleManual: 0,
  model: "openrouter/anthropic/claude-sonnet-4.6",
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
};

const session2: ChatSession = {
  id: "session-2",
  projectId: "proj-1",
  nodeId: "scene-1",
  codexAnchorId: null,
  snippetAnchorId: null,
  title: "会話2",
  titleManual: 0,
  model: "openrouter/anthropic/claude-sonnet-4.6",
  createdAt: "2025-01-01T00:01:00Z",
  updatedAt: "2025-01-01T00:01:00Z",
};

const msg1: ChatMessage = {
  id: "msg-1",
  sessionId: "session-1",
  role: "user",
  content: "こんにちは",
  createdAt: "2025-01-01T00:00:00.000Z",
};

const msg2: ChatMessage = {
  id: "msg-2",
  sessionId: "session-1",
  role: "assistant",
  content: "こんにちは！お手伝いします。",
  createdAt: "2025-01-01T00:00:01.000Z",
};

/** 要約の無い保存先にする。DB と同じく、保存した要約を次の読取りで返す。 */
function resetSavedSummaries() {
  const savedSummaries: ChatSummary[] = [];
  vi.mocked(chatApi.listSummaries).mockImplementation(async (sessionId) =>
    savedSummaries.filter((row) => row.sessionId === sessionId),
  );
  vi.mocked(chatApi.addSummary).mockImplementation(
    async (sessionId, summary, sourceMessageIds, options) => {
      const row: ChatSummary = {
        id: `summary-${savedSummaries.length + 1}`,
        sessionId,
        summary,
        sourceMessageIds,
        tokenCount: options?.tokenCount ?? null,
        generation: options?.generation ?? 1,
        sourceMsgCount: options?.sourceMsgCount ?? sourceMessageIds.length,
        lastMsgId: options?.lastMsgId ?? null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      savedSummaries.push(row);
      return row;
    },
  );
}

function configurePlainCaptureTurn(baseUrl = "http://127.0.0.1:12345/v1") {
  const activeSession = { ...session1, model: "local-test-model" };
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai-compatible",
      model: "local-test-model",
      modelApiVariant: null,
      toolProtocolMode: "native",
      openaiCompatibleEndpoints: [
        {
          id: "local-endpoint",
          label: "Local endpoint",
          baseUrl,
          customMaxContext: 16_384,
          customMaxOutput: 1_024,
        },
      ],
      activeOpenaiCompatibleEndpointId: "local-endpoint",
    },
    models: [],
  });
  useChatStore.setState({
    activeProjectId: "proj-1",
    activeSceneId: "scene-1",
    activeSessionId: activeSession.id,
    sessions: [activeSession],
    messages: [],
    chatScope: "scene",
    scopeAnchorId: null,
    threadFocusOverride: null,
    agentMode: false,
    ragEnabled: false,
  });
  return activeSession;
}

function installChatCaptureBridge(
  implementation: (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>,
  retirement: (args?: Record<string, unknown>) => Promise<unknown> = (args) =>
    Promise.resolve({
      ok: true,
      value: {
        status: "not-current",
        chatSessionId: args?.chatSessionId,
      },
    }),
) {
  const invoke = vi.fn((command: string, args?: Record<string, unknown>) =>
    command === "retire_current_chat_input"
      ? retirement(args)
      : implementation(command, args),
  );
  vi.stubGlobal("window", {
    grimodex: {
      shell: "electron",
      invoke,
    },
  });
  return invoke;
}

function disableProjectChat() {
  useProjectStore.setState({
    projects: [
      {
        id: "proj-1",
        aiPolicy: JSON.stringify({
          preset: "review-only",
          toggles: { chat: false, bodyWrite: false, analysis: true },
        }),
      },
    ] as never,
  });
}

function observeSessionTitleIpc() {
  const { activeWorkspacePath } = useWorkspaceStore.getState();
  useWorkspaceStore.setState({
    activeWorkspacePath: "/workspace/chat-store-test",
  });
  mockGenerateSessionTitle.mockImplementationOnce(generateSessionTitle);
  const bridge = installChatCaptureBridge(async (command) => ({
    ok: true,
    value:
      command === "send_chat_message"
        ? {
            blocks: [{ type: "text", content: "generated title" }],
            stopReason: "end_turn",
            inputTokens: 2,
            outputTokens: 1,
          }
        : {},
  }));
  onTestFinished(() => {
    vi.unstubAllGlobals();
    useWorkspaceStore.setState({ activeWorkspacePath });
  });
  return async (allowed: boolean, fallback: string) => {
    await vi.waitFor(() =>
      expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledOnce(),
    );
    expect(
      bridge.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "send_chat_message" &&
          (args?.auditContext as { pathId: string }).pathId === "session_title",
      ),
    ).toHaveLength(allowed ? 1 : 0);
    expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledWith(
      session1.id,
      allowed ? "generated title" : fallback,
    );
    return bridge;
  };
}

function captureAcceptedEnvelope(args?: Record<string, unknown>) {
  const submission = args?.submission as Record<string, string>;
  return {
    ok: true,
    value: {
      status: "accepted",
      projectId: "proj-1",
      chatSessionId: submission.chatSessionId,
      sceneId: submission.sceneId,
      messageId: submission.messageId,
    },
  };
}

function registerChatTurnContextFixture(prompt = "Codex turn context") {
  return registerChatContextPreparation({
    prepare: async (input) => ({
      privacy: input.privacy,
      prompt,
      totalTokens: 1,
      layers: [],
      contextPlan: {
        requestId: input.requestId,
        items: [],
        decisions: [],
        usage: {
          candidateTokens: 0,
          selectedTokens: 0,
          trimmedTokens: 0,
          budgetTokens: null,
        },
        digest: "chat-store-test-context",
      },
      detectedEntries: [],
      alwaysEntries: [],
      fullyInjectedIds: [],
      stableContextIds: [],
      recalledMessages: [],
      scopeAnchor: null,
      projectOutline: undefined,
      chapterOutlines: [],
      authority: { chronicleRevision: 0 },
    }),
    isAuthorityCurrent: () => true,
  });
}

describe("useChatStore", () => {
  beforeEach(() => {
    __discardPendingCompletedChatTurnsForTests();
    resetStore();
    __resetDynamicModelCapsForTests();
    vi.clearAllMocks();
    mockListAiModels.mockResolvedValue([]);
    // 再生成の保存は、元の user 行が DB にあるかを一覧で確かめる。
    mockListMessages.mockResolvedValue([]);
    resetSavedSummaries();
    const previousWorkspace = getCurrentImeWorkspaceIdentity();
    onTestFinished(() => setCurrentImeWorkspaceIdentity(previousWorkspace));
    setCurrentImeWorkspaceIdentity({
      path: "/workspace/chat-store-test",
      openRevision: 1,
    });
    // チャット用一時モデルはテスト間で漏れると後続の送信モデル判定を汚すので初期化。
    useAiSettingsStore.setState({
      chatModelOverride: null,
      chatProviderOverride: null,
      chatModelVariantOverride: null,
    });
    // policy 既定はクリア（projects 空 → fail-open=full）。chat ガードを
    // 素通りさせ、既存の sendMessage テストを従来どおり走らせる。
    useProjectStore.setState({ currentProjectId: null, projects: [] });
    useTabStore.setState({ tabs: [], activeTabId: null });
    // プロンプトプレビューの入力ドラフト DI をテスト間でリセット
    useChatStore.getState().registerInputDraftProvider(null);
    mockCreateSession.mockImplementation(
      async (projectId, title, nodeId, codexAnchorId, snippetAnchorId) => ({
        ...session1,
        projectId,
        title,
        nodeId: nodeId ?? null,
        codexAnchorId: codexAnchorId ?? null,
        snippetAnchorId: snippetAnchorId ?? null,
      }),
    );
    mockGetSessionForProject.mockImplementation(async (sessionId, projectId) =>
      sessionId
        ? {
            ...session1,
            id: sessionId,
            projectId,
          }
        : null,
    );
  });

  it("invalidates a captured composer when a same-model endpoint changes", async () => {
    const previousSettings = useAiSettingsStore.getState().settings;
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible",
        model: "shared-model",
        openaiCompatibleEndpoints: [
          {
            id: "shared",
            label: "Shared",
            baseUrl: "https://a.example/v1",
          },
        ],
        activeOpenaiCompatibleEndpointId: "shared",
      },
    });
    try {
      const authority = captureChatComposerAuthority();

      useAiSettingsStore.setState((state) => ({
        settings: state.settings
          ? {
              ...state.settings,
              openaiCompatibleEndpoints: [
                {
                  id: "shared",
                  label: "Shared",
                  baseUrl: "https://b.example/v1",
                },
              ],
            }
          : null,
      }));

      await expect(awaitChatComposerAuthority(authority)).resolves.toBe(false);
    } finally {
      useAiSettingsStore.setState({ settings: previousSettings });
    }
  });

  it("cancels before transport when a same-id endpoint changes during context preparation", async () => {
    const previousSettings = useAiSettingsStore.getState().settings;
    let releaseTokenizer!: () => void;
    vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseTokenizer = resolve;
      }),
    );
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible",
        model: "shared-model",
        openaiCompatibleEndpoints: [
          {
            id: "shared",
            label: "Shared",
            baseUrl: "https://a.example/v1",
          },
        ],
        activeOpenaiCompatibleEndpointId: "shared",
      },
    });
    useChatStore.setState({
      activeProjectId: "proj-1",
      activeSessionId: session1.id,
      sessions: [session1],
      messages: [],
      agentMode: false,
      ragEnabled: false,
    });
    const onAccepted = vi.fn();

    try {
      const send = useChatStore
        .getState()
        .sendMessage("do not reroute", undefined, {
          _onAccepted: onAccepted,
        });
      await vi.waitFor(() =>
        expect(useChatStore.getState().isStreaming).toBe(true),
      );
      useAiSettingsStore.setState((state) => ({
        settings: state.settings
          ? {
              ...state.settings,
              openaiCompatibleEndpoints: [
                {
                  id: "shared",
                  label: "Shared",
                  baseUrl: "https://b.example/v1",
                },
              ],
            }
          : null,
      }));
      releaseTokenizer();
      await send;

      expect(onAccepted).not.toHaveBeenCalled();
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(mockSendAgentMessage).not.toHaveBeenCalled();
      expect(chatApi.addMessage).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([]);
    } finally {
      useAiSettingsStore.setState({ settings: previousSettings });
    }
  });

  describe("local plain-chat input capture", () => {
    it("uses the exact Human message and preserves Native legacy-only sends", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      const activeSession = configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(async (command, args) => {
        if (command === "capture_current_chat_input") {
          return { ok: true, value: { status: "legacy-only" } };
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return {
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          };
        }
        return { ok: true, value: [] };
      });
      mockStreamResponse("local reply");
      const onAccepted = vi.fn(() => {
        void useChatStore.getState().sendMessage("overlapping local turn");
      });

      try {
        await useChatStore
          .getState()
          .sendMessage("capture this exact text", undefined, {
            _onAccepted: onAccepted,
          });

        const captureCallIndex = invoke.mock.calls.findIndex(
          ([command]) => command === "capture_current_chat_input",
        );
        expect(captureCallIndex).toBeGreaterThanOrEqual(0);
        const submission = invoke.mock.calls[captureCallIndex]?.[1]
          ?.submission as Record<string, string> | undefined;
        const userMessage = useChatStore
          .getState()
          .messages.find((message) => message.role === "user");
        expect(submission).toMatchObject({
          submissionId: expect.any(String),
          messageId: userMessage?.id,
          chatSessionId: activeSession.id,
          sceneId: "scene-1",
          content: userMessage?.content,
          createdAt: userMessage?.createdAt,
        });
        expect(userMessage?.content).toBe("capture this exact text");
        expect(onAccepted).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        expect(
          invoke.mock.calls.filter(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toHaveLength(1);
        expect(invoke.mock.invocationCallOrder[captureCallIndex]).toBeLessThan(
          onAccepted.mock.invocationCallOrder[0]!,
        );
        expect(onAccepted.mock.invocationCallOrder[0]).toBeLessThan(
          mockSendChatMessageStream.mock.invocationCallOrder[0]!,
        );
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "cancel_current_chat_input",
          ),
        ).toBe(false);
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("captures an existing local scene Human before protected session lookup", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      const activeSession = configurePlainCaptureTurn();
      const previousSessionLookup =
        mockGetSessionForProject.getMockImplementation();
      mockGetSessionForProject.mockImplementation(async () => {
        throw new Error("D2A_EGRESS_DENIED: plaintext-publication");
      });
      const invoke = installChatCaptureBridge(async (command, args) => {
        if (command === "capture_current_chat_input") {
          return captureAcceptedEnvelope(args);
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return {
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          };
        }
        return { ok: true, value: [] };
      });

      try {
        await useChatStore.getState().sendMessage("capture before SQL");

        expect(
          invoke.mock.calls.find(
            ([command]) => command === "capture_current_chat_input",
          )?.[1]?.submission,
        ).toMatchObject({
          chatSessionId: activeSession.id,
          sceneId: "scene-1",
          content: "capture before SQL",
        });
        expect(mockGetSessionForProject).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().isStreaming).toBe(true);

        useChatStore.getState().stopGeneration();
        await vi.waitFor(() =>
          expect(
            invoke.mock.calls.some(
              ([command]) => command === "cancel_current_chat_input",
            ),
          ).toBe(true),
        );
        expect(useChatStore.getState().messages).toHaveLength(1);
        expect(useChatStore.getState().messages[0]).toMatchObject({
          id: (
            invoke.mock.calls.find(
              ([command]) => command === "capture_current_chat_input",
            )?.[1]?.submission as Record<string, string>
          ).messageId,
          sessionId: activeSession.id,
          role: "user",
          content: "capture before SQL",
        });
        expect(useChatStore.getState().isStreaming).toBe(false);
      } finally {
        if (useChatStore.getState().isStreaming) {
          useChatStore.getState().stopGeneration();
        }
        if (previousSessionLookup) {
          mockGetSessionForProject.mockImplementation(previousSessionLookup);
        }
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("cancels a binding-mismatched capture without SQL or provider dispatch", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(async (command, args) => {
        if (command === "capture_current_chat_input") {
          const response = captureAcceptedEnvelope(args);
          return {
            ...response,
            value: { ...response.value, projectId: "foreign-project" },
          };
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return {
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          };
        }
        return { ok: true, value: [] };
      });

      try {
        await useChatStore.getState().sendMessage("reject mismatched receipt");

        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual(["capture_current_chat_input", "cancel_current_chat_input"]);
        expect(mockGetSessionForProject).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([]);
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("cancels a capture when its frozen local route changes before receipt", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      let resolveCapture!: (value: unknown) => void;
      let captureArgs: Record<string, unknown> | undefined;
      const captureStarted = deferred<void>();
      const invoke = installChatCaptureBridge((command, args) => {
        if (command === "capture_current_chat_input") {
          captureArgs = args;
          captureStarted.resolve();
          return new Promise((resolve) => {
            resolveCapture = resolve;
          });
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return Promise.resolve({
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          });
        }
        return Promise.resolve({ ok: true, value: [] });
      });

      try {
        const send = useChatStore.getState().sendMessage("route-bound input");
        await captureStarted.promise;
        useAiSettingsStore.setState((state) => ({
          settings: state.settings
            ? { ...state.settings, model: "changed-local-model" }
            : null,
        }));
        resolveCapture(captureAcceptedEnvelope(captureArgs));
        await send;

        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual(["capture_current_chat_input", "cancel_current_chat_input"]);
        expect(mockGetSessionForProject).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toHaveLength(1);
        expect(useChatStore.getState().messages[0]).toMatchObject({
          role: "user",
          content: "route-bound input",
        });
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not capture an ineligible route or dispatch after protected SQL denial", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      mockGetSessionForProject.mockRejectedValueOnce(
        new Error("D2A_EGRESS_DENIED: plaintext-publication"),
      );
      const invoke = installChatCaptureBridge(async () => ({
        ok: true,
        value: [],
      }));

      try {
        await useChatStore
          .getState()
          .sendMessage("mentioned input", undefined, {
            mentionedSceneIds: ["scene-2"],
          });

        expect(
          invoke.mock.calls.some(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toBe(false);
        expect(mockGetSessionForProject).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("continues an unrestricted local-eligible send without capture authority", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(async (command) =>
        command === "capture_current_chat_input"
          ? { ok: true, value: { status: "legacy-only" } }
          : { ok: true, value: [] },
      );
      mockStreamResponse("legacy reply");
      const onAccepted = vi.fn();

      try {
        await useChatStore
          .getState()
          .sendMessage("ordinary local chat", undefined, {
            _onAccepted: onAccepted,
          });

        expect(onAccepted).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        expect(
          invoke.mock.calls.filter(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toHaveLength(1);
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "cancel_current_chat_input",
          ),
        ).toBe(false);
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("retirePriorCapture 待ちの裏の回も、停止時に送信中の一覧から外す", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      const session = configurePlainCaptureTurn("https://api.example/v1");
      const wait = deferred<void>();
      const retire = vi.fn(async () => {
        await wait.promise;
        return { ok: true, value: { status: "legacy-only" } };
      });
      installChatCaptureBridge(async () => ({ ok: true, value: [] }), retire);
      const chat = useChatStore.getState;
      const send = chat().sendMessage("質問");
      try {
        await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
        await chat().selectSession(null);
        expect(chat().streamingSessionIds).toEqual(new Set([session.id]));
        const decision = confirmStopActiveTurn("switch", "workspace_switch");
        const request = useChatStopConfirmStore.getState().request;
        expect(request?.kind).toBe("switch");
        request?.answer(true);
        expect(chat().streamingSessionIds.size).toBe(0);
        expect(canProceedAfterChatStop(await decision)).toBe(true);
      } finally {
        wait.resolve();
        await send;
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(chat().streamingSessionIds.size).toBe(0);
    });

    it("continues an unrestricted remote legacy send without retirement", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn("https://api.example/v1");
      const invoke = installChatCaptureBridge(
        async () => ({ ok: true, value: [] }),
        async () => ({ ok: true, value: { status: "legacy-only" } }),
      );
      mockStreamResponse("remote reply");
      const onAccepted = vi.fn();

      try {
        await useChatStore
          .getState()
          .sendMessage("ordinary remote chat", undefined, {
            _onAccepted: onAccepted,
          });

        expect(onAccepted).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter(
              (command) =>
                command === "capture_current_chat_input" ||
                command === "retire_current_chat_input",
            ),
        ).toEqual(["retire_current_chat_input"]);
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("continues an unrestricted Agent legacy send without retirement", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      useChatStore.setState({
        agentMode: true,
        sessionAgentToolsSnapshot: null,
      });
      const invoke = installChatCaptureBridge(
        async () => ({ ok: true, value: [] }),
        async () => ({ ok: true, value: { status: "legacy-only" } }),
      );
      mockSendAgentMessage.mockResolvedValueOnce({
        blocks: [{ type: "text", content: "agent reply" }],
        stopReason: "end_turn",
      });
      const onAccepted = vi.fn();

      try {
        await useChatStore
          .getState()
          .sendMessage("ordinary Agent chat", undefined, {
            _onAccepted: onAccepted,
          });

        expect(onAccepted).toHaveBeenCalledOnce();
        expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter(
              (command) =>
                command === "capture_current_chat_input" ||
                command === "retire_current_chat_input",
            ),
        ).toEqual(["retire_current_chat_input"]);
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("cancels accepted A, then retires before mentioned Human turn B", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      const activeSession = configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(
        async (command, args) => {
          if (command === "capture_current_chat_input") {
            return captureAcceptedEnvelope(args);
          }
          if (command === "cancel_current_chat_input") {
            const submission = args?.submission as Record<string, string>;
            return {
              ok: true,
              value: {
                status: "cancelled",
                submissionId: submission.submissionId,
                messageId: submission.messageId,
              },
            };
          }
          return { ok: true, value: [] };
        },
        (args) =>
          Promise.resolve({
            ok: true,
            value: { status: "retired", chatSessionId: args?.chatSessionId },
          }),
      );
      mockStreamResponse("A reply");
      try {
        await useChatStore.getState().sendMessage("Turn A");
        mockStreamResponse("B reply");
        const onAcceptedB = vi.fn();
        await useChatStore
          .getState()
          .sendMessage("Turn B with a scene mention", undefined, {
            mentionedSceneIds: ["scene-2"],
            _onAccepted: onAcceptedB,
          });

        const captureLifecycleCalls = invoke.mock.calls.filter(
          ([command]) =>
            command === "capture_current_chat_input" ||
            command === "cancel_current_chat_input" ||
            command === "retire_current_chat_input",
        );
        expect(captureLifecycleCalls.map(([command]) => command)).toEqual([
          "capture_current_chat_input",
          "cancel_current_chat_input",
          "retire_current_chat_input",
        ]);
        const acceptedSubmission = captureLifecycleCalls[0]?.[1]
          ?.submission as Record<string, string>;
        expect(captureLifecycleCalls[1]?.[1]?.submission).toEqual({
          submissionId: acceptedSubmission.submissionId,
          messageId: acceptedSubmission.messageId,
          chatSessionId: activeSession.id,
          sceneId: "scene-1",
        });
        expect(captureLifecycleCalls[2]?.[1]).toEqual({
          chatSessionId: activeSession.id,
        });
        expect(onAcceptedB).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        const turnAMessage = useChatStore
          .getState()
          .messages.find((message) => message.content === "Turn A");
        expect(turnAMessage).toMatchObject({
          id: acceptedSubmission.messageId,
          sessionId: activeSession.id,
          role: "user",
          content: "Turn A",
        });
        expect(
          useChatStore
            .getState()
            .messages.some(
              (message) =>
                message.role === "assistant" && message.content === "",
            ),
        ).toBe(false);
        const retirementIndex = invoke.mock.calls.findIndex(
          ([command]) => command === "retire_current_chat_input",
        );
        expect(invoke.mock.invocationCallOrder[retirementIndex]).toBeLessThan(
          onAcceptedB.mock.invocationCallOrder[0]!,
        );
        expect(onAcceptedB.mock.invocationCallOrder[0]).toBeLessThan(
          mockSendChatMessageStream.mock.invocationCallOrder[0]!,
        );
        const persistedB = mockAddMessage.mock.calls.find(
          ([sessionId, role, content]) =>
            sessionId === activeSession.id &&
            role === "user" &&
            content === "Turn B with a scene mention",
        );
        expect(persistedB?.[3]).toMatchObject({
          metadata: expect.stringContaining("scene-2"),
        });
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("fails closed when retirement is not confirmed", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(
        async () => ({ ok: true, value: [] }),
        async () => ({ ok: false, error: "NIR1_CHAT_CAPTURE_RETIRE_FAILED" }),
      );
      mockStreamResponse("must not dispatch");
      const onAccepted = vi.fn();
      try {
        await useChatStore.getState().sendMessage("mentioned turn", undefined, {
          mentionedSceneIds: ["scene-2"],
          _onAccepted: onAccepted,
        });
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) => command === "retire_current_chat_input"),
        ).toEqual(["retire_current_chat_input"]);
        expect(onAccepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not capture a newly created scene session", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const newSession = {
        ...session1,
        id: "new-local-session",
        model: "local-test-model",
      };
      useChatStore.setState({
        activeSessionId: null,
        sessions: [],
        messages: [],
      });
      mockCreateSession.mockResolvedValueOnce(newSession);
      const invoke = installChatCaptureBridge(async () => ({
        ok: true,
        value: [],
      }));
      mockStreamResponse("new session reply");
      try {
        await useChatStore.getState().sendMessage("new scene conversation");

        expect(
          invoke.mock.calls.some(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toBe(false);
        expect(mockCreateSession).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    // DA-2b (Negative (11); DR-DA2B-R5): restricted, the new conversation's
    // INSERT … RETURNING is refused as generic SQL and Drizzle wraps the
    // refusal with the statement and its params. The panel shows the generic
    // text, never the statement, the params nor the raw marker.
    it("shows a refused new conversation as the generic error, not Drizzle's statement", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      useChatStore.setState({
        activeSessionId: null,
        sessions: [],
        messages: [],
      });
      const refusal = new DrizzleQueryError(
        'insert into "chat_sessions" ("id", "project_id", "title") values (?, ?, ?) returning "id"',
        ["new-session-id", "proj-1", "New session"],
        new Error(D2A_RESTRICTED_DB_EXECUTE_DENIAL),
      );
      mockCreateSession.mockRejectedValueOnce(refusal);
      installChatCaptureBridge(async () => ({ ok: true, value: [] }));
      try {
        await useChatStore.getState().sendMessage("restricted first turn");

        const shown = useChatStore.getState().error;
        expect(shown).toBe(rootCause(refusal));
        for (const raw of [
          "Failed query",
          "chat_sessions",
          "params",
          "new-session-id",
          "D2A_EGRESS_DENIED",
        ]) {
          expect(shown).not.toContain(raw);
        }
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().isStreaming).toBe(false);
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("cancels an admitted capture when Stop wins before provider dispatch", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      let resolveCapture!: (value: unknown) => void;
      let captureArgs: Record<string, unknown> | undefined;
      const invoke = installChatCaptureBridge((command, args) => {
        if (command === "capture_current_chat_input") {
          captureArgs = args;
          return new Promise((resolve) => {
            resolveCapture = resolve;
          });
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return Promise.resolve({
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          });
        }
        return Promise.resolve({ ok: true, value: [] });
      });
      const onAccepted = vi.fn();
      try {
        const send = useChatStore
          .getState()
          .sendMessage("stop while capture is pending", undefined, {
            _onAccepted: onAccepted,
          });
        await vi.waitFor(() => expect(resolveCapture).toBeTypeOf("function"));
        useChatStore.getState().stopGeneration();
        resolveCapture(captureAcceptedEnvelope(captureArgs));
        await send;

        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual(["capture_current_chat_input", "cancel_current_chat_input"]);
        expect(onAccepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toHaveLength(1);
        expect(useChatStore.getState().messages[0]).toMatchObject({
          role: "user",
          content: "stop while capture is pending",
        });
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("preserves Stop while a legacy stream completion persists", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const persistedUser = deferred<void>();
      const persistenceStarted = deferred<void>();
      mockAddMessage.mockImplementationOnce(async () => {
        persistenceStarted.resolve();
        await persistedUser.promise;
        return makeMessage("user", "stop during persistence");
      });
      const invoke = installChatCaptureBridge(async (command, args) => {
        if (command === "capture_current_chat_input") {
          return { ok: true, value: { status: "legacy-only" } };
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return {
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          };
        }
        return { ok: true, value: [] };
      });
      mockStreamResponse("completed response");
      try {
        const send = useChatStore
          .getState()
          .sendMessage("stop during persistence");
        await persistenceStarted.promise;
        useChatStore.getState().stopGeneration();
        persistedUser.resolve();
        await send;

        expect(mockAddMessage).toHaveBeenCalledTimes(2);
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "cancel_current_chat_input",
          ),
        ).toBe(false);
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      } finally {
        persistedUser.resolve();
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("cancels and does not dispatch when acceptance callback stops the turn", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(async (command, args) => {
        if (command === "capture_current_chat_input") {
          return captureAcceptedEnvelope(args);
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return {
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          };
        }
        return { ok: true, value: [] };
      });
      mockStreamResponse("must not dispatch");
      const onAccepted = vi.fn(() => useChatStore.getState().stopGeneration());
      try {
        await useChatStore
          .getState()
          .sendMessage("stop from acceptance callback", undefined, {
            _onAccepted: onAccepted,
          });

        expect(onAccepted).toHaveBeenCalledOnce();
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual(["capture_current_chat_input", "cancel_current_chat_input"]);
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toHaveLength(1);
        expect(useChatStore.getState().messages[0]).toMatchObject({
          role: "user",
          content: "stop from acceptance callback",
        });
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not let a replacement send overtake unresolved cancellation", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      let captureCount = 0;
      let resolveOldCapture!: (value: unknown) => void;
      let oldCaptureArgs: Record<string, unknown> | undefined;
      let resolveOldCancellation!: (value: unknown) => void;
      let oldCancellationArgs: Record<string, string> | undefined;
      let cancellationCount = 0;
      let oldSend: Promise<void> | undefined;
      const invoke = installChatCaptureBridge((command, args) => {
        if (command === "capture_current_chat_input") {
          captureCount += 1;
          if (captureCount === 1) {
            oldCaptureArgs = args;
            return new Promise((resolve) => {
              resolveOldCapture = resolve;
            });
          }
          return Promise.resolve(captureAcceptedEnvelope(args));
        }
        if (command === "cancel_current_chat_input") {
          cancellationCount += 1;
          const submission = args?.submission as Record<string, string>;
          if (cancellationCount === 1) {
            oldCancellationArgs = submission;
            return new Promise((resolve) => {
              resolveOldCancellation = resolve;
            });
          }
          return Promise.resolve({
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          });
        }
        return Promise.resolve({ ok: true, value: [] });
      });
      const replacementAccepted = vi.fn();
      mockStreamResponse("replacement reply");
      try {
        oldSend = useChatStore.getState().sendMessage("old pending send");
        await vi.waitFor(() =>
          expect(resolveOldCapture).toBeTypeOf("function"),
        );
        useChatStore.getState().stopGeneration();
        resolveOldCapture(captureAcceptedEnvelope(oldCaptureArgs));
        await vi.waitFor(() =>
          expect(resolveOldCancellation).toBeTypeOf("function"),
        );

        await useChatStore.getState().sendMessage("replacement", undefined, {
          _onAccepted: replacementAccepted,
        });
        expect(captureCount).toBe(1);
        expect(replacementAccepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();

        resolveOldCancellation({
          ok: true,
          value: {
            status: "cancelled",
            submissionId: oldCancellationArgs?.submissionId,
            messageId: oldCancellationArgs?.messageId,
          },
        });
        await oldSend;
        await useChatStore.getState().sendMessage("replacement", undefined, {
          _onAccepted: replacementAccepted,
        });

        expect(replacementAccepted).toHaveBeenCalledOnce();
        expect(captureCount).toBe(2);
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual([
          "capture_current_chat_input",
          "cancel_current_chat_input",
          "capture_current_chat_input",
        ]);
      } finally {
        if (resolveOldCancellation && cancellationCount === 1) {
          resolveOldCancellation({
            ok: true,
            value: {
              status: "cancelled",
              submissionId: oldCancellationArgs?.submissionId,
              messageId: oldCancellationArgs?.messageId,
            },
          });
        }
        await oldSend;
        if (useChatStore.getState().isStreaming) {
          useChatStore.getState().stopGeneration();
          await vi.waitFor(() => expect(cancellationCount).toBe(2));
        }
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not start a replacement when Stop wins during capture cancellation", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const cancellationStarted = deferred<void>();
      let resolveCancellation!: (value: unknown) => void;
      let captureCount = 0;
      let cancellationCount = 0;
      const cancelledReceipt = (args?: Record<string, unknown>) => {
        const submission = args?.submission as Record<string, string>;
        return {
          ok: true,
          value: {
            status: "cancelled",
            submissionId: submission.submissionId,
            messageId: submission.messageId,
          },
        };
      };
      const invoke = installChatCaptureBridge((command, args) => {
        if (command === "capture_current_chat_input") {
          captureCount += 1;
          return Promise.resolve(
            captureCount === 1
              ? captureAcceptedEnvelope(args)
              : { ok: true, value: { status: "legacy-only" } },
          );
        }
        if (command === "cancel_current_chat_input") {
          cancellationCount += 1;
          if (cancellationCount === 1) {
            cancellationStarted.resolve();
            return new Promise((resolve) => {
              resolveCancellation = resolve;
            });
          }
          return Promise.resolve(cancelledReceipt(args));
        }
        return Promise.resolve({ ok: true, value: [] });
      });
      const replacementAccepted = vi.fn();
      const onAcceptedA = vi.fn();
      mockStreamResponse("must not dispatch");
      let replacement: Promise<void> | undefined;
      try {
        await useChatStore
          .getState()
          .sendMessage("accepted A", undefined, { _onAccepted: onAcceptedA });
        replacement = useChatStore
          .getState()
          .sendMessage("replacement B", undefined, {
            _onAccepted: replacementAccepted,
          });
        await cancellationStarted.promise;

        useChatStore.getState().stopGeneration();
        resolveCancellation(
          cancelledReceipt(
            invoke.mock.calls.find(
              ([command]) => command === "cancel_current_chat_input",
            )?.[1],
          ),
        );
        await replacement;

        expect(captureCount).toBe(1);
        expect(replacementAccepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual(["capture_current_chat_input", "cancel_current_chat_input"]);
        expect(useChatStore.getState().messages).toHaveLength(1);
        expect(useChatStore.getState().messages[0]).toMatchObject({
          role: "user",
          content: "accepted A",
        });
      } finally {
        if (resolveCancellation) {
          resolveCancellation(
            cancelledReceipt(
              invoke.mock.calls.find(
                ([command]) => command === "cancel_current_chat_input",
              )?.[1],
            ),
          );
        }
        await replacement;
        if (useChatStore.getState().isStreaming) {
          useChatStore.getState().stopGeneration();
        }
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("blocks replacement after capture-cancel failure until the exact retry succeeds", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      let cancellationCount = 0;
      let firstCancellation: Record<string, string> | undefined;
      let resolveRetryCancellation!: (value: unknown) => void;
      let replacement: Promise<void> | undefined;
      const retryStarted = deferred<void>();
      const invoke = installChatCaptureBridge((command, args) => {
        if (command === "capture_current_chat_input") {
          return Promise.resolve(captureAcceptedEnvelope(args));
        }
        if (command === "cancel_current_chat_input") {
          cancellationCount += 1;
          const submission = args?.submission as Record<string, string>;
          if (cancellationCount === 1) {
            firstCancellation = submission;
            return Promise.resolve({
              ok: false,
              error: "TEMPORARY_CAPTURE_CANCEL_FAILURE",
            });
          }
          if (cancellationCount === 2) {
            retryStarted.resolve();
            return new Promise((resolve) => {
              resolveRetryCancellation = resolve;
            });
          }
          return Promise.resolve({
            ok: true,
            value: {
              status: "cancelled",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          });
        }
        return Promise.resolve({ ok: true, value: [] });
      });
      try {
        await useChatStore.getState().sendMessage("capture-only turn");
        expect(cancellationCount).toBe(0);

        const replacementAccepted = vi.fn();
        await useChatStore
          .getState()
          .sendMessage("blocked replacement", undefined, {
            _onAccepted: replacementAccepted,
          });
        expect(cancellationCount).toBe(1);
        expect(replacementAccepted).not.toHaveBeenCalled();
        expect(
          invoke.mock.calls.filter(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toHaveLength(1);
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();

        replacement = useChatStore
          .getState()
          .sendMessage("replacement after exact cleanup", undefined, {
            _onAccepted: replacementAccepted,
          });
        await retryStarted.promise;
        expect(
          invoke.mock.calls.filter(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toHaveLength(1);
        expect(replacementAccepted).not.toHaveBeenCalled();
        expect(invoke.mock.calls[2]?.[1]?.submission).toEqual(
          firstCancellation,
        );

        resolveRetryCancellation({
          ok: true,
          value: {
            status: "cancelled",
            submissionId: firstCancellation?.submissionId,
            messageId: firstCancellation?.messageId,
          },
        });
        await replacement;

        expect(replacementAccepted).toHaveBeenCalledOnce();
        expect(cancellationCount).toBe(2);
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual([
          "capture_current_chat_input",
          "cancel_current_chat_input",
          "cancel_current_chat_input",
          "capture_current_chat_input",
        ]);
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      } finally {
        if (resolveRetryCancellation) {
          resolveRetryCancellation({
            ok: true,
            value: {
              status: "cancelled",
              submissionId: firstCancellation?.submissionId,
              messageId: firstCancellation?.messageId,
            },
          });
        }
        await replacement;
        const beforeStop = cancellationCount;
        useChatStore.getState().stopGeneration();
        await vi.waitFor(() => expect(cancellationCount).toBe(beforeStop + 1));
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("順番待ちも送信する直前にその文で capture する", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const captured: string[] = [];
      installChatCaptureBridge(async (command, args) => {
        if (command !== "capture_current_chat_input")
          return { ok: true, value: [] };
        captured.push((args?.submission as { content: string }).content);
        return { ok: true, value: { status: "legacy-only" } };
      });
      const first = deferred<StreamCallbacks>();
      mockStreamResponse("返事");
      mockSendChatMessageStream.mockImplementationOnce(
        async (_, __, callbacks) => {
          first.resolve(callbacks);
          return () => {};
        },
      );
      const chat = useChatStore.getState;
      try {
        const sending = chat().sendMessage("最初");
        const stream = await first.promise;
        await chat().sendMessage("次");
        expect(captured).toEqual(["最初"]);
        stream.onTextDelta("返事");
        stream.onDone({ stopReason: "end_turn" });
        await sending;
        await vi.waitFor(() => {
          expect(captured).toEqual(["最初", "次"]);
          expect(mockSendChatMessageStream).toHaveBeenCalledTimes(2);
          expect(chat().isStreaming).toBe(false);
        });
      } finally {
        if (chat().isStreaming) chat().stopGeneration();
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("fails closed when Native rejects the capture", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(async (command, args) => {
        if (command === "capture_current_chat_input") {
          return { ok: false, error: "NIR1_CURRENT_CHAT_CAPTURE_REJECTED" };
        }
        if (command === "cancel_current_chat_input") {
          const submission = args?.submission as Record<string, string>;
          return {
            ok: true,
            value: {
              status: "not-found",
              submissionId: submission.submissionId,
              messageId: submission.messageId,
            },
          };
        }
        return { ok: true, value: [] };
      });
      const onAccepted = vi.fn();
      try {
        await useChatStore
          .getState()
          .sendMessage("do not dispatch without capture", undefined, {
            _onAccepted: onAccepted,
          });
        expect(
          invoke.mock.calls
            .map(([command]) => command)
            .filter((command) =>
              [
                "capture_current_chat_input",
                "cancel_current_chat_input",
              ].includes(command),
            ),
        ).toEqual(["capture_current_chat_input", "cancel_current_chat_input"]);
        expect(onAccepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it.each([
      ["LAN endpoint", "http://192.168.1.25:12345/v1", {}],
      [
        "mentioned scene metadata",
        "http://127.0.0.1:12345/v1",
        { mentionedSceneIds: ["scene-2"] },
      ],
    ])("does not capture %s", async (_label, baseUrl, options) => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn(baseUrl);
      const invoke = installChatCaptureBridge(async () => ({
        ok: true,
        value: [],
      }));
      mockStreamResponse("reply");
      try {
        await useChatStore
          .getState()
          .sendMessage("ordinary chat", undefined, options);
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toBe(false);
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not capture command-instruction chat", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(async () => ({
        ok: true,
        value: [],
      }));
      mockStreamResponse("command reply");
      try {
        await useChatStore
          .getState()
          .sendMessage("ordinary chat", "run the selected command");
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toBe(false);
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not capture an Ollama chat route", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      useAiSettingsStore.setState((state) => ({
        settings: state.settings
          ? { ...state.settings, provider: "ollama", model: "qwen2.5:latest" }
          : null,
      }));
      mockListAiModels.mockResolvedValueOnce([
        {
          id: "qwen2.5:latest",
          name: "qwen2.5:latest",
          contextLength: 32_768,
          effectiveContextLength: 32_768,
          effectiveContextSource: "runner",
          supportedParameters: ["tools"],
        },
      ]);
      const invoke = installChatCaptureBridge(async () => ({
        ok: true,
        value: [],
      }));
      mockStreamResponse("Ollama reply");
      try {
        await useChatStore.getState().sendMessage("Ollama chat");
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toBe(false);
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it.each([
      { label: "Agent", agentMode: true, ragEnabled: false },
      { label: "RAG", agentMode: false, ragEnabled: true },
    ])("does not capture $label routes", async ({ agentMode, ragEnabled }) => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      useChatStore.setState({
        agentMode,
        ragEnabled,
        sessionAgentToolsSnapshot: null,
      });
      const invoke = installChatCaptureBridge(async () => ({
        ok: true,
        value: [],
      }));
      if (agentMode) {
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "agent reply" }],
          stopReason: "end_turn",
        });
      }
      try {
        await useChatStore.getState().sendMessage("not plain chat");
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toBe(false);
        expect(
          invoke.mock.calls.filter(
            ([command]) => command === "retire_current_chat_input",
          ),
        ).toHaveLength(1);
        if (agentMode) {
          expect(mockSendAgentMessage).toHaveBeenCalledOnce();
          expect(mockSendChatMessageStream).not.toHaveBeenCalled();
          expect(invoke.mock.invocationCallOrder[0]).toBeLessThan(
            mockSendAgentMessage.mock.invocationCallOrder[0]!,
          );
        }
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it.each([
      { label: "Agent", agentMode: true, ragEnabled: false },
      { label: "RAG", agentMode: false, ragEnabled: true },
    ])(
      "does not dispatch $label after Stop from acceptance callback",
      async ({ agentMode, ragEnabled }) => {
        const previousSettings = useAiSettingsStore.getState().settings;
        const activeSession = configurePlainCaptureTurn();
        const invoke = installChatCaptureBridge(
          async (command) =>
            command === "capture_current_chat_input"
              ? { ok: true, value: { status: "legacy-only" } }
              : { ok: true, value: [] },
          (args) =>
            Promise.resolve({
              ok: true,
              value: { status: "retired", chatSessionId: args?.chatSessionId },
            }),
        );
        mockStreamResponse("A reply");

        try {
          await useChatStore.getState().sendMessage("Turn A");
          useChatStore.setState({ agentMode, ragEnabled });
          const onAccepted = vi.fn(() =>
            useChatStore.getState().stopGeneration(),
          );
          await useChatStore.getState().sendMessage("Turn B", undefined, {
            _onAccepted: onAccepted,
          });

          const lifecycleCalls = invoke.mock.calls.filter(
            ([command]) =>
              command === "capture_current_chat_input" ||
              command === "retire_current_chat_input",
          );
          expect(lifecycleCalls.map(([command]) => command)).toEqual([
            "capture_current_chat_input",
            "retire_current_chat_input",
          ]);
          expect(lifecycleCalls[1]?.[1]).toEqual({
            chatSessionId: activeSession.id,
          });
          expect(onAccepted).toHaveBeenCalledOnce();
          expect(
            invoke.mock.invocationCallOrder[
              invoke.mock.calls.findIndex(
                ([command]) => command === "retire_current_chat_input",
              )
            ],
          ).toBeLessThan(onAccepted.mock.invocationCallOrder[0]!);
          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        } finally {
          useAiSettingsStore.setState({ settings: previousSettings });
          vi.unstubAllGlobals();
        }
      },
    );

    it("does not capture regeneration", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      const activeSession = configurePlainCaptureTurn();
      useChatStore.setState({ messages: [msg1, msg2] });
      const invoke = installChatCaptureBridge(async () => ({
        ok: true,
        value: [],
      }));
      mockStreamResponse("regenerated reply");
      try {
        await useChatStore.getState().regenerate(msg2.id);
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "capture_current_chat_input",
          ),
        ).toBe(false);
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        expect(useChatStore.getState().activeSessionId).toBe(activeSession.id);
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it.each(["legacy-only", "accepted"])(
      "再送の capture 中の停止で %s の保存結果を反映する",
      async (status) => {
        const previousSettings = useAiSettingsStore.getState().settings;
        vi.useFakeTimers();
        const active = configurePlainCaptureTurn();
        useProjectStore.setState({ currentProjectId: active.projectId });
        const tree = useTreeStore.getState();
        vi.mocked(useTreeStore.getState).mockReturnValue({
          ...tree,
          projectId: active.projectId,
        });
        const pending = deferred<void>();
        const restore = vi.fn(() => true);
        let captures = 0;
        installChatCaptureBridge(async (command, args) => {
          if (command === "capture_current_chat_input") {
            if (++captures === 2) {
              await pending.promise;
              if (status === "accepted") return captureAcceptedEnvelope(args);
            }
            return { ok: true, value: { status: "legacy-only" } };
          }
          if (command === "cancel_current_chat_input") {
            const submission = args?.submission as Record<string, string>;
            return { ok: true, value: { ...submission, status: "cancelled" } };
          }
          return { ok: true, value: [] };
        });
        mockStreamError("429");
        try {
          await useChatStore.getState().sendMessage("質問A", undefined, {
            _onCliNoResponse: restore,
          });
          await vi.dynamicImportSettled();
          await vi.advanceTimersByTimeAsync(10_000);
          expect(captures).toBe(2);
          getActiveTurnStopper()!.stop();
          expect(restore).not.toHaveBeenCalled();
          pending.resolve();
          await vi.advanceTimersByTimeAsync(1);
          const users = useChatStore
            .getState()
            .messages.filter(
              (message) =>
                message.role === "user" && message.sessionId === active.id,
            );
          expect(users.map((message) => message.content)).toEqual(
            status === "accepted" ? ["質問A"] : [],
          );
          expect(mockAddMessage).not.toHaveBeenCalled();
          if (status === "accepted") expect(restore).not.toHaveBeenCalled();
          else
            expect(restore).toHaveBeenCalledExactlyOnceWith(active.id, {
              text: "質問A",
            });
          expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        } finally {
          vi.mocked(useTreeStore.getState).mockReturnValue(tree);
          vi.clearAllTimers();
          vi.useRealTimers();
          useAiSettingsStore.setState({ settings: previousSettings });
          vi.unstubAllGlobals();
        }
      },
    );

    it("preserves the legacy 429 retry after Native reports legacy-only", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      vi.useFakeTimers();
      const retryTimer = vi.spyOn(globalThis, "setTimeout");
      configurePlainCaptureTurn();
      const invoke = installChatCaptureBridge(async (command) =>
        command === "capture_current_chat_input"
          ? { ok: true, value: { status: "legacy-only" } }
          : { ok: true, value: [] },
      );
      mockStreamError("429 Too Many Requests");
      try {
        await useChatStore.getState().sendMessage("retry later");
        expect(
          retryTimer.mock.calls.some(([, delay]) => delay === 10_000),
        ).toBe(true);
        const captureCallIndex = invoke.mock.calls.findIndex(
          ([command]) => command === "capture_current_chat_input",
        );
        expect(captureCallIndex).toBeGreaterThanOrEqual(0);
        expect(invoke.mock.invocationCallOrder[captureCallIndex]).toBeLessThan(
          mockSendChatMessageStream.mock.invocationCallOrder[0]!,
        );
        expect(
          invoke.mock.calls.some(
            ([command]) => command === "cancel_current_chat_input",
          ),
        ).toBe(false);
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });
  });

  // --- Session management tests ---

  describe("loading-state mutation guards", () => {
    it.each([
      ["session list", { isLoadingSessions: true }],
      ["message list", { isLoadingMessages: true }],
    ])(
      "does not delete an answer before regeneration while the %s is loading",
      async (_label, loadingState) => {
        useChatStore.setState({
          activeSessionId: "session-1",
          sessions: [session1],
          messages: [msg1, msg2],
          ...loadingState,
        });

        await useChatStore.getState().regenerate(msg2.id);

        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([msg1, msg2]);
      },
    );

    it.each([
      ["session list", { isLoadingSessions: true }],
      ["message list", { isLoadingMessages: true }],
    ])(
      "preserves agent continuation while the %s is loading",
      async (_label, loadingState) => {
        const originalSendMessage = useChatStore.getState().sendMessage;
        const sendMessage = vi.fn();
        useChatStore.setState({
          activeSessionId: "session-1",
          sessions: [session1],
          agentContinuation: { sessionId: "session-1", reason: "limit" },
          sendMessage,
          ...loadingState,
        });

        try {
          await useChatStore.getState().continueAgentRun();

          expect(sendMessage).not.toHaveBeenCalled();
          expect(useChatStore.getState().agentContinuation).toEqual({
            sessionId: "session-1",
            reason: "limit",
          });
        } finally {
          useChatStore.setState({ sendMessage: originalSendMessage });
        }
      },
    );
  });

  describe("regeneration and continuation authority", () => {
    const session2Message: ChatMessage = {
      ...msg1,
      id: "session-2-message",
      sessionId: session2.id,
      content: "session 2",
    };

    it("starts regeneration as a non-destructive replacement", async () => {
      const originalSendMessage = useChatStore.getState().sendMessage;
      const sendMessage = vi.fn(async () => {
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([msg1, msg2]);
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
        sendMessage,
      });

      try {
        await useChatStore.getState().regenerate(msg2.id);

        expect(useChatStore.getState().messages).toEqual([msg1, msg2]);
        expect(sendMessage).toHaveBeenCalledWith("こんにちは", undefined, {
          _replaceAssistantMessageId: msg2.id,
          _sourceUserMessage: msg1,
        });
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
      } finally {
        useChatStore.setState({ sendMessage: originalSendMessage });
      }
    });

    it.each([
      [
        "the active session changes",
        () =>
          useChatStore.setState({
            sessions: [session1, session2],
            activeSessionId: session2.id,
            messages: [session2Message],
          }),
      ],
      [
        "message loading starts",
        () => useChatStore.setState({ isLoadingMessages: true }),
      ],
      [
        "the scope changes",
        () =>
          useChatStore.setState({
            chatScope: "project",
            scopeAnchorId: null,
          }),
      ],
      [
        "the workspace reopens",
        () =>
          setCurrentImeWorkspaceIdentity({
            path: "/workspace/chat-store-test",
            openRevision: 2,
          }),
      ],
    ])(
      "does not start a replacement after regeneration authority is lost because %s",
      async (_label, loseAuthority) => {
        const originalSendMessage = useChatStore.getState().sendMessage;
        const sendMessage = vi.fn(async () => {});
        useChatStore.setState({
          sessions: [session1, session2],
          activeSessionId: session1.id,
          messages: [msg1, msg2],
          sendMessage,
        });

        try {
          const regeneration = useChatStore.getState().regenerate(msg2.id);
          loseAuthority();
          const replacementMessages = useChatStore.getState().messages;
          await regeneration;

          expect(useChatStore.getState().messages).toEqual(replacementMessages);
          expect(sendMessage).not.toHaveBeenCalled();
          expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        } finally {
          useChatStore.setState({ sendMessage: originalSendMessage });
        }
      },
    );

    it.each([
      [
        "the active session changes",
        () =>
          useChatStore.setState({
            sessions: [session1, session2],
            activeSessionId: session2.id,
            messages: [session2Message],
          }),
      ],
      [
        "session loading starts",
        () => useChatStore.setState({ isLoadingSessions: true }),
      ],
      [
        "the scope changes",
        () =>
          useChatStore.setState({
            chatScope: "project",
            scopeAnchorId: null,
          }),
      ],
      [
        "the workspace reopens",
        () =>
          setCurrentImeWorkspaceIdentity({
            path: "/workspace/chat-store-test",
            openRevision: 2,
          }),
      ],
    ])(
      "preserves a continuation when project preparation is delayed and %s",
      async (_label, loseAuthority) => {
        type ProjectRow = Awaited<ReturnType<typeof projectApi.getProject>>;
        const pendingProject = deferred<ProjectRow>();
        mockGetProject.mockReturnValueOnce(pendingProject.promise);
        const continuation = {
          sessionId: session1.id,
          reason: "limit" as const,
        };
        const originalSendMessage = useChatStore.getState().sendMessage;
        const sendMessage = vi.fn(async () => {});
        useChatStore.setState({
          sessions: [session1, session2],
          activeSessionId: session1.id,
          messages: [msg1, msg2],
          agentContinuation: continuation,
          sendMessage,
        });

        try {
          const continuing = useChatStore.getState().continueAgentRun();
          await vi.waitFor(() =>
            expect(mockGetProject).toHaveBeenCalledWith("proj-1"),
          );

          loseAuthority();
          pendingProject.resolve({
            id: "proj-1",
            title: "テストプロジェクト",
            genre: "ファンタジー",
            language: "ja",
          } as NonNullable<ProjectRow>);
          await continuing;

          expect(useChatStore.getState().agentContinuation).toBe(continuation);
          expect(sendMessage).not.toHaveBeenCalled();
        } finally {
          useChatStore.setState({ sendMessage: originalSendMessage });
        }
      },
    );
  });

  describe("loadSessions", () => {
    it("loads sessions for a scene", async () => {
      mockListSessions.mockResolvedValueOnce([session1, session2]);

      const loaded = await useChatStore.getState().loadSessions("scene-1");

      const state = useChatStore.getState();
      expect(loaded).toBe(true);
      expect(state.sessions).toHaveLength(2);
      expect(mockListSessions).toHaveBeenCalledWith(
        "proj-1",
        "scene-1",
        undefined,
        undefined,
      );
    });

    it("rejects a list key that does not match the active scope without touching state", async () => {
      useChatStore.setState({
        sessions: [session1],
        isLoadingSessions: false,
      });

      await expect(
        useChatStore
          .getState()
          .loadSessions(undefined, undefined, "stale-snippet"),
      ).resolves.toBe(false);

      expect(mockListSessions).not.toHaveBeenCalled();
      expect(useChatStore.getState().sessions).toEqual([session1]);
      expect(useChatStore.getState().isLoadingSessions).toBe(false);
    });

    it("loads the null-node session list for the active project scope", async () => {
      const projectSession = {
        ...session1,
        id: "project-session",
        nodeId: null,
      };
      useChatStore.setState({
        chatScope: "project",
        scopeAnchorId: null,
      });
      mockListSessions.mockResolvedValueOnce([projectSession]);

      await expect(useChatStore.getState().loadSessions(null)).resolves.toBe(
        true,
      );

      expect(mockListSessions).toHaveBeenCalledWith(
        "proj-1",
        null,
        undefined,
        undefined,
      );
      expect(useChatStore.getState().sessions).toEqual([projectSession]);
    });

    it("sets isLoadingSessions during load", async () => {
      let resolvePromise: (value: ChatSession[]) => void;
      const promise = new Promise<ChatSession[]>((resolve) => {
        resolvePromise = resolve;
      });
      mockListSessions.mockReturnValueOnce(promise);
      useChatStore.setState({
        summaryCount: 2,
        maxSummaryGeneration: 1,
        sessionStableCodexIds: ["codex-scene-1"],
        sessionStableContextInitialized: true,
        sessionAgentToolsSnapshot: [],
      });

      const loadPromise = useChatStore.getState().loadSessions("scene-1");
      expect(useChatStore.getState().isLoadingSessions).toBe(true);

      resolvePromise!([session1]);
      await loadPromise;

      expect(useChatStore.getState().isLoadingSessions).toBe(false);
    });

    it("does not clear an active stream when the panel lifecycle asks to reload sessions", async () => {
      const streamingDraft = {
        messageId: "assistant-stream",
        content: "partial",
      };
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
        streamingDraft,
      });

      await expect(
        useChatStore.getState().loadSessions("scene-1"),
      ).resolves.toBe(false);

      expect(mockListSessions).not.toHaveBeenCalled();
      expect(useChatStore.getState()).toMatchObject({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
        streamingDraft,
        isLoadingSessions: false,
      });
    });

    it("keeps the active snapshot coherent and refuses ensureSession while the list is loading", async () => {
      const pending = deferred<ChatSession[]>();
      mockListSessions.mockReturnValueOnce(pending.promise);
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        isLoadingMessages: true,
        summaryCount: 2,
        maxSummaryGeneration: 1,
        sessionStableCodexIds: ["codex-scene-1"],
        sessionStableContextInitialized: true,
        sessionAgentToolsSnapshot: [],
      });

      const loadPromise = useChatStore.getState().loadSessions("scene-1");

      expect(useChatStore.getState()).toMatchObject({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        isLoadingSessions: true,
        isLoadingMessages: true,
        summaryCount: 2,
        maxSummaryGeneration: 1,
        sessionStableCodexIds: ["codex-scene-1"],
        sessionStableContextInitialized: true,
        sessionAgentToolsSnapshot: [],
      });
      await expect(useChatStore.getState().ensureSession()).resolves.toBeNull();
      expect(mockCreateSession).not.toHaveBeenCalled();

      pending.resolve([session1]);
      await expect(loadPromise).resolves.toBe(true);
    });

    it("does not publish an older list result after a stream takes ownership of the active session", async () => {
      const pending = deferred<ChatSession[]>();
      mockListSessions.mockReturnValueOnce(pending.promise);
      const streamingDraft = {
        messageId: "assistant-stream",
        content: "partial",
      };
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
      });

      const loadPromise = useChatStore.getState().loadSessions("scene-1");
      useChatStore.setState({
        isStreaming: true,
        streamingDraft,
        messages: [msg1, msg2],
      });
      pending.resolve([]);

      await expect(loadPromise).resolves.toBe(false);
      expect(useChatStore.getState()).toMatchObject({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
        isStreaming: true,
        streamingDraft,
        isLoadingSessions: false,
      });
    });

    it("discards an in-flight scene history load after the active scene changes", async () => {
      let resolvePromise: (value: ChatSession[]) => void;
      const promise = new Promise<ChatSession[]>((resolve) => {
        resolvePromise = resolve;
      });
      mockListSessions.mockReturnValueOnce(promise);

      const loadPromise = useChatStore.getState().loadSessions("scene-1");
      useChatStore.getState().setActiveSceneId("scene-2");
      resolvePromise!([session1]);
      await expect(loadPromise).resolves.toBe(false);

      const state = useChatStore.getState();
      expect(state.activeSceneId).toBe("scene-2");
      expect(state.sessions).toEqual([]);
      expect(state.activeSessionId).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.isLoadingSessions).toBe(false);
      expect(state.isLoadingMessages).toBe(false);
      expect(state.summaryCount).toBe(0);
      expect(state.maxSummaryGeneration).toBe(0);
      expect(state.sessionStableCodexIds).toEqual([]);
      expect(state.sessionStableContextInitialized).toBe(false);
      expect(state.sessionAgentToolsSnapshot).toBeNull();
    });

    it("does not publish scope A list completion over scope B state", async () => {
      const scopeA = {
        ...session1,
        id: "session-scope-a",
        nodeId: null,
        snippetAnchorId: "snip-a",
      };
      const scopeB = {
        ...session2,
        id: "session-scope-b",
        nodeId: null,
        snippetAnchorId: "snip-b",
      };
      const pending = deferred<ChatSession[]>();
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-a",
        sessions: [scopeA],
      });
      mockListSessions.mockReturnValueOnce(pending.promise);

      const loading = useChatStore
        .getState()
        .loadSessions(undefined, undefined, "snip-a");
      expect(useChatStore.getState().isLoadingSessions).toBe(true);

      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-b",
        sessions: [scopeB],
        isLoadingSessions: false,
      });
      pending.resolve([scopeA]);

      await expect(loading).resolves.toBe(false);
      expect(useChatStore.getState().sessions).toEqual([scopeB]);
      expect(useChatStore.getState().isLoadingSessions).toBe(false);
    });

    it("reports a failed history refresh without destroying the active conversation", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        streamingDraft: { messageId: "draft-1", content: "partial" },
        isLoadingMessages: true,
        summaryCount: 2,
        maxSummaryGeneration: 1,
        sessionStableCodexIds: ["codex-scene-1"],
        sessionStableContextInitialized: true,
        sessionAgentToolsSnapshot: [],
        cacheInvalidatedReason: "model",
        excludedAutoEntryIds: ["excluded-1"],
        threadFocusOverride: { threadId: "thread-1", title: "Thread 1" },
      });
      mockListSessions.mockRejectedValueOnce(new Error("load failed"));

      await expect(
        useChatStore.getState().loadSessions("scene-1"),
      ).resolves.toBe(false);

      expect(useChatStore.getState()).toMatchObject({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        streamingDraft: { messageId: "draft-1", content: "partial" },
        isLoadingSessions: false,
        isLoadingMessages: true,
        summaryCount: 2,
        maxSummaryGeneration: 1,
        sessionStableCodexIds: ["codex-scene-1"],
        sessionStableContextInitialized: true,
        sessionAgentToolsSnapshot: [],
        cacheInvalidatedReason: "model",
        excludedAutoEntryIds: ["excluded-1"],
        threadFocusOverride: { threadId: "thread-1", title: "Thread 1" },
      });
    });

    it("clears the active conversation only when a successful refresh proves it was removed", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        summaryCount: 2,
        sessionStableCodexIds: ["codex-scene-1"],
        sessionStableContextInitialized: true,
      });
      mockListSessions.mockResolvedValueOnce([session2]);

      await expect(
        useChatStore.getState().loadSessions("scene-1"),
      ).resolves.toBe(true);

      expect(useChatStore.getState()).toMatchObject({
        sessions: [session2],
        activeSessionId: null,
        messages: [],
        summaryCount: 0,
        sessionStableCodexIds: [],
        sessionStableContextInitialized: false,
        isLoadingSessions: false,
      });
    });
  });

  describe("会話の選択と送信履歴", () => {
    const chat = useChatStore.getState;
    const historyA = [
      makeMessage("user", "Aの依頼", "A0"),
      makeMessage("assistant", "Aの返答", "A1"),
      makeMessage("user", "Aの別の依頼", "A2"),
      makeMessage("assistant", "削除対象", "A3"),
    ];
    const historyB = [
      makeMessage("user", "Bの依頼", "B0"),
      // 行 ID だけでは別の会話を変更できないことも確かめる。
      makeMessage("assistant", "Bの返答", "A3"),
    ].map((row) => ({ ...row, sessionId: session2.id }));

    beforeEach(() => {
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        messages: historyA,
        ragEnabled: false,
      });
      mockListMessages.mockImplementation(async (id) =>
        id === session2.id ? historyB : historyA,
      );
      mockStreamResponse("新回答");
    });

    function sentContents() {
      expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      return mockSendChatMessageStream.mock.calls[0][0]
        .filter(({ role }) => role !== "system")
        .map(({ content }) => content);
    }

    it.each([
      ["A3", ["A3"]],
      ["A2", ["A2", "A3"]],
    ] as const)(
      "%s からの削除が会話Bの読込みより遅くても、Bの送信にAを入れない",
      async (id, ids) => {
        const gate = deferred<void>();
        vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
        const deletion = chat().deleteMessage(id);
        expect(chatApi.deleteMessages).toHaveBeenCalledWith(ids);
        await chat().selectSession(session2.id);
        expect(chat().messages).toEqual(historyB);
        gate.resolve();
        await deletion;
        expect(chat().activeSessionId).toBe(session2.id);
        expect(chat().messages).toBe(historyB);
        await chat().sendMessage("Bの追加");
        expect(chat().error).toBeNull();
        expect(mockAddMessage.mock.calls.at(-1)?.[0]).toBe(session2.id);
        expect(sentContents()).toEqual(["Bの依頼", "Bの返答", "Bの追加"]);
      },
    );

    it("会話が未選択なら残っている行を新規の会話に引き継がない", async () => {
      useChatStore.setState({ activeSessionId: null });
      await chat().sendMessage("別の依頼");
      expect(mockCreateSession).not.toHaveBeenCalled();
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(chat().messages).toEqual([]);
    });

    it.each(["会話", "シーン"])(
      "%sを往復した後は削除済みの返答だけが一覧と次の送信から消える",
      async (via) => {
        const gate = deferred<void>();
        vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
        const deletion = chat().deleteMessage("A3");
        if (via === "会話") {
          await chat().selectSession(session2.id);
        } else {
          chat().setActiveSceneId("scene-2");
          chat().setActiveSceneId("scene-1");
        }
        const kept = [
          historyA[0],
          historyA[1],
          { ...historyA[2], content: "更新後" },
        ];
        mockListMessages.mockResolvedValueOnce([...kept, { ...historyA[3] }]);
        await chat().selectSession(session1.id);
        const draft = { messageId: "draft", content: "書きかけ" };
        useChatStore.setState({ streamingDraft: draft });
        gate.resolve();
        await deletion;
        expect(chat().activeSessionId).toBe(session1.id);
        expect(chat().streamingDraft).toBe(draft);
        expect.soft(chat().messages).toEqual(kept);
        await chat().sendMessage("Aの追加");
        expect(sentContents()).toEqual([
          "Aの依頼",
          "Aの返答",
          "更新後",
          "Aの追加",
        ]);
      },
    );

    function startDeletion(edit: boolean) {
      const gate = deferred<void>();
      vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
      if (edit)
        expect(chat().editUserMessage("A2").content).toBe("Aの別の依頼");
      const done = edit ? gate.promise : chat().deleteMessage("A3");
      expect(chatApi.deleteMessages).toHaveBeenCalledExactlyOnceWith(
        edit ? ["A2", "A3"] : ["A3"],
      );
      return () => {
        gate.resolve();
        return done;
      };
    }

    async function loadWhileDeleting(
      rows: ChatMessage[],
      finishDeletion: () => Promise<void>,
    ) {
      const summaries = deferred<[]>();
      const readingSummaries = deferred<void>();
      mockListMessages.mockResolvedValueOnce(rows);
      vi.mocked(chatApi.listSummaries).mockImplementationOnce(() => {
        readingSummaries.resolve();
        return summaries.promise;
      });
      const { sessionId } = rows[0];
      const loading = chat().selectSession(sessionId);
      await readingSummaries.promise;
      try {
        expect(mockListMessages).toHaveBeenLastCalledWith(sessionId);
        expect(chat().isLoadingMessages).toBe(true);
        expect(chat().messages).toEqual([]);
        await finishDeletion();
      } finally {
        summaries.resolve([]);
        await loading;
      }
    }

    it.each(["編集", "返答削除", "Agentで編集"])(
      "%s：旧行の取得後、要約の読込み中に削除が完了したら一覧にも送信にも残さない",
      async (operation) => {
        const edit = operation !== "返答削除";
        const agentMode = operation === "Agentで編集";
        if (agentMode) {
          const { settings } = useAiSettingsStore.getState();
          onTestFinished(() => useAiSettingsStore.setState({ settings }));
          useAiSettingsStore.setState({
            settings: {
              ...DEFAULT_AI_SETTINGS,
              provider: "openrouter",
              model: session1.model,
            },
          });
          useChatStore.setState({ agentMode });
          mockSendAgentMessage.mockResolvedValueOnce({
            blocks: [{ type: "text", content: "新回答" }],
            stopReason: "end_turn",
          });
        }
        const finish = startDeletion(edit);
        await chat().selectSession(session2.id);
        await loadWhileDeleting(historyA, finish);
        const kept = historyA.slice(0, edit ? 2 : 3);
        expect.soft(chat().messages).toEqual(kept);
        const prompt = edit ? "編集後の依頼" : "Aの追加";
        await chat().sendMessage(prompt);
        const send = agentMode
          ? mockSendAgentMessage
          : mockSendChatMessageStream;
        expect(send).toHaveBeenCalledOnce();
        expect(
          send.mock.calls[0][0]
            .filter(({ role }) => role !== "system")
            .map(({ content }) => content),
        ).toEqual([...kept.map(({ content }) => content), prompt]);
      },
    );

    it.each(["読込み済みの作品だけ", "表示中の作品", "作業場", "会話"])(
      "編集の削除中に%sが替わったら、読込み先の同じ ID の行を残す",
      async (change) => {
        const finish = startDeletion(true);
        if (change === "読込み済みの作品だけ") {
          useProjectStore.setState({ currentProjectId: "proj-2" });
        } else if (change === "表示中の作品") {
          useChatStore.setState({ activeProjectId: "proj-2", sessions: [] });
        } else if (change === "作業場") {
          setCurrentImeWorkspaceIdentity({
            path: "/workspace/chat-store-test",
            openRevision: 2,
          });
        }
        const current =
          change === "会話"
            ? historyB
            : [{ ...historyA[3], content: "切替後の返答" }];
        await loadWhileDeleting(current, finish);
        expect(chat().messages).toBe(current);
      },
    );

    it("編集の削除完了後、読込み済みの作品だけが替わっても旧一覧を反映しない", async () => {
      const finish = startDeletion(true);
      const current = [{ ...historyA[3], content: "別作品の返答" }];
      await loadWhileDeleting(historyA, async () => {
        await finish();
        useProjectStore.setState({ currentProjectId: "proj-2" });
        useChatStore.setState({ messages: current });
      });
      expect(chat().messages).toBe(current);
      expect(chat().isLoadingMessages).toBe(false);
    });

    it("Aの編集の削除を待たずにBの履歴だけで送信できる", async () => {
      const finish = startDeletion(true);
      await chat().selectSession(session2.id);
      try {
        await chat().sendMessage("Bの追加");
        expect(sentContents()).toEqual(["Bの依頼", "Bの返答", "Bの追加"]);
        expect(mockAddMessage.mock.calls.at(-1)?.[0]).toBe(session2.id);
      } finally {
        await finish();
      }
      expect(chat().messages.slice(0, 2)).toEqual(historyB);
    });

    it("編集して送るときは再選択後も削除を待ち、元の依頼と返答を送らない", async () => {
      const gate = deferred<void>();
      vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
      expect(chat().editUserMessage("A2").content).toBe("Aの別の依頼");
      expect(chatApi.deleteMessages).toHaveBeenCalledWith(["A2", "A3"]);
      await chat().selectSession(session2.id);
      await chat().selectSession(session1.id);
      expect(chat().messages).toEqual(historyA);
      const sending = chat().sendMessage("編集後の依頼");
      expect(chat().isStreaming).toBe(false);
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      gate.resolve();
      await sending;
      expect(sentContents()).toEqual(["Aの依頼", "Aの返答", "編集後の依頼"]);
    });

    it.each([
      ["A3", ["Aの依頼", "Aの返答", "Aの別の依頼", "Aの追加"]],
      ["A2", ["Aの依頼", "Aの返答", "Aの追加"]],
    ] as const)(
      "%s からの削除が終わる前に送っても、削除を待って、消した行を送らない",
      async (id, sent) => {
        const gate = deferred<void>();
        vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
        const deletion = chat().deleteMessage(id);
        const sending = chat().sendMessage("Aの追加");
        await Promise.resolve();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        gate.resolve();
        await Promise.all([deletion, sending]);
        expect(sentContents()).toEqual(sent);
      },
    );

    it("待つ間に始めた削除も待って、どちらの行も送らない", async () => {
      const gates = [deferred<void>(), deferred<void>()];
      for (const gate of gates)
        vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
      const first = chat().deleteMessage("A3");
      const sending = chat().sendMessage("Aの追加");
      const second = chat().deleteMessage("A1");
      gates[0].resolve();
      await first;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      gates[1].resolve();
      await Promise.all([second, sending]);
      expect(sentContents()).toEqual(["Aの依頼", "Aの別の依頼", "Aの追加"]);
    });

    describe("送信の準備を待つ間に始めた削除", () => {
      /** 準備を待たせたまま送り、`start` で削除を始めてから、準備を進める。 */
      async function sendAround<T>(
        start: () => T,
        send = () => chat().sendMessage("Aの追加"),
      ) {
        const preparing = deferred<void>();
        const gate = deferred<void>();
        onTestFinished(() => {
          preparing.resolve();
          gate.resolve();
        });
        vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
        void enqueueSessionMutation(() => preparing.promise);
        const sending = send();
        const deletion = start();
        expect(chatApi.deleteMessages).toHaveBeenCalledOnce();
        return { preparing, gate, sending, deletion };
      }

      it.each([
        ["A3", "準備", ["Aの依頼", "Aの返答", "Aの別の依頼", "Aの追加"]],
        ["A3", "削除", ["Aの依頼", "Aの返答", "Aの別の依頼", "Aの追加"]],
        ["A2", "準備", ["Aの依頼", "Aの返答", "Aの追加"]],
        ["A2", "削除", ["Aの依頼", "Aの返答", "Aの追加"]],
      ] as const)(
        "%s からの削除：%sが先に終わっても、残した行だけを送る",
        async (id, first, sent) => {
          const { preparing, gate, sending, deletion } = await sendAround(() =>
            chat().deleteMessage(id),
          );
          for (const one of first === "準備"
            ? [preparing, gate]
            : [gate, preparing]) {
            expect(mockSendChatMessageStream).not.toHaveBeenCalled();
            one.resolve();
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          await Promise.all([deletion, sending]);
          expect(sentContents()).toEqual(sent);
          expect(chat().messages.map(({ content }) => content)).toEqual([
            ...sent,
            "新回答",
          ]);
        },
      );

      it("返答の削除に失敗したら、一覧に見えている行のまま送る", async () => {
        const { preparing, gate, sending, deletion } = await sendAround(() =>
          chat().deleteMessage("A3"),
        );
        preparing.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        gate.reject(new Error("delete failed"));
        await Promise.all([deletion, sending]);
        expect(sentContents()).toEqual([
          ...historyA.map(({ content }) => content),
          "Aの追加",
        ]);
      });

      it("準備し直す間に始めた削除も待って、どちらの行も送らない", async () => {
        const { preparing, gate, sending, deletion } = await sendAround(() =>
          chat().deleteMessage("A3"),
        );
        preparing.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const again = deferred<void>();
        const next = deferred<void>();
        onTestFinished(() => {
          again.resolve();
          next.resolve();
        });
        void enqueueSessionMutation(() => again.promise);
        gate.resolve();
        await deletion;
        vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(next.promise);
        const second = chat().deleteMessage("A1");
        again.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        next.resolve();
        await Promise.all([second, sending]);
        expect(sentContents()).toEqual(["Aの依頼", "Aの別の依頼", "Aの追加"]);
      });

      it("準備し直しても、モデルを変えた知らせを残す", async () => {
        useAiSettingsStore.setState({ chatModelOverride: "another-model" });
        onTestFinished(() =>
          useAiSettingsStore.setState({ chatModelOverride: null }),
        );
        useChatStore.setState({
          _lastCachedModel: "previous-model",
          cacheInvalidatedReason: null,
        });
        const { preparing, gate, sending, deletion } = await sendAround(() =>
          chat().deleteMessage("A3"),
        );
        preparing.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        gate.resolve();
        await Promise.all([deletion, sending]);
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        expect(chat().cacheInvalidatedReason).toBe("model");
        expect(chat()._lastCachedModel).toBe("another-model");
      });

      it("削除を待つ間に停止したら、送信も行の追加もしない", async () => {
        const { preparing, gate, sending, deletion } = await sendAround(() =>
          chat().deleteMessage("A3"),
        );
        preparing.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        chat().stopGeneration();
        gate.resolve();
        await Promise.all([deletion, sending]);
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(chat().messages).toEqual(historyA.slice(0, 3));
      });

      it.each([
        "会話",
        "場面の選択",
        "Agent",
        "資料の検索",
        "モデル",
        "作業場の開き直し",
        "伏線の焦点",
      ])(
        "削除を待つ間に%sが変わったら、送信も行の追加もしない",
        async (change) => {
          if (change === "伏線の焦点") {
            useChatStore.setState({
              threadFocusOverride: { threadId: "thread", title: "伏線" },
            });
            onTestFinished(() =>
              useChatStore.setState({ threadFocusOverride: null }),
            );
          }
          const { preparing, gate, sending, deletion } = await sendAround(() =>
            chat().deleteMessage("A3"),
          );
          preparing.resolve();
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (change === "会話") await chat().selectSession(session2.id);
          else if (change === "場面の選択")
            useChatStore.setState({ activeSceneId: "scene-2" });
          else if (change === "Agent")
            useChatStore.setState({ agentMode: !chat().agentMode });
          else if (change === "資料の検索")
            useChatStore.setState({ ragEnabled: !chat().ragEnabled });
          else if (change === "伏線の焦点")
            useChatStore.setState({ threadFocusOverride: null });
          else if (change === "作業場の開き直し")
            setCurrentImeWorkspaceIdentity({
              path: "/workspace/chat-store-test",
              openRevision: 2,
            });
          else
            useAiSettingsStore.setState({ chatModelOverride: "another-model" });
          gate.resolve();
          await Promise.all([deletion, sending]);
          expect(mockSendChatMessageStream).not.toHaveBeenCalled();
          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          expect(mockAddMessage).not.toHaveBeenCalled();
          expect(chat().isStreaming).toBe(false);
          // 前の作業場で始めた削除は、開き直した後の一覧を変えない。
          expect(chat().messages).toEqual(
            change === "会話"
              ? historyB
              : change === "作業場の開き直し"
                ? historyA
                : historyA.slice(0, 3),
          );
        },
      );

      it("作り直す返答が消えたら、送信も行の追加もしない", async () => {
        const { preparing, gate, sending, deletion } = await sendAround(
          () => chat().deleteMessage("A3"),
          () =>
            chat().sendMessage("Aの別の依頼", undefined, {
              _replaceAssistantMessageId: "A3",
              _sourceUserMessage: historyA[2],
            }),
        );
        preparing.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        gate.resolve();
        await Promise.all([deletion, sending]);
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(chat().messages).toEqual(historyA.slice(0, 3));
      });

      it("編集の削除に失敗したら、送信も行の追加もしない", async () => {
        const { preparing, gate, sending } = await sendAround(() =>
          chat().editUserMessage("A2"),
        );
        preparing.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        gate.reject(new Error("delete failed"));
        await sending;
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(chat().messages).toEqual(historyA);
        expect(chat().isStreaming).toBe(false);
      });
    });

    it("削除に失敗した時は知らせて、一覧に見えている行のまま送る", async () => {
      const gate = deferred<void>();
      vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
      const deletion = chat().deleteMessage("A3");
      const sending = chat().sendMessage("Aの追加");
      gate.reject(new Error("delete failed"));
      await Promise.all([deletion, sending]);
      expect(toast.error).toHaveBeenCalled();
      expect(chat().messages.slice(0, 4)).toEqual(historyA);
      expect(sentContents()).toEqual([
        "Aの依頼",
        "Aの返答",
        "Aの別の依頼",
        "削除対象",
        "Aの追加",
      ]);
    });

    it("依頼の削除が終わる前に返答を作り直しても、消した依頼を送らず、行も作らない", async () => {
      const gate = deferred<void>();
      vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
      const deletion = chat().deleteMessage("A2");
      const regeneration = chat().regenerate("A3");
      // 待たない作りなら、この間に送信が始まる。
      await new Promise((resolve) => setTimeout(resolve, 50));
      gate.resolve();
      await Promise.all([deletion, regeneration]);
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(chat().messages).toEqual(historyA.slice(0, 2));
    });

    it("会話の読込み中に作り直しの置き換えが終わったら、元の返答を一覧に並べない", async () => {
      const started = deferred<StreamCallbacks>();
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          started.resolve(callbacks);
          return () => {};
        },
      );
      const regeneration = chat().regenerate("A3");
      const stream = await started.promise;
      await loadWhileDeleting(historyA, async () => {
        stream.onTextDelta("新回答");
        stream.onDone({ stopReason: "end_turn" });
        await regeneration;
        expect(chatApi.deleteMessage).toHaveBeenCalledWith("A3");
      });
      expect(chat().messages.map(({ content }) => content)).toEqual([
        "Aの依頼",
        "Aの返答",
        "Aの別の依頼",
        "新回答",
      ]);
    });

    it("作り直しの置き換えの間に設定を替えても、消えた元の返答を一覧に残さない", async () => {
      const { settings } = useAiSettingsStore.getState();
      onTestFinished(() => useAiSettingsStore.setState({ settings }));
      const gate = deferred<void>();
      const deleting = deferred<void>();
      vi.mocked(chatApi.deleteMessage).mockImplementationOnce(() => {
        deleting.resolve();
        return gate.promise;
      });
      mockStreamResponse("新回答");
      const regeneration = chat().regenerate("A3");
      await deleting.promise;
      useAiSettingsStore.setState({
        settings: { ...DEFAULT_AI_SETTINGS, model: "other/model" },
      });
      gate.resolve();
      await regeneration;
      expect(chat().messages.map(({ content }) => content)).toEqual([
        "Aの依頼",
        "Aの返答",
        "Aの別の依頼",
        "新回答",
      ]);
    });

    it.each([false, true])(
      "編集の削除に失敗したら送信せず、元の一覧にだけ行を戻す（再選択=%s）",
      async (reselect) => {
        const gate = deferred<void>();
        vi.mocked(chatApi.deleteMessages).mockReturnValueOnce(gate.promise);
        chat().editUserMessage("A2");
        const reloaded = historyA.slice(0, 2);
        if (reselect) {
          mockListMessages.mockResolvedValueOnce(reloaded);
          await chat().selectSession(session1.id);
        }
        const sending = chat().sendMessage("編集後の依頼");
        gate.reject(new Error("delete failed"));
        await sending;
        expect(chat().messages).toEqual(reselect ? reloaded : historyA);
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      "送信の準備中に別会話の行が入っても送らない（Agent=%s）",
      async (agentMode) => {
        useChatStore.setState({ agentMode });
        vi.mocked(chatApi.listSummaries).mockImplementationOnce(async () => {
          useChatStore.setState({
            messages: [...chat().messages, historyB[0]],
          });
          return [];
        });
        const accepted = vi.fn();
        await chat().sendMessage("Aの追加", undefined, {
          _onAccepted: accepted,
        });
        expect(accepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(mockListMessages).toHaveBeenCalledExactlyOnceWith(session1.id);
        expect(chat().isStreaming).toBe(false);
        expect(chat().messages).toEqual(historyA);
      },
    );

    it.each([false, true])(
      "別会話の行があれば受理せず選択先を読み直す（Agent=%s）",
      async (agentMode) => {
        useChatStore.setState({
          activeSessionId: session2.id,
          messages: [...historyB, historyA[0]],
          agentMode,
        });
        const accepted = vi.fn();
        await chat().sendMessage("Bの追加", undefined, {
          _onAccepted: accepted,
        });
        expect(accepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(mockListMessages).toHaveBeenCalledExactlyOnceWith(session2.id);
        expect(chat().messages).toEqual(historyB);
      },
    );
  });

  describe("selectSession", () => {
    it("does not stop or switch an active stream", async () => {
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
      });

      await useChatStore.getState().selectSession(session2.id);

      expect(mockGetSessionForProject).not.toHaveBeenCalled();
      expect(useChatStore.getState()).toMatchObject({
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
      });
    });

    it("does not stop a stream that starts while selection is queued", async () => {
      const createGate = deferred<ChatSession>();
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        messages: [msg1],
      });
      mockCreateSession.mockReturnValueOnce(createGate.promise);

      const create = useChatStore
        .getState()
        .createNewSession("proj-1", "queued", "scene-1");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());
      const selection = useChatStore.getState().selectSession(session2.id);
      useChatStore.setState({ isStreaming: true });

      createGate.resolve(session2);
      await Promise.all([create, selection]);

      expect(mockGetSessionForProject).not.toHaveBeenCalled();
      expect(useChatStore.getState()).toMatchObject({
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
      });
    });

    it("sets active session and loads its messages", async () => {
      useChatStore.setState({ sessions: [session1, session2] });
      mockListMessages.mockResolvedValueOnce([msg1, msg2]);

      await useChatStore.getState().selectSession("session-1");

      const state = useChatStore.getState();
      expect(state.activeSessionId).toBe("session-1");
      expect(state.messages).toHaveLength(2);
      expect(mockListMessages).toHaveBeenCalledWith("session-1");
    });

    it("treats lifecycle read cancellation as silent scope teardown", async () => {
      useChatStore.setState({ sessions: [session1, session2] });
      mockGetSessionForProject.mockRejectedValueOnce(
        new IpcInvokeError("db_execute", {
          code: "IPC_READ_CANCELLED",
          message:
            "IPC_READ_CANCELLED: read cancelled before lifecycle transition completed: db_execute",
          retryable: true,
          outcome: "failed",
        }),
      );
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      try {
        await useChatStore.getState().selectSession("session-1");

        expect(toast.error).not.toHaveBeenCalled();
        expect(consoleError).not.toHaveBeenCalled();
        expect(useChatStore.getState()).toMatchObject({
          activeSessionId: null,
          isLoadingMessages: false,
        });
      } finally {
        consoleError.mockRestore();
      }
    });

    it("clears messages when selecting null", async () => {
      useChatStore.setState({
        activeSessionId: "session-1",
        messages: [msg1],
      });

      await useChatStore.getState().selectSession(null);

      const state = useChatStore.getState();
      expect(state.activeSessionId).toBeNull();
      expect(state.messages).toEqual([]);
    });

    it("does not run a queued selection after the scope changes", async () => {
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
      });
      let resolveCreate!: (session: ChatSession) => void;
      mockCreateSession.mockReturnValueOnce(
        new Promise<ChatSession>((resolve) => {
          resolveCreate = resolve;
        }),
      );

      const create = useChatStore
        .getState()
        .createNewSession("proj-1", "first", "scene-1");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());
      const selection = useChatStore.getState().selectSession(session2.id);

      useChatStore.setState({ activeSceneId: "scene-2" });
      resolveCreate(session2);
      await Promise.all([create, selection]);

      expect(mockGetSessionForProject).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBe(session1.id);
    });

    it("does not publish a deferred scope A selection after moving to scope B", async () => {
      const scopeA = {
        ...session1,
        id: "session-scope-a",
        nodeId: null,
        snippetAnchorId: "snip-a",
      };
      const scopeB = {
        ...session2,
        id: "session-scope-b",
        nodeId: null,
        snippetAnchorId: "snip-b",
      };
      const pending = deferred<ChatSession | null>();
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-a",
        sessions: [scopeA],
        activeSessionId: null,
      });
      mockGetSessionForProject.mockReturnValueOnce(pending.promise);

      const selection = useChatStore.getState().selectSession(scopeA.id);
      await vi.waitFor(() =>
        expect(mockGetSessionForProject).toHaveBeenCalledOnce(),
      );

      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-b",
        sessions: [scopeB],
        activeSessionId: null,
        messages: [msg2],
        isLoadingMessages: false,
      });
      pending.resolve(scopeA);
      await selection;

      expect(mockListMessages).not.toHaveBeenCalled();
      expect(useChatStore.getState()).toMatchObject({
        sessions: [scopeB],
        activeSessionId: null,
        messages: [msg2],
        isLoadingMessages: false,
      });
    });

    it("synchronously clears scope A session state when a deferred selection crosses into scope B", async () => {
      const scopeA = {
        ...session1,
        id: "same-session-id",
        nodeId: null,
        snippetAnchorId: "snip-a",
      };
      const pending = deferred<ChatSession | null>();
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-a",
        sessions: [scopeA],
        activeSessionId: null,
        messages: [msg2],
        summaryCount: 3,
        maxSummaryGeneration: 2,
        sessionStableCodexIds: ["codex-a"],
        sessionStableContextInitialized: true,
        sessionAgentToolsSnapshot: [],
        excludedAutoEntryIds: ["codex-excluded"],
        isLoadingSessions: true,
      });
      mockGetSessionForProject.mockReturnValueOnce(pending.promise);

      const selection = useChatStore.getState().selectSession(scopeA.id);
      await vi.waitFor(() =>
        expect(mockGetSessionForProject).toHaveBeenCalledOnce(),
      );
      expect(useChatStore.getState()).toMatchObject({
        activeSessionId: scopeA.id,
        isLoadingMessages: true,
      });

      useChatStore.getState().setChatScope("snippet", "snip-b");

      expect(useChatStore.getState()).toMatchObject({
        chatScope: "snippet",
        scopeAnchorId: "snip-b",
        sessions: [],
        activeSessionId: null,
        messages: [],
        isLoadingSessions: false,
        isLoadingMessages: false,
        summaryCount: 0,
        maxSummaryGeneration: 0,
        sessionStableCodexIds: [],
        sessionStableContextInitialized: false,
        sessionAgentToolsSnapshot: null,
        excludedAutoEntryIds: [],
      });

      pending.resolve(scopeA);
      await selection;

      expect(mockListMessages).not.toHaveBeenCalled();
      expect(useChatStore.getState()).toMatchObject({
        chatScope: "snippet",
        scopeAnchorId: "snip-b",
        sessions: [],
        activeSessionId: null,
        messages: [],
        isLoadingSessions: false,
        isLoadingMessages: false,
      });
    });

    it("does not select a listed session outside the current scope key", async () => {
      const scopeA = {
        ...session1,
        id: "session-scope-a",
        nodeId: null,
        snippetAnchorId: "snip-a",
      };
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-b",
        sessions: [scopeA],
        activeSessionId: null,
      });

      await useChatStore.getState().selectSession(scopeA.id);

      expect(mockGetSessionForProject).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBeNull();
    });

    it("rejects a fetched same-project session outside the current scope key", async () => {
      const scopeA = {
        ...session1,
        id: "unlisted-scope-a",
        nodeId: null,
        snippetAnchorId: "snip-a",
      };
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-b",
        sessions: [],
        activeSessionId: null,
      });
      mockGetSessionForProject.mockResolvedValueOnce(scopeA);

      await useChatStore.getState().selectSession(scopeA.id);

      expect(mockListMessages).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBeNull();
      expect(useChatStore.getState().messages).toEqual([]);
    });
  });

  describe("ask_user cancellation wiring", () => {
    const makePending = (sessionId: string | null) => ({
      projectId: "proj-1",
      sceneId: "scene-1",
      sessionId,
      toolCallId: "tc-1",
      spec: {
        questions: [
          {
            question: "Q",
            kind: "text" as const,
            options: [],
            allowFreeText: false,
          },
        ],
      },
      dismissNote: "DISMISS",
    });

    function waitForQuestion() {
      const pending = makePending(session1.id);
      const runtime = createChatUserQuestionRuntime();
      const resolve = vi.fn();
      const turn = { aborted: false };
      const abortTurn = vi.fn(() => {
        turn.aborted = true;
      });
      const previous = useChatStore.getState();
      onTestFinished(() => useChatStore.setState(previous));
      const stop = vi.fn(previous.stopGeneration);
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        isStreaming: true,
        agentMode: true,
        stopGeneration: stop,
        streamingSessionIds: new Set([session1.id]),
        ...createChatUserQuestionStoreActions({
          get: useChatStore.getState,
          runtime,
          abortTurn,
        }),
      });
      runtime.register(pending, resolve, useChatStore.setState);
      return { pending, resolve, abortTurn, stop, turn, runtime };
    }

    it.each([session2.id, null])(
      "keeps the original question and turn when selecting %s",
      async (sessionId) => {
        const { pending, resolve, turn, stop, runtime } = waitForQuestion();
        if (sessionId) mockGetSessionForProject.mockResolvedValueOnce(session2);
        await useChatStore.getState().selectSession(sessionId);

        expect(useChatStore.getState().activeSessionId).toBe(sessionId);
        useChatStore.getState().dismissUserQuestion();
        expect(
          useChatStore.getState().pendingUserQuestionBySession.get(session1.id),
        ).toBe(pending);
        expect(resolve).not.toHaveBeenCalled();
        expect(turn.aborted).toBe(false);
        expect(stop).not.toHaveBeenCalled();

        const other = vi.fn();
        runtime.register(
          makePending(session2.id),
          other,
          useChatStore.setState,
        );
        await useChatStore.getState().selectSession(session1.id);
        const answer = {
          answers: [{ questionIndex: 0, question: "Q", text: "A" }],
        };
        useChatStore.getState().resolveUserQuestion(answer);
        expect(resolve).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ content: answer }),
        );
        expect(other).not.toHaveBeenCalled();
        expect(
          useChatStore.getState().pendingUserQuestionBySession.has(session2.id),
        ).toBe(true);
        expect(turn.aborted).toBe(false);
      },
    );

    it.each(["scene", "scope", "project", "resetForProject"])(
      "keeps the original question and turn when changing %s",
      (change) => {
        const { pending, resolve, turn, stop } = waitForQuestion();
        const chat = useChatStore.getState();
        if (change === "scene") {
          expect(isChatSceneTransitionBlocked()).toBe(false);
          chat.setActiveSceneId("scene-2");
        } else if (change === "scope") chat.setChatScope("project");
        else if (change === "project") chat.setActiveProjectId("proj-2");
        else chat.resetForProject("proj-2");

        const changingProject =
          change === "project" || change === "resetForProject";
        expect(useChatStore.getState().isStreaming).toBe(changingProject);
        expect(useChatStore.getState().activeSessionId).toBe(
          changingProject ? session1.id : null,
        );
        expect(
          useChatStore.getState().streamingSessionIds.has(session1.id),
        ).toBe(true);
        expect(
          useChatStore.getState().pendingUserQuestionBySession.get(session1.id),
        ).toBe(pending);
        expect(resolve).not.toHaveBeenCalled();
        expect(turn.aborted).toBe(false);
        expect(stop).not.toHaveBeenCalled();
      },
    );

    it("同じ toolCallId でも別会話の質問への回答や古い回答を受け取らない", () => {
      const { pending, resolve, runtime } = waitForQuestion();
      const other = vi.fn();
      const second = { ...pending, sessionId: session2.id };
      runtime.register(second, other, useChatStore.setState);
      const answer = {
        answers: [{ questionIndex: 0, question: "Q", text: "B" }],
      };
      useChatStore.setState({ activeSessionId: session2.id });
      const chat = useChatStore.getState();
      chat.resolveUserQuestion(answer, pending);
      expect(other).not.toHaveBeenCalled();
      chat.resolveUserQuestion(answer, second);
      expect(other).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: answer }),
      );
      useChatStore.setState({ activeSessionId: session1.id });
      chat.resolveUserQuestion(answer, second);
      expect(resolve).not.toHaveBeenCalled();
      chat.dismissUserQuestion(pending);
      expect(resolve).toHaveBeenCalledOnce();
    });

    it("can dismiss a pending question without aborting the turn", () => {
      const { resolve, abortTurn } = waitForQuestion();
      useChatStore
        .getState()
        ._cancelPendingUserQuestion(session1.id, { stopTurn: false });
      expect(useChatStore.getState().pendingUserQuestionBySession.size).toBe(0);
      expect(resolve).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          toolCallId: "tc-1",
          content: { dismissed: true, answers: [], note: "DISMISS" },
        }),
      );
      expect(abortTurn).not.toHaveBeenCalled();
    });

    it("clears a pending question and stops streaming on stopGeneration", () => {
      const { resolve, abortTurn } = waitForQuestion();
      useChatStore.getState().stopGeneration();

      const state = useChatStore.getState();
      expect(state.pendingUserQuestionBySession.size).toBe(0);
      expect(state.isStreaming).toBe(false);
      expect(abortTurn).toHaveBeenCalledBefore(resolve);
      expect(resolve).toHaveBeenCalledOnce();
    });

    it("別の会話も回答待ちなら履歴消去を拒み、どちらの質問も閉じない", async () => {
      const { runtime, resolve, turn } = waitForQuestion();
      const second = vi.fn();
      runtime.register(makePending(session2.id), second, useChatStore.setState);
      await expect(
        useChatStore.getState().clearProjectChatHistory("proj-1"),
      ).rejects.toThrow();
      expect(turn.aborted).toBe(false);
      expect(resolve).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();
      expect(useChatStore.getState().pendingUserQuestionBySession.size).toBe(2);
      expect(mockClearProjectChatHistory).not.toHaveBeenCalled();
    });

    it("履歴消去は回の終了を待つ前に、要求元の会話の質問を閉じる", async () => {
      const { runtime, resolve, turn } = waitForQuestion();
      const other = vi.fn();
      runtime.register(
        { ...makePending("other"), projectId: "proj-2" },
        other,
        useChatStore.setState,
      );
      const drained = vi.fn();
      const unregister = registerQuiescenceProvider({
        id: createQuiescenceProviderId("chat-question-clear-test"),
        stage: "scoped-mutations",
        flush: async () => {
          drained(turn.aborted, resolve.mock.calls.length);
        },
      });
      try {
        await useChatStore.getState().clearProjectChatHistory("proj-1");
        expect(drained).toHaveBeenCalledWith(true, 1);
        expect(other).not.toHaveBeenCalled();
        expect(
          useChatStore.getState().pendingUserQuestionBySession.has("other"),
        ).toBe(true);
      } finally {
        unregister();
      }
    });

    it("同じ会話の次の質問は回答まで待ち、先頭を上書きしない", () => {
      const { runtime, pending, resolve } = waitForQuestion();
      const second = vi.fn();
      const next = { ...pending, toolCallId: "tc-2" };
      runtime.register(next, second, useChatStore.setState);
      const current = () =>
        useChatStore.getState().pendingUserQuestionBySession.get(session1.id);
      expect(current()).toBe(pending);
      useChatStore.getState().dismissUserQuestion();
      expect(resolve).toHaveBeenCalledOnce();
      expect(second).not.toHaveBeenCalled();
      expect(current()).toBe(next);
      useChatStore.getState().dismissUserQuestion();
      expect(second).toHaveBeenCalledOnce();
      expect(current()).toBeUndefined();
    });
  });

  describe("createNewSession", () => {
    it("creates a session and selects it", async () => {
      mockCreateSession.mockResolvedValueOnce(session1);

      await useChatStore
        .getState()
        .createNewSession("proj-1", "会話1", "scene-1");

      const state = useChatStore.getState();
      expect(mockCreateSession).toHaveBeenCalledWith(
        "proj-1",
        "会話1",
        "scene-1",
        undefined,
        undefined,
      );
      expect(state.sessions).toContainEqual(session1);
      expect(state.activeSessionId).toBe("session-1");
    });

    it("does not inherit the desktop OpenRouter model for a fresh Web session", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      vi.stubGlobal("document", {
        documentElement: { dataset: { runtimeTarget: "web" } },
      });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "ollama",
          model: "",
        },
      });
      mockCreateSession.mockResolvedValueOnce({ ...session1, model: "" });

      try {
        await useChatStore
          .getState()
          .createNewSession("proj-1", "Web conversation", "scene-1");

        expect(mockCreateSession).toHaveBeenCalledWith(
          "proj-1",
          "Web conversation",
          "scene-1",
          undefined,
          undefined,
          "",
        );
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not replace the active session while a turn is streaming", async () => {
      useChatStore.setState({ isStreaming: true });

      await useChatStore
        .getState()
        .createNewSession("proj-1", "blocked", "scene-1");

      expect(mockCreateSession).not.toHaveBeenCalled();
    });

    it("finishes a previously requested session creation before Send captures authority", async () => {
      let resolveCreate!: (session: ChatSession) => void;
      mockCreateSession.mockReturnValueOnce(
        new Promise<ChatSession>((resolve) => {
          resolveCreate = resolve;
        }),
      );
      mockStreamResponse("new-session answer");

      const create = useChatStore
        .getState()
        .createNewSession("proj-1", "new", "scene-1");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());
      const send = useChatStore.getState().sendMessage("new-session question");
      await Promise.resolve();

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      resolveCreate(session2);
      await create;
      await send;

      expect(mockCreateSession).toHaveBeenCalledOnce();
      expect(useChatStore.getState().activeSessionId).toBe(session2.id);
      expect(
        useChatStore.getState().messages.map((message) => message.sessionId),
      ).toEqual([session2.id, session2.id]);
    });

    it("送信開始後に会話を作成しても、返答は送信元だけに保存する", async () => {
      mockCreateSession.mockResolvedValueOnce(session2);
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      let streamCallbacks: StreamCallbacks | undefined;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          streamCallbacks = callbacks;
          return () => {};
        },
      );

      const send = useChatStore
        .getState()
        .sendMessage("existing-session question");
      const create = useChatStore
        .getState()
        .createNewSession("proj-1", "too late", "scene-1");
      try {
        await vi.waitFor(() => expect(streamCallbacks).toBeDefined());
        await create;
        expect(mockCreateSession).toHaveBeenCalledOnce();
        expect(useChatStore.getState().activeSessionId).toBe(session2.id);
        expect(useChatStore.getState().isStreaming).toBe(false);
        streamCallbacks?.onTextDelta("existing-session answer");
      } finally {
        streamCallbacks?.onDone({ stopReason: "completed" });
        await send;
      }
      expect(useChatStore.getState().messages).toEqual([]);
      expect(mockAddMessage.mock.calls.map((args) => args.slice(0, 3))).toEqual(
        [
          [session1.id, "user", "existing-session question"],
          [session1.id, "assistant", "existing-session answer"],
        ],
      );
    });

    it("does not publish a created session after the workspace identity changes", async () => {
      let resolveCreate!: (session: ChatSession) => void;
      mockCreateSession.mockReturnValueOnce(
        new Promise<ChatSession>((resolve) => {
          resolveCreate = resolve;
        }),
      );

      const create = useChatStore
        .getState()
        .createNewSession("proj-1", "stale", "scene-1");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());

      setCurrentImeWorkspaceIdentity({
        path: "/workspace/chat-store-test",
        openRevision: 2,
      });
      resolveCreate(session1);
      await create;

      expect(useChatStore.getState().activeSessionId).toBeNull();
      expect(useChatStore.getState().sessions).toEqual([]);
    });

    it("does not publish a stale create error after a same-path workspace reopen", async () => {
      const pending = deferred<ChatSession>();
      mockCreateSession.mockReturnValueOnce(pending.promise);

      const creation = useChatStore
        .getState()
        .createNewSession("proj-1", "stale", "scene-1");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());

      setCurrentImeWorkspaceIdentity({
        path: "/workspace/chat-store-test",
        openRevision: 2,
      });
      pending.reject(new Error("workspace A create failed"));
      await creation;

      expect(toast.error).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBeNull();
      expect(useChatStore.getState().sessions).toEqual([]);
    });
  });

  describe("createLinkedSession", () => {
    it("creates a linked session, selects it, and publishes the reference message", async () => {
      const linkedSession = {
        ...session2,
        title: `Linked: ${session1.title}`,
      };
      const linkMessage: ChatMessage = {
        id: "linked-reference",
        sessionId: linkedSession.id,
        role: "system",
        content: "linked reference",
        createdAt: "2025-01-01T00:02:00Z",
      };
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
      });
      mockCreateSession.mockResolvedValueOnce(linkedSession);
      mockAddMessage.mockResolvedValueOnce(linkMessage);

      await useChatStore.getState().createLinkedSession();

      expect(mockCreateSession).toHaveBeenCalledWith(
        "proj-1",
        `Linked: ${session1.title}`,
        "scene-1",
        undefined,
        undefined,
      );
      expect(mockAddMessage).toHaveBeenCalledWith(
        linkedSession.id,
        "system",
        // AI にも送る行なので、題名と番号のほかは入れない。
        `前セッション「${session1.title}」(ID: ${session1.id}) を参照して新しいセッションを開始しました。`,
      );
      expect(useChatStore.getState()).toMatchObject({
        sessions: [linkedSession, session1],
        activeSessionId: linkedSession.id,
        messages: [linkMessage],
        summaryCount: 0,
        maxSummaryGeneration: 0,
        sessionStableCodexIds: [],
        sessionStableContextInitialized: false,
      });
    });

    it("does not replace the active session while a turn is streaming", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        isStreaming: true,
      });

      await useChatStore.getState().createLinkedSession();

      expect(mockCreateSession).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBe(session1.id);
    });

    it("does not retarget a queued link operation after the scope changes", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      let resolveFirstCreate!: (session: ChatSession) => void;
      mockCreateSession.mockReturnValueOnce(
        new Promise<ChatSession>((resolve) => {
          resolveFirstCreate = resolve;
        }),
      );

      const firstCreate = useChatStore
        .getState()
        .createNewSession("proj-1", "first", "scene-1");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());
      const linkedCreate = useChatStore.getState().createLinkedSession();

      useChatStore.setState({ activeSceneId: "scene-2" });
      resolveFirstCreate(session2);
      await Promise.all([firstCreate, linkedCreate]);

      expect(mockCreateSession).toHaveBeenCalledOnce();
      expect(useChatStore.getState().activeSessionId).toBe(session1.id);
    });
  });

  describe("ensureSession authority", () => {
    it("does not reuse a session from a different resolved scope", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-2",
      });

      expect(await useChatStore.getState().ensureSession()).toBeNull();
      expect(mockCreateSession).not.toHaveBeenCalled();
    });

    it("does not retarget a queued ensure after a workspace reopen", async () => {
      let resolveCreate!: (session: ChatSession) => void;
      mockCreateSession.mockReturnValueOnce(
        new Promise<ChatSession>((resolve) => {
          resolveCreate = resolve;
        }),
      );

      const create = useChatStore
        .getState()
        .createNewSession("proj-1", "first", "scene-1");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());
      const ensured = useChatStore.getState().ensureSession();

      setCurrentImeWorkspaceIdentity({
        path: "/workspace/chat-store-test",
        openRevision: 2,
      });
      resolveCreate(session1);
      await create;

      expect(await ensured).toBeNull();
      expect(mockCreateSession).toHaveBeenCalledOnce();
      expect(useChatStore.getState().activeSessionId).toBeNull();
    });
  });

  describe("deleteSession", () => {
    it("deletes one session and its input draft when recording is degraded", async () => {
      useProjectStore.setState({ currentProjectId: "proj-1" });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
      });
      beginTimelapseGenesisBarrier("proj-1").fail(new Error("first failure"));
      const unregister = registerTimelapseGenesisRetry(
        async (projectId) => {
          const error = new Error("second failure");
          beginTimelapseGenesisBarrier(projectId).fail(error);
          throw error;
        },
        () => import("@/features/timelapse/recorder"),
      );
      try {
        await settleCurrentTimelapseGenesisBeforeQuiescence({
          allowDegraded: true,
        });
        await useChatStore.getState().deleteSession(session1.id);
        expect(mockDeleteSession).toHaveBeenCalledWith(session1.id);
        expect(codexAppApi.archiveCodexSessionThread).toHaveBeenCalledOnce();
        expect(getChatInputDraftPurges()).toContainEqual([
          hashChatInputDraftWorkspace("/workspace/chat-store-test"),
          "proj-1",
          session1.id,
          true,
        ]);
        expect(useChatStore.getState().sessions).toEqual([]);
      } finally {
        unregister();
        _resetTimelapseGenesisBarriersForTests();
        useProjectStore.setState({ currentProjectId: null });
      }
    });
    it("deletes a session and clears selection if active", async () => {
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: "session-1",
        messages: [msg1],
      });
      mockDeleteSession.mockResolvedValueOnce(undefined);

      await useChatStore.getState().deleteSession("session-1");

      const state = useChatStore.getState();
      expect(state.sessions).toHaveLength(1);
      expect(state.sessions[0].id).toBe("session-2");
      expect(state.activeSessionId).toBeNull();
      expect(state.messages).toEqual([]);
      expect(codexAppApi.archiveCodexSessionThread).toHaveBeenCalledWith({
        projectId: "proj-1",
        sessionId: "session-1",
        expectedWorkspacePath: "/workspace/chat-store-test",
      });
      // 削除した session の書きかけ（入力欄の下書き）も消す。
      expect(getChatInputDraftPurges()).toContainEqual([
        hashChatInputDraftWorkspace("/workspace/chat-store-test"),
        "proj-1",
        "session-1",
        true,
      ]);
    });

    it("does not clear selection when deleting non-active session", async () => {
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: "session-1",
        messages: [msg1],
      });
      mockDeleteSession.mockResolvedValueOnce(undefined);

      await useChatStore.getState().deleteSession("session-2");

      const state = useChatStore.getState();
      expect(state.sessions).toHaveLength(1);
      expect(state.activeSessionId).toBe("session-1");
      expect(state.messages).toEqual([msg1]);
    });

    it("does not delete a session while a turn is streaming", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        isStreaming: true,
      });

      await useChatStore.getState().deleteSession(session1.id);

      expect(mockDeleteSession).not.toHaveBeenCalled();
      expect(codexAppApi.archiveCodexSessionThread).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBe(session1.id);
    });

    it("does not delete when the session is not owned by the captured project", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      mockGetSessionForProject.mockResolvedValueOnce(null);

      await useChatStore.getState().deleteSession(session1.id);

      expect(mockDeleteSession).not.toHaveBeenCalled();
      expect(codexAppApi.archiveCodexSessionThread).not.toHaveBeenCalled();
    });

    it("does not continue deletion after a same-path workspace reopen", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      let resolveOwnership!: (session: ChatSession | null) => void;
      mockGetSessionForProject.mockReturnValueOnce(
        new Promise<ChatSession | null>((resolve) => {
          resolveOwnership = resolve;
        }),
      );

      const deletion = useChatStore.getState().deleteSession(session1.id);
      await vi.waitFor(() =>
        expect(mockGetSessionForProject).toHaveBeenCalledWith(
          session1.id,
          "proj-1",
        ),
      );
      setCurrentImeWorkspaceIdentity({
        path: "/workspace/chat-store-test",
        openRevision: 2,
      });
      resolveOwnership(session1);
      await deletion;

      expect(mockDeleteSession).not.toHaveBeenCalled();
      expect(codexAppApi.archiveCodexSessionThread).not.toHaveBeenCalled();
    });

    it("does not publish a stale delete error after a same-path workspace reopen", async () => {
      const pending = deferred<void>();
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      mockDeleteSession.mockReturnValueOnce(pending.promise);

      const deletion = useChatStore.getState().deleteSession(session1.id);
      await vi.waitFor(() =>
        expect(mockDeleteSession).toHaveBeenCalledWith(session1.id),
      );
      setCurrentImeWorkspaceIdentity({
        path: "/workspace/chat-store-test",
        openRevision: 2,
      });
      pending.reject(new Error("workspace A delete failed"));
      await deletion;

      expect(toast.error).not.toHaveBeenCalled();
      expect(useChatStore.getState().sessions).toEqual([session1]);
      expect(useChatStore.getState().activeSessionId).toBe(session1.id);
    });
  });

  describe("clearProjectChatHistory", () => {
    it.each(["project-load", "workspace-open", "window-close"] as const)(
      "does not reach the repository while %s is active",
      (reason) => {
        const lifecycleLease = acquireQuiescenceLease(reason);

        try {
          expect(() =>
            useChatStore.getState().clearProjectChatHistory("proj-1"),
          ).toThrow(
            "Cannot clear data while another destructive lifecycle is active",
          );
          expect(mockClearProjectChatHistory).not.toHaveBeenCalled();
        } finally {
          lifecycleLease.release();
        }
      },
    );

    it("does not reach the repository after close committed renderer teardown", () => {
      const closeLease = acquireQuiescenceLease("window-close");
      closeLease.release({ disposition: "renderer-teardown" });

      try {
        expect(() =>
          useChatStore.getState().clearProjectChatHistory("proj-1"),
        ).toThrow("Cannot start data-delete after renderer teardown");
        expect(mockClearProjectChatHistory).not.toHaveBeenCalled();
      } finally {
        _resetQuiescenceLeasesForTests();
      }
    });

    it("waits for strict quiescence, blocks later sessions, and clears stale state", async () => {
      const flushGate = deferred<void>();
      const flush = vi.fn(() => flushGate.promise);
      const unregister = registerQuiescenceProvider({
        id: createQuiescenceProviderId("chat-history-clear-test"),
        stage: "scoped-mutations",
        flush,
      });
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
        streamingDraft: {
          messageId: "assistant-draft",
          content: "draft",
        },
        activeSceneId: "scene-1",
        chatScope: "scene",
        error: "stale error",
      });
      mockClearProjectChatHistory.mockResolvedValueOnce(undefined);

      try {
        const clear = useChatStore.getState().clearProjectChatHistory("proj-1");
        await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());

        expect(isQuiescenceLeaseActive()).toBe(true);
        expect(mockClearProjectChatHistory).not.toHaveBeenCalled();

        await useChatStore
          .getState()
          .createNewSession("proj-1", "must not overtake", "scene-1");
        useChatStore.getState().setActiveSceneId("scene-2");
        expect(mockCreateSession).not.toHaveBeenCalled();
        expect(useChatStore.getState().activeSceneId).toBe("scene-1");

        flushGate.resolve();
        await clear;

        expect(mockClearProjectChatHistory).toHaveBeenCalledWith("proj-1");
        expect(getChatInputDraftPurges()).toContainEqual([
          hashChatInputDraftWorkspace("/workspace/chat-store-test"),
          "proj-1",
          null,
          false,
        ]);
        expect(useChatStore.getState()).toMatchObject({
          sessions: [],
          activeSessionId: null,
          messages: [],
          streamingDraft: null,
          error: null,
        });
        expect(isQuiescenceLeaseActive()).toBe(false);

        await expect(useChatStore.getState().ensureSession()).resolves.toBe(
          session1.id,
        );
        expect(mockCreateSession).toHaveBeenCalledOnce();
        expect(useChatStore.getState().activeSessionId).toBe(session1.id);
      } finally {
        unregister();
      }
    });

    it("preserves history and in-memory state when strict quiescence fails", async () => {
      const failure = new Error("completed turn is not durable");
      const unregister = registerQuiescenceProvider({
        id: createQuiescenceProviderId("chat-history-clear-failure-test"),
        stage: "scoped-mutations",
        flush: vi.fn().mockRejectedValue(failure),
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
      });

      try {
        await expect(
          useChatStore.getState().clearProjectChatHistory("proj-1"),
        ).rejects.toThrow("completed turn is not durable");

        expect(mockClearProjectChatHistory).not.toHaveBeenCalled();
        expect(useChatStore.getState()).toMatchObject({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [msg1, msg2],
        });
        expect(isQuiescenceLeaseActive()).toBe(false);
      } finally {
        unregister();
      }
    });

    it("handles an immediate genesis retry rejection until the queued clear observes it", async () => {
      const failure = new Error("timelapse genesis retry failed");
      const unhandledRejections: unknown[] = [];
      const captureUnhandledRejection = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      useProjectStore.setState({ currentProjectId: "proj-1" });
      const genesis = beginTimelapseGenesisBarrier("proj-1");
      genesis.fail(new Error("initial genesis failed"));
      const unregisterRetry = registerTimelapseGenesisRetry(
        async () => {
          throw failure;
        },
        () => import("@/features/timelapse/recorder"),
      );
      process.on("unhandledRejection", captureUnhandledRejection);

      try {
        const clear = useChatStore.getState().clearProjectChatHistory("proj-1");

        await expect(clear).rejects.toBe(failure);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(unhandledRejections).toEqual([]);
        expect(mockClearProjectChatHistory).not.toHaveBeenCalled();
        expect(isQuiescenceLeaseActive()).toBe(false);
      } finally {
        process.off("unhandledRejection", captureUnhandledRejection);
        unregisterRetry();
        _resetTimelapseGenesisBarriersForTests();
        useProjectStore.setState({ currentProjectId: null });
      }
    });
  });

  describe("persistMessage", () => {
    it("adds a message to the current session", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: "session-1",
        messages: [],
      });
      mockAddMessage.mockResolvedValueOnce(msg1);

      await useChatStore.getState().persistMessage("user", "こんにちは");

      const state = useChatStore.getState();
      expect(state.messages).toHaveLength(1);
      expect(state.messages[0].content).toBe("こんにちは");
      expect(mockAddMessage).toHaveBeenCalledWith(
        "session-1",
        "user",
        "こんにちは",
      );
    });

    it("does nothing when no active session", async () => {
      useChatStore.setState({ activeSessionId: null });

      await useChatStore.getState().persistMessage("user", "test");

      expect(mockAddMessage).not.toHaveBeenCalled();
    });
  });

  describe("appendAdoptedAbTurn", () => {
    const mockSaveMessagePrompt = vi.mocked(chatApi.saveMessagePrompt);

    it("ensures a session, appends user + assistant turn, and snapshots the prompt", async () => {
      // activeSessionId が null → ensureSession が createSession を呼ぶ。
      useChatStore.setState({
        sessions: [],
        activeSessionId: null,
        messages: [],
        chatScope: "scene",
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
      });
      const userMsg = makeMessage("user", "下書き");
      const assistantMsg = makeMessage("assistant", "採用応答");
      mockCreateSession.mockResolvedValueOnce(session1);
      mockAddMessage
        .mockResolvedValueOnce(userMsg)
        .mockResolvedValueOnce(assistantMsg);

      const ok = await useChatStore.getState().appendAdoptedAbTurn({
        userDraft: "下書き",
        basePrompt: "FULL PROMPT",
        mentionedSceneIds: ["scene-9"],
        assistantText: "採用応答",
        model: "openai/gpt-4o",
      });

      expect(ok).toBe(true);
      expect(mockCreateSession).toHaveBeenCalledTimes(1);

      // user + assistant の 2 メッセージを順に積む。
      expect(mockAddMessage).toHaveBeenCalledTimes(2);
      const [userCall, assistantCall] = mockAddMessage.mock.calls;
      expect(userCall[0]).toBe("session-1");
      expect(userCall[1]).toBe("user");
      expect(userCall[2]).toBe("下書き");
      expect(userCall[3]?.metadata).toBe(
        JSON.stringify({ mentioned_scene_ids: ["scene-9"] }),
      );
      expect(assistantCall[1]).toBe("assistant");
      expect(assistantCall[2]).toBe("採用応答");
      expect(assistantCall[3]?.model).toBe("openai/gpt-4o");
      expect(assistantCall[3]?.metadata).toBe(
        JSON.stringify({ ab_adopted: true }),
      );

      // 制作過程開示: basePrompt を user メッセージのスナップショットへ。
      expect(mockSaveMessagePrompt).toHaveBeenCalledWith(userMsg.id, {
        systemPrompt: "FULL PROMPT",
        layers: [],
        totalTokens: null,
        model: "openai/gpt-4o",
      });

      // in-memory messages に両方反映。
      const msgs = useChatStore.getState().messages;
      expect(msgs.map((m) => m.id)).toEqual([userMsg.id, assistantMsg.id]);
    });

    it("reuses the existing active session and skips snapshot when basePrompt is empty", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: "session-1",
        messages: [],
      });
      mockAddMessage
        .mockResolvedValueOnce(makeMessage("user", "d"))
        .mockResolvedValueOnce(makeMessage("assistant", "r"));

      const ok = await useChatStore.getState().appendAdoptedAbTurn({
        userDraft: "d",
        basePrompt: "",
        mentionedSceneIds: [],
        assistantText: "r",
        model: null,
      });

      expect(ok).toBe(true);
      expect(mockCreateSession).not.toHaveBeenCalled();
      // basePrompt 空 → スナップショットは呼ばない。
      expect(mockSaveMessagePrompt).not.toHaveBeenCalled();
      // mentions 空 → user metadata なし / model null → assistant に model 指定なし。
      const [userCall, assistantCall] = mockAddMessage.mock.calls;
      expect(userCall[3]?.metadata).toBeUndefined();
      expect(assistantCall[3]?.model).toBeUndefined();
      expect(assistantCall[3]?.metadata).toBe(
        JSON.stringify({ ab_adopted: true }),
      );
    });

    it("returns false and records nothing when the session cannot be created", async () => {
      useChatStore.setState({
        sessions: [],
        activeSessionId: null,
        messages: [],
      });
      mockCreateSession.mockRejectedValueOnce(new Error("db down"));

      const ok = await useChatStore.getState().appendAdoptedAbTurn({
        userDraft: "d",
        basePrompt: "p",
        mentionedSceneIds: [],
        assistantText: "r",
        model: null,
      });

      expect(ok).toBe(false);
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toHaveLength(0);
    });
  });

  // --- sendMessage tests ---

  describe("送信の順番待ち", () => {
    const chat = useChatStore.getState;
    const streams: StreamCallbacks[] = [];
    const returned = (sessionId = session1.id) =>
      queuedInputReturn?.(
        chatInputDraftKey({
          workspacePath: "/workspace/chat-store-test",
          projectId: "proj-1",
          sessionId,
          scopeSlot: "scene:scene-1::",
        }),
      );
    const finish = (index: number) => {
      streams[index].onTextDelta(`返事${index}`);
      streams[index].onDone({ stopReason: "end_turn" });
    };
    let first: Promise<void>;
    beforeEach(async () => {
      resetChatInputReturnsForTests();
      resetChatInputDraftPurgesForTests();
      streams.length = 0;
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        threadFocusOverride: null,
      });
      mockSendChatMessageStream.mockImplementation(async (_, __, callbacks) => {
        streams.push(callbacks);
        return () => {};
      });
      useProjectStore.setState({ currentProjectId: "proj-1" });
      first = chat().sendMessage("最初");
      await vi.waitFor(() => expect(streams).toHaveLength(1), {
        timeout: 10000,
      });
    });
    afterEach(async () => {
      if (chat().isStreaming) chat().stopGeneration();
      await first;
      resetChatInputReturnsForTests();
    });

    it("取消分を除き、返答の後に一件ずつ送る", async () => {
      for (const text of ["次", "取消", "最後"]) await chat().sendMessage(text);
      expect(chat().queuedMessages?.map((m) => m.content)).toEqual([
        "次",
        "取消",
        "最後",
      ]);
      chat().cancelQueuedMessage(chat().queuedMessages[1].id);
      expect(streams).toHaveLength(1);
      expect(mockAddMessage).not.toHaveBeenCalled();
      finish(0);
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      expect(chat().messages.map((m) => m.content)).toContain("次");
      expect(chat().queuedMessages.map((m) => m.content)).toEqual(["最後"]);
      finish(1);
      await vi.waitFor(() => expect(streams).toHaveLength(3));
      finish(2);
      await vi.waitFor(() => expect(chat().isStreaming).toBe(false));
      expect(
        chat()
          .messages.filter((m) => m.role === "user")
          .map((m) => m.content),
      ).toEqual(["最初", "次", "最後"]);
    });

    it("表示先が変わったら元の会話だけに戻し、排他中の別会話には積まない", async () => {
      await chat().sendMessage("元の続き");
      await chat().selectSession(session2.id);
      expect(chat().activeSessionId).toBe(session2.id);
      const accepted = vi.fn();
      await chat().sendMessage("別の会話", undefined, {
        _onAccepted: accepted,
      });
      expect(accepted).not.toHaveBeenCalled();
      finish(0);
      await first;
      expect(streams).toHaveLength(1);
      expect(returned()).toBe("元の続き");
      expect(returned(session2.id)).toBeUndefined();
      expect(chat().queuedMessages).toEqual([]);
    });

    it.each(["停止", "失敗", "確認了承", "方針", "利用制限", "本文変更"])(
      "%s で残りを保存も送信もせずに戻す",
      async (reason) => {
        const { useLicenseStore } = await import("@/features/license/store");
        const previous = useLicenseStore.getState();
        try {
          await chat().sendMessage("次");
          await chat().sendMessage("その次");
          if (reason === "停止") chat().stopGeneration();
          else if (reason === "失敗") streams[0].onError("network error");
          else if (reason === "確認了承") {
            const decision = confirmStopActiveTurn(
              "switch",
              "workspace_switch",
            );
            useChatStopConfirmStore.getState().request?.answer(true);
            expect(canProceedAfterChatStop(await decision)).toBe(true);
          } else {
            if (reason === "方針") disableProjectChat();
            if (reason === "利用制限")
              useLicenseStore.setState({
                licensingEnabled: true,
                status: "revoked",
              });
            if (reason === "本文変更")
              useChatStore.setState({ activeSceneId: "scene-2" });
            finish(0);
          }
          await first;
          await vi.waitFor(() => expect(returned()).toBe("次\n\nその次"));
          expect(streams).toHaveLength(1);
          expect(
            mockAddMessage.mock.calls.some(([, , text]) => text.includes("次")),
          ).toBe(false);
        } finally {
          useLicenseStore.setState(previous);
        }
      },
    );

    it("会話一覧の再読込中に返答が終わっても、列を保ち読込後に送る", async () => {
      const list = deferred<ChatSession[]>();
      mockListSessions.mockReturnValueOnce(list.promise);
      await chat().sendMessage("続き");
      const loading = chat().loadSessions("scene-1");
      try {
        expect(chat().isLoadingSessions).toBe(true);
        finish(0);
        await first;
        expect(returned()).toBeUndefined();
        expect(chat().hasQueuedSend).toBe(true);
        expect(streams).toHaveLength(1);
      } finally {
        list.resolve([session1, session2]);
        await loading;
      }
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      finish(1);
      await vi.waitFor(() => expect(chat().isStreaming).toBe(false));
      expect(returned()).toBeUndefined();
    });

    it("列の送信準備中に一覧を開いても、再読込が済めば続ける", async () => {
      const ready = deferred<boolean>();
      const list = deferred<ChatSession[]>();
      mockListSessions.mockReturnValueOnce(list.promise);
      await chat().sendMessage("続き", undefined, {
        _prepareQueued: () => ready.promise,
      });
      finish(0);
      await first;
      const loading = chat().loadSessions("scene-1");
      ready.resolve(true);
      await ready.promise;
      list.resolve([session1, session2]);
      await loading;
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      expect(returned()).toBeUndefined();
    });

    it("次の返答の準備中に押した送信も列に積む", async () => {
      const session = deferred<typeof session1>();
      mockGetSessionForProject.mockReturnValueOnce(session.promise);
      await chat().sendMessage("次");
      finish(0);
      await first;
      await vi.waitFor(() => expect(chat().isStreaming).toBe(true));
      const queued = vi.fn();
      await chat().sendMessage("後続", undefined, { _onQueued: queued });
      session.resolve(session1);
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      expect(queued).toHaveBeenCalledOnce();
      expect(chat().queuedMessages.map((item) => item.content)).toEqual([
        "後続",
      ]);
    });

    it("列から送った二件目が失敗したら後続だけを戻す", async () => {
      await chat().sendMessage("次");
      await chat().sendMessage("後続");
      finish(0);
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      streams[1].onError("network error");
      await vi.waitFor(() => expect(returned()).toBe("後続"));
      expect(streams).toHaveLength(2);
      expect(chat().hasQueuedSend).toBe(false);
    });

    it.each(["方針", "利用制限"])(
      "正常終了後の列の準備中に%sが変わったら送らない",
      async (reason) => {
        const { useLicenseStore } = await import("@/features/license/store");
        const previous = useLicenseStore.getState();
        const ready = deferred<boolean>();
        const prepare = vi.fn(() => ready.promise);
        try {
          await chat().sendMessage("次", undefined, {
            _prepareQueued: prepare,
          });
          await chat().sendMessage("後続");
          finish(0);
          await first;
          expect(prepare).toHaveBeenCalledOnce();
          if (reason === "方針") disableProjectChat();
          else
            useLicenseStore.setState({
              licensingEnabled: true,
              status: "revoked",
            });
          ready.resolve(true);
          await vi.waitFor(() => expect(returned()).toBe("次\n\n後続"));
          expect(streams).toHaveLength(1);
        } finally {
          useLicenseStore.setState(previous);
        }
      },
    );

    it("列の送信準備の例外を通知して文を戻す", async () => {
      await chat().sendMessage("次", undefined, {
        _prepareQueued: async () => {
          throw new Error("保存エラー");
        },
      });
      finish(0);
      await first;
      await vi.waitFor(() => expect(returned()).toBe("次"));
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("保存エラー"),
      );
      expect(streams).toHaveLength(1);
    });

    it("先頭の送信準備中に切り替えて戻っても、送信を再開しない", async () => {
      const ready = deferred<boolean>();
      const prepare = vi.fn(() => ready.promise);
      await chat().sendMessage("先頭", undefined, { _prepareQueued: prepare });
      await chat().sendMessage("後続");
      finish(0);
      await first;
      expect(prepare).toHaveBeenCalledOnce();
      await chat().selectSession(session2.id);
      await chat().selectSession(session1.id);
      ready.resolve(true);
      await ready.promise;
      expect(returned()).toBe("先頭\n\n後続");
      expect(chat().isStreaming).toBe(false);
      expect(streams).toHaveLength(1);
    });

    it("返事の途中に開いた終了確認を、次の送信の準備中に了承しても送らない", async () => {
      const ready = deferred<boolean>();
      await chat().sendMessage("準備中", undefined, {
        _prepareQueued: () => ready.promise,
      });
      const decision = confirmStopActiveTurn("close", "window_close");
      finish(0);
      await first;
      useChatStopConfirmStore.getState().request?.answer(true);
      expect(canProceedAfterChatStop(await decision)).toBe(true);
      ready.resolve(true);
      await ready.promise;
      expect(returned()).toBe("準備中");
      expect(chat().isStreaming).toBe(false);
    });

    it("添付つきは受け取らない", async () => {
      const accepted = vi.fn();
      await chat().sendMessage("添付", undefined, {
        mentionedSceneIds: ["scene-1"],
        _onAccepted: accepted,
      });
      finish(0);
      await first;
      expect(accepted).not.toHaveBeenCalled();
      expect(streams).toHaveLength(1);
      expect(chat().queuedMessages ?? []).toEqual([]);
    });
  });

  describe("sendMessage", () => {
    it("keeps legacy authority while the first Mastra turn waits for scene writes", async () => {
      mastraTurnEngine.enabled = true;
      onTestFinished(() => {
        mastraTurnEngine.enabled = false;
      });
      let releaseSceneWrite!: () => void;
      let resolveWaitStarted!: () => void;
      let catchCalls = 0;
      const waitStarted = new Promise<void>((resolve) => {
        resolveWaitStarted = resolve;
      });
      const sceneWrite = new Promise<void>((resolve) => {
        releaseSceneWrite = resolve;
      });
      const originalCatch = sceneWrite.catch.bind(sceneWrite);
      sceneWrite.catch = ((onRejected) => {
        if (++catchCalls === 2) resolveWaitStarted();
        return originalCatch(onRejected);
      }) as typeof sceneWrite.catch;
      trackSceneContentWrite("scene-1", sceneWrite);
      useProjectStore.setState({ currentProjectId: "proj-1" });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
        messages: [],
        agentMode: true,
        sessionAgentToolsSnapshot: [{ name: "search_codex" } as never],
      });

      const send = useChatStore
        .getState()
        .sendMessage("hold during preparation");
      await waitStarted;
      expect(mockSendAgentMessage).not.toHaveBeenCalled();
      useAiSettingsStore.setState({ chatModelOverride: "changed-model" });
      releaseSceneWrite();
      await send;

      expect(mockSendAgentMessage).not.toHaveBeenCalled();
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(chatApi.listSummaries).not.toHaveBeenCalled();
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it("releases a Mastra attempt stopped after the scene flush but before engine start", async () => {
      mastraTurnEngine.enabled = true;
      onTestFinished(() => {
        mastraTurnEngine.enabled = false;
      });
      const sceneWrites = await import("@/features/tree/pendingSceneWrites");
      const flush = vi.spyOn(sceneWrites, "awaitPendingSceneContentWrite");
      const getProject = () =>
        new Promise<never>((_resolve, reject) => {
          finishRead = () => reject(new Error("project read stopped"));
        });
      let finishRead!: () => void;
      useProjectStore.setState({ currentProjectId: "proj-1" });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
        messages: [],
        agentMode: true,
        sessionAgentToolsSnapshot: [{ name: "search_codex" } as never],
      });
      try {
        for (let turn = 1; turn <= 2; turn++) {
          mockGetProject.mockImplementationOnce(getProject);
          const sending = useChatStore
            .getState()
            .sendMessage("stop while preparing");
          await vi.waitFor(() =>
            expect(mockGetProject).toHaveBeenCalledTimes(turn),
          );
          expect(flush).toHaveBeenCalledTimes(turn);
          useChatStore.getState().stopGeneration();
          finishRead();
          await sending;
        }
        expect(mockSendAgentMessage).not.toHaveBeenCalled();
      } finally {
        flush.mockRestore();
      }
    });

    it.each([
      "Stop",
      "lease",
      "workspace",
      "project",
      "policy",
      "license",
      "view switch",
    ] as const)(
      "handles %s for an accepted Mastra turn after view and model changes",
      async (cause) => {
        mastraTurnEngine.enabled = true;
        onTestFinished(() => {
          mastraTurnEngine.enabled = false;
        });
        const transport = await import("@/lib/mastraAgentTurn");
        const { useLicenseStore } = await import("@/features/license/store");
        const previousLicense = useLicenseStore.getState();
        const progress = vi
          .spyOn(transport, "listenMastraAgentTurnProgress")
          .mockResolvedValue(() => undefined);
        const questions = vi
          .spyOn(transport, "listenMastraAgentTurnQuestion")
          .mockResolvedValue(() => undefined);
        const cancel = vi
          .spyOn(transport, "cancelMastraAgentTurn")
          .mockResolvedValue({ kind: "ok", found: true });
        let finish!: () => void;
        const start = vi
          .spyOn(transport, "startMastraAgentTurn")
          .mockImplementation(async ({ turnId }, dispatch) => {
            if (!dispatch?.()) return { kind: "cancelled-before-dispatch" };
            progress.mock.calls[0]![1]({
              turnId,
              sequence: 1,
              event: {
                kind: "send-accepted",
                sendIndex: 0,
                cacheDowngradeReason: null,
                usage: {
                  contextTokens: 0,
                  toolTokens: 0,
                  envelopeTokens: 0,
                  safetyMarginTokens: 0,
                  inputTokens: 1,
                  outputReservedTokens: 0,
                  reservedTotalTokens: 1,
                  contextWindow: 10,
                  remainingTokens: 9,
                  overflowTokens: 0,
                },
              },
            });
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
            return {
              kind: "completed",
              turnId,
              executionId: "test-execution",
              response: {
                blocks: [{ type: "text", content: "last response" }],
              },
              loopResult: null,
            };
          });
        let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
        const prepare = useChatStore.getState().refreshContextLayers;
        const { AGENT_TOOLS } = await import("./agent/toolDefinitions");
        useProjectStore.setState({ currentProjectId: "proj-1" });
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "openrouter/anthropic/claude-sonnet-4.6",
          },
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          activeSceneId: "scene-1",
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
            (tool) => tool.name === "search_codex",
          ),
          refreshContextLayers: vi
            .fn()
            .mockResolvedValue({ prompt: "test", layers: [], totalTokens: 1 }),
        });
        const running = useChatStore
          .getState()
          .sendMessage("observe the active turn");
        try {
          await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
          const otherViewMessage = {
            ...msg1,
            id: "other-visible",
            sessionId: session2.id,
          };
          useChatStore.setState({
            activeSessionId:
              cause === "view switch" ? session2.id : "session-other",
            activeSceneId: "scene-2",
            ...(cause === "view switch"
              ? { messages: [otherViewMessage] }
              : {}),
          });
          useAiSettingsStore.setState({ chatModelOverride: "changed-model" });
          expect(cancel).not.toHaveBeenCalled();
          if (cause === "view switch") {
            finish();
            await running;
            expect(cancel).not.toHaveBeenCalled();
            expect(
              mockAddMessage.mock.calls.filter(
                ([, role]) => role === "assistant",
              ),
            ).toEqual([
              [
                session1.id,
                "assistant",
                "last response",
                expect.objectContaining({
                  id: start.mock.calls[0]![0].chatMessageId,
                }),
              ],
            ]);
            expect(useChatStore.getState().messages).toEqual([
              otherViewMessage,
            ]);
            expect(chatApi.generateSessionTitle).not.toHaveBeenCalled();
            return;
          }
          if (cause === "Stop") {
            useChatStore.getState().stopGeneration();
            expect(cancel).not.toHaveBeenCalled();
            useChatStore.getState().setActiveSceneId("scene-1");
            mockListSessions.mockResolvedValueOnce([session1]);
            await useChatStore.getState().loadSessions("scene-1");
            await useChatStore.getState().selectSession(session1.id);
            useChatStore.getState().stopGeneration();
          }
          if (cause === "lease")
            lease = acquireQuiescenceLease("workspace-open");
          if (cause === "project")
            useChatStore.setState({ activeProjectId: "project-other" });
          if (cause === "workspace")
            setCurrentImeWorkspaceIdentity({
              path: "/workspace/other",
              openRevision: 2,
            });
          if (cause === "policy") disableProjectChat();
          if (cause === "license")
            useLicenseStore.setState({
              licensingEnabled: true,
              status: "revoked",
            });
          expect(cancel).toHaveBeenCalledExactlyOnceWith({
            turnId: start.mock.calls[0]![0].turnId,
          });
          const checkTitle =
            cause === "Stop" || cause === "policy" || cause === "license"
              ? observeSessionTitleIpc()
              : null;
          finish();
          await running;
          await checkTitle?.(cause === "Stop", "observe the active turn");
          if (cause === "project" || cause === "workspace") {
            expect(mockAddMessage).not.toHaveBeenCalled();
            expect(
              useChatStore
                .getState()
                .messages.map((message) => message.content),
            ).not.toContain("last response");
          }
        } finally {
          finish?.();
          await running;
          lease?.release();
          useLicenseStore.setState(previousLicense);
          useChatStore.setState({ refreshContextLayers: prepare });
          start.mockRestore();
          cancel.mockRestore();
          questions.mockRestore();
          progress.mockRestore();
        }
      },
    );

    it("does not admit a turn while Tree navigation holds authority", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
      });
      const lease = tryAcquireTreeNavigationLease();
      expect(lease).not.toBeNull();

      try {
        await useChatStore.getState().sendMessage("Tree切替中の質問");

        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([]);
        expect(useChatStore.getState().isStreaming).toBe(false);
      } finally {
        lease?.release();
      }
    });

    it("reopens non-destructive Scene creation after transport acceptance", async () => {
      let completeStream!: () => void;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, nextCallbacks: StreamCallbacks) => {
          completeStream = () =>
            nextCallbacks.onDone({ stopReason: "end_turn" });
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
      });

      const send = useChatStore.getState().sendMessage("Scene切替前の質問");
      await vi.waitFor(() =>
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce(),
      );

      expect(tryAcquireTreeNavigationLease()).toBeNull();
      const creation = tryAcquireTreeCreationLease();
      expect(creation).not.toBeNull();
      creation?.release();

      completeStream();
      await send;
    });

    it("keeps Scene creation closed for an accepted Agent turn", () => {
      useChatStore.setState({
        activeSessionId: session1.id,
        streamingSessionIds: new Set([session1.id]),
        isStreaming: true,
        agentMode: true,
      });

      expect(tryAcquireTreeCreationLease()).toBeNull();
    });

    it("does not admit a turn while an anchor deletion holds authority", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
      });
      const lease = tryAcquireChatAnchorDeletionLease();
      expect(lease).not.toBeNull();

      try {
        await useChatStore.getState().sendMessage("アンカー削除中の質問");

        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([]);
        expect(useChatStore.getState().isStreaming).toBe(false);
      } finally {
        lease?.release();
      }
    });

    it("fails closed and rolls back placeholders when auto-creating a session fails", async () => {
      mockCreateSession.mockRejectedValueOnce(
        new Error("session db unavailable"),
      );

      await useChatStore.getState().sendMessage("初回質問");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().error).toContain("session db unavailable");
    });

    it("does not adopt an auto-created old-scene session after navigation", async () => {
      let resolveCreate!: (session: ChatSession) => void;
      mockCreateSession.mockReturnValueOnce(
        new Promise<ChatSession>((resolve) => {
          resolveCreate = resolve;
        }),
      );

      const send = useChatStore.getState().sendMessage("シーンAの質問");
      await vi.waitFor(() => expect(mockCreateSession).toHaveBeenCalledOnce());
      useChatStore.setState({ activeSceneId: "scene-2" });
      resolveCreate(session1);
      await send;

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBeNull();
      expect(useChatStore.getState().sessions).toEqual([]);
      expect(useChatStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    describe.each(["Chat", "Agent"])("%s の文脈の照合", (mode) => {
      it.each([
        ["scene", "Phase"],
        ["project", "Phase"],
        ["scene", "項目"],
        ["project", "項目"],
      ] as const)(
        "送信時に Phase の読みを照合する（%s・%s）",
        async (chatScope, step) => {
          const codex = await import("@/features/codex/api");
          const phases = await import("@/features/codex/phaseApi");
          const details = await import("@/features/codex/detailApi");
          const { entry, sceneTimeIndex, phase, last, detail, override } =
            codexPhaseRead("proj-1", "scene-1");
          const rows = vi.mocked(codex.listCodexEntriesForContext);
          const snapshot = vi.mocked(codex.listCodexContextSnapshot);
          const list = vi.mocked(phases.listPhasesByEntryIds);
          const overrides = vi.mocked(phases.listDetailOverridesByPhaseIds);
          const values = vi.mocked(details.listContextDetailsByEntryIds);
          const previous = usePhaseStore.getState().sceneTimeIndex;
          const settings = useAiSettingsStore.getState().settings;
          onTestFinished(() => {
            for (const mock of [rows, snapshot, list, overrides, values])
              mock.mockReset();
            usePhaseStore.setState({ sceneTimeIndex: previous });
            useAiSettingsStore.setState({ settings });
            vi.unstubAllGlobals();
          });
          configurePlainCaptureTurn();
          useChatStore.setState({ chatScope, agentMode: mode === "Agent" });
          usePhaseStore.setState({ sceneTimeIndex });
          installChatCaptureBridge(async () => ({ ok: true, value: [] }));
          rows.mockResolvedValue([entry]);
          list.mockResolvedValue([phase]);
          snapshot.mockResolvedValueOnce(
            step === "Phase"
              ? { entries: [entry], phases: [last] }
              : {
                  entries: [{ ...entry, contextMode: "hidden" }],
                  phases: [{ ...phase, contextModeOverride: null }],
                },
          );
          overrides.mockResolvedValue([override]);
          values.mockResolvedValue([detail]);
          mockStreamResponse("返答");
          mockSendAgentMessage.mockResolvedValue({
            blocks: [{ type: "text", content: "返答" }],
            stopReason: "end_turn",
          });

          await useChatStore.getState().sendMessage("案を出す", "指示");

          expect(codex.listCodexContextMetadata).toHaveBeenCalledOnce();
          expect(snapshot).toHaveBeenCalledExactlyOnceWith(entry.projectId);
          expect(
            codex.listCodexEntriesForContextByIds,
          ).toHaveBeenCalledExactlyOnceWith(entry.projectId, [entry.id]);
          expect(list.mock.calls).toEqual(Array(2).fill([[entry.id]]));
          expect(values).toHaveBeenCalledWith([entry.id]);
          expect(mockSendChatMessageStream).not.toHaveBeenCalled();
          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          expect(mockAddMessage).not.toHaveBeenCalled();
          expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
          const message = i18next.t("common.error");
          expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
          expect(useChatStore.getState()).toMatchObject({
            error: message,
            messages: [],
            isStreaming: false,
          });
        },
      );

      it.each(["指定", "fetch timeout", "rate limit 429"])(
        "送信時の表示と記録を確認する（%s）",
        async (step) => {
          const { listCodexContextMetadata, listCodexContextSnapshot } =
            await import("@/features/codex/api");
          const metadata = vi.mocked(listCodexContextMetadata);
          const snapshot = vi.mocked(listCodexContextSnapshot);
          const row = {
            id: "a",
            projectId: "proj-1",
            type: "character",
            name: "甲",
            contextMode: "mentioned",
          };
          metadata.mockResolvedValueOnce([row] as never);
          if (step === "指定")
            snapshot.mockResolvedValueOnce({
              entries: [{ ...row, contextMode: "hidden" }] as never,
              phases: [],
            });
          else snapshot.mockRejectedValueOnce(new Error(step));
          const settings = useAiSettingsStore.getState().settings;
          configurePlainCaptureTurn();
          useChatStore.setState({ agentMode: mode === "Agent" });
          installChatCaptureBridge(async () => ({ ok: true, value: [] }));
          mockStreamResponse("返答");
          mockSendAgentMessage.mockResolvedValue({
            blocks: [{ type: "text", content: "返答" }],
            stopReason: "end_turn",
          });
          const { sendMessage } = useChatStore.getState();
          const retry = vi.fn();
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            await sendMessage("案を出す", "指示");
            useChatStore.setState({ sendMessage: retry });
            await vi.advanceTimersByTimeAsync(10_000);
            const message = i18next.t("common.error");
            expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
            expect(toast.warning).not.toHaveBeenCalled();
            expect(useChatStore.getState()).toMatchObject({
              error: message,
              messages: [],
              isStreaming: false,
            });
            expect(retry).not.toHaveBeenCalled();
            expect(mockAddMessage).not.toHaveBeenCalled();
            expect(mockSendChatMessageStream).not.toHaveBeenCalled();
            expect(mockSendAgentMessage).not.toHaveBeenCalled();
            expect(metadata).toHaveBeenCalledOnce();
            expect(snapshot).toHaveBeenCalledExactlyOnceWith(row.projectId);
          } finally {
            vi.useRealTimers();
            useChatStore.setState({ sendMessage });
            metadata.mockReset();
            snapshot.mockReset();
            useAiSettingsStore.setState({ settings });
            vi.unstubAllGlobals();
          }
        },
      );
    });

    it.each(["codexAnchorId", "snippetAnchorId"])(
      "復元で会話の起点が入った時は範囲を照合してから送信する (%s)",
      async (anchor) => {
        const projectSession = { ...session1, nodeId: null };
        useChatStore.setState({
          chatScope: "project",
          sessions: [projectSession],
          activeSessionId: projectSession.id,
        });
        mockGetSessionForProject.mockResolvedValueOnce({
          ...projectSession,
          [anchor]: "restored",
        });
        mockStreamResponse("返事");
        await useChatStore.getState().sendMessage("質問");
        expect(mockGetSessionForProject).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(chatApi.listSummaries).not.toHaveBeenCalled();
      },
    );

    it("会話の紐づけを復元しても生成中の返事を保存する", async () => {
      const { reloadRestoredChatLinks } =
        await import("@/application/composition/restoredLinkListsComposition");
      useProjectStore.setState({ currentProjectId: session1.projectId });
      useChatStore.setState({
        chatScope: "project",
        sessions: [{ ...session1, nodeId: null }],
        activeSessionId: session1.id,
      });
      const started = deferred<StreamCallbacks>();
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, callbacks) => {
          started.resolve(callbacks);
          return () => {};
        },
      );
      const running = useChatStore.getState().sendMessage("質問");
      const stream = await Promise.race([started.promise, running]);
      if (!stream)
        throw new Error(useChatStore.getState().error ?? "No stream");
      stream.onTextDelta("返事");
      const { pinsVersion } = useChatStore.getState();
      try {
        await reloadRestoredChatLinks(session1.projectId);
        expect(useChatStore.getState()).toMatchObject({
          activeSessionId: session1.id,
          isStreaming: true,
          pinsVersion: pinsVersion + 1,
        });
        expect(mockListSessions).not.toHaveBeenCalled();
      } finally {
        stream.onDone({ stopReason: "end_turn" });
        await running;
      }
      expect(mockAddMessage).toHaveBeenCalledWith(
        session1.id,
        "assistant",
        "返事",
        expect.anything(),
      );
    });

    it("validates persisted session ownership before reading turn sources", async () => {
      mockGetSessionForProject.mockResolvedValueOnce(null);
      useChatStore.setState({
        sessions: [],
        activeSessionId: "foreign-session",
        messages: [],
      });

      await useChatStore.getState().sendMessage("質問");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(chatApi.listSummaries).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().error).toBe(
        "chat session project mismatch",
      );
    });

    it("legacy stream の返答中に chat 禁止になったら自動題を送らない", async () => {
      useProjectStore.setState({ currentProjectId: "proj-1" });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      const started = deferred<StreamCallbacks>();
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, callbacks) => {
          started.resolve(callbacks);
          return () => {};
        },
      );
      const running = useChatStore.getState().sendMessage("legacy question");
      const stream = await started.promise;
      stream.onTextDelta("legacy answer");
      disableProjectChat();
      const checkTitle = observeSessionTitleIpc();
      stream.onDone({ stopReason: "end_turn" });
      await running;
      await checkTitle(false, "legacy question");
    });

    it("continues the turn after adopting its auto-created session", async () => {
      mockCreateSession.mockResolvedValueOnce(session1);
      mockStreamResponse("初回回答");

      await useChatStore.getState().sendMessage("初回質問");

      expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      expect(useChatStore.getState().activeSessionId).toBe(session1.id);
      expect(
        useChatStore.getState().messages.map((message) => message.sessionId),
      ).toEqual([session1.id, session1.id]);
    });

    it("adds user message, sets streaming, and appends assistant response", async () => {
      mockStreamResponse("こんにちは！");

      await useChatStore.getState().sendMessage("テスト");

      const { messages, isStreaming } = useChatStore.getState();
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe("user");
      expect(messages[0].content).toBe("テスト");
      expect(messages[1].role).toBe("assistant");
      expect(messages[1].content).toBe("こんにちは！");
      expect(isStreaming).toBe(false);
    });

    it.each([
      ["max_tokens", true],
      ["end_turn", false],
    ])(
      "stores stream truncation for stopReason=%s",
      async (stopReason, truncated) => {
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
        });
        mockSendChatMessageStream.mockImplementationOnce(
          async (_messages, _params, callbacks: StreamCallbacks) => {
            callbacks.onTextDelta("answer");
            callbacks.onDone({ stopReason });
            return () => {};
          },
        );

        await useChatStore.getState().sendMessage("question");

        const assistant = useChatStore.getState().messages.at(-1)!;
        const metadata = JSON.parse(assistant.metadata ?? "{}");
        if (truncated) {
          expect(metadata.output_truncated).toBe(true);
          expect(mockAddMessage).toHaveBeenCalledWith(
            session1.id,
            "assistant",
            "answer",
            expect.objectContaining({
              metadata: expect.stringContaining('"output_truncated":true'),
            }),
          );
        } else {
          expect(metadata).not.toHaveProperty("output_truncated");
        }
      },
    );

    it("persists an empty truncated stream row but excludes it from the next send history", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          callbacks.onDone({ stopReason: "max_tokens" });
          return () => {};
        },
      );

      await useChatStore.getState().sendMessage("cut off");

      const truncatedAssistant = useChatStore.getState().messages.at(-1)!;
      expect(truncatedAssistant).toMatchObject({
        role: "assistant",
        content: "",
      });
      expect(JSON.parse(truncatedAssistant.metadata ?? "{}")).toMatchObject({
        output_truncated: true,
      });
      expect(mockAddMessage).toHaveBeenCalledWith(
        session1.id,
        "assistant",
        "",
        expect.objectContaining({
          metadata: expect.stringContaining('"output_truncated":true'),
        }),
      );

      mockStreamResponse("next answer");
      await useChatStore.getState().sendMessage("next question");

      expect(mockSendChatMessageStream.mock.calls[1]?.[0]).not.toContainEqual(
        expect.objectContaining({ role: "assistant", content: "" }),
      );
    });

    it("persists Agent truncation metadata and offers an output continuation", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      const activeSession = configurePlainCaptureTurn();
      useChatStore.setState({
        agentMode: true,
        ragEnabled: false,
        sessionAgentToolsSnapshot: null,
      });
      installChatCaptureBridge(async () => ({ ok: true, value: [] }));
      mockSendAgentMessage.mockResolvedValueOnce({
        blocks: [{ type: "text", content: "partial answer" }],
        stopReason: "max_tokens",
      });

      try {
        await useChatStore.getState().sendMessage("Agent question");

        const assistant = useChatStore.getState().messages.at(-1)!;
        expect(JSON.parse(assistant.metadata ?? "{}")).toMatchObject({
          output_truncated: true,
        });
        expect(useChatStore.getState().agentContinuation).toEqual({
          sessionId: activeSession.id,
          reason: "output",
        });
        expect(mockAddMessage).toHaveBeenCalledWith(
          activeSession.id,
          "assistant",
          "partial answer",
          expect.objectContaining({
            metadata: expect.stringContaining('"output_truncated":true'),
          }),
        );
      } finally {
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    describe("A3 AgentRun wiring", () => {
      const reply = {
        blocks: [{ type: "text", content: "agent reply" }],
        stopReason: "end_turn",
      } as const;
      let previousSettings: ReturnType<
        typeof useAiSettingsStore.getState
      >["settings"];
      const notify = vi.fn(async (_args?: Record<string, unknown>) => ({
        ok: true,
        value: { status: "recorded" },
      }));

      beforeEach(() => {
        previousSettings = useAiSettingsStore.getState().settings;
        configurePlainCaptureTurn();
        useChatStore.setState({
          agentMode: true,
          sessionAgentToolsSnapshot: null,
        });
        agentRun.enabled = true;
        notify.mockReset();
        installChatCaptureBridge((command, args) =>
          command === AGENT_RUN_NOTIFY_COMMAND
            ? notify(args)
            : Promise.resolve({ ok: true, value: [] }),
        );
      });

      afterEach(() => {
        agentRun.enabled = false;
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      });

      const send = () => useChatStore.getState().sendMessage("Agent question");
      const sendReply = () =>
        mockSendAgentMessage.mockResolvedValueOnce({
          ...reply,
          blocks: [...reply.blocks],
        });

      it("starts AgentRun before sending the first legacy request", async () => {
        sendReply();
        await send();

        const wire = mockSendAgentMessage.mock.calls[0]!;
        const [user, assistant] = useChatStore.getState().messages;
        expect(notify).toHaveBeenNthCalledWith(1, {
          event: "start",
          operationId: wire[2].operationId,
          projectId: wire[2].projectId,
          chatSessionId: session1.id,
          expectedWorkspacePath: "/workspace/chat-store-test",
          userMessageId: user.id,
          assistantMessageId: assistant.id,
          model: wire[8],
          provider: wire[12] ?? wire[9],
          endpointId: wire[13] ?? wire[10],
          userMessage: "Agent question",
          w0: {
            userCreatedAt: user.createdAt,
            assistantCreatedAt: assistant.createdAt,
            turn: {
              activeSceneId: "scene-1",
              effectiveSceneId: "scene-1",
              mentionedSceneIds: [],
              mentionedCodexIds: [],
              commandInstruction: null,
            },
            limits: {
              tokenBudget: expect.any(Number),
              maxToolCalls: expect.any(Number),
              maxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
            },
          },
        });
        expect(notify.mock.invocationCallOrder[0]).toBeLessThan(
          mockSendAgentMessage.mock.invocationCallOrder[0],
        );
      });

      it("passes the AgentRun completion word through persistence", async () => {
        sendReply();
        await send();

        expect(notify.mock.calls.map(([args]) => args?.event)).toEqual([
          "start",
          "finalizing",
          "finalized",
        ]);
        expect(notify.mock.calls[1]?.[0]).toMatchObject({ word: "completed" });
        expect(notify.mock.invocationCallOrder[1]).toBeLessThan(
          mockAddMessage.mock.invocationCallOrder[0],
        );
        expect(notify.mock.invocationCallOrder[2]).toBeGreaterThan(
          mockAddMessage.mock.invocationCallOrder.at(-1)!,
        );
      });

      it("excludes public web search from AgentRun recording", async () => {
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "openrouter/anthropic/claude-sonnet-4.6",
          },
        });
        useChatStore.setState({ agentMode: false, ragEnabled: true });
        sendReply();
        await send();

        expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        expect(notify).not.toHaveBeenCalled();
      });

      it("closes AgentRun on a transport error", async () => {
        mockSendAgentMessage.mockRejectedValueOnce(
          new Error("transport error"),
        );
        await send();

        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ event: "closed", word: "provider_error" }),
        );
      });

      it("closes a recorded switch requested while AgentRun is starting", async () => {
        const starting = deferred<{ ok: true; value: { status: string } }>();
        notify.mockReturnValueOnce(starting.promise);
        const pending = send();
        try {
          await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          useChatStore.getState().stopGeneration("workspace_switch");
        } finally {
          starting.resolve({ ok: true, value: { status: "recorded" } });
          await pending;
        }
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({
            event: "closed",
            word: "workspace_switch",
          }),
        );
        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
      });

      it("keeps saving an unrecorded switch", async () => {
        notify.mockResolvedValueOnce({
          ok: true,
          value: { status: "not_recording" },
        });
        mockSendAgentMessage.mockImplementationOnce(async () => {
          useChatStore.getState().stopGeneration("project_switch");
          throw new Error("transport stopped");
        });
        await send();

        expect(mockAddMessage.mock.calls.map(([, role]) => role)).toEqual([
          "user",
        ]);
        expect(notify).toHaveBeenCalledOnce();
      });

      it.each(["project_switch", "window_close", "author_stop"] as const)(
        "applies AgentRun persistence rules for %s after a transport response",
        async (cause) => {
          const response =
            deferred<Awaited<ReturnType<typeof chatApi.sendAgentMessage>>>();
          mockSendAgentMessage
            .mockResolvedValueOnce({
              blocks: [
                ...reply.blocks,
                {
                  type: "tool_use",
                  id: "tool",
                  name: "undeclared_tool",
                  input: {},
                },
              ],
              stopReason: "tool_use",
            })
            .mockReturnValueOnce(response.promise);
          const pending = send();
          try {
            await vi.waitFor(() => {
              expect(mockSendAgentMessage).toHaveBeenCalledTimes(2);
              expect(useChatStore.getState().messages.at(-1)?.content).toBe(
                "agent reply",
              );
            });
            useChatStore.getState().stopGeneration(cause);
          } finally {
            response.resolve({ ...reply, blocks: [...reply.blocks] });
            await pending;
          }

          if (cause === "author_stop") {
            expect(mockAddMessage.mock.calls.map(([, role]) => role)).toEqual([
              "user",
              "assistant",
            ]);
            expect(notify).toHaveBeenNthCalledWith(
              2,
              expect.objectContaining({ event: "finalizing", word: cause }),
            );
          } else {
            expect(mockAddMessage).not.toHaveBeenCalled();
            expect(notify).toHaveBeenLastCalledWith(
              expect.objectContaining({ event: "closed", word: cause }),
            );
          }
        },
      );
    });

    describe("AI settings changed while an Agent turn is pending", () => {
      type AgentReply = Awaited<ReturnType<typeof chatApi.sendAgentMessage>>;
      const textReply = (content: string): AgentReply => ({
        blocks: [{ type: "text", content }],
        stopReason: "end_turn",
      });
      const toolReply: AgentReply = {
        blocks: [
          {
            type: "tool_use",
            id: "call-1",
            name: "search_codex",
            input: { query: "灯台" },
          },
        ],
        stopReason: "tool_use",
      };
      let useLicenseStore: Awaited<
        typeof import("@/features/license/store")
      >["useLicenseStore"];
      let previousSettings: ReturnType<
        typeof useAiSettingsStore.getState
      >["settings"];
      let prepare: ReturnType<
        typeof useChatStore.getState
      >["refreshContextLayers"];

      beforeEach(async () => {
        const { AGENT_TOOLS } = await import("./agent/toolDefinitions");
        ({ useLicenseStore } = await import("@/features/license/store"));
        previousSettings = useAiSettingsStore.getState().settings;
        prepare = useChatStore.getState().refreshContextLayers;
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "openrouter/anthropic/claude-sonnet-4.6",
            thinkingEnabled: true,
          },
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
            (tool) => tool.name === "search_codex",
          ),
          refreshContextLayers: vi
            .fn()
            .mockResolvedValue({ prompt: "test", layers: [], totalTokens: 1 }),
        });
        mockSendAgentMessage.mockReset();
        mockGenerateSessionTitle.mockClear();
      });

      afterEach(() => {
        useChatStore.setState({
          agentMode: false,
          sessionAgentToolsSnapshot: null,
          refreshContextLayers: prepare,
        });
        useAiSettingsStore.setState({ settings: previousSettings });
      });

      async function startPendingTurn() {
        const first = deferred<AgentReply>();
        mockSendAgentMessage.mockImplementationOnce(() => first.promise);
        const send = useChatStore
          .getState()
          .sendMessage("設定を変える前の依頼");
        await vi.waitFor(
          () => expect(mockSendAgentMessage).toHaveBeenCalledOnce(),
          { timeout: 10_000 },
        );
        return { send, first };
      }
      const changeSettings = (
        patch: Partial<NonNullable<typeof previousSettings>>,
      ) =>
        useAiSettingsStore.setState((state) => ({
          settings: { ...state.settings!, ...patch },
        }));
      const stored = () =>
        mockAddMessage.mock.calls.map((call) => ({
          role: call[1],
          content: call[2],
          metadata: String(
            (call[3] as { metadata?: string } | undefined)?.metadata ?? "",
          ),
        }));

      it.each([
        ["Thinking", { thinkingEnabled: false }],
        ["reasoning effort", { reasoningEffortOverride: "high" as const }],
      ])("stores the whole turn when %s changes", async (_label, patch) => {
        const { send, first } = await startPendingTurn();
        changeSettings(patch);
        first.resolve(textReply("返答"));
        await send;

        expect(stored().map((row) => [row.role, row.content])).toEqual([
          ["user", "設定を変える前の依頼"],
          ["assistant", "返答"],
        ]);
        expect(stored()[1]!.metadata).not.toContain('"stopped"');
        expect(mockGenerateSessionTitle).toHaveBeenCalledOnce();
      });

      it("sends the next call with the turn-start thinking after Thinking changes", async () => {
        const { send, first } = await startPendingTurn();
        mockSendAgentMessage.mockResolvedValueOnce(textReply("続きの返答"));
        changeSettings({ thinkingEnabled: false });
        first.resolve(toolReply);
        await send;

        expect(mockSendAgentMessage).toHaveBeenCalledTimes(2);
        expect(mockSendAgentMessage.mock.calls[1]![3]).toEqual(
          mockSendAgentMessage.mock.calls[0]![3],
        );
        expect(stored().map((row) => row.role)).toEqual(["user", "assistant"]);
        expect(stored()[1]!.content).toBe("続きの返答");
      });

      it.each([
        [
          "the model",
          () => changeSettings({ model: "openrouter/openai/gpt-5.2" }),
        ],
        [
          "the composer model",
          () =>
            useAiSettingsStore.setState({
              chatModelOverride: "openrouter/openai/gpt-5.2",
            }),
        ],
        ["the provider", () => changeSettings({ provider: "anthropic" })],
      ])(
        "stores what arrived without a new send after %s changes",
        async (_label, change) => {
          const { send, first } = await startPendingTurn();
          change();
          first.resolve(textReply("返答"));
          await send;

          expect(mockSendAgentMessage).toHaveBeenCalledOnce();
          expect(mockGenerateSessionTitle).not.toHaveBeenCalled();
          expect(stored().map((row) => [row.role, row.content])).toEqual([
            ["user", "設定を変える前の依頼"],
            ["assistant", "返答"],
          ]);
        },
      );

      it("stops before the tool and the next send after the model changes, keeping the request", async () => {
        const { send, first } = await startPendingTurn();
        changeSettings({ model: "openrouter/openai/gpt-5.2" });
        first.resolve(toolReply);
        await send;

        expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        expect(stored()[0]).toMatchObject({
          role: "user",
          content: "設定を変える前の依頼",
        });
        const assistant = useChatStore
          .getState()
          .messages.find((message) => message.role === "assistant");
        expect(
          JSON.parse(assistant?.metadata ?? "{}").tool_calls ?? [],
        ).toEqual([]);
        expect(mockGenerateSessionTitle).not.toHaveBeenCalled();
      });

      it("stores nothing when AI use for chat is turned off", async () => {
        useProjectStore.setState({
          currentProjectId: "proj-1",
          projects: [{ id: "proj-1", aiPolicy: null }] as never,
        });
        const { send, first } = await startPendingTurn();
        useProjectStore.setState({
          projects: [
            {
              id: "proj-1",
              aiPolicy: JSON.stringify({
                preset: "review-only",
                toggles: { chat: false, bodyWrite: false, analysis: true },
              }),
            },
          ] as never,
        });
        changeSettings({ model: "openrouter/openai/gpt-5.2" });
        first.resolve(textReply("返答"));
        await send;

        expect(stored()).toEqual([]);
      });

      it("keeps the request when the send fails after the model changed", async () => {
        const { send, first } = await startPendingTurn();
        changeSettings({ model: "openrouter/openai/gpt-5.2" });
        first.reject(new Error("provider unavailable"));
        await send;

        expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        expect(stored().map((row) => [row.role, row.content])).toEqual([
          ["user", "設定を変える前の依頼"],
        ]);
      });

      it.each([
        [
          "the project",
          () => useChatStore.setState({ activeProjectId: "project-other" }),
        ],
        [
          "the license",
          () =>
            useLicenseStore.setState({
              licensingEnabled: true,
              status: "revoked",
            }),
        ],
      ])(
        "stores nothing when %s changes along with the model",
        async (_label, change) => {
          const previousLicense = useLicenseStore.getState();
          const previousProject = useChatStore.getState().activeProjectId;
          try {
            const { send, first } = await startPendingTurn();
            changeSettings({ model: "openrouter/openai/gpt-5.2" });
            change();
            first.resolve(textReply("返答"));
            await send;

            expect(mockSendAgentMessage).toHaveBeenCalledOnce();
            expect(stored()).toEqual([]);
          } finally {
            useLicenseStore.setState(previousLicense);
            useChatStore.setState({ activeProjectId: previousProject });
          }
        },
      );

      it("sends no title when the provider changes while the turn is saving", async () => {
        const saving = deferred<ChatMessage>();
        mockAddMessage.mockImplementationOnce(() => saving.promise);
        const { send, first } = await startPendingTurn();
        changeSettings({ thinkingEnabled: false });
        first.resolve(textReply("返答"));
        await vi.waitFor(() => expect(mockAddMessage).toHaveBeenCalledOnce());
        changeSettings({ provider: "anthropic" });
        saving.resolve(msg1);
        await send;

        expect(stored().map((row) => row.role)).toEqual(["user", "assistant"]);
        expect(mockGenerateSessionTitle).not.toHaveBeenCalled();
      });

      it.each([
        ["keeps the previous reply when a changed model cuts it short", false],
        ["replaces the previous reply when it arrived in full", true],
      ])("regeneration %s", async (_label, complete) => {
        useChatStore.setState({ messages: [msg1, msg2] });
        const first = deferred<AgentReply>();
        mockSendAgentMessage.mockImplementationOnce(() => first.promise);
        const run = useChatStore.getState().regenerate(msg2.id);
        await vi.waitFor(
          () => expect(mockSendAgentMessage).toHaveBeenCalledOnce(),
          { timeout: 10_000 },
        );
        vi.mocked(chatApi.deleteMessage).mockClear();
        // 途中で止まる回は、tool が終わった直後にモデルが変わる。
        const unsubscribe = useChatStore.subscribe((state) => {
          if (!state.messages.at(-1)?.metadata?.includes("search_codex"))
            return;
          unsubscribe();
          changeSettings({ model: "openrouter/openai/gpt-5.2" });
        });
        try {
          if (complete) {
            changeSettings({ model: "openrouter/openai/gpt-5.2" });
            first.resolve(textReply("新しい返答"));
          } else {
            first.resolve({
              blocks: [
                { type: "text", content: "途中の返答" },
                ...toolReply.blocks,
              ],
              stopReason: "tool_use",
            });
          }
          await run;
        } finally {
          unsubscribe();
        }

        expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        const reply = stored().find((row) => row.role === "assistant");
        expect(reply?.content).toBe(complete ? "新しい返答" : "途中の返答");
        expect(reply?.metadata.includes('"stopped":true')).toBe(!complete);
        expect(
          vi.mocked(chatApi.deleteMessage).mock.calls.map((call) => call[0]),
        ).toEqual(complete ? [msg2.id] : []);
      });

      it("keeps the previous reply when the model is switched back while saving", async () => {
        useChatStore.setState({ messages: [msg1, msg2] });
        const saving = deferred<ChatMessage>();
        const first = deferred<AgentReply>();
        mockSendAgentMessage.mockImplementationOnce(() => first.promise);
        const run = useChatStore.getState().regenerate(msg2.id);
        await vi.waitFor(
          () => expect(mockSendAgentMessage).toHaveBeenCalledOnce(),
          { timeout: 10_000 },
        );
        vi.mocked(chatApi.deleteMessage).mockClear();
        mockAddMessage.mockImplementationOnce(() => saving.promise);
        const unsubscribe = useChatStore.subscribe((state) => {
          if (!state.messages.at(-1)?.metadata?.includes("search_codex"))
            return;
          unsubscribe();
          changeSettings({ model: "openrouter/openai/gpt-5.2" });
        });
        try {
          first.resolve({
            blocks: [
              { type: "text", content: "途中の返答" },
              ...toolReply.blocks,
            ],
            stopReason: "tool_use",
          });
          await vi.waitFor(() => expect(mockAddMessage).toHaveBeenCalledOnce());
          changeSettings({ model: "openrouter/anthropic/claude-sonnet-4.6" });
          saving.resolve(msg1);
          await run;
        } finally {
          unsubscribe();
        }

        expect(stored().map((row) => row.role)).toContain("assistant");
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
      });

      it("does not mark the turn stopped after its save failed", async () => {
        mockAddMessage.mockImplementation(async (_session, role) => {
          if (role === "assistant") throw new Error("disk full");
          return msg1;
        });
        try {
          const { send, first } = await startPendingTurn();
          changeSettings({ model: "openrouter/openai/gpt-5.2" });
          first.resolve(textReply("返答"));
          await send.catch(() => undefined);

          const assistant = useChatStore
            .getState()
            .messages.find((message) => message.role === "assistant");
          expect(assistant?.metadata ?? "").not.toContain('"stopped"');
        } finally {
          mockAddMessage.mockImplementation(async () => msg1);
          __discardPendingCompletedChatTurnsForTests();
        }
      });

      it("does not send when Thinking changes before the first send", async () => {
        const preparing = deferred<unknown>();
        const refresh = vi.fn().mockReturnValue(preparing.promise);
        useChatStore.setState({ refreshContextLayers: refresh });
        const send = useChatStore.getState().sendMessage("送る前に変える");
        await vi.waitFor(() => expect(refresh).toHaveBeenCalled(), {
          timeout: 10_000,
        });
        changeSettings({ thinkingEnabled: false });
        preparing.resolve({ prompt: "test", layers: [], totalTokens: 1 });
        await send;

        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(stored()).toEqual([]);
        expect(useChatStore.getState().messages).toEqual([]);
      });

      it("別の会話に移っても送信元の会話に保存する", async () => {
        const { send, first } = await startPendingTurn();
        useChatStore.setState({
          activeSessionId: "session-other",
          messages: [],
        });
        first.resolve(textReply("返答"));
        await send;

        expect(
          mockAddMessage.mock.calls.map((args) => args.slice(0, 3)),
        ).toEqual([
          [session1.id, "user", "設定を変える前の依頼"],
          [session1.id, "assistant", "返答"],
        ]);
        expect(useChatStore.getState().messages).toEqual([]);
      });
    });

    it("does not offer Agent continuation when the user stops during a truncated response", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      useChatStore.setState({
        agentMode: true,
        ragEnabled: false,
        sessionAgentToolsSnapshot: null,
      });
      installChatCaptureBridge(async () => ({ ok: true, value: [] }));
      const response =
        deferred<Awaited<ReturnType<typeof chatApi.sendAgentMessage>>>();
      mockSendAgentMessage.mockReturnValueOnce(response.promise);

      try {
        const send = useChatStore.getState().sendMessage("Stop Agent");
        await vi.waitFor(() =>
          expect(mockSendAgentMessage).toHaveBeenCalledOnce(),
        );
        useChatStore.getState().stopGeneration();
        response.resolve({
          blocks: [{ type: "text", content: "partial answer" }],
          stopReason: "max_tokens",
        });
        await send;

        expect(useChatStore.getState().agentContinuation).toBeNull();
        expect(
          JSON.parse(useChatStore.getState().messages.at(-1)?.metadata ?? "{}"),
        ).toMatchObject({ stopped: true });
        expect(
          JSON.parse(useChatStore.getState().messages.at(-1)?.metadata ?? "{}"),
        ).not.toHaveProperty("output_truncated");
      } finally {
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("labels an Agent call-limit continuation as limit", async () => {
      const previousSettings = useAiSettingsStore.getState().settings;
      const activeSession = configurePlainCaptureTurn();
      useChatStore.setState({
        agentMode: true,
        ragEnabled: false,
        sessionAgentToolsSnapshot: null,
      });
      installChatCaptureBridge(async () => ({ ok: true, value: [] }));
      for (let index = 0; index < 10; index++) {
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [
            {
              type: "tool_use",
              id: `tool-${index}`,
              name: "search_codex",
              input: { query: "continuation limit test" },
            },
          ],
          stopReason: "tool_use",
        });
      }
      mockSendAgentMessage.mockResolvedValueOnce({
        blocks: [{ type: "text", content: "limited answer" }],
        stopReason: "end_turn",
      });

      try {
        await useChatStore.getState().sendMessage("Agent search");

        expect(mockSendAgentMessage).toHaveBeenCalledTimes(11);
        expect(useChatStore.getState().agentContinuation).toEqual({
          sessionId: activeSession.id,
          reason: "limit",
        });
      } finally {
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it.each(["了承", "断る", "保存失敗"])(
      "裏の回だけの終了確認: %s",
      async (choice) => {
        const chat = useChatStore.getState;
        useChatStore.setState({ sessions: [session2], activeSessionId: null });
        const cleanup = vi.fn();
        const started = deferred<void>();
        mockSendChatMessageStream.mockImplementationOnce(
          async (_, __, callbacks) => {
            callbacks.onTextDelta("途中の応答");
            started.resolve();
            return cleanup;
          },
        );
        const close = vi.fn(async () => {});
        const onFailure = vi.fn();
        const controller = createCloseQuiescenceController({
          hasImmediateVeto: () => false,
          flush: () => flushStrictQuiescence(chatQuiescenceDependencies()),
          close,
          onFailure,
        });
        const send = chat()
          .sendMessage("送信元の質問")
          .catch((error: unknown) => error);
        try {
          await started.promise;
          expect(chat().activeSessionId).toBe(session1.id);
          await chat().selectSession(session2.id);
          const shown = chat().messages;
          expect(chat().streamingSessionIds).toEqual(new Set([session1.id]));
          expect(chat().isStreaming).toBe(false);
          controller.handleCloseRequest({ preventDefault: vi.fn() });
          const request = useChatStopConfirmStore.getState().request;
          expect(request?.kind).toBe("close");
          if (choice === "保存失敗")
            mockAddMessage.mockRejectedValueOnce(new Error("write failed"));
          request?.answer(choice !== "断る");
          if (choice === "断る") {
            await Promise.resolve();
            await Promise.resolve();
            expect(cleanup).not.toHaveBeenCalled();
            expect(chat().streamingSessionIds).toEqual(new Set([session1.id]));
            expect(mockAddMessage).not.toHaveBeenCalled();
            expect(close).not.toHaveBeenCalled();
            return;
          }
          expect(cleanup).toHaveBeenCalledOnce();
          await send;
          expect(chat().messages).toBe(shown);
          expect(chat().streamingDraft).toBeNull();
          expect(chat().isStreaming).toBe(false);
          expect(chat().streamingSessionIds.size).toBe(0);
          if (choice === "保存失敗") {
            await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
            expect(close).not.toHaveBeenCalled();
            expect(collectQuiescenceProviderRecovery()).toContainEqual(
              expect.objectContaining({
                sessionId: session1.id,
                assistantMessage: expect.objectContaining({
                  content: "途中の応答",
                }),
              }),
            );
          } else {
            await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
            expect(onFailure).not.toHaveBeenCalled();
            expect(mockAddMessage).toHaveBeenCalledTimes(2);
            expect(mockAddMessage).toHaveBeenCalledWith(
              session1.id,
              "assistant",
              "途中の応答",
              expect.objectContaining({
                metadata: JSON.stringify({ stopped: true }),
              }),
            );
          }
        } finally {
          controller.cancel();
          _resetQuiescenceLeasesForTests();
          if (chat().streamingSessionIds.has(session1.id)) {
            await chat().selectSession(session1.id);
            chat().stopGeneration();
          }
          await send;
          __discardPendingCompletedChatTurnsForTests();
        }
      },
    );

    it("keeps a switch waiting for the chat turn stopped by its confirmation", async () => {
      Object.assign(globalThis, { [LIFECYCLE_TRACE_OPT_IN_KEY]: true });
      const persistence = deferred<void>();
      mockAddMessage.mockImplementation(async () => {
        await persistence.promise;
        return msg1;
      });
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, _callbacks: StreamCallbacks) => () => {},
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      const events: LifecycleTraceEvent[] = [];
      const unsubscribe = subscribeLifecycleTrace((event) =>
        events.push(event),
      );
      try {
        const send = useChatStore.getState().sendMessage("Stop then switch");
        await vi.waitFor(
          () => expect(mockSendChatMessageStream).toHaveBeenCalledOnce(),
          { timeout: 10_000 },
        );

        const run = switchAfterConfirmingStop();
        await vi.waitFor(() => expect(mockAddMessage).toHaveBeenCalledOnce());
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(run.isSwitched()).toBe(false);

        persistence.resolve();
        await run.switching;
        await send;
        expect(run.isSwitched()).toBe(true);
        // The stop settles before the lease exists, so the transition cannot
        // observe the end of the old stream. Its persistence is still awaited.
        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-scope-persisted",
        ]);
      } finally {
        persistence.resolve();
        unsubscribe();
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
      }
    });

    it("keeps a switch waiting for the agent turn stopped by its confirmation", async () => {
      Object.assign(globalThis, { [LIFECYCLE_TRACE_OPT_IN_KEY]: true });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        agentMode: true,
      });
      let rejectSend!: (error: Error) => void;
      mockSendAgentMessage.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSend = reject;
          }),
      );
      const persistence = deferred<void>();
      mockAddMessage.mockImplementation(async () => {
        await persistence.promise;
        return msg1;
      });
      const events: LifecycleTraceEvent[] = [];
      const unsubscribe = subscribeLifecycleTrace((event) =>
        events.push(event),
      );
      try {
        const send = useChatStore.getState().sendMessage("Agentを止めて切替");
        await vi.waitFor(
          () => expect(mockSendAgentMessage).toHaveBeenCalledOnce(),
          { timeout: 10_000 },
        );

        const run = switchAfterConfirmingStop();
        await vi.waitFor(() =>
          expect(events.map((event) => event.phase)).toContain(
            "quiescence-started",
          ),
        );
        // The abort reaches the transport only after an IPC round trip.
        rejectSend(new Error("AI_REQUEST_STOPPED_BY_USER"));
        await vi.waitFor(() => expect(mockAddMessage).toHaveBeenCalledOnce());
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(run.isSwitched()).toBe(false);

        persistence.resolve();
        await run.switching;
        await send;
        expect(run.isSwitched()).toBe(true);
        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
          "old-scope-persisted",
        ]);
        // Stop before any output persists only the user message.
        expect(mockAddMessage).toHaveBeenCalledOnce();
        expect(mockAddMessage.mock.calls[0]?.[1]).toBe("user");
      } finally {
        persistence.resolve();
        unsubscribe();
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
      }
    });

    it("traces Stop finalization before the stopped turn finishes persistence", async () => {
      Object.assign(globalThis, {
        [LIFECYCLE_TRACE_OPT_IN_KEY]: true,
      });
      const persistence = deferred<void>();
      mockAddMessage.mockImplementation(async () => {
        await persistence.promise;
        return msg1;
      });
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, _callbacks: StreamCallbacks) => () => {},
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      const events: LifecycleTraceEvent[] = [];
      const unsubscribe = subscribeLifecycleTrace((event) =>
        events.push(event),
      );
      const transition = beginLifecycleTransition({
        kind: "project",
        from: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-1",
        },
        to: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-2",
        },
      });
      transition.advance("quiescence-started");
      const deactivate = activateLifecycleTransition(transition);

      try {
        const send = useChatStore.getState().sendMessage("Stop target");
        await vi.waitFor(() =>
          expect(mockSendChatMessageStream).toHaveBeenCalledOnce(),
        );

        useChatStore.getState().stopGeneration();

        await vi.waitFor(() =>
          expect(events.map((event) => event.phase)).toContain(
            "old-stream-completed",
          ),
        );
        expect(events.map((event) => event.phase)).not.toContain(
          "old-scope-persisted",
        );
        expect(mockAddMessage).toHaveBeenCalledOnce();

        persistence.resolve();
        await send;

        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
          "old-scope-persisted",
        ]);
        expect(new Set(events.map((event) => event.transitionId))).toEqual(
          new Set([transition.transitionId]),
        );
        // Stop before any delta persists only the owned user message.
        expect(mockAddMessage).toHaveBeenCalledOnce();
      } finally {
        persistence.resolve();
        deactivate();
        unsubscribe();
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
      }
    });

    it("holds strict quiescence through natural stream completion and persistence", async () => {
      Object.assign(globalThis, {
        [LIFECYCLE_TRACE_OPT_IN_KEY]: true,
      });
      let callbacks: StreamCallbacks | undefined;
      const persistence = deferred<void>();
      mockAddMessage.mockImplementation(async () => {
        await persistence.promise;
        return msg1;
      });
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      const events: LifecycleTraceEvent[] = [];
      const unsubscribe = subscribeLifecycleTrace((event) =>
        events.push(event),
      );
      const transition = beginLifecycleTransition({
        kind: "project",
        from: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-1",
        },
        to: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-2",
        },
      });
      const providerEntered = deferred<void>();

      try {
        const send = useChatStore.getState().sendMessage("Natural completion");
        await vi.waitFor(() => expect(callbacks).toBeDefined());
        let flushSettled = false;
        const flushing = flushStrictQuiescence(
          chatQuiescenceDependencies({
            onScopedMutations: () => providerEntered.resolve(),
          }),
          { transition },
        ).then(() => {
          flushSettled = true;
        });

        await providerEntered.promise;
        expect(flushSettled).toBe(false);
        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
        ]);

        callbacks?.onTextDelta("late chunk");
        callbacks?.onDone({ stopReason: "end_turn" });
        await vi.waitFor(() =>
          expect(events.map((event) => event.phase)).toContain(
            "old-stream-completed",
          ),
        );
        expect(flushSettled).toBe(false);
        expect(events.map((event) => event.phase)).not.toContain(
          "old-scope-persisted",
        );

        persistence.resolve();
        await send;
        await flushing;

        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
          "old-scope-persisted",
        ]);
        expect(mockAddMessage).toHaveBeenCalledTimes(2);
      } finally {
        persistence.resolve();
        unsubscribe();
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
      }
    });

    it("holds workspace quiescence until first-response title persistence finishes", async () => {
      let callbacks: StreamCallbacks | undefined;
      const titleGeneration = deferred<string | null>();
      const titleUpdateWorkspacePaths: Array<string | null> = [];
      mockGenerateSessionTitle.mockReturnValueOnce(titleGeneration.promise);
      mockUpdateSessionTitleIfAutomatic.mockImplementationOnce(async () => {
        titleUpdateWorkspacePaths.push(
          getCurrentImeWorkspaceIdentity()?.path ?? null,
        );
        return true;
      });
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
      });

      const send = useChatStore
        .getState()
        .sendMessage("workspace-scoped title");
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      const providerEntered = deferred<void>();
      let switchSettled = false;
      const switching = flushStrictQuiescence(
        chatQuiescenceDependencies({
          onScopedMutations: () => providerEntered.resolve(),
        }),
      ).then(() => {
        setCurrentImeWorkspaceIdentity({
          path: "/workspace/next",
          openRevision: 2,
        });
        switchSettled = true;
      });

      try {
        await providerEntered.promise;
        callbacks?.onTextDelta("first response");
        callbacks?.onDone({ stopReason: "end_turn" });
        await send;
        await vi.waitFor(() =>
          expect(mockGenerateSessionTitle).toHaveBeenCalledOnce(),
        );
        await Promise.resolve();

        expect(switchSettled).toBe(false);

        titleGeneration.resolve("Scoped title");
        await switching;

        expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledWith(
          session1.id,
          "Scoped title",
        );
        expect(titleUpdateWorkspacePaths).toEqual([
          "/workspace/chat-store-test",
        ]);
        expect(useChatStore.getState().sessions[0]?.title).toBe("Scoped title");
      } finally {
        titleGeneration.resolve("Scoped title");
        await switching;
      }
    });

    it("keeps a partially persisted turn sticky across switches until retry succeeds", async () => {
      Object.assign(globalThis, {
        [LIFECYCLE_TRACE_OPT_IN_KEY]: true,
      });
      let callbacks: StreamCallbacks | undefined;
      const persistenceFailure = new Error("old-scope chat write failed");
      let assistantPersistenceAvailable = false;
      mockAddMessage.mockImplementation(async (_sessionId, role) => {
        if (role === "assistant" && !assistantPersistenceAvailable) {
          throw persistenceFailure;
        }
        return role === "user" ? msg1 : msg2;
      });
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      const events: LifecycleTraceEvent[] = [];
      const unsubscribe = subscribeLifecycleTrace((event) =>
        events.push(event),
      );
      const transitionInput = {
        kind: "project" as const,
        from: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-1",
        },
        to: {
          workspacePath: "/workspace/chat-store-test",
          workspaceOpenRevision: 1,
          projectId: "proj-2",
        },
      };
      const send = useChatStore
        .getState()
        .sendMessage("Persistence must veto the switch");
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      const lease = acquireQuiescenceLease("project-load", {
        transition: transitionInput,
      });
      const providerEntered = deferred<void>();
      let authorityCommitted = false;
      const switching = (async () => {
        await flushStrictQuiescence(
          chatQuiescenceDependencies({
            onScopedMutations: () => providerEntered.resolve(),
          }),
          { transition: lease.transition },
        );
        authorityCommitted = true;
        lease.transition?.advance("authority-commit");
      })();
      const sendFailure = expect(send).rejects.toMatchObject({
        name: "ChatTurnPersistenceError",
        cause: persistenceFailure,
      });
      const switchFailure = expect(switching).rejects.toMatchObject({
        name: "StrictQuiescenceError",
      });

      try {
        await providerEntered.promise;
        callbacks?.onTextDelta("completed but not durable");
        callbacks?.onDone({ stopReason: "end_turn" });

        await sendFailure;
        await switchFailure;

        expect(authorityCommitted).toBe(false);
        expect(
          events
            .filter(
              (event) => event.transitionId === lease.transition?.transitionId,
            )
            .map((event) => event.phase),
        ).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
        ]);
        expect(mockAddMessage.mock.calls.map((call) => call[1])).toEqual([
          "user",
          "assistant",
        ]);
      } finally {
        lease.release();
      }

      const secondLease = acquireQuiescenceLease("project-load", {
        transition: transitionInput,
      });
      try {
        await expect(
          flushStrictQuiescence(chatQuiescenceDependencies(), {
            transition: secondLease.transition,
          }),
        ).rejects.toMatchObject({ name: "StrictQuiescenceError" });
        expect(
          events
            .filter(
              (event) =>
                event.transitionId === secondLease.transition?.transitionId,
            )
            .map((event) => event.phase),
        ).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
        ]);
        expect(mockAddMessage.mock.calls.map((call) => call[1])).toEqual([
          "user",
          "assistant",
          "assistant",
        ]);
      } finally {
        secondLease.release();
      }

      assistantPersistenceAvailable = true;
      const thirdLease = acquireQuiescenceLease("project-load", {
        transition: transitionInput,
      });
      try {
        await expect(
          flushStrictQuiescence(chatQuiescenceDependencies(), {
            transition: thirdLease.transition,
          }),
        ).resolves.toBeUndefined();
        thirdLease.transition?.advance("authority-commit");
        expect(
          events
            .filter(
              (event) =>
                event.transitionId === thirdLease.transition?.transitionId,
            )
            .map((event) => event.phase),
        ).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
          "old-scope-persisted",
          "authority-commit",
        ]);
        expect(mockAddMessage.mock.calls.map((call) => call[1])).toEqual([
          "user",
          "assistant",
          "assistant",
          "assistant",
        ]);
      } finally {
        thirdLease.release();
        unsubscribe();
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
      }
    });

    it("保存の再試行のあいだも、途中で切れた返事の時刻は最初の試行と同じ", async () => {
      let assistantPersistenceAvailable = false;
      let transportCalls = 0;
      const assistantAttemptTimes: string[] = [];
      let durableAssistantTime: string | undefined;
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => {
          const createdAt = extra?.createdAt ?? "2026-07-30T00:00:00.000Z";
          if (role === "assistant" && content === "partial answer") {
            assistantAttemptTimes.push(createdAt);
            if (!assistantPersistenceAvailable) {
              // 試行のあいだに時刻が進むよう、少し待ってから失敗させる。
              await new Promise((resolve) => setTimeout(resolve, 5));
              throw new Error("assistant persistence unavailable");
            }
            durableAssistantTime = createdAt;
          }
          return {
            id: extra?.id ?? crypto.randomUUID(),
            sessionId,
            role,
            content,
            model: extra?.model ?? null,
            tokensIn: extra?.tokensIn ?? null,
            tokensOut: extra?.tokensOut ?? null,
            durationMs: extra?.durationMs ?? null,
            metadata: extra?.metadata ?? null,
            createdAt,
          };
        },
      );
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          transportCalls += 1;
          if (transportCalls === 1) {
            callbacks.onTextDelta("partial answer");
            callbacks.onDone({ stopReason: "max_tokens" });
          } else {
            callbacks.onTextDelta("answer 2");
            callbacks.onDone({ stopReason: "end_turn" });
          }
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });

      await expect(
        useChatStore.getState().sendMessage("question 1"),
      ).resolves.toBeUndefined();
      await expect(
        useChatStore.getState().sendMessage("question 2"),
      ).rejects.toMatchObject({ name: "ChatTurnPersistenceError" });
      assistantPersistenceAvailable = true;
      await expect(
        useChatStore.getState().sendMessage("question 3"),
      ).resolves.toBeUndefined();

      expect(assistantAttemptTimes.length).toBeGreaterThanOrEqual(2);
      expect(new Set(assistantAttemptTimes).size).toBe(1);
      expect(durableAssistantTime).toBe(assistantAttemptTimes[0]);
    });

    it("途中で切れた作り直しは、後ろに行がある元の返事の直後に並び、次の送信の履歴に入らない", async () => {
      const msg3: ChatMessage = {
        id: "msg-3",
        sessionId: "session-1",
        role: "user",
        content: "question 2",
        createdAt: "2025-01-01T00:00:02Z",
      };
      const savedRows: Array<{
        id: string;
        role: string;
        content: string;
        createdAt: string;
      }> = [];
      const sentHistories: string[] = [];
      let transportCalls = 0;
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => {
          const createdAt = extra?.createdAt ?? "2026-07-30T00:00:00.000Z";
          const id = extra?.id ?? crypto.randomUUID();
          savedRows.push({ id, role, content, createdAt });
          return {
            id,
            sessionId,
            role,
            content,
            model: extra?.model ?? null,
            tokensIn: extra?.tokensIn ?? null,
            tokensOut: extra?.tokensOut ?? null,
            durationMs: extra?.durationMs ?? null,
            metadata: extra?.metadata ?? null,
            createdAt,
          };
        },
      );
      mockSendChatMessageStream.mockImplementation(
        async (messages, _params, callbacks: StreamCallbacks) => {
          transportCalls += 1;
          sentHistories.push(JSON.stringify(messages));
          if (transportCalls === 1) {
            callbacks.onTextDelta("partial answer");
            callbacks.onDone({ stopReason: "max_tokens" });
          } else {
            callbacks.onTextDelta("answer 3");
            callbacks.onDone({ stopReason: "end_turn" });
          }
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2, msg3],
      });

      await useChatStore.getState().regenerate(msg2.id);

      const partial = useChatStore
        .getState()
        .messages.find((message) => message.content === "partial answer");
      expect(partial).toBeDefined();
      expect(Date.parse(partial!.createdAt)).toBeGreaterThan(
        Date.parse(msg2.createdAt),
      );
      expect(Date.parse(partial!.createdAt)).toBeLessThan(
        Date.parse(msg3.createdAt),
      );
      expect(
        useChatStore.getState().messages.map((message) => message.content),
      ).toEqual([msg1.content, msg2.content, "partial answer", msg3.content]);

      const stored = [
        msg1,
        msg2,
        msg3,
        ...savedRows.filter(
          (row) => row.role === "assistant" && row.content === "partial answer",
        ),
      ].sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
      );
      expect(stored.map((row) => row.content)).toEqual([
        msg1.content,
        msg2.content,
        "partial answer",
        msg3.content,
      ]);

      await useChatStore.getState().sendMessage("question 3");
      expect(sentHistories[1]).not.toContain("partial answer");
    });

    it("後ろの行との差が 1ms 以下で真ん中が取れない途中の返事は、同じ時刻になっても送信の履歴に入らない", async () => {
      const msg3: ChatMessage = {
        id: "msg-3",
        sessionId: "session-1",
        role: "user",
        content: "question 2",
        createdAt: "2025-01-01T00:00:01.001Z",
      };
      const sentHistories: string[] = [];
      let transportCalls = 0;
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => {
          const createdAt = extra?.createdAt ?? "2026-07-30T00:00:00.000Z";
          return {
            id: extra?.id ?? crypto.randomUUID(),
            sessionId,
            role,
            content,
            model: extra?.model ?? null,
            tokensIn: extra?.tokensIn ?? null,
            tokensOut: extra?.tokensOut ?? null,
            durationMs: extra?.durationMs ?? null,
            metadata: extra?.metadata ?? null,
            createdAt,
          };
        },
      );
      mockSendChatMessageStream.mockImplementation(
        async (messages, _params, callbacks: StreamCallbacks) => {
          transportCalls += 1;
          sentHistories.push(JSON.stringify(messages));
          if (transportCalls === 3) {
            callbacks.onTextDelta("answer 3");
            callbacks.onDone({ stopReason: "end_turn" });
          } else {
            callbacks.onTextDelta(`partial ${transportCalls}`);
            callbacks.onDone({ stopReason: "max_tokens" });
          }
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2, msg3],
      });

      await useChatStore.getState().regenerate(msg2.id);
      await useChatStore.getState().regenerate(msg2.id);
      await useChatStore.getState().sendMessage("question 3");

      expect(transportCalls).toBe(3);
      const last = sentHistories.at(-1) ?? "";
      expect(last).toContain("question 3");
      expect(last).not.toContain("partial 1");
      expect(last).not.toContain("partial 2");
    });

    it("途中で切れた作り直しは、後ろに行が無い元の返事なら、並びの最後に残る", async () => {
      const savedRows: Array<{
        role: string;
        content: string;
        createdAt: string;
      }> = [];
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => {
          const createdAt = extra?.createdAt ?? "2026-07-30T00:00:00.000Z";
          savedRows.push({ role, content, createdAt });
          return {
            id: extra?.id ?? crypto.randomUUID(),
            sessionId,
            role,
            content,
            model: extra?.model ?? null,
            tokensIn: extra?.tokensIn ?? null,
            tokensOut: extra?.tokensOut ?? null,
            durationMs: extra?.durationMs ?? null,
            metadata: extra?.metadata ?? null,
            createdAt,
          };
        },
      );
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          callbacks.onTextDelta("partial answer");
          callbacks.onDone({ stopReason: "max_tokens" });
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
      });

      await useChatStore.getState().regenerate(msg2.id);

      const messages = useChatStore.getState().messages;
      expect(messages.map((message) => message.content)).toEqual([
        msg1.content,
        msg2.content,
        "partial answer",
      ]);
      const partial = messages[2]!;
      expect(partial.createdAt > msg2.createdAt).toBe(true);
      expect(
        savedRows.some(
          (row) => row.role === "assistant" && row.content === "partial answer",
        ),
      ).toBe(true);
    });

    it("retries an older completed turn before accepting the next send", async () => {
      let assistantPersistenceAvailable = false;
      let transportCalls = 0;
      const durableMessages: Array<{
        role: string;
        content: string;
        createdAt: string;
      }> = [];
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => {
          const createdAt = extra?.createdAt ?? "2026-07-30T00:00:00.000Z";
          if (
            role === "assistant" &&
            content === "answer 1" &&
            !assistantPersistenceAvailable
          ) {
            throw new Error("assistant persistence unavailable");
          }
          durableMessages.push({ role, content, createdAt });
          return {
            id: extra?.id ?? crypto.randomUUID(),
            sessionId,
            role,
            content,
            model: extra?.model ?? null,
            tokensIn: extra?.tokensIn ?? null,
            tokensOut: extra?.tokensOut ?? null,
            durationMs: extra?.durationMs ?? null,
            metadata: extra?.metadata ?? null,
            createdAt,
          };
        },
      );
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          transportCalls += 1;
          callbacks.onTextDelta(`answer ${transportCalls}`);
          callbacks.onDone({ stopReason: "end_turn" });
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });

      try {
        // Outside a destructive lifecycle, the completed turn reports its
        // error in Chat state while the retry record remains sticky.
        await expect(
          useChatStore.getState().sendMessage("question 1"),
        ).resolves.toBeUndefined();
        expect(transportCalls).toBe(1);
        expect(mockReserveChatMessageAdds).toHaveBeenCalledOnce();
        expect(tryAcquireChatAnchorDeletionLease()).toBeNull();
        const firstReservation =
          mockReserveChatMessageAdds.mock.results[0]?.value;
        expect(firstReservation?.commit).not.toHaveBeenCalled();
        expect(firstReservation?.discard).not.toHaveBeenCalled();

        await expect(
          useChatStore.getState().sendMessage("question 2"),
        ).rejects.toMatchObject({ name: "ChatTurnPersistenceError" });
        expect(transportCalls).toBe(1);
        expect(firstReservation?.commit).not.toHaveBeenCalled();
        expect(
          mockAddMessage.mock.calls.filter((call) => call[2] === "question 2"),
        ).toHaveLength(0);

        assistantPersistenceAvailable = true;
        await expect(
          useChatStore.getState().sendMessage("question 2"),
        ).resolves.toBeUndefined();

        expect(transportCalls).toBe(2);
        expect(
          durableMessages.map(({ role, content }) => ({ role, content })),
        ).toEqual([
          { role: "user", content: "question 1" },
          { role: "assistant", content: "answer 1" },
          { role: "user", content: "question 2" },
          { role: "assistant", content: "answer 2" },
        ]);
        expect(
          mockReserveChatMessageAdds.mock.calls.flatMap(([events]) =>
            events.map((event) => ({
              projectId: event.projectId,
              role: event.role,
              text: event.text,
            })),
          ),
        ).toEqual([
          { projectId: "proj-1", role: "user", text: "question 1" },
          { projectId: "proj-1", role: "assistant", text: "answer 1" },
          { projectId: "proj-1", role: "user", text: "question 2" },
          { projectId: "proj-1", role: "assistant", text: "answer 2" },
        ]);
        expect(firstReservation?.commit).toHaveBeenCalledOnce();
        const secondReservation =
          mockReserveChatMessageAdds.mock.results[1]?.value;
        expect(secondReservation?.commit).toHaveBeenCalledOnce();
        expect(firstReservation?.discard).not.toHaveBeenCalled();
        expect(secondReservation?.discard).not.toHaveBeenCalled();
        expect(
          mockAddMessage.mock.calls.every(
            (call) => call[3]?.recordTimelapse === false,
          ),
        ).toBe(true);
        expect(durableMessages.map((message) => message.createdAt)).toEqual(
          [...durableMessages].map((message) => message.createdAt).sort(),
        );
        const deletionAfterRetry = tryAcquireChatAnchorDeletionLease();
        expect(deletionAfterRetry).not.toBeNull();
        deletionAfterRetry?.release();
      } finally {
        mockAddMessage.mockReset();
        mockSendChatMessageStream.mockReset();
      }
    });

    it("blocks Chat history and Session mutations while a completed turn is pending", async () => {
      mockStreamResponse("unsaved answer");
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => {
          if (role === "assistant") {
            throw new Error("assistant persistence unavailable");
          }
          return {
            id: extra?.id ?? crypto.randomUUID(),
            sessionId,
            role,
            content,
            createdAt: extra?.createdAt ?? "2026-07-30T00:00:00.000Z",
          };
        },
      );
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
      });

      try {
        await expect(
          useChatStore.getState().sendMessage("question 1"),
        ).resolves.toBeUndefined();
        const before = useChatStore.getState();
        const pendingUser = before.messages.find(
          (message) => message.role === "user",
        );
        const pendingAssistant = before.messages.find(
          (message) => message.role === "assistant",
        );
        expect(pendingUser).toBeDefined();
        expect(pendingAssistant).toBeDefined();
        vi.mocked(chatApi.deleteMessage).mockClear();
        mockDeleteSession.mockClear();
        mockListMessages.mockClear();

        await useChatStore.getState().deleteMessage(pendingUser?.id ?? "");
        const editResult = useChatStore
          .getState()
          .editUserMessage(pendingUser?.id ?? "");
        await useChatStore.getState().selectSession(session2.id);
        await useChatStore.getState().deleteSession(session1.id);
        useChatStore.getState().setChatScope("project");
        useChatStore
          .getState()
          .syncInsertedToEditorMetadata(pendingAssistant?.id ?? "");

        const after = useChatStore.getState();
        expect(editResult).toEqual({ content: "" });
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        expect(chatApi.deleteMessages).not.toHaveBeenCalled();
        expect(mockDeleteSession).not.toHaveBeenCalled();
        expect(mockListMessages).not.toHaveBeenCalled();
        expect(after.activeSessionId).toBe(before.activeSessionId);
        expect(after.messages).toEqual(before.messages);
        expect(after.chatScope).toBe(before.chatScope);
        expect(toast.error).toHaveBeenCalledWith(
          expect.stringContaining("保存待ち"),
        );
      } finally {
        mockAddMessage.mockReset();
        mockSendChatMessageStream.mockReset();
      }
    });

    it("traces a turn that settles after lease acquisition but before strict flush", async () => {
      Object.assign(globalThis, {
        [LIFECYCLE_TRACE_OPT_IN_KEY]: true,
      });
      let callbacks: StreamCallbacks | undefined;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      const events: LifecycleTraceEvent[] = [];
      const unsubscribe = subscribeLifecycleTrace((event) =>
        events.push(event),
      );
      const send = useChatStore
        .getState()
        .sendMessage("Flush entry before completion");
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      const lease = acquireQuiescenceLease("project-load", {
        transition: {
          kind: "project",
          from: {
            workspacePath: "/workspace/chat-store-test",
            workspaceOpenRevision: 1,
            projectId: "proj-1",
          },
          to: {
            workspacePath: "/workspace/chat-store-test",
            workspaceOpenRevision: 1,
            projectId: "proj-2",
          },
        },
      });

      try {
        callbacks?.onTextDelta("completed before flush");
        callbacks?.onDone({ stopReason: "end_turn" });
        await send;

        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
          "old-scope-persisted",
        ]);

        await flushStrictQuiescence(chatQuiescenceDependencies(), {
          transition: lease.transition,
        });
        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
          "old-scope-persisted",
        ]);
      } finally {
        lease.release();
        unsubscribe();
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
      }
    });

    it.each(["eos", "tool_use", "missing_terminal"])(
      "%s の本文だけを題名生成と次の送信に使う",
      async (stopReason) => {
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
        });
        mockGenerateSessionTitle.mockResolvedValueOnce("題名");
        mockUpdateSessionTitleIfAutomatic.mockResolvedValueOnce(true);
        mockStreamResponse("受信した本文", { stopReason });
        await useChatStore.getState().sendMessage("質問");
        expect(mockGenerateSessionTitle.mock.calls[0]?.slice(0, 2)).toEqual([
          "質問",
          "受信した本文",
        ]);
        await vi.waitFor(() =>
          expect(useChatStore.getState().sessions[0]?.title).toBe("題名"),
        );
        const copy = await useChatStore
          .getState()
          .buildPromptForCopy("次の質問");
        expect(copy.split("\n\n---\n\n").slice(-3)).toEqual([
          "[user]\n質問",
          "[assistant]\n受信した本文",
          "[user]\n次の質問",
        ]);
        mockStreamResponse("次の返答");
        await useChatStore.getState().sendMessage("次の質問");
        expect(
          mockSendChatMessageStream.mock.calls
            .at(-1)?.[0]
            .filter((m) => m.role === "assistant"),
        ).toEqual([{ role: "assistant", content: "受信した本文" }]);
      },
    );

    it.each([
      "eos",
      "tool_use",
      "error",
      "missing_terminal",
      "length",
      "max_tokens",
      "stopped",
    ])(
      "再生成が %s のときは両方を残し、次の送信には元の返答だけを使う",
      async (stopReason) => {
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [msg1, msg2],
        });
        mockStreamResponse("別の返答", { stopReason });
        await useChatStore.getState().regenerate(msg2.id);
        expect(useChatStore.getState().messages.map((m) => m.content)).toEqual([
          msg1.content,
          msg2.content,
          "別の返答",
        ]);
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        mockStreamResponse("次の返答");
        await useChatStore.getState().sendMessage("次の質問");
        expect(
          mockSendChatMessageStream.mock.calls
            .at(-1)?.[0]
            .filter((m) => m.role === "assistant"),
        ).toEqual([{ role: "assistant", content: msg2.content }]);
      },
    );

    it.each([
      ["通常送信", null, "", "missing_terminal"],
      ["再生成", null, "", "missing_terminal"],
      ["再生成", "null", "", "missing_terminal"],
      ["再生成", "", "", "missing_terminal"],
      ["再生成", null, "data: [DONE]", "end_turn"],
      [
        "再生成",
        null,
        'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: {"choices":[{"delta":{"content":"追加"}}]}\n\ndata: {"error":{}}',
        "missing_terminal",
      ],
      [
        "再生成",
        null,
        'data: {"choices":[{"finish_reason":"future_reason"}]}\n\ndata: [DONE]',
        "future_reason",
      ],
    ] as const)(
      "互換 SSE の%sで本文を保存し、正常終了したときだけ元の返答を置き換える（finish_reason=%j、末尾=%j、%s）",
      async (operation, reason, terminal, stopReason) => {
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [msg1, msg2],
        });
        const { createBrowserAiTransport } = await import("@/lib/browser-ai");
        const frame = JSON.stringify({
          choices: [{ delta: { content: "受信した" }, finish_reason: reason }],
        });
        const fetch = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            new Response(
              `data: ${frame}\n\ndata: {"choices":[{"delta":{"content":"本文"}}]}\n\n${terminal}`,
              { headers: { "content-type": "text/event-stream" } },
            ),
          );
        onTestFinished(() => {
          fetch.mockRestore();
        });
        const done = vi.fn();
        mockSendChatMessageStream.mockImplementationOnce(
          async (messages, _params, callbacks) => {
            await createBrowserAiTransport().stream?.(
              {
                operation: "chat",
                streamId: "compat-stream",
                provider: "openai-compatible",
                baseUrl: "http://localhost:1234/v1",
                model: "test",
                messages,
              },
              {
                text: callbacks.onTextDelta,
                done: (info) => {
                  done(info);
                  callbacks.onDone(info);
                },
              },
            );
            return () => {};
          },
        );

        if (operation === "再生成")
          await useChatStore.getState().regenerate(msg2.id);
        else await useChatStore.getState().sendMessage("次の質問");

        const { messages, isStreaming, error } = useChatStore.getState();
        expect(error).toBeNull();
        expect(isStreaming).toBe(false);
        if (stopReason === "end_turn") {
          expect(chatApi.deleteMessage).toHaveBeenCalledExactlyOnceWith(
            msg2.id,
          );
          expect(messages.some((message) => message.id === msg2.id)).toBe(
            false,
          );
        } else {
          expect(chatApi.deleteMessage).not.toHaveBeenCalled();
          expect(messages).toContainEqual(msg2);
        }
        expect(done).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ stopReason }),
        );
        const saved = mockAddMessage.mock.calls.find(
          ([, role]) => role === "assistant",
        );
        expect(saved).toEqual([
          session1.id,
          "assistant",
          "受信した本文",
          expect.objectContaining({ id: messages.at(-1)?.id }),
        ]);
        const metadata =
          stopReason === "missing_terminal"
            ? JSON.stringify({ missing_terminal: true })
            : stopReason === "future_reason"
              ? JSON.stringify({ stop_reason: "other" })
              : undefined;
        expect(saved?.[3]?.metadata).toBe(metadata);
        expect(messages.at(-1)?.metadata ?? undefined).toBe(metadata);
        expect(messages.at(-1)?.content).toBe("受信した本文");
      },
    );

    it.each([
      ["codex", "app-server", "completed", false],
      ["opencode", "exec", "stop", false],
      ["codex", "exec", "end_turn", false],
      ["claude", "exec", "end_turn", false],
      ["claude", "exec", "stop_sequence", false],
      ["claude", "exec", "end_turn", true],
      ["claude", "exec", "stop_sequence", true],
      ["claude", "exec", "completed", true],
      ["claude", "exec", "stop", true],
    ] as const)(
      "%s (%s) の再生成は正常終了時だけ保存後に元の返答を置き換える（%s、is_error=%s）",
      async (kind, codexTransport, stopReason, isError) => {
        const previous = useAiSettingsStore.getState().settings;
        onTestFinished(() =>
          useAiSettingsStore.setState({ settings: previous }),
        );
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "cli",
            model: "test",
            cli: { kind, binaryPath: kind, model: "test", codexTransport },
          },
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [msg1, msg2],
        });
        const text = isError ? "API Error: 400" : "新しい返答";
        const finish = (callbacks: StreamCallbacks) => {
          callbacks.onTextDelta(text);
          if (kind === "claude") {
            const [result] = createCliLineAdapter(kind).parseLine(
              JSON.stringify({
                type: "result",
                is_error: isError,
                stop_reason: stopReason,
              }),
            );
            assert(result?.type === "done");
            callbacks.onDone({ stopReason: result.stopReason });
          } else {
            callbacks.onDone({ stopReason });
          }
          return () => {};
        };
        if (codexTransport === "app-server") {
          mockSendCodexAppTurn.mockImplementationOnce(async (_, callbacks) =>
            finish(callbacks),
          );
        } else {
          const send = vi
            .spyOn(await import("./cliApi"), "sendCliChatStream")
            .mockImplementationOnce(async (_, _context, callbacks) =>
              finish(callbacks),
            );
          onTestFinished(() => {
            send.mockRestore();
          });
        }

        await useChatStore.getState().regenerate(msg2.id);

        const { messages, error } = useChatStore.getState();
        expect(error).toBeNull();
        const reply = messages.at(-1);
        expect(reply?.content).toBe(text);
        const saved = mockAddMessage.mock.calls.findIndex(
          ([, role]) => role === "assistant",
        );
        expect(mockAddMessage.mock.calls[saved]).toEqual([
          session1.id,
          "assistant",
          text,
          expect.objectContaining({ id: reply?.id }),
        ]);
        const metadata = mockAddMessage.mock.calls[saved][3]?.metadata;
        expect(reply?.metadata ?? undefined).toBe(metadata);
        expect(JSON.parse(metadata ?? "{}")).toEqual(
          codexTransport === "app-server"
            ? {
                runtime: "codex-app-server",
                usage_source: "app-server",
                stop_reason: stopReason,
              }
            : isError
              ? { runtime_error: "error" }
              : {},
        );
        if (isError) {
          expect(chatApi.deleteMessage).not.toHaveBeenCalled();
          expect(messages).toContainEqual(msg2);
          return;
        }
        expect(chatApi.deleteMessage).toHaveBeenCalledExactlyOnceWith(msg2.id);
        expect(mockAddMessage.mock.invocationCallOrder[saved]).toBeLessThan(
          vi.mocked(chatApi.deleteMessage).mock.invocationCallOrder[0],
        );
        expect(messages.some((message) => message.id === msg2.id)).toBe(false);
      },
    );

    it.each([
      "error",
      "length",
      "max_tokens",
      "stopped",
      "missing_terminal",
      "tool_use",
      "tool_calls",
      "tool-calls",
      "function_call",
      "content_filter",
      "content-filter",
      "model_context_window_exceeded",
      "schema_enforcement_failed",
      "pause_turn",
      "refusal",
      "interrupted",
      "cancelled",
      "canceled",
      "failed",
      "other",
      "future_reason",
      "",
      " ",
      "null",
      null,
      undefined,
    ])(
      "再生成が %j で終わったときは元の返答と受信した本文を残す",
      async (stopReason) => {
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [msg1, msg2],
        });
        // 型契約に反して終了理由が欠けた通知でも、元の行を消さない。
        mockStreamResponse("途中の返答", { stopReason: stopReason as string });

        await useChatStore.getState().regenerate(msg2.id);

        const { messages } = useChatStore.getState();
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        expect(messages).toContainEqual(msg2);
        expect(messages.at(-1)?.content).toBe("途中の返答");
        const metadata = mockAddMessage.mock.calls.find(
          ([, role]) => role === "assistant",
        )?.[3]?.metadata;
        expect(messages.at(-1)?.metadata ?? undefined).toBe(metadata);
        if (stopReason === "length" || stopReason === "max_tokens") {
          expect(metadata).toBe(JSON.stringify({ output_truncated: true }));
        } else if (
          stopReason === "stopped" ||
          stopReason === "missing_terminal"
        ) {
          expect(metadata).toBe(JSON.stringify({ [stopReason]: true }));
        } else if (stopReason === "error") {
          expect(metadata).toBe(JSON.stringify({ runtime_error: "error" }));
        } else if (!stopReason?.trim() || stopReason === "null") {
          expect(metadata).toBe(JSON.stringify({ missing_terminal: true }));
        } else {
          expect(metadata).toBe(JSON.stringify({ stop_reason: "other" }));
        }
        expect(mockAddMessage).toHaveBeenCalledWith(
          session1.id,
          "assistant",
          "途中の返答",
          expect.objectContaining({ id: messages.at(-1)?.id }),
        );
      },
    );

    it("deletes a regenerated answer only after its replacement persists", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
      });
      mockStreamResponse("置き換え回答");

      await useChatStore.getState().sendMessage("こんにちは", undefined, {
        _replaceAssistantMessageId: msg2.id,
      });

      const assistantPersistCallIndex = mockAddMessage.mock.calls.findIndex(
        (call) => call[1] === "assistant" && call[2] === "置き換え回答",
      );
      expect(assistantPersistCallIndex).toBeGreaterThanOrEqual(0);
      expect(chatApi.deleteMessage).toHaveBeenCalledWith(msg2.id);
      expect(
        mockAddMessage.mock.invocationCallOrder[assistantPersistCallIndex],
      ).toBeLessThan(
        vi.mocked(chatApi.deleteMessage).mock.invocationCallOrder[0],
      );
      expect(
        useChatStore
          .getState()
          .messages.some((message) => message.id === msg2.id),
      ).toBe(false);
      expect(
        useChatStore
          .getState()
          .messages.some((message) => message.content === "置き換え回答"),
      ).toBe(true);
    });

    it("keeps both answers when replacement cleanup fails", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
      });
      mockStreamResponse("新しい回答");
      vi.mocked(chatApi.deleteMessage).mockRejectedValueOnce(
        new Error("cleanup failed"),
      );

      await useChatStore.getState().sendMessage("こんにちは", undefined, {
        _replaceAssistantMessageId: msg2.id,
      });

      const contents = useChatStore
        .getState()
        .messages.map((message) => message.content);
      expect(contents).toContain(msg2.content);
      expect(contents).toContain("新しい回答");
      expect(toast.error).toHaveBeenCalledOnce();
    });

    it("keeps the old answer when authority changes during replacement generation", async () => {
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        messages: [msg1, msg2],
      });
      let streamCallbacks: StreamCallbacks | undefined;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          streamCallbacks = callbacks;
          return () => {};
        },
      );

      const replacement = useChatStore
        .getState()
        .sendMessage("こんにちは", undefined, {
          _replaceAssistantMessageId: msg2.id,
        });
      await vi.waitFor(() => expect(streamCallbacks).toBeDefined());

      const session2Message: ChatMessage = {
        ...msg1,
        id: "session-2-message",
        sessionId: session2.id,
      };
      useChatStore.setState({
        activeSessionId: session2.id,
        messages: [session2Message],
      });
      streamCallbacks?.onDone({ stopReason: "end_turn" });
      await replacement;

      expect(chatApi.deleteMessage).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([session2Message]);
    });

    it("advances a completed Codex App Server turn only after both messages persist", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        agentMode: false,
        ragEnabled: false,
      });
      mockSendCodexAppTurn.mockImplementation(async (_payload, callbacks) => {
        callbacks.onTurnStarted?.({
          threadId: "codex-thread-1",
          turnId: "codex-turn-1",
        });
        callbacks.onTextDelta("App Server 応答");
        callbacks.onDone({ stopReason: "completed" });
        return () => {};
      });
      mockAdvanceCodexHistoryRevision.mockResolvedValue({
        status: "advanced",
      });

      await useChatStore.getState().sendMessage("App Server 質問");

      expect(mockAddMessage).toHaveBeenCalledTimes(2);
      const startPayload = mockSendCodexAppTurn.mock.calls[0]?.[0];
      expect(startPayload).toBeDefined();
      expect(mockAdvanceCodexHistoryRevision).toHaveBeenCalledWith({
        projectId: "proj-1",
        sessionId: "session-1",
        grimodexTurnId: startPayload?.grimodexTurnId,
        codexThreadId: "codex-thread-1",
        codexTurnId: "codex-turn-1",
        expectedHistoryRevision: startPayload?.historyRevision,
        nextHistoryRevision: expect.any(String),
      });
      expect(mockAddMessage.mock.invocationCallOrder.at(-1)).toBeLessThan(
        mockAdvanceCodexHistoryRevision.mock.invocationCallOrder[0] ?? 0,
      );
      expect(
        mockAdvanceCodexHistoryRevision.mock.calls[0]?.[0].nextHistoryRevision,
      ).not.toBe(startPayload?.historyRevision);
      useAiSettingsStore.setState({ settings: null });
    });

    it("Codex の返事中に HTTP に切り替えても、切替先に題名を送らない", async () => {
      const { settings } = useAiSettingsStore.getState();
      const { activeWorkspacePath } = useWorkspaceStore.getState();
      onTestFinished(registerChatTurnContextFixture());
      onTestFinished(() => {
        vi.unstubAllGlobals();
        useAiSettingsStore.setState({ settings });
        useWorkspaceStore.setState({ activeWorkspacePath });
      });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/workspace/chat-store-test",
      });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        ragEnabled: false,
      });
      const bridge = installChatCaptureBridge(async () => ({
        ok: true,
        value: {},
      }));
      mockGenerateSessionTitle.mockImplementationOnce(generateSessionTitle);
      mockSendCodexAppTurn.mockImplementationOnce(async (_, stream) => {
        stream.onTextDelta("返事");
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openai",
            model: "gpt-4o",
          },
        });
        stream.onDone({ stopReason: "completed" });
        return () => {};
      });
      await useChatStore.getState().sendMessage("質問");
      expect(mockSendCodexAppTurn).toHaveBeenCalledOnce();
      expect(mockGenerateSessionTitle).toHaveBeenCalledOnce();
      await mockGenerateSessionTitle.mock.results[0]!.value;
      expect(bridge.mock.calls.map(([cmd]) => cmd)).not.toContain(
        "send_chat_message",
      );
      expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledExactlyOnceWith(
        session1.id,
        "質問",
      );
    });

    it.each([
      ["policy", "during reply"],
      ["license", "during reply"],
      ["policy", "after title generation"],
      ["license", "after title generation"],
      ["allowed", "completed"],
      ["allowed", "user stop"],
      ["題の同期の失敗", "completed"],
      ["題名ロールなし", "completed"],
    ])("Codex title IPC: %s / %s", async (cause, timing) => {
      const { useLicenseStore } = await import("@/features/license/store");
      const { useSettingsStore } =
        await import("@/features/settings/settingsStore");
      onTestFinished(registerChatTurnContextFixture());
      const actual = await vi.importActual<typeof codexAppApi>("./codexAppApi");
      const sync = vi.mocked(codexAppApi.setCodexSessionThreadName);
      const syncFailed = cause === "題の同期の失敗";
      if (syncFailed)
        sync.mockRejectedValueOnce(new Error("CLI_CODEX_SIGN_IN_REQUIRED"));
      else sync.mockImplementationOnce(actual.setCodexSessionThreadName);
      const previousLicense = useLicenseStore.getState();
      const { cache } = useSettingsStore.getState();
      const { settings } = useAiSettingsStore.getState();
      onTestFinished(() => {
        useLicenseStore.setState(previousLicense);
        useSettingsStore.setState({ cache });
        useAiSettingsStore.setState({ settings });
      });
      useSettingsStore.setState({
        cache: {
          ...cache,
          "aiModel.role.cheap": cause === "題名ロールなし" ? "" : "gpt-4o-mini",
          "aiModel.roleProviders": JSON.stringify({
            cheap: { provider: "openai" },
          }),
        },
      });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        ragEnabled: false,
      });
      const revoke = () => {
        if (cause === "policy") disableProjectChat();
        if (cause === "license")
          useLicenseStore.setState({
            licensingEnabled: true,
            status: "revoked",
          });
      };
      const checkTitle = observeSessionTitleIpc();
      mockUpdateSessionTitleIfAutomatic.mockImplementationOnce(async () => {
        if (timing === "after title generation") revoke();
        return true;
      });
      mockSendCodexAppTurn.mockImplementationOnce(
        async (_payload, callbacks) => {
          if (syncFailed) vi.spyOn(callbacks, "onError");
          callbacks.onTextDelta("Codex response");
          if (timing === "during reply") revoke();
          if (timing === "user stop") useChatStore.getState().stopGeneration();
          else callbacks.onDone({ stopReason: "completed" });
          return () => {};
        },
      );

      const question = "Codex question longer than thirty characters";
      await useChatStore.getState().sendMessage(question);
      const generated = timing !== "during reply" && cause !== "題名ロールなし";
      const bridge = await checkTitle(generated, question.slice(0, 30));
      if (generated) {
        expect(bridge).toHaveBeenCalledWith(
          "send_chat_message",
          expect.objectContaining({ provider: "openai", model: "gpt-4o-mini" }),
        );
      }
      // The store starts sync without awaiting it. Wait for the real IPC decision.
      await vi.waitFor(() =>
        expect(sync.mock.settledResults[0]?.type).toBe(
          syncFailed ? "rejected" : "fulfilled",
        ),
      );
      if (syncFailed) {
        expect(useChatStore.getState().messages.at(-1)?.content).toBe(
          "Codex response",
        );
        expect(
          mockSendCodexAppTurn.mock.calls[0][1].onError,
        ).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
        expect(toast.warning).not.toHaveBeenCalled();
      }
      expect(useChatStore.getState().sessions[0]?.title).toBe(
        generated ? "generated title" : question.slice(0, 30),
      );
      const names = bridge.mock.calls.filter(
        ([cmd]) => cmd === "codex_app_set_thread_name",
      );
      const canSync = cause === "allowed" || cause === "題名ロールなし";
      expect(names).toHaveLength(canSync ? 1 : 0);
      if (canSync) {
        expect(names[0]?.[1]).toEqual({
          projectId: "proj-1",
          sessionId: session1.id,
          expectedWorkspacePath: "/workspace/chat-store-test",
          name: generated ? "generated title" : question.slice(0, 30),
        });
      }
    });

    it.each([
      "ロールなし",
      "ロールなしの Codex exec",
      "既定を変更",
      "題名ロールを変更",
      "題名ロールを後から追加",
    ])(
      "CLI は開始時の題名ロール以外には送らず、生成できなければ仮題を付ける（%s）",
      async (change) => {
        onTestFinished(registerChatTurnContextFixture());
        const cliApi = await import("./cliApi");
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        const { cache } = useSettingsStore.getState();
        const { settings } = useAiSettingsStore.getState();
        const { activeWorkspacePath } = useWorkspaceStore.getState();
        const setRole = (provider: string) =>
          useSettingsStore.setState({
            cache: {
              ...cache,
              "aiModel.role.cheap": "title-model",
              "aiModel.roleProviders": JSON.stringify({ cheap: { provider } }),
            },
          });
        if (change === "既定を変更" || change === "題名ロールを変更")
          setRole("openai");
        const send = vi
          .spyOn(cliApi, "sendCliChatStream")
          .mockImplementation(async (_, _context, stream) => {
            stream.onTextDelta("返事");
            if (change === "既定を変更") {
              useAiSettingsStore.setState({ settings: DEFAULT_AI_SETTINGS });
            } else if (change.startsWith("題名ロール")) setRole("anthropic");
            stream.onDone({ stopReason: "end_turn" });
            return () => {};
          });
        onTestFinished(() => {
          send.mockRestore();
          vi.unstubAllGlobals();
          useSettingsStore.setState({ cache });
          useAiSettingsStore.setState({ settings });
          useWorkspaceStore.setState({ activeWorkspacePath });
        });
        useWorkspaceStore.setState({
          activeWorkspacePath: "/workspace/chat-store-test",
        });
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "cli",
            cli:
              change === "ロールなしの Codex exec"
                ? {
                    kind: "codex",
                    binaryPath: "codex",
                    model: "gpt-5",
                    codexTransport: "exec",
                  }
                : { kind: "claude", binaryPath: "claude", model: "sonnet" },
          },
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          agentMode: false,
          ragEnabled: false,
        });
        mockGenerateSessionTitle.mockImplementationOnce(generateSessionTitle);
        mockUpdateSessionTitleIfAutomatic.mockResolvedValueOnce(true);
        const bridge = installChatCaptureBridge(async () => ({
          ok: true,
          value: {
            blocks: [{ type: "text", content: "題" }],
            stopReason: "end_turn",
          },
        }));
        await useChatStore.getState().sendMessage("質問");
        expect(send).toHaveBeenCalledOnce();
        expect(mockGenerateSessionTitle).toHaveBeenCalledOnce();
        const generated = await mockGenerateSessionTitle.mock.results[0]!.value;
        const titles = bridge.mock.calls.filter(
          ([cmd]) => cmd === "send_chat_message",
        );
        if (change === "既定を変更") {
          expect(titles).toEqual([
            [
              "send_chat_message",
              expect.objectContaining({
                provider: "openai",
                model: "title-model",
              }),
            ],
          ]);
        } else {
          expect(titles).toEqual([]);
          expect(generated).toBeNull();
          expect(
            mockUpdateSessionTitleIfAutomatic,
          ).toHaveBeenCalledExactlyOnceWith(session1.id, "質問");
          await vi.waitFor(() =>
            expect(useChatStore.getState().sessions[0]?.title).toBe("質問"),
          );
        }
      },
    );

    it("does not publish a generated title after a manual rename wins during Codex generation", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        agentMode: false,
        ragEnabled: false,
      });
      const titleGeneration = deferred<string | null>();
      const manualSession = {
        ...session1,
        title: "Manual title",
        titleManual: 1,
      };
      mockGenerateSessionTitle.mockReturnValueOnce(titleGeneration.promise);
      mockUpdateSessionTitleIfAutomatic.mockResolvedValueOnce(false);
      mockSendCodexAppTurn.mockImplementationOnce(
        async (_payload, callbacks) => {
          callbacks.onTurnStarted?.({
            threadId: "codex-title-race",
            turnId: "codex-title-race-turn",
          });
          callbacks.onTextDelta("Codex response");
          callbacks.onDone({ stopReason: "completed" });
          return () => {};
        },
      );
      mockAdvanceCodexHistoryRevision.mockResolvedValueOnce({
        status: "advanced",
      });

      try {
        const send = useChatStore.getState().sendMessage("Codex question");
        await send;
        await vi.waitFor(() =>
          expect(mockGenerateSessionTitle).toHaveBeenCalledOnce(),
        );

        await chatApi.updateSessionTitle(session1.id, manualSession.title);
        useChatStore.setState({ sessions: [manualSession] });
        titleGeneration.resolve("Stale generated title");
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledWith(
          session1.id,
          "Stale generated title",
        );
        expect(useChatStore.getState().sessions).toEqual([manualSession]);
        expect(codexAppApi.setCodexSessionThreadName).not.toHaveBeenCalled();
      } finally {
        titleGeneration.resolve("Stale generated title");
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("does not publish or sync a generated Codex title when a manual rename commits before session reload", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        agentMode: false,
        ragEnabled: false,
      });
      const titleGeneration = deferred<string | null>();
      const titleUpdate = deferred<boolean>();
      const persistedRead = deferred<ChatSession | null>();
      const persistedReadStarted = deferred<void>();
      const manualSession = {
        ...session1,
        title: "Manual title during IPC",
        titleManual: 1,
      };
      mockGenerateSessionTitle.mockReturnValueOnce(titleGeneration.promise);
      mockUpdateSessionTitleIfAutomatic.mockReturnValueOnce(
        titleUpdate.promise,
      );
      mockSendCodexAppTurn.mockImplementationOnce(
        async (_payload, callbacks) => {
          callbacks.onTurnStarted?.({
            threadId: "codex-title-pending",
            turnId: "codex-title-pending-turn",
          });
          callbacks.onTextDelta("Codex response");
          callbacks.onDone({ stopReason: "completed" });
          return () => {};
        },
      );
      mockAdvanceCodexHistoryRevision.mockResolvedValueOnce({
        status: "advanced",
      });

      try {
        await useChatStore.getState().sendMessage("Codex question");
        await vi.waitFor(() =>
          expect(mockGenerateSessionTitle).toHaveBeenCalledOnce(),
        );

        titleGeneration.resolve("Stale generated title");
        await vi.waitFor(() =>
          expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledOnce(),
        );
        mockGetSessionForProject.mockImplementationOnce(() => {
          persistedReadStarted.resolve();
          return persistedRead.promise;
        });
        titleUpdate.resolve(true);
        await persistedReadStarted.promise;

        await chatApi.updateSessionTitle(session1.id, manualSession.title);
        mockListSessions.mockResolvedValueOnce([manualSession]);
        await expect(
          useChatStore.getState().loadSessions("scene-1"),
        ).resolves.toBe(true);
        expect(useChatStore.getState().sessions).toEqual([manualSession]);

        // The query started before the manual commit and resolves with its
        // captured titleManual=0 snapshot after loadSessions publishes 1.
        persistedRead.resolve({
          ...session1,
          title: "Stale generated title",
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(mockUpdateSessionTitle).toHaveBeenCalledWith(
          session1.id,
          manualSession.title,
        );
        expect(useChatStore.getState().sessions).toEqual([manualSession]);
        expect(mockGetSessionForProject).toHaveBeenLastCalledWith(
          session1.id,
          session1.projectId,
        );
        expect(codexAppApi.setCodexSessionThreadName).not.toHaveBeenCalled();
      } finally {
        titleGeneration.resolve("Stale generated title");
        titleUpdate.resolve(true);
        persistedRead.resolve(manualSession);
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("要約の印が 2 つある会話でも、App Server の履歴の版を進める", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      onTestFinished(() => useAiSettingsStore.setState({ settings: null }));
      const marker = (generation: number): ChatMessage => ({
        ...makeMessage(
          "assistant",
          `<!-- gen=${generation} source_msg_count=1 last_msg_id=a generated_at=b -->\n\n要約`,
          `summary-${generation}`,
        ),
        metadata: JSON.stringify({ summary_id: String(generation) }),
      });
      vi.mocked(chatApi.listSummaries).mockResolvedValue(
        [1, 2].map((generation) => ({
          id: String(generation),
          sessionId: session1.id,
          summary: "要約",
          sourceMessageIds: [`source-${generation}`],
          sourceMsgCount: 1,
          generation,
          createdAt: "2026-01-01T00:00:00.000Z",
        })),
      );
      onTestFinished(() => {
        vi.mocked(chatApi.listSummaries).mockResolvedValue([]);
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [
          marker(1),
          marker(2),
          makeMessage("user", "前の質問", "prev-user"),
          makeMessage("assistant", "前の回答", "prev-assistant"),
        ],
        agentMode: false,
        ragEnabled: false,
      });
      mockSendCodexAppTurn.mockImplementation(async (_payload, callbacks) => {
        callbacks.onTurnStarted?.({ threadId: "thread", turnId: "turn" });
        callbacks.onTextDelta("返答");
        callbacks.onDone({ stopReason: "completed" });
        return () => {};
      });
      for (const question of ["質問 1", "質問 2"])
        await useChatStore.getState().sendMessage(question);
      expect(mockAdvanceCodexHistoryRevision).toHaveBeenCalledTimes(2);
      const payloads = mockSendCodexAppTurn.mock.calls.map(
        ([payload]) => payload,
      );
      expect(payloads[0]?.bootstrapHistory?.split("<!-- gen=")).toHaveLength(2);
      expect(payloads[1]?.historyRevision).toBe(
        mockAdvanceCodexHistoryRevision.mock.calls[0]?.[0].nextHistoryRevision,
      );
    });

    it("keeps the current user message out of App Server bootstrap after summarization", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      const history = Array.from({ length: 5 }, (_, index) => [
        makeMessage("user", `past-user-${index}`, `past-user-${index}`),
        makeMessage(
          "assistant",
          `past-assistant-${index}`,
          `past-assistant-${index}`,
        ),
      ]).flat();
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: history,
        agentMode: false,
        ragEnabled: false,
      });
      mockListMessages.mockResolvedValue(history);
      vi.mocked(contextBuilder.allocateLayerBudgets).mockReturnValueOnce({
        responseReservation: 1,
        l1: 1,
        l2: 1,
        l3: 1,
        l4: 1,
        l5: 1,
        degraded: false,
      });
      vi.mocked(chatApi.sendChatMessageWithThinking).mockResolvedValueOnce({
        text: "summary result",
        thinkingBlocks: [],
        inputTokens: 1,
        outputTokens: 1,
      });
      mockSendCodexAppTurn.mockImplementation(async (_payload, callbacks) => {
        callbacks.onTurnStarted?.({
          threadId: "codex-thread-summary",
          turnId: "codex-turn-summary",
        });
        callbacks.onTextDelta("summary-safe answer");
        callbacks.onDone({ stopReason: "completed" });
        return () => {};
      });

      await useChatStore.getState().sendMessage("CURRENT-USER-QUESTION");

      expect(chatApi.addSummary).toHaveBeenCalledOnce();
      const payload = mockSendCodexAppTurn.mock.calls[0]?.[0];
      expect(payload?.userMessage).toBe("CURRENT-USER-QUESTION");
      expect(payload?.bootstrapHistory).not.toContain("CURRENT-USER-QUESTION");
      expect(mockAdvanceCodexHistoryRevision).toHaveBeenCalledOnce();
      useAiSettingsStore.setState({ settings: null });
    });

    it("does not advance Codex history when assistant persistence fails", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        agentMode: false,
        ragEnabled: false,
      });
      mockSendCodexAppTurn.mockImplementation(async (_payload, callbacks) => {
        callbacks.onTurnStarted?.({
          threadId: "codex-thread-1",
          turnId: "codex-turn-1",
        });
        callbacks.onTextDelta("App Server 応答");
        callbacks.onDone({ stopReason: "completed" });
        return () => {};
      });
      mockAddMessage
        .mockResolvedValueOnce(msg1)
        .mockRejectedValueOnce(new Error("assistant insert failed"));

      await useChatStore.getState().sendMessage("App Server 質問");

      expect(mockAddMessage).toHaveBeenCalledTimes(2);
      expect(mockAdvanceCodexHistoryRevision).not.toHaveBeenCalled();
      useAiSettingsStore.setState({ settings: null });
    });

    it("does not advance Codex history when prior messages change during the turn", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        agentMode: false,
        ragEnabled: false,
      });
      let streamCallbacks: codexAppApi.CodexAppStreamCallbacks | undefined;
      mockSendCodexAppTurn.mockImplementation(async (_payload, callbacks) => {
        streamCallbacks = callbacks;
        callbacks.onTurnStarted?.({
          threadId: "codex-thread-1",
          turnId: "codex-turn-1",
        });
        callbacks.onTextDelta("App Server 応答");
        return () => {};
      });

      const send = useChatStore.getState().sendMessage("App Server 質問");
      await vi.waitFor(() => expect(streamCallbacks).toBeDefined());
      useChatStore.setState((state) => ({
        messages: state.messages.filter((message) => message.id !== msg1.id),
      }));
      streamCallbacks?.onDone({ stopReason: "completed" });
      await send;

      expect(mockAddMessage).toHaveBeenCalledTimes(2);
      expect(mockAdvanceCodexHistoryRevision).not.toHaveBeenCalled();
      useAiSettingsStore.setState({ settings: null });
    });

    it("stops a Codex App Server turn with its captured project and session ids", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeProjectId: "proj-1",
        activeSessionId: session1.id,
        agentMode: false,
        ragEnabled: false,
      });
      mockSendCodexAppTurn.mockResolvedValue(() => {});

      const send = useChatStore.getState().sendMessage("Stop target");
      await vi.waitFor(() => expect(mockSendCodexAppTurn).toHaveBeenCalled());
      const payload = mockSendCodexAppTurn.mock.calls[0]?.[0];
      useChatStore.setState({
        activeProjectId: "proj-2",
        activeSessionId: "session-2",
      });

      useChatStore.getState().stopGeneration();
      expect(codexAppApi.abortCodexAppTurn).not.toHaveBeenCalled();
      useChatStore.setState({
        activeProjectId: session1.projectId,
        activeSessionId: session1.id,
      });
      useChatStore.getState().stopGeneration();

      await vi.waitFor(() =>
        expect(codexAppApi.abortCodexAppTurn).toHaveBeenCalledExactlyOnceWith({
          projectId: "proj-1",
          sessionId: session1.id,
          grimodexTurnId: payload?.grimodexTurnId,
        }),
      );
      await send;
      useAiSettingsStore.setState({ settings: null });
    });

    it("records normalized chat input drift with the immutable route/provider/project", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      });
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "telemetry system prompt",
        totalTokens: 42,
        layers: [],
        contextPlan: {
          requestId: "request-telemetry",
          items: [],
          decisions: [],
          usage: {
            candidateTokens: 0,
            selectedTokens: 0,
            trimmedTokens: 0,
            budgetTokens: 1_000,
          },
          digest: "ctx-telemetry",
        },
      });
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          callbacks.onTextDelta("ok");
          callbacks.onDone({
            stopReason: "end_turn",
            inputTokens: 50,
            outputTokens: 10,
            cacheReadTokens: 1_200,
            cacheWriteTokens: 300,
          });
          return () => {};
        },
      );

      await useChatStore.getState().sendMessage("テスト");

      const usage = mockRecordAiUsage.mock.calls.find(
        ([input]) => input.surface === "chat",
      )?.[0];
      expect(usage).toMatchObject({
        provider: "anthropic",
        projectId: "proj-1",
        tokensIn: 50,
        cacheReadTokens: 1_200,
        cacheWriteTokens: 300,
      });
      const drift = usage?.metadata?.["inputTokenDrift"] as
        | Record<string, unknown>
        | undefined;
      expect(drift).toMatchObject({
        scope: "chat",
        provider: "anthropic",
        projectId: "proj-1",
        estimatorFamily: "o200k_base",
        language: "ja",
        safetyMarginTokens: 32,
        contextPlanDigest: expect.stringMatching(/^ctx-/),
        normalizedActualInputTokens: 1_550,
        requestCount: 1,
        route: expect.objectContaining({
          surface: "chat",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          toolProtocol: "native",
        }),
      });
      expect(drift?.["deltaInputTokens"]).toBe(
        1_550 - Number(drift?.["estimatedInputTokens"]),
      );
    });

    it("records the prepared context digest when live publication is suppressed", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        contextPlan: null,
        agentMode: false,
        ragEnabled: false,
      });
      mockBuildSystemPrompt.mockImplementationOnce(() => {
        // Force local UI authority to become stale after preparation captured
        // its immutable source. The send may continue with `prepared`, but the
        // contextPlan store projection must remain unpublished.
        useChatStore.setState({ activeSceneId: "scene-2" });
        return {
          prompt: "prepared system prompt",
          totalTokens: 42,
          layers: [],
          contextPlan: {
            requestId: "request-prepared-digest",
            items: [],
            decisions: [],
            usage: {
              candidateTokens: 0,
              selectedTokens: 0,
              trimmedTokens: 0,
              budgetTokens: 1_000,
            },
            digest: "ctx-prepared-digest",
          },
        };
      });
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          callbacks.onDone({
            stopReason: "end_turn",
            inputTokens: 50,
            outputTokens: 10,
          });
          return () => {};
        },
      );

      await useChatStore.getState().sendMessage("authority race");

      const usage = mockRecordAiUsage.mock.calls.find(
        ([input]) => input.surface === "chat",
      )?.[0];
      const drift = usage?.metadata?.["inputTokenDrift"] as
        | Record<string, unknown>
        | undefined;
      expect(useChatStore.getState().contextPlan).toBeNull();
      expect(drift?.contextPlanDigest).toBe("ctx-prepared-digest");
    });

    it("非エージェント送信は chatModelOverride(一時モデル)を transport へ渡し、既定モデルは書き換えない", async () => {
      // 回帰: 一時モデルが送信に効かず既定へフォールバックしていた(非エージェント
      // 経路で override を transport に渡し忘れていた)バグの gate。
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openai",
          model: "default-model",
        },
        models: [],
        chatModelOverride: "temp-model",
      });
      mockStreamResponse("ok");

      await useChatStore.getState().sendMessage("テスト");

      // sendChatMessageStream の第 8 引数(0-indexed 7)が送信モデル。
      const call = mockSendChatMessageStream.mock.calls.at(-1);
      expect(call?.[7]).toBe("temp-model");
      // 既定チャットモデルは一時選択で書き換わらない。
      expect(useAiSettingsStore.getState().settings?.model).toBe(
        "default-model",
      );

      useAiSettingsStore.setState({ settings: null, chatModelOverride: null });
    });

    it("別プロバイダ override は transport へ provider+variant を糸通しし、設定の既定を書き換えない", async () => {
      // 別プロバイダのモデルを composer ピッカーで選んだとき、その 1 送信だけ
      // 別プロバイダ(provider)+解決済み経路(apiVariant)で送る。グローバル設定は不変。
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openai",
          model: "default-model",
        },
        models: [],
        chatModelOverride: "fugu",
        chatProviderOverride: "sakana",
        chatModelVariantOverride: "responses",
      });
      mockStreamResponse("ok");

      await useChatStore.getState().sendMessage("テスト");

      const call = mockSendChatMessageStream.mock.calls.at(-1);
      // 第8引数(idx7)=model, 第9引数(idx8)=provider, 第6引数(idx5)=apiVariant。
      expect(call?.[7]).toBe("fugu");
      expect(call?.[8]).toBe("sakana");
      expect(call?.[5]).toBe("responses");
      // 別プロバイダ一時選択は active 設定(provider/model)を書き換えない。
      expect(useAiSettingsStore.getState().settings?.provider).toBe("openai");
      expect(useAiSettingsStore.getState().settings?.model).toBe(
        "default-model",
      );

      useAiSettingsStore.setState({
        settings: null,
        chatModelOverride: null,
        chatProviderOverride: null,
        chatModelVariantOverride: null,
      });
    });

    it("同一プロバイダの一時モデルは transport の provider 引数を null(既定)に保つ", async () => {
      // 回帰: 別プロバイダ機能の追加で、同一プロバイダ override が provider を
      // 渡してしまわない(=従来挙動の byte-identical なキャッシュ温存)ことの gate。
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openai",
          model: "default-model",
        },
        models: [],
        chatModelOverride: "temp-model",
        chatProviderOverride: null,
        chatModelVariantOverride: null,
      });
      mockStreamResponse("ok");

      await useChatStore.getState().sendMessage("テスト");

      const call = mockSendChatMessageStream.mock.calls.at(-1);
      expect(call?.[7]).toBe("temp-model");
      expect(call?.[8] ?? null).toBeNull();

      useAiSettingsStore.setState({ settings: null, chatModelOverride: null });
    });

    it("publishes non-Ollama placeholders synchronously before tokenizer initialization", async () => {
      let releaseTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTokenizer = resolve;
        }),
      );
      mockStreamResponse("ok");

      const send = useChatStore.getState().sendMessage("テスト");
      const published = useChatStore.getState();

      expect(published.isStreaming).toBe(true);
      expect(published.messages).toHaveLength(2);
      expect(published.messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
      ]);
      expect(published.streamingDraft).toEqual({
        messageId: published.messages[1].id,
        content: "",
      });

      releaseTokenizer();
      await send;
    });

    it("coalesces multiple text deltas into the final assistant content without dropping the tail", async () => {
      // perf 所見#1b: onTextDelta は rAF でまとめて flush されるが、onDone で
      // 同期 flush されるため最終 content は全 delta の連結と一致する。
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          callbacks.onTextDelta("あ");
          callbacks.onTextDelta("い");
          callbacks.onTextDelta("う");
          callbacks.onDone({ stopReason: "end_turn" });
          return () => {};
        },
      );

      await useChatStore.getState().sendMessage("テスト");

      const { messages } = useChatStore.getState();
      expect(messages[1].role).toBe("assistant");
      expect(messages[1].content).toBe("あいう");
    });

    it("publishes streaming draft without replacing the confirmed messages array", async () => {
      let frame: FrameRequestCallback | null = null;
      vi.stubGlobal(
        "requestAnimationFrame",
        vi.fn((callback: FrameRequestCallback) => {
          frame = callback;
          return 1;
        }),
      );
      vi.stubGlobal("cancelAnimationFrame", vi.fn());
      let callbacks!: StreamCallbacks;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, capturedCallbacks) => {
          callbacks = capturedCallbacks;
          return () => {};
        },
      );

      try {
        const send = useChatStore.getState().sendMessage("テスト");
        await vi.waitFor(() => expect(callbacks).toBeDefined());
        const confirmedMessages = useChatStore.getState().messages;

        callbacks.onTextDelta("生成中");
        expect(frame).not.toBeNull();
        (frame as unknown as FrameRequestCallback)(16);

        expect(useChatStore.getState().messages).toBe(confirmedMessages);
        expect(useChatStore.getState().streamingDraft).toEqual({
          messageId: confirmedMessages[1].id,
          content: "生成中",
        });

        callbacks.onDone({ stopReason: "end_turn" });
        await send;
        expect(useChatStore.getState().messages).not.toBe(confirmedMessages);
        expect(useChatStore.getState().messages[1].content).toBe("生成中");
        expect(useChatStore.getState().streamingDraft).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("flushes the coalesced tail on error so partial content is preserved", async () => {
      // chatStore.ts onError は flushDelta() を同期実行し、rAF にバッファ済みの
      // delta を取りこぼさず assistant メッセージに反映してから reject する。
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          callbacks.onTextDelta("途中ま");
          callbacks.onTextDelta("で");
          callbacks.onError("ストリーム中断");
          return () => {};
        },
      );

      await useChatStore.getState().sendMessage("テスト");

      const { messages, error } = useChatStore.getState();
      const assistant = messages.find((m) => m.role === "assistant");
      expect(assistant?.content).toBe("途中まで");
      expect(error).toBe("ストリーム中断");
    });

    it("flushes a buffered final frame before Stop invalidates the turn", async () => {
      vi.stubGlobal(
        "requestAnimationFrame",
        vi.fn(() => 1),
      );
      vi.stubGlobal("cancelAnimationFrame", vi.fn());
      let callbacks!: StreamCallbacks;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, capturedCallbacks) => {
          callbacks = capturedCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
      });

      try {
        const send = useChatStore.getState().sendMessage("テスト");
        await vi.waitFor(() => expect(callbacks).toBeDefined());
        callbacks.onTextDelta("停止直前の末尾");

        useChatStore.getState().stopGeneration();
        expect(useChatStore.getState().messages.at(-1)?.content).toBe(
          "停止直前の末尾",
        );

        await send;
        expect(chatApi.addMessage).toHaveBeenCalledWith(
          session1.id,
          "user",
          "テスト",
          expect.objectContaining({ id: expect.any(String) }),
        );
        expect(chatApi.addMessage).toHaveBeenCalledWith(
          session1.id,
          "assistant",
          "停止直前の末尾",
          expect.objectContaining({
            metadata: JSON.stringify({ stopped: true }),
          }),
        );

        // A late backend abort error is idempotent after synthetic Stop
        // finalization and cannot erase/persist the turn twice.
        callbacks.onError("stopped");
        expect(chatApi.addMessage).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    describe("Ollama Agent context preflight", () => {
      const ollamaSettings = {
        ...DEFAULT_AI_SETTINGS,
        provider: "ollama" as const,
        model: "gemma4:latest",
        ollamaContextLengths: {},
      };

      afterEach(() => {
        useChatStore.setState({
          agentMode: false,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });
        useAiSettingsStore.setState({
          settings: null,
          models: [],
          modelCapsRevision: 0,
          chatModelOverride: null,
          chatProviderOverride: null,
          chatModelVariantOverride: null,
          chatEndpointIdOverride: null,
        });
        mockCountTokens.mockReturnValue(42);
      });

      it("refreshes Agent OFF metadata while keeping a small normal chat send usable", async () => {
        mockListAiModels.mockResolvedValueOnce([
          {
            id: "gemma4:latest",
            name: "gemma4:latest",
            contextLength: 131_072,
            effectiveContextLength: 4_096,
            effectiveContextSource: "runner",
            supportedParameters: ["tools"],
          },
        ]);
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: false,
          ragEnabled: false,
        });
        mockStreamResponse("normal reply");

        await useChatStore.getState().sendMessage("通常チャット");

        expect(mockListAiModels).toHaveBeenCalledWith(
          "ollama",
          undefined,
          "gemma4:latest",
          ollamaSettings.ollamaEndpoint,
        );
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        expect(mockSendChatMessageStream.mock.calls[0]?.[13]).toBe(
          ollamaSettings.ollamaEndpoint,
        );
        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(useChatStore.getState().contextWindowUsage).toMatchObject({
          toolTokens: 0,
          outputReservedTokens: 3_072,
          contextWindow: 4_096,
          estimated: false,
        });
        expect(
          useChatStore.getState().contextWindowUsage?.reservedTotalTokens,
        ).toBeLessThanOrEqual(4_096);
      });

      it("keeps an Agent OFF draft unaccepted when only the Ollama model maximum is known", async () => {
        mockListAiModels.mockResolvedValueOnce([
          {
            id: "gemma4:latest",
            name: "gemma4:latest",
            contextLength: 131_072,
            supportedParameters: ["tools"],
          },
        ]);
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: false,
          ragEnabled: false,
        });
        const onAccepted = vi.fn();

        await useChatStore
          .getState()
          .sendMessage("通常チャット", undefined, { _onAccepted: onAccepted });

        expect(onAccepted).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toContain(
          "Ollama context allocation is unknown",
        );
      });

      it("stops before transport when the selected Ollama model is unavailable", async () => {
        mockListAiModels.mockResolvedValueOnce([]);
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        await useChatStore.getState().sendMessage("Agentで調べて");

        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toContain("gemma4:latest");
        expect(useChatStore.getState().error).toContain("Ollama");
      });

      it("keeps the RAG-capable conversation route when the Agent role points to non-RAG Ollama", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "local-agent:latest",
            "aiModel.roleProviders": JSON.stringify({
              agent: { provider: "ollama" },
            }),
          },
        }));
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "openai/gpt-4o",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: false,
          ragEnabled: true,
        });
        mockStreamResponse("normal RAG fallback");

        try {
          await useChatStore.getState().sendMessage("検索して");

          const call = mockSendChatMessageStream.mock.calls.at(-1);
          expect(mockListAiModels).not.toHaveBeenCalled();
          expect(call?.[7]).toBe("openai/gpt-4o");
          expect(call?.[8]).toBeNull();
          expect(mockSendAgentMessage).not.toHaveBeenCalled();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.agent": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("refreshes Agent ON metadata and does not misclassify a 131k Ollama model as 8k", async () => {
        mockListAiModels.mockResolvedValueOnce([
          {
            id: "gemma4:latest",
            name: "gemma4:latest",
            contextLength: 131_072,
            effectiveContextLength: 131_072,
            effectiveContextSource: "runner",
            supportedParameters: ["tools", "reasoning"],
          },
        ]);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "agent reply" }],
          stopReason: "end_turn",
        });
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        await useChatStore.getState().sendMessage("Agentで調べて");

        expect(mockListAiModels).toHaveBeenCalledWith(
          "ollama",
          undefined,
          "gemma4:latest",
          ollamaSettings.ollamaEndpoint,
        );
        expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        expect(mockSendAgentMessage.mock.calls[0]?.[15]).toBe(
          ollamaSettings.ollamaEndpoint,
        );
        expect(useChatStore.getState().error).toBeNull();
        const persistedAgentMessages = useChatStore.getState().messages;
        const agentUserCall = mockAddMessage.mock.calls.find(
          (call) => call[1] === "user",
        );
        const agentAssistantCall = mockAddMessage.mock.calls.find(
          (call) => call[1] === "assistant",
        );
        expect(agentUserCall?.[3]?.createdAt).toBe(
          persistedAgentMessages.find((message) => message.role === "user")
            ?.createdAt,
        );
        expect(agentAssistantCall?.[3]?.createdAt).toBe(
          persistedAgentMessages.find((message) => message.role === "assistant")
            ?.createdAt,
        );
      });

      it("does not continue with another model selected during the metadata await", async () => {
        let resolveProbe!: (models: AiModel[]) => void;
        mockListAiModels.mockImplementationOnce(
          () => new Promise((resolve) => (resolveProbe = resolve)),
        );
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        const send = useChatStore.getState().sendMessage("Agentで調べて");
        await vi.waitFor(() => expect(mockListAiModels).toHaveBeenCalledOnce());
        useAiSettingsStore.setState({
          chatModelOverride: "another-model:latest",
        });
        resolveProbe([
          {
            id: "gemma4:latest",
            name: "gemma4:latest",
            contextLength: 131_072,
            effectiveContextLength: 131_072,
            effectiveContextSource: "runner",
            supportedParameters: ["tools"],
          },
        ]);
        await send;

        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(chatApi.addMessage).not.toHaveBeenCalled();
      });

      it("does not send an Ollama no-tools fallback to a same-model endpoint selected during preflight", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "completion-only:latest",
            "aiModel.roleProviders": JSON.stringify({
              agent: { provider: "ollama" },
            }),
          },
        }));
        let resolveProbe!: (models: AiModel[]) => void;
        mockListAiModels.mockImplementationOnce(
          () =>
            new Promise<AiModel[]>((resolve) => {
              resolveProbe = resolve;
            }),
        );
        const endpoints = [
          {
            id: "endpoint-a",
            label: "A",
            baseUrl: "https://a.example/v1",
          },
          {
            id: "endpoint-b",
            label: "B",
            baseUrl: "https://b.example/v1",
          },
        ];
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openai-compatible",
            model: "shared-model",
            openaiCompatibleEndpoints: endpoints,
            activeOpenaiCompatibleEndpointId: "endpoint-a",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        try {
          const send = useChatStore
            .getState()
            .sendMessage("fallback destination race");
          await vi.waitFor(() => expect(mockListAiModels).toHaveBeenCalled());
          useAiSettingsStore.setState((state) => ({
            settings: state.settings
              ? {
                  ...state.settings,
                  activeOpenaiCompatibleEndpointId: "endpoint-b",
                }
              : null,
          }));
          resolveProbe([
            {
              id: "completion-only:latest",
              name: "completion-only:latest",
              contextLength: 131_072,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: [],
            },
          ]);
          await send;

          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          expect(mockSendChatMessageStream).not.toHaveBeenCalled();
          expect(chatApi.addMessage).not.toHaveBeenCalled();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.agent": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("keeps chat usable without attaching tools when Ollama explicitly reports no tool capability", async () => {
        mockListAiModels.mockResolvedValueOnce([
          {
            id: "gemma4:latest",
            name: "gemma4:latest",
            contextLength: 131_072,
            effectiveContextLength: 65_536,
            effectiveContextSource: "runner",
            supportedParameters: [],
          },
        ]);
        mockStreamResponse("plain reply");
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        await useChatStore.getState().sendMessage("通常回答して");

        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      });

      it("falls back to the active Agent model when an Ollama role override reports no tools", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "completion-only:latest",
            "aiModel.roleProviders": JSON.stringify({
              agent: { provider: "ollama" },
            }),
          },
        }));
        mockListAiModels.mockResolvedValueOnce([
          {
            id: "completion-only:latest",
            name: "completion-only:latest",
            contextLength: 32_768,
            supportedParameters: [],
          },
        ]);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "fallback agent reply" }],
          stopReason: "end_turn",
        });
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "anthropic/claude-sonnet-4-6",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        try {
          await useChatStore.getState().sendMessage("Agentで回答して");

          expect(mockListAiModels).toHaveBeenCalledWith(
            "ollama",
            undefined,
            "completion-only:latest",
            ollamaSettings.ollamaEndpoint,
          );
          expect(mockSendAgentMessage).toHaveBeenCalledOnce();
          expect(useChatStore.getState().error).toBeNull();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.agent": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("re-probes the active Ollama model after a no-tools role override falls back", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "completion-only:latest",
            "aiModel.roleProviders": JSON.stringify({
              agent: { provider: "ollama" },
            }),
          },
        }));
        mockListAiModels
          .mockResolvedValueOnce([
            {
              id: "completion-only:latest",
              name: "completion-only:latest",
              contextLength: 32_768,
              supportedParameters: [],
            },
          ])
          .mockResolvedValueOnce([
            {
              id: "active-agent:latest",
              name: "active-agent:latest",
              contextLength: 131_072,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: ["tools"],
            },
          ]);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "fallback agent reply" }],
          stopReason: "end_turn",
        });
        useAiSettingsStore.setState({
          settings: {
            ...ollamaSettings,
            model: "active-agent:latest",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        try {
          await useChatStore.getState().sendMessage("Agentで回答して");

          expect(mockListAiModels).toHaveBeenNthCalledWith(
            1,
            "ollama",
            undefined,
            "completion-only:latest",
            ollamaSettings.ollamaEndpoint,
          );
          expect(mockListAiModels).toHaveBeenNthCalledWith(
            2,
            "ollama",
            undefined,
            "active-agent:latest",
            ollamaSettings.ollamaEndpoint,
          );
          expect(mockSendAgentMessage).toHaveBeenCalledOnce();
          expect(useChatStore.getState().error).toBeNull();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.agent": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("revalidates a cached no-tools same-provider Agent role and restores it when the tag now supports tools", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "replaced-role:latest",
            "aiModel.roleProviders": "",
          },
        }));
        registerDynamicModelCaps("ollama", [
          {
            id: "replaced-role:latest",
            name: "replaced-role:latest",
            contextLength: 32_768,
            supportedParameters: [],
          },
        ]);
        mockListAiModels.mockResolvedValueOnce([
          {
            id: "replaced-role:latest",
            name: "replaced-role:latest",
            contextLength: 131_072,
            effectiveContextLength: 65_536,
            effectiveContextSource: "runner",
            supportedParameters: ["tools"],
          },
        ]);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "restored role reply" }],
          stopReason: "end_turn",
        });
        useAiSettingsStore.setState({
          settings: {
            ...ollamaSettings,
            model: "active-agent:latest",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        try {
          await useChatStore.getState().sendMessage("Agentで回答して");

          expect(mockListAiModels).toHaveBeenCalledWith(
            "ollama",
            undefined,
            "replaced-role:latest",
            ollamaSettings.ollamaEndpoint,
          );
          expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.agent": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("falls back from a no-tools same-provider role to the tools-capable active Ollama model", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "completion-only:latest",
            "aiModel.roleProviders": "",
          },
        }));
        mockListAiModels
          .mockResolvedValueOnce([
            {
              id: "completion-only:latest",
              name: "completion-only:latest",
              contextLength: 32_768,
              supportedParameters: [],
            },
          ])
          .mockResolvedValueOnce([
            {
              id: "active-agent:latest",
              name: "active-agent:latest",
              contextLength: 131_072,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: ["tools"],
            },
          ]);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "active fallback reply" }],
          stopReason: "end_turn",
        });
        useAiSettingsStore.setState({
          settings: {
            ...ollamaSettings,
            model: "active-agent:latest",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        try {
          await useChatStore.getState().sendMessage("Agentで回答して");

          expect(mockListAiModels).toHaveBeenNthCalledWith(
            1,
            "ollama",
            undefined,
            "completion-only:latest",
            ollamaSettings.ollamaEndpoint,
          );
          expect(mockListAiModels).toHaveBeenNthCalledWith(
            2,
            "ollama",
            undefined,
            "active-agent:latest",
            ollamaSettings.ollamaEndpoint,
          );
          expect(mockSendAgentMessage).toHaveBeenCalledOnce();
          expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.agent": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("keeps a no-tools Agent fallback on the plain path even if the conversation role supports tools", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "completion-only:latest",
            "aiModel.role.conversation": "conversation-tools:latest",
            "aiModel.roleProviders": JSON.stringify({
              agent: { provider: "ollama" },
              conversation: { provider: "ollama" },
            }),
          },
        }));
        mockListAiModels
          .mockResolvedValueOnce([
            {
              id: "completion-only:latest",
              name: "completion-only:latest",
              contextLength: 32_768,
              supportedParameters: [],
            },
          ])
          .mockResolvedValueOnce([
            {
              id: "active-completion:latest",
              name: "active-completion:latest",
              contextLength: 32_768,
              supportedParameters: [],
            },
          ])
          .mockResolvedValueOnce([
            {
              id: "conversation-tools:latest",
              name: "conversation-tools:latest",
              contextLength: 131_072,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: ["tools"],
            },
          ]);
        mockStreamResponse("plain fallback");
        useAiSettingsStore.setState({
          settings: {
            ...ollamaSettings,
            model: "active-completion:latest",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        try {
          await useChatStore.getState().sendMessage("通常回答して");

          expect(mockListAiModels).toHaveBeenNthCalledWith(
            3,
            "ollama",
            undefined,
            "conversation-tools:latest",
            ollamaSettings.ollamaEndpoint,
          );
          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.agent": "",
              "aiModel.role.conversation": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("aborts when the conversation fallback role changes during its Ollama probe", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        let resolveConversation!: (models: AiModel[]) => void;
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "",
            "aiModel.role.conversation": "conversation-old:latest",
            "aiModel.roleProviders": "",
          },
        }));
        mockListAiModels
          .mockResolvedValueOnce([
            {
              id: "active-completion:latest",
              name: "active-completion:latest",
              contextLength: 65_536,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: [],
            },
          ])
          .mockImplementationOnce(
            () =>
              new Promise<AiModel[]>((resolve) => {
                resolveConversation = resolve;
              }),
          );
        useAiSettingsStore.setState({
          settings: {
            ...ollamaSettings,
            model: "active-completion:latest",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        try {
          const send = useChatStore.getState().sendMessage("通常回答して");
          await vi.waitFor(() =>
            expect(mockListAiModels).toHaveBeenCalledTimes(2),
          );
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.conversation": "conversation-new:latest",
            },
          }));
          resolveConversation([
            {
              id: "conversation-old:latest",
              name: "conversation-old:latest",
              contextLength: 131_072,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: ["tools"],
            },
          ]);
          await send;

          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          expect(mockSendChatMessageStream).not.toHaveBeenCalled();
          expect(chatApi.addMessage).not.toHaveBeenCalled();
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.conversation": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("blocks a no-tools Agent fallback when the conversation Ollama allocation is unknown", async () => {
        const { useSettingsStore } =
          await import("@/features/settings/settingsStore");
        useSettingsStore.setState((state) => ({
          cache: {
            ...state.cache,
            "aiModel.role.agent": "",
            "aiModel.role.conversation": "conversation:latest",
            "aiModel.roleProviders": "",
          },
        }));
        mockListAiModels
          .mockResolvedValueOnce([
            {
              id: "active-completion:latest",
              name: "active-completion:latest",
              contextLength: 65_536,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: [],
            },
          ])
          .mockResolvedValueOnce([
            {
              id: "conversation:latest",
              name: "conversation:latest",
              contextLength: 131_072,
              supportedParameters: ["tools"],
            },
          ]);
        useAiSettingsStore.setState({
          settings: {
            ...ollamaSettings,
            model: "active-completion:latest",
          },
          models: [],
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });
        const onAccepted = vi.fn();

        try {
          await useChatStore.getState().sendMessage("通常回答して", undefined, {
            _onAccepted: onAccepted,
          });

          expect(mockSendAgentMessage).not.toHaveBeenCalled();
          expect(mockSendChatMessageStream).not.toHaveBeenCalled();
          expect(onAccepted).not.toHaveBeenCalled();
          expect(useChatStore.getState().error).toContain(
            "Ollama context allocation is unknown",
          );
        } finally {
          useSettingsStore.setState((state) => ({
            cache: {
              ...state.cache,
              "aiModel.role.conversation": "",
              "aiModel.roleProviders": "",
            },
          }));
        }
      });

      it("stops before HTTP and reports effective versus model maximum when the runner is too small", async () => {
        mockCountTokens.mockImplementation((text) =>
          Math.max(1, Math.ceil(text.length / 4)),
        );
        mockListAiModels.mockResolvedValueOnce([
          {
            id: "gemma4:latest",
            name: "gemma4:latest",
            contextLength: 131_072,
            effectiveContextLength: 4_096,
            effectiveContextSource: "runner",
            supportedParameters: ["tools", "reasoning"],
          },
        ]);
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        await useChatStore.getState().sendMessage("Agentで調べて");

        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toContain(
          "Ollama effective context window is 4,096 tokens",
        );
        expect(useChatStore.getState().error).toContain(
          "model maximum 131,072",
        );
        expect(useChatStore.getState().error).toContain("Breakdown:");
        expect(useChatStore.getState().error).toContain("Agent tools");
        expect(useChatStore.getState().contextWindowUsage).toMatchObject({
          contextWindow: 4_096,
          outputReservedTokens: 3_072,
          estimated: false,
        });
        expect(
          useChatStore.getState().contextWindowUsage?.toolTokens,
        ).toBeGreaterThan(0);
        expect(
          useChatStore.getState().contextWindowUsage?.reservedTotalTokens,
        ).toBeGreaterThan(4_096);
      });

      it("invalidates a stale runner value and stops when selected metadata refresh fails", async () => {
        registerDynamicModelCaps(
          "ollama",
          [
            {
              id: "gemma4:latest",
              name: "gemma4:latest",
              contextLength: 131_072,
              effectiveContextLength: 65_536,
              effectiveContextSource: "runner",
              supportedParameters: ["tools"],
            },
          ],
          { ollamaEndpoint: ollamaSettings.ollamaEndpoint },
        );
        mockListAiModels.mockRejectedValueOnce(new Error("Ollama offline"));
        useAiSettingsStore.setState({ settings: ollamaSettings, models: [] });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          ragEnabled: false,
          sessionAgentToolsSnapshot: null,
        });

        await useChatStore.getState().sendMessage("Agentで調べて");

        expect(mockSendAgentMessage).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toContain("gemma4:latest");
        expect(useChatStore.getState().error).toContain("/api/show");
      });
    });

    describe("assistant row reserved for a source-bearing write tool", () => {
      const setupAgentTurn = () => {
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "openrouter/anthropic/claude-sonnet-4.6",
          },
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
          sessionAgentToolsSnapshot: null,
        });
        // 実 DB の `chat_messages` と同じく、保存された行だけが「保存済み」。Rust の
        // source 検証（snippet／agent_writes）と codex_entries／snippets の FK は、
        // この集合に無い id を拒否する。
        const rows = new Map<string, { role: string; content: string }>();
        const events: string[] = [];
        vi.mocked(chatApi.addMessage).mockImplementation(
          async (sessionId, role, content, extra) => {
            const id = extra?.id ?? crypto.randomUUID();
            const replace = extra?.replaceReservedAssistant === true;
            events.push(`${replace ? "replace" : "add"}:${role}`);
            if (replace && rows.get(id)?.role !== "assistant") {
              throw new Error("reserved row not found");
            }
            rows.set(id, { role, content });
            return {
              id,
              sessionId,
              role,
              content,
              createdAt: extra?.createdAt ?? "2026-01-01T00:00:00.000Z",
            } as ChatMessage;
          },
        );
        return { rows, events };
      };
      const toolUseResponse =
        (name: string, capture: { id?: string }) =>
        async (...args: unknown[]) => {
          capture.id = (args[2] as { chatMessageId?: string }).chatMessageId;
          return {
            blocks: [
              { type: "tool_use", id: "tool-1", name, input: { title: "t" } },
            ],
            stopReason: "tool_use",
            // Main は sendAgentMessage に渡された chatMessageId をそのまま
            // capability の chatMessageId にする（ipc.ts）。
            agentAuthorityCapabilities: {
              "tool-1": {
                capability: "cap-1",
                executionId: "exec-1",
                chatMessageId: capture.id ?? "",
                mainOwnedProvenanceId: "prov-1",
              },
            },
          } as never;
        };
      afterEach(() => {
        vi.mocked(chatApi.addMessage).mockReset();
        mockAgentCreateSnippet.mockReset();
      });
      // 読み直しの並び。chatApi.listMessages は created_at の順で、同じ時刻は挿入の順（rowid）。
      const reloadedMessages = (seed: ChatMessage[]): ChatMessage[] => {
        const byId = new Map<string, ChatMessage>(
          seed.map((message) => [message.id, message]),
        );
        for (const [sessionId, role, content, extra] of vi.mocked(
          chatApi.addMessage,
        ).mock.calls) {
          if (!extra?.id) continue;
          byId.set(extra.id, {
            id: extra.id,
            sessionId,
            role: role as ChatMessage["role"],
            content,
            createdAt: extra.createdAt ?? "",
            ...(extra.metadata ? { metadata: extra.metadata } : {}),
          });
        }
        for (const [messageId] of vi.mocked(chatApi.deleteMessage).mock.calls)
          byId.delete(messageId);
        return [...byId.values()].sort((a, b) =>
          a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
        );
      };

      it("作り直しが正常に終わったときは元の返事を新しい返事に置き換える", async () => {
        const { rows } = setupAgentTurn();
        rows.set(msg1.id, { role: "user", content: msg1.content });
        rows.set(msg2.id, { role: "assistant", content: msg2.content });
        useChatStore.setState({ messages: [msg1, msg2] });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "新しい回答" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().regenerate(msg2.id);
        const contents = useChatStore
          .getState()
          .messages.map((message) => message.content);
        expect(contents).toContain("新しい回答");
        expect(contents).not.toContain(msg2.content);
        expect(chatApi.deleteMessage).toHaveBeenCalledWith(msg2.id);
      });

      it("作り直しが利用者の停止で終わったときは元の返事を残し、次の送信は元の返事だけを使う", async () => {
        const { rows } = setupAgentTurn();
        rows.set(msg1.id, { role: "user", content: msg1.content });
        rows.set(msg2.id, { role: "assistant", content: msg2.content });
        useChatStore.setState({ messages: [msg1, msg2] });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [
            { type: "text", content: "途中の本文" },
            {
              type: "tool_use",
              id: "tu-stop",
              name: "unknown_probe_tool",
              input: {},
            },
          ],
          stopReason: "tool_use",
        } as never);
        mockSendAgentMessage.mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          useChatStore.getState().stopGeneration();
          throw new Error("AI_REQUEST_STOPPED_BY_USER");
        });
        await useChatStore.getState().regenerate(msg2.id);
        const contents = useChatStore
          .getState()
          .messages.map((message) => message.content);
        expect(contents).toContain(msg2.content);
        expect(contents).toContain("途中の本文");
        expect(
          vi
            .mocked(chatApi.addMessage)
            .mock.calls.some(
              (args) => args[1] === "assistant" && args[2] === "途中の本文",
            ),
        ).toBe(true);
        expect(chatApi.deleteMessage).not.toHaveBeenCalledWith(msg2.id);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "次の返事" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().sendMessage("次の質問");
        const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        const turns = sent.filter((message) => message.role !== "system");
        expect(turns.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "user",
        ]);
        expect(
          turns.filter((message) => message.content === msg2.content),
        ).toHaveLength(1);
        expect(JSON.stringify(sent)).not.toContain("途中の本文");
      });

      it("書込みの出典の行がある回は、途中で止めても新しい返事に置き換える", async () => {
        const { rows } = setupAgentTurn();
        const user2: ChatMessage = {
          id: "msg-3",
          sessionId: "session-1",
          role: "user",
          content: "二つ目の質問",
          createdAt: "2025-01-01T00:00:02Z",
        };
        const reply2: ChatMessage = {
          id: "msg-4",
          sessionId: "session-1",
          role: "assistant",
          content: "二つ目の返事",
          createdAt: "2025-01-01T00:00:03Z",
        };
        const seed = [msg1, msg2, user2, reply2];
        for (const message of seed)
          rows.set(message.id, {
            role: message.role,
            content: message.content,
          });
        useChatStore.setState({ messages: seed });
        const shownContents = () =>
          useChatStore.getState().messages.map((message) => message.content);
        mockSendAgentMessage
          .mockImplementationOnce(async (...args: unknown[]) => {
            const chatMessageId =
              (args[2] as { chatMessageId?: string }).chatMessageId ?? "";
            return {
              blocks: [
                { type: "text", content: "途中の本文" },
                {
                  type: "tool_use",
                  id: "tool-1",
                  name: "create_snippet",
                  input: { title: "t" },
                },
              ],
              stopReason: "tool_use",
              agentAuthorityCapabilities: {
                "tool-1": {
                  capability: "cap-1",
                  executionId: "exec-1",
                  chatMessageId,
                  mainOwnedProvenanceId: "prov-1",
                },
              },
            } as never;
          })
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            useChatStore.getState().stopGeneration();
            throw new Error("AI_REQUEST_STOPPED_BY_USER");
          });
        mockAgentCreateSnippet.mockResolvedValueOnce({
          id: "snippet-1",
          title: "t",
        });

        await useChatStore.getState().regenerate(msg2.id);

        expect(chatApi.deleteMessage).toHaveBeenCalledWith(msg2.id);
        expect(shownContents()).toEqual([
          msg1.content,
          "途中の本文",
          user2.content,
          reply2.content,
        ]);
        // 新しい返事は、元の返事の直後の時刻で保存される（master と同じ）。
        const saved = vi
          .mocked(chatApi.addMessage)
          .mock.calls.find(
            ([, role, content]) =>
              role === "assistant" && content === "途中の本文",
          );
        expect(saved?.[3]?.createdAt).toBe("2025-01-01T00:00:01.001Z");
        // 読み直した並びと画面は同じで、読み直した後の次の送信は新しい返事を使う。
        const reloaded = reloadedMessages(seed);
        expect(reloaded.map((message) => message.content)).toEqual(
          shownContents(),
        );
        useChatStore.setState({ messages: reloaded });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "次の返事" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().sendMessage("次の質問");
        const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        expect(
          sent
            .filter((message) => message.role !== "system")
            .map((message) => message.content),
        ).toEqual([
          msg1.content,
          "途中の本文",
          user2.content,
          reply2.content,
          "次の質問",
        ]);
      });

      it("作り直しが出力の途中切れで終わったときは元の返事を画面と保存に残し、次の送信は元の返事だけを使う", async () => {
        const { rows } = setupAgentTurn();
        rows.set(msg1.id, { role: "user", content: msg1.content });
        rows.set(msg2.id, { role: "assistant", content: msg2.content });
        useChatStore.setState({ messages: [msg1, msg2] });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "長い本文" }],
          stopReason: "max_tokens",
        } as never);
        await useChatStore.getState().regenerate(msg2.id);
        expect(chatApi.deleteMessage).not.toHaveBeenCalledWith(msg2.id);
        const shown = useChatStore
          .getState()
          .messages.map((message) => message.content);
        expect(shown).toContain(msg2.content);
        expect(shown).toContain("長い本文");
        expect(
          vi
            .mocked(chatApi.addMessage)
            .mock.calls.some(
              (args) => args[1] === "assistant" && args[2] === "長い本文",
            ),
        ).toBe(true);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "次の返事" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().sendMessage("次の質問");
        const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        const turns = sent.filter((message) => message.role !== "system");
        expect(turns.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "user",
        ]);
        expect(turns[1]?.content).toBe(msg2.content);
        expect(JSON.stringify(sent)).not.toContain("長い本文");
      });

      it("途中で切れた作り直しの後に、元の返事をもう一度作り直して正常に終わると、新しい返事が元の位置に入り、途中の返事は記録として残る", async () => {
        const { rows } = setupAgentTurn();
        rows.set(msg1.id, { role: "user", content: msg1.content });
        rows.set(msg2.id, { role: "assistant", content: msg2.content });
        useChatStore.setState({ messages: [msg1, msg2] });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "途中の本文" }],
          stopReason: "max_tokens",
        } as never);
        await useChatStore.getState().regenerate(msg2.id);
        const partial = useChatStore
          .getState()
          .messages.find(
            (message) =>
              message.role === "assistant" && message.content === "途中の本文",
          );
        expect(partial).toBeTruthy();
        rows.set(partial!.id, { role: "assistant", content: "途中の本文" });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "新しい回答" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().regenerate(msg2.id);
        const contents = useChatStore
          .getState()
          .messages.map((message) => message.content);
        expect(contents).not.toContain(msg2.content);
        expect(contents).toContain("新しい回答");
        expect(contents).toContain("途中の本文");
        expect(chatApi.deleteMessage).toHaveBeenCalledWith(msg2.id);
        expect(chatApi.deleteMessage).not.toHaveBeenCalledWith(partial!.id);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "次の返事" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().sendMessage("次の質問");
        const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        const turns = sent.filter((message) => message.role !== "system");
        expect(turns.map((message) => message.content)).toEqual([
          msg1.content,
          "新しい回答",
          "次の質問",
        ]);
      });

      it("元の返事が残る作り直しが途中で切れたときは、続行の釦を出さない", async () => {
        const { rows } = setupAgentTurn();
        rows.set(msg1.id, { role: "user", content: msg1.content });
        rows.set(msg2.id, { role: "assistant", content: msg2.content });
        useChatStore.setState({ messages: [msg1, msg2] });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "途中の本文" }],
          stopReason: "max_tokens",
        } as never);
        await useChatStore.getState().regenerate(msg2.id);
        expect(useChatStore.getState().agentContinuation).toBeNull();
        expect(
          useChatStore.getState().messages.map((message) => message.content),
        ).toContain(msg2.content);
      });

      it("途中で切れた作り直しは、後ろに行があれば元の返事の直後に入り、元の返事を作り直すと元の位置に入る。読み直した並びと画面は同じで、読み直した後の次の送信は途中の返事を送らない", async () => {
        const { rows } = setupAgentTurn();
        const user2: ChatMessage = {
          id: "msg-3",
          sessionId: "session-1",
          role: "user",
          content: "二つ目の質問",
          createdAt: "2025-01-01T00:00:02.000Z",
        };
        const reply2: ChatMessage = {
          id: "msg-4",
          sessionId: "session-1",
          role: "assistant",
          content: "二つ目の返事",
          createdAt: "2025-01-01T00:00:03.000Z",
        };
        const seed = [msg1, msg2, user2, reply2];
        for (const message of seed)
          rows.set(message.id, {
            role: message.role,
            content: message.content,
          });
        useChatStore.setState({ messages: seed });
        const shownContents = () =>
          useChatStore.getState().messages.map((message) => message.content);
        const expectReloadSameAsScreen = () =>
          expect(shownContents()).toEqual(
            reloadedMessages(seed).map((message) => message.content),
          );

        // 元の返事を作り直すと途中で切れる。後ろに行があるので、途中の返事は元の返事の直後に入る（2 回続けても同じ）。
        for (const partialText of ["途中の本文", "途中の本文 2"]) {
          mockSendAgentMessage.mockResolvedValueOnce({
            blocks: [{ type: "text", content: partialText }],
            stopReason: "max_tokens",
          } as never);
          await useChatStore.getState().regenerate(msg2.id);
        }
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        expect(shownContents()).toEqual([
          msg1.content,
          msg2.content,
          "途中の本文",
          "途中の本文 2",
          user2.content,
          reply2.content,
        ]);
        expectReloadSameAsScreen();

        // 正常に終わると、元の返事の位置に新しい返事が入り、途中の返事は記録として残る。
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "新しい回答" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().regenerate(msg2.id);
        expect(chatApi.deleteMessage).toHaveBeenCalledWith(msg2.id);
        expect(shownContents()).toEqual([
          msg1.content,
          "新しい回答",
          "途中の本文",
          "途中の本文 2",
          user2.content,
          reply2.content,
        ]);
        expectReloadSameAsScreen();

        // 読み直した後の次の送信は、途中の返事を送らず、置き換えた新しい返事を使う。
        useChatStore.setState({ messages: reloadedMessages(seed) });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "次の返事" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().sendMessage("次の質問");
        const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        expect(
          sent
            .filter((message) => message.role !== "system")
            .map((message) => message.content),
        ).toEqual([
          msg1.content,
          "新しい回答",
          user2.content,
          reply2.content,
          "次の質問",
        ]);
      });

      it("停止した作り直しは、後ろに行があれば元の返事の直後に入り、読み直した並びも同じになる", async () => {
        const { rows } = setupAgentTurn();
        const user2: ChatMessage = {
          ...msg1,
          id: "msg-3",
          content: "二つ目の質問",
          createdAt: "2025-01-01T00:00:02.000Z",
        };
        const reply2: ChatMessage = {
          ...msg2,
          id: "msg-4",
          content: "二つ目の返事",
          createdAt: "2025-01-01T00:00:03.000Z",
        };
        const seed = [msg1, msg2, user2, reply2];
        for (const { id, role, content } of seed)
          rows.set(id, { role, content });
        useChatStore.setState({ messages: seed });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [
            { type: "text", content: "途中の本文" },
            {
              type: "tool_use",
              id: "tu-stop",
              name: "unknown_probe_tool",
              input: {},
            },
          ],
          stopReason: "tool_use",
        } as never);
        mockSendAgentMessage.mockImplementationOnce(async () => {
          await vi.waitFor(() => {
            const { messages, streamingDraft } = useChatStore.getState();
            expect(
              [...messages, streamingDraft].map((item) => item?.content),
            ).toContain("途中の本文");
          });
          useChatStore.getState().stopGeneration();
          throw new Error("AI_REQUEST_STOPPED_BY_USER");
        });
        await useChatStore.getState().regenerate(msg2.id);

        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        const shown = useChatStore.getState().messages;
        expect(shown.map(({ content }) => content)).toEqual([
          msg1.content,
          msg2.content,
          "途中の本文",
          user2.content,
          reply2.content,
        ]);
        expect(shown[2]!.createdAt).toBe("2025-01-01T00:00:01.500Z");
        expect(reloadedMessages(seed).map(({ id }) => id)).toEqual(
          shown.map(({ id }) => id),
        );
      });

      it("旧い経路で上限（呼び出し回数）に達した作り直しも、普通に答え終わったら元の返事を置き換える", async () => {
        const { rows } = setupAgentTurn();
        rows.set(msg1.id, { role: "user", content: msg1.content });
        rows.set(msg2.id, { role: "assistant", content: msg2.content });
        useChatStore.setState({ messages: [msg1, msg2] });
        let calls = 0;
        let limitNotices = 0;
        const { callLimitMessage } = getAgentControlPrompts("ja");
        // 上限の知らせが届くまで道具を呼び続け、届いたら普通に答える。
        mockSendAgentMessage.mockImplementation(async (messages) => {
          calls += 1;
          if (calls > 40) throw new Error("上限の知らせが届かない");
          const limited = JSON.stringify(messages).includes(
            JSON.stringify(callLimitMessage),
          );
          if (limited) limitNotices += 1;
          return {
            blocks: [
              { type: "text", content: "上限の本文" },
              ...(limited
                ? []
                : [
                    {
                      type: "tool_use",
                      id: `tu-${calls}`,
                      name: "unknown_probe_tool",
                      input: {},
                    },
                  ]),
            ],
            stopReason: limited ? "end_turn" : "tool_use",
          } as never;
        });
        onTestFinished(() => {
          mockSendAgentMessage.mockReset();
        });
        await useChatStore.getState().regenerate(msg2.id);
        expect(calls).toBeGreaterThan(1);
        expect(limitNotices).toBe(1);
        expect(chatApi.deleteMessage).toHaveBeenCalledWith(msg2.id);
        const shown = useChatStore
          .getState()
          .messages.map((message) => message.content);
        expect(shown).not.toContain(msg2.content);
        expect(shown.some((content) => content.includes("上限の本文"))).toBe(
          true,
        );
      });

      it.each([
        ["断り", "refusal"],
        ["長さの上限", "max_tokens"],
        ["内容の制限", "content_filter"],
        ["途中の中断", "pause_turn"],
        ["上限の後の道具の呼び出し", "tool_use"],
      ])(
        "普通に答え終わらない作り直し（%s）は、元の返事を残して直後に並べ、次の送信に入れない",
        async (_, stopReason) => {
          const { rows } = setupAgentTurn();
          onTestFinished(() => {
            mockSendAgentMessage.mockReset();
          });
          const user2: ChatMessage = {
            ...msg1,
            id: "msg-3",
            content: "二つ目の質問",
            createdAt: "2025-01-01T00:00:02.000Z",
          };
          const reply2: ChatMessage = {
            ...msg2,
            id: "msg-4",
            content: "二つ目の返事",
            createdAt: "2025-01-01T00:00:03.000Z",
          };
          const seed = [msg1, msg2, user2, reply2];
          for (const { id, role, content } of seed)
            rows.set(id, { role, content });
          useChatStore.setState({ messages: seed, agentContinuation: null });
          let calls = 0;
          mockSendAgentMessage.mockImplementation(async () => {
            calls += 1;
            if (calls > 40) throw new Error("上限で止まらない");
            return {
              blocks: [
                { type: "text", content: "途中の本文" },
                ...(stopReason === "tool_use"
                  ? [
                      {
                        type: "tool_use",
                        id: `tu-${calls}`,
                        name: "unknown_probe_tool",
                        input: {},
                      },
                    ]
                  : []),
              ],
              stopReason,
            } as never;
          });
          await useChatStore.getState().regenerate(msg2.id);

          expect(chatApi.deleteMessage).not.toHaveBeenCalled();
          const shown = useChatStore.getState().messages;
          const partial = shown[2]!;
          expect(partial.content).toContain("途中の本文");
          expect(shown.map(({ id }) => id)).toEqual([
            msg1.id,
            msg2.id,
            partial.id,
            user2.id,
            reply2.id,
          ]);
          expect(reloadedMessages(seed).map(({ id }) => id)).toEqual(
            shown.map(({ id }) => id),
          );
          expect(JSON.parse(partial.metadata!)).toMatchObject(
            stopReason === "max_tokens"
              ? { output_truncated: true }
              : { stop_reason: "other" },
          );
          expect(useChatStore.getState().agentContinuation).toBeNull();

          useChatStore.setState({ messages: reloadedMessages(seed) });
          mockSendAgentMessage.mockReset().mockResolvedValueOnce({
            blocks: [{ type: "text", content: "次の返事" }],
            stopReason: "end_turn",
          } as never);
          await useChatStore.getState().sendMessage("次の質問");
          const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
            role: string;
            content: unknown;
          }[];
          expect(
            sent
              .filter((message) => message.role !== "system")
              .map((message) => message.content),
          ).toEqual([
            msg1.content,
            msg2.content,
            user2.content,
            reply2.content,
            "次の質問",
          ]);
        },
      );

      it.each([
        ["断り", "refusal", null],
        ["内容の制限", "content_filter", null],
        ["途中の中断", "pause_turn", null],
        ["上限の後の道具の呼び出し", "tool_use", "limit"],
      ])(
        "作り直しでない回が普通に答え終わらない時（%s）は、終わり方の印を付けず、続行の釦も変えない",
        async (_, stopReason, continuation) => {
          setupAgentTurn();
          useChatStore.setState({ agentContinuation: null });
          onTestFinished(() => {
            mockSendAgentMessage.mockReset();
          });
          let calls = 0;
          mockSendAgentMessage.mockImplementation(async () => {
            calls += 1;
            if (calls > 40) throw new Error("上限で止まらない");
            return {
              blocks: [
                { type: "text", content: "途中の本文" },
                ...(stopReason === "tool_use"
                  ? [
                      {
                        type: "tool_use",
                        id: `tu-${calls}`,
                        name: "unknown_probe_tool",
                        input: {},
                      },
                    ]
                  : []),
              ],
              stopReason,
            } as never;
          });
          await useChatStore.getState().sendMessage("質問");
          const { messages, agentContinuation } = useChatStore.getState();
          const reply = messages.at(-1)!;
          expect(reply.role).toBe("assistant");
          expect(reply.content).toContain("途中の本文");
          expect(JSON.parse(reply.metadata ?? "{}")).not.toHaveProperty(
            "stop_reason",
          );
          expect(agentContinuation?.reason ?? null).toBe(continuation);
        },
      );

      it("出典に使う書き込みが済んだ作り直しは、断りで終わっても新しい返事に置き換える", async () => {
        const { rows } = setupAgentTurn();
        rows.set(msg1.id, { role: "user", content: msg1.content });
        rows.set(msg2.id, { role: "assistant", content: msg2.content });
        useChatStore.setState({ messages: [msg1, msg2] });
        mockAgentCreateSnippet.mockResolvedValueOnce({ id: "s", title: "t" });
        mockSendAgentMessage
          .mockImplementationOnce(toolUseResponse("create_snippet", {}))
          .mockResolvedValueOnce({
            blocks: [{ type: "text", content: "断りの本文" }],
            stopReason: "refusal",
          } as never);
        await useChatStore.getState().regenerate(msg2.id);
        expect(mockAgentCreateSnippet).toHaveBeenCalledOnce();
        expect(chatApi.deleteMessage).toHaveBeenCalledWith(msg2.id);
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "次の返事" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().sendMessage("次の質問");
        const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        expect(
          sent
            .filter((message) => message.role !== "system")
            .map((message) => message.content),
        ).toEqual([msg1.content, "断りの本文", "次の質問"]);
      });

      it("作り直しでない途中の返事を続行するときは、途中の返事を今と同じく送る", async () => {
        setupAgentTurn();
        useChatStore.setState({ messages: [msg1, msg2] });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "途中の本文" }],
          stopReason: "max_tokens",
        } as never);
        await useChatStore.getState().sendMessage("次の質問");
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "続きの返事" }],
          stopReason: "end_turn",
        } as never);
        await useChatStore.getState().continueAgentRun();
        const sent = (mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        expect(
          sent
            .filter((message) => message.role !== "system")
            .map((message) => message.content),
        ).toEqual([
          msg1.content,
          msg2.content,
          "次の質問",
          "途中の本文",
          getAgentControlPrompts("ja").continuePrompt,
        ]);
      });

      it("reserves the assistant row before create_snippet and finalizes it by UPDATE", async () => {
        const { rows, events } = setupAgentTurn();
        let toolSourceId: string | null | undefined;
        let sourceSavedAtToolTime: boolean | null = null;
        let eventsAtToolTime: string[] = [];
        mockAgentCreateSnippet.mockImplementation(
          async (_input: unknown, chatMessageId?: string | null) => {
            toolSourceId = chatMessageId;
            sourceSavedAtToolTime = rows.has(chatMessageId ?? "");
            eventsAtToolTime = [...events];
            return { id: "snippet-1", title: "t" };
          },
        );
        const sent: { id?: string } = {};
        mockSendAgentMessage
          .mockImplementationOnce(toolUseResponse("create_snippet", sent))
          .mockResolvedValueOnce({
            blocks: [{ type: "text", content: "done" }],
            stopReason: "end_turn",
          });

        await useChatStore.getState().sendMessage("スニペットを作って");

        expect(mockAgentCreateSnippet).toHaveBeenCalledOnce();
        expect(sent.id).toBeTruthy();
        expect(toolSourceId).toBe(sent.id);
        // tool の実行時点で、出典の assistant 行は保存済み。
        expect(sourceSavedAtToolTime).toBe(true);
        // user の行は tool の時点では作らない（NIR-1 の user INSERT の時点を保つ）。
        expect(eventsAtToolTime).toEqual(["add:assistant"]);
        // 完了時の保存は、同じ id の assistant 行を最終の内容へ UPDATE する。
        expect(events).toEqual([
          "add:assistant",
          "add:user",
          "replace:assistant",
        ]);
        expect(rows.get(sent.id ?? "")).toEqual({
          role: "assistant",
          content: "done",
        });
        expect(chatApi.addMessage).toHaveBeenLastCalledWith(
          session1.id,
          "assistant",
          "done",
          expect.objectContaining({
            id: sent.id,
            replaceReservedAssistant: true,
          }),
        );
      });

      it("作り直しの途中の返答は元の返答と次の発言の間に残し、元の対だけを履歴に入れる", async () => {
        setupAgentTurn();
        const next = makeMessage("user", "次の発言");
        const stored = [msg1, msg2, next];
        useChatStore.setState({ agentMode: false, messages: stored });
        mockListMessages.mockResolvedValue(stored);
        mockSendChatMessageStream.mockImplementationOnce(
          async (_, _thinking, stream) => {
            stream.onTextDelta("途中");
            stream.onError("切断");
            return () => {};
          },
        );
        await useChatStore.getState().regenerate(msg2.id);
        expect(mockAddMessage).toHaveBeenCalledOnce();
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
        expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
        const reloaded = reloadedMessages(stored);
        expect(reloaded.map((row) => row.content)).toEqual([
          msg1.content,
          msg2.content,
          "途中",
          next.content,
        ]);
        expect(useChatStore.getState().messages).toMatchObject(reloaded);
        const { sendableHistory } =
          await import("@/application/chat/chatAssistantRowReservation");
        expect(sendableHistory(reloaded)).toEqual(stored);
      });

      it("道具の後、静止の間に失敗した回は出典の行だけを確定する", async () => {
        const { events } = setupAgentTurn();
        mockAgentCreateSnippet.mockResolvedValue({ id: "s", title: "t" });
        const sent: { id?: string } = {};
        let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
        onTestFinished(() => lease?.release());
        mockSendAgentMessage
          .mockImplementationOnce(toolUseResponse("create_snippet", sent))
          .mockImplementationOnce(async () => {
            lease = acquireQuiescenceLease("project-load");
            throw new Error("provider down");
          });

        await useChatStore.getState().sendMessage("スニペットを作って");

        expect(events).toEqual(["add:assistant", "replace:assistant"]);
        expect(chatApi.addMessage).toHaveBeenLastCalledWith(
          session1.id,
          "assistant",
          expect.any(String),
          expect.objectContaining({
            id: sent.id,
            metadata: expect.stringContaining("provider down"),
          }),
        );
      });

      it("道具の後で失敗した回は作者の文を保存して出典の行を確定する", async () => {
        const { rows, events } = setupAgentTurn();
        mockAgentCreateSnippet.mockResolvedValue({ id: "s", title: "t" });
        const sent: { id?: string } = {};
        mockSendAgentMessage
          .mockImplementationOnce(toolUseResponse("create_snippet", sent))
          .mockRejectedValueOnce(new Error("provider down"));

        await useChatStore.getState().sendMessage("スニペットを作って");

        expect(mockAgentCreateSnippet).toHaveBeenCalledOnce();
        expect(events).toEqual([
          "add:assistant",
          "add:user",
          "replace:assistant",
        ]);
        expect(rows.get(sent.id ?? "")?.role).toBe("assistant");
        // 本文の無い返答は、発言として記録しない。
        expect(
          vi
            .mocked(reserveChatMessageAdds)
            .mock.lastCall![0].map(({ role }) => role),
        ).toEqual(["user"]);
        expect(chatApi.addMessage).toHaveBeenLastCalledWith(
          session1.id,
          "assistant",
          expect.any(String),
          expect.objectContaining({
            id: sent.id,
            replaceReservedAssistant: true,
            metadata: expect.stringContaining("provider down"),
          }),
        );
      });

      it("finalizes the reserved row with stopped metadata when the turn is stopped after the tool", async () => {
        const { rows, events } = setupAgentTurn();
        mockAgentCreateSnippet.mockResolvedValue({ id: "s", title: "t" });
        const sent: { id?: string } = {};
        let rejectSecondCall!: (error: Error) => void;
        mockSendAgentMessage
          .mockImplementationOnce(toolUseResponse("create_snippet", sent))
          .mockImplementationOnce(
            () =>
              new Promise((_, reject) => {
                rejectSecondCall = reject;
              }),
          );

        const sendPromise = useChatStore
          .getState()
          .sendMessage("スニペットを作って");
        await vi.waitFor(() => {
          expect(mockAgentCreateSnippet).toHaveBeenCalledOnce();
          expect(mockSendAgentMessage).toHaveBeenCalledTimes(2);
        });
        useChatStore.getState().stopGeneration();
        rejectSecondCall(new Error("aborted by stop"));
        await sendPromise;

        // user の行は完了（停止）後の保存の時点。assistant の行は同じ id を更新する。
        expect(events).toEqual([
          "add:assistant",
          "add:user",
          "replace:assistant",
        ]);
        expect(rows.get(sent.id ?? "")?.role).toBe("assistant");
        expect(chatApi.addMessage).toHaveBeenLastCalledWith(
          session1.id,
          "assistant",
          expect.any(String),
          expect.objectContaining({
            id: sent.id,
            replaceReservedAssistant: true,
            metadata: expect.stringContaining('"stopped":true'),
          }),
        );
      });

      // 失敗・停止した turn が残した行（出典用の assistant 行。user の行は無い）。
      const leftoverRows = (): ChatMessage[] => [
        makeMessage("user", "前の質問", "prev-user"),
        makeMessage("assistant", "前の回答", "prev-assistant"),
        { ...makeMessage("assistant", "", "left-empty"), metadata: null },
        {
          ...makeMessage("assistant", "途中の本文", "left-failed"),
          metadata: JSON.stringify({ runtime_error: "provider down" }),
        },
      ];

      it("does not send the rows a failed or stopped turn left behind (agent path)", async () => {
        setupAgentTurn();
        useChatStore.setState({ messages: leftoverRows() });
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "plain" }],
          stopReason: "end_turn",
        });

        await useChatStore.getState().sendMessage("次の質問");

        const sent = (mockSendAgentMessage.mock.calls[0]?.[0] ?? []) as {
          role: string;
          content: unknown;
        }[];
        const texts = sent.map((message) => JSON.stringify(message.content));
        expect(texts.some((text) => text.includes("前の回答"))).toBe(true);
        expect(texts.some((text) => text.includes("途中の本文"))).toBe(false);
        expect(
          sent.filter(
            (message) =>
              message.role === "assistant" &&
              (message.content === "" ||
                (Array.isArray(message.content) &&
                  message.content.length === 0)),
          ),
        ).toEqual([]);
      });

      /** 要約が走る通常経路の準備（l5 を 1 にして、過去の行をすべて要約の対象にする）。 */
      const setupSummarizationTurn = () => {
        const history = Array.from({ length: 5 }, (_, index) => [
          makeMessage("user", `past-user-${index}`, `past-user-${index}`),
          makeMessage(
            "assistant",
            `past-assistant-${index}`,
            `past-assistant-${index}`,
          ),
        ]).flat();
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          // 残り行は古い側（要約の対象になる範囲）に置く。
          messages: [
            ...history.slice(0, 4),
            ...leftoverRows(),
            ...history.slice(4),
          ],
          agentMode: false,
          ragEnabled: false,
        });
        mockListMessages.mockResolvedValue(useChatStore.getState().messages);
        vi.mocked(contextBuilder.allocateLayerBudgets).mockReturnValueOnce({
          responseReservation: 1,
          l1: 1,
          l2: 1,
          l3: 1,
          l4: 1,
          l5: 1,
          degraded: false,
        });
        vi.mocked(chatApi.sendChatMessageWithThinking).mockResolvedValueOnce({
          text: "SUMMARY-MARKER-TEXT",
          thinkingBlocks: [],
          inputTokens: 1,
          outputTokens: 1,
        });
        mockAddMessage.mockImplementation(
          async (sessionId, role, content, extra) =>
            ({
              id: extra?.id ?? crypto.randomUUID(),
              sessionId,
              role,
              content,
              createdAt: "2026-01-01T00:00:00.000Z",
            }) as ChatMessage,
        );
        mockStreamResponse("新しい回答");
      };

      const writeRow: ChatMessage = {
        ...makeMessage("assistant", "", "stopped-write"),
        metadata: JSON.stringify({
          stopped: true,
          tool_calls: [
            {
              name: "update_event",
              params: { title: "変更" },
              resultSummary: "成功",
              tokensUsed: 5,
            },
          ],
        }),
      };

      it("本文なしの書込み行は通常送信と要約の入力・候補を変えない", async ({
        onTestFinished,
      }) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        for (const include of [false, true]) {
          resetSavedSummaries();
          setupSummarizationTurn();
          if (include) {
            const messages = [...useChatStore.getState().messages];
            messages.splice(1, 0, writeRow);
            useChatStore.setState({
              messages: [...messages, { ...writeRow, id: "recent-write" }],
            });
          }
          await useChatStore.getState().sendMessage("新しい質問");
        }
        for (const calls of [
          mockSendChatMessageStream.mock.calls,
          vi.mocked(chatApi.sendChatMessageWithThinking).mock.calls,
          vi.mocked(chatApi.markMessagesSummarized).mock.calls,
        ]) {
          expect(calls).toHaveLength(2);
          expect(calls[1][0]).toEqual(calls[0][0]);
        }
      });

      it("本文なしの書込み行は Agent の送信を変えない", async () => {
        for (const include of [false, true]) {
          setupAgentTurn();
          useChatStore.setState({
            messages: [...leftoverRows(), ...(include ? [writeRow] : [])],
          });
          mockSendAgentMessage.mockResolvedValueOnce({
            blocks: [{ type: "text", content: "応答" }],
            stopReason: "end_turn",
          });
          await useChatStore.getState().sendMessage("次の質問");
        }
        expect(mockSendAgentMessage).toHaveBeenCalledTimes(2);
        expect(mockSendAgentMessage.mock.calls[1][0]).toEqual(
          mockSendAgentMessage.mock.calls[0][0],
        );
      });

      it("本文なしの書込み行は Codex の初期履歴とリビジョンを変えない", async ({
        onTestFinished,
      }) => {
        const { settings } = useAiSettingsStore.getState();
        onTestFinished(() => useAiSettingsStore.setState({ settings }));
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "cli",
            model: "gpt-5",
            cli: {
              kind: "codex",
              binaryPath: "/usr/bin/codex",
              model: "gpt-5",
              codexTransport: "app-server",
            },
          },
        });
        mockSendCodexAppTurn.mockImplementation(async (_payload, callbacks) => {
          callbacks.onTextDelta("応答");
          callbacks.onDone({ stopReason: "completed" });
          return () => {};
        });
        const history = [makeMessage("user", "前の依頼")];
        for (const include of [false, true]) {
          useChatStore.setState({
            sessions: [session1],
            activeSessionId: session1.id,
            agentMode: false,
            ragEnabled: false,
            messages: include ? [...history, writeRow] : history,
          });
          await useChatStore.getState().sendMessage("次の質問");
        }
        expect(mockSendCodexAppTurn).toHaveBeenCalledTimes(2);
        const [[first], [second]] = mockSendCodexAppTurn.mock.calls;
        expect(first.bootstrapHistory).toContain("前の依頼");
        expect(second.bootstrapHistory).toEqual(first.bootstrapHistory);
        expect(second.historyRevision).toBe(first.historyRevision);
      });

      it("does not send the left rows but keeps the summary marker after summarization (normal path)", async () => {
        setupSummarizationTurn();

        await useChatStore.getState().sendMessage("新しい質問");

        expect(chatApi.addSummary).toHaveBeenCalledOnce();
        const passed = mockSendChatMessageStream.mock.calls[0]?.[0] ?? [];
        const contents = passed.map((message) =>
          typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content),
        );
        expect(
          contents.some((text) => text.includes("SUMMARY-MARKER-TEXT")),
        ).toBe(true);
        // 要約に入れた返答は、原文では送らない。
        expect(contents).not.toContain("past-assistant-0");
        expect(contents).not.toContain("途中の本文");
        expect(
          passed.filter(
            (message) => message.role === "assistant" && message.content === "",
          ),
        ).toEqual([]);
        expect(contents.at(-1)).toBe("新しい質問");
      });

      it("keeps the rows a failed or stopped turn left behind out of the summarization input", async () => {
        setupSummarizationTurn();

        await useChatStore.getState().sendMessage("新しい質問");

        const summarizationInput = JSON.stringify(
          vi.mocked(chatApi.sendChatMessageWithThinking).mock.calls[0]?.[0],
        );
        expect(summarizationInput).toContain("past-assistant-0");
        expect(summarizationInput).not.toContain("途中の本文");
        // 要約済みの印は、要約に入れた行にだけ付く（残り行は対象外のまま）。
        const markedIds = vi.mocked(chatApi.markMessagesSummarized).mock
          .calls[0]?.[0];
        expect(markedIds).toContain("past-assistant-0");
        expect(markedIds).not.toContain("left-failed");
        expect(markedIds).not.toContain("left-empty");
      });

      it("inserts the summary marker right after the last summarized candidate, before the left rows", async () => {
        setupSummarizationTurn();

        await useChatStore.getState().sendMessage("新しい質問");

        const ids = useChatStore.getState().messages.map((m) => m.id);
        const markerIndex = useChatStore
          .getState()
          .messages.findIndex((m) => m.metadata?.includes("summary_id"));
        const summarized = vi.mocked(chatApi.markMessagesSummarized).mock
          .calls[0]?.[0] as string[];
        const lastCandidateIndex = Math.max(
          ...summarized.map((id) => ids.indexOf(id)),
        );
        expect(markerIndex).toBe(lastCandidateIndex + 1);
        // 残り行は要約の対象外のまま、マーカーの後ろに並ぶ。
        expect(markerIndex).toBeLessThan(ids.indexOf("left-failed"));
        expect(markerIndex).toBeLessThan(ids.indexOf("left-empty"));
      });

      it("会話を開いたまま続けても、次の要約は保存済みの行だけから作る", async () => {
        const saved = new Set<string>();
        const rowsFrom = (name: string) =>
          Array.from({ length: 5 }, (_, index) => [
            makeMessage(
              "user",
              `${name}-user-${index}`,
              `${name}-user-${index}`,
            ),
            makeMessage(
              "assistant",
              `${name}-assistant-${index}`,
              `${name}-assistant-${index}`,
            ),
          ]).flat();
        // 途中で失敗した返答は、DB に無いまま一覧に並ぶ。
        const unsaved = [
          makeMessage("user", "unsaved-user", "unsaved-user"),
          makeMessage("assistant", "unsaved-assistant", "unsaved-assistant"),
        ];
        const summaries: ChatSummary[] = [];
        vi.mocked(chatApi.listSummaries).mockImplementation(async () => [
          ...summaries,
        ]);
        // DB と同じく、保存されていない行を元にした要約は残らない。
        vi.mocked(chatApi.addSummary).mockImplementation(
          async (sessionId, summary, sourceMessageIds) => {
            if (!sourceMessageIds.every((id) => saved.has(id)))
              throw new Error("FOREIGN KEY constraint failed");
            const generation = summaries.length + 1;
            const row: ChatSummary = {
              id: String(generation),
              sessionId,
              summary,
              sourceMessageIds,
              tokenCount: 1,
              generation,
              sourceMsgCount: sourceMessageIds.length,
              lastMsgId: sourceMessageIds.at(-1)!,
              createdAt: "2026-01-01T00:00:00.000Z",
            };
            summaries.push(row);
            return row;
          },
        );
        onTestFinished(() => {
          vi.mocked(chatApi.listSummaries).mockResolvedValue([]);
          vi.mocked(chatApi.addSummary).mockReset();
        });
        async function continueWith(name: string) {
          const shown =
            name === "past" ? null : useChatStore.getState().messages;
          setupSummarizationTurn();
          if (shown)
            useChatStore.setState({
              messages: [...shown, ...unsaved, ...rowsFrom(name)],
            });
          const rows = useChatStore
            .getState()
            .messages.filter(({ id }) => !/^(summary|unsaved)-/.test(id));
          for (const { id } of rows) saved.add(id);
          mockListMessages.mockResolvedValue(rows);
          await useChatStore.getState().sendMessage(`${name} の質問`);
        }
        await continueWith("past");
        await continueWith("later");
        expect(
          summaries.map(({ sourceMessageIds }) => sourceMessageIds),
        ).toEqual([
          expect.arrayContaining(["past-assistant-0"]),
          expect.arrayContaining(["later-assistant-0"]),
        ]);
        expect(
          useChatStore
            .getState()
            .messages.find(({ id }) => id === "unsaved-assistant")
            ?.isSummarized,
        ).toBeFalsy();
        const calls = vi.mocked(chatApi.sendChatMessageWithThinking).mock.calls;
        expect(calls).toHaveLength(2);
        // 画面には要約の印が 2 つとも並び、送信には最新の 1 つだけが入る。
        expect(
          useChatStore
            .getState()
            .messages.filter(({ id }) => id.startsWith("summary-")),
        ).toHaveLength(2);
        expect(
          mockSendChatMessageStream.mock.calls
            .at(-1)![0]
            .filter(({ content }) => content.includes("SUMMARY-MARKER-TEXT")),
        ).toHaveLength(1);
        // 前の要約は、行としてではなく、保存済みの要約として 1 回だけ渡す。
        expect(
          JSON.stringify(calls[1]![0]).split("SUMMARY-MARKER-TEXT"),
        ).toHaveLength(2);
      });

      it.each(["元にできる保存済みの行が無い", "保存済みの行を読めない"])(
        "%s時は要約を頼まず、そのまま送る",
        async (name) => {
          setupSummarizationTurn();
          if (name.startsWith("元")) mockListMessages.mockResolvedValue([]);
          else mockListMessages.mockRejectedValue(new Error("read failed"));
          onTestFinished(() => {
            vi.mocked(chatApi.sendChatMessageWithThinking).mockReset();
          });
          await useChatStore.getState().sendMessage("新しい質問");
          expect(chatApi.sendChatMessageWithThinking).not.toHaveBeenCalled();
          expect(chatApi.addSummary).not.toHaveBeenCalled();
          const sent = mockSendChatMessageStream.mock.calls.at(-1)![0];
          expect(
            sent.filter(({ content }) => content.startsWith("past-assistant-")),
          ).toHaveLength(5);
          expect(sent.at(-1)?.content).toBe("新しい質問");
        },
      );

      it("作り直しの回で要約しても、置き換える元の返答を送らない", async () => {
        setupSummarizationTurn();
        await useChatStore.getState().regenerate("past-assistant-4");
        expect(chatApi.addSummary).toHaveBeenCalledOnce();
        const contents = mockSendChatMessageStream.mock.calls
          .at(-1)![0]
          .map(({ content }) => content);
        expect(
          contents.filter((content) => content.includes("SUMMARY-MARKER-TEXT")),
        ).toHaveLength(1);
        expect(contents.at(-1)).toBe("past-user-4");
        expect(contents).not.toContain("past-assistant-4");
      });

      it("does not regenerate from an earlier turn's user when the assistant row has no user before it", async () => {
        setupAgentTurn();
        const sendMessage = vi.fn(async () => {});
        const originalSendMessage = useChatStore.getState().sendMessage;
        // 再読込の後の形（user の行は完了時にしか保存されないので、残り行の前は前の turn）。
        useChatStore.setState({ messages: leftoverRows(), sendMessage });
        try {
          await useChatStore.getState().regenerate("left-failed");
          await useChatStore.getState().regenerate("left-empty");
          expect(sendMessage).not.toHaveBeenCalled();

          // 通常の assistant（直前が user）は従来どおり、その user を再送する。
          await useChatStore.getState().regenerate("prev-assistant");
          expect(sendMessage).toHaveBeenCalledOnce();
          expect(sendMessage).toHaveBeenCalledWith(
            "前の質問",
            undefined,
            expect.objectContaining({
              _replaceAssistantMessageId: "prev-assistant",
            }),
          );
        } finally {
          useChatStore.setState({ sendMessage: originalSendMessage });
        }
      });

      it("still regenerates a failed row whose user row is in the store (same session)", async () => {
        setupAgentTurn();
        const sendMessage = vi.fn(async () => {});
        const originalSendMessage = useChatStore.getState().sendMessage;
        useChatStore.setState({
          messages: [
            makeMessage("user", "失敗した質問", "failed-user"),
            {
              ...makeMessage("assistant", "途中の本文", "failed-assistant"),
              metadata: JSON.stringify({ runtime_error: "provider down" }),
            },
          ],
          sendMessage,
        });
        try {
          await useChatStore.getState().regenerate("failed-assistant");
          expect(sendMessage).toHaveBeenCalledWith(
            "失敗した質問",
            undefined,
            expect.objectContaining({
              _replaceAssistantMessageId: "failed-assistant",
            }),
          );
        } finally {
          useChatStore.setState({ sendMessage: originalSendMessage });
        }
      });

      it("別の会話に移っても予約した行に返答と道具の記録を残す", async () => {
        const { rows, events } = setupAgentTurn();
        mockAgentCreateSnippet.mockResolvedValue({ id: "s", title: "t" });
        const sent: { id?: string } = {};
        mockSendAgentMessage
          .mockImplementationOnce(toolUseResponse("create_snippet", sent))
          .mockImplementationOnce(async () => {
            // 2 回目の応答の前に別の session へ移る（turn は current のまま、停止もしない）。
            useChatStore.setState({ activeSessionId: "another-session" });
            return {
              blocks: [{ type: "text", content: "late" }],
              stopReason: "end_turn",
            } as never;
          });

        await useChatStore.getState().sendMessage("スニペットを作って");

        expect(mockAgentCreateSnippet).toHaveBeenCalledOnce();
        expect(events).toEqual([
          "add:assistant",
          "add:user",
          "replace:assistant",
        ]);
        expect(rows.get(sent.id ?? "")).toEqual({
          role: "assistant",
          content: "late",
        });
        const settled = vi.mocked(chatApi.addMessage).mock.lastCall;
        expect(settled?.[3]).toMatchObject({
          id: sent.id,
          replaceReservedAssistant: true,
        });
        expect(settled?.[0]).toBe(session1.id);
        expect(settled?.[3]?.metadata).not.toContain('"stopped"');
        expect(JSON.parse(settled?.[3]?.metadata ?? "{}")).toMatchObject({
          tool_calls: [expect.objectContaining({ name: "create_snippet" })],
        });
      });

      it("別の会話に移った後の通信失敗は予約した行に失敗として残す", async () => {
        const { events } = setupAgentTurn();
        mockAgentCreateSnippet.mockResolvedValue({ id: "s", title: "t" });
        const sent: { id?: string } = {};
        let rejectSecondCall!: (error: Error) => void;
        mockSendAgentMessage
          .mockImplementationOnce(toolUseResponse("create_snippet", sent))
          .mockImplementationOnce(
            () =>
              new Promise((_, reject) => {
                rejectSecondCall = reject;
              }),
          );

        const sendPromise = useChatStore
          .getState()
          .sendMessage("スニペットを作って");
        await vi.waitFor(() => {
          expect(mockSendAgentMessage).toHaveBeenCalledTimes(2);
        });
        useChatStore.setState({ activeSessionId: "another-session" });
        rejectSecondCall(new Error("transport closed"));
        await sendPromise;

        expect(events).toEqual([
          "add:assistant",
          "add:user",
          "replace:assistant",
        ]);
        expect(chatApi.addMessage).toHaveBeenLastCalledWith(
          session1.id,
          "assistant",
          expect.any(String),
          expect.objectContaining({
            id: sent.id,
            replaceReservedAssistant: true,
            metadata: expect.stringContaining(
              '"runtime_error":"transport closed"',
            ),
          }),
        );
      });

      it("does not reserve a row for a turn without a source-bearing write tool", async () => {
        const { events } = setupAgentTurn();
        mockSendAgentMessage.mockResolvedValueOnce({
          blocks: [{ type: "text", content: "plain" }],
          stopReason: "end_turn",
        });

        await useChatStore.getState().sendMessage("調べて");

        expect(events).toEqual(["add:user", "add:assistant"]);
        expect(chatApi.addMessage).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ replaceReservedAssistant: true }),
        );
      });
    });

    it("preserves a stopped agent turn when the in-flight transport rejects", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        agentMode: true,
      });

      let rejectSecondCall!: (error: Error) => void;
      mockSendAgentMessage
        .mockResolvedValueOnce({
          blocks: [
            { type: "text", content: "途中回答" },
            {
              type: "tool_use",
              id: "tool-1",
              name: "undeclared_tool",
              input: {},
            },
          ],
          stopReason: "tool_use",
        })
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectSecondCall = reject;
            }),
        );

      try {
        const sendPromise = useChatStore.getState().sendMessage("調べて");
        await vi.waitFor(() => {
          expect(useChatStore.getState().messages.at(-1)?.content).toBe(
            "途中回答",
          );
        });

        const signal = mockSendAgentMessage.mock.calls.at(-1)?.[16];
        expect(signal?.aborted).toBe(false);
        useChatStore.getState().stopGeneration();
        expect(signal?.aborted).toBe(true);
        rejectSecondCall(new Error("aborted by stop"));
        await sendPromise;

        const state = useChatStore.getState();
        expect(state.isStreaming).toBe(false);
        expect(state.error).toBeNull();
        expect(state.messages.map((message) => message.content)).toEqual([
          "調べて",
          "途中回答",
        ]);
        expect(
          JSON.parse(state.messages.at(-1)?.metadata ?? "{}"),
        ).toMatchObject({ stopped: true });
        const stoppedUser = state.messages.find(
          (message) => message.role === "user",
        );
        const stoppedAssistant = state.messages.find(
          (message) => message.role === "assistant",
        );
        expect(chatApi.addMessage).toHaveBeenCalledWith(
          session1.id,
          "user",
          "調べて",
          expect.objectContaining({
            id: expect.any(String),
            createdAt: stoppedUser?.createdAt,
          }),
        );
        const assistantPersistCall = vi
          .mocked(chatApi.addMessage)
          .mock.calls.find(
            (call) => call[0] === session1.id && call[1] === "assistant",
          );
        expect(assistantPersistCall?.[2]).toBe("途中回答");
        expect(assistantPersistCall?.[3]).toMatchObject({
          id: expect.any(String),
          createdAt: stoppedAssistant?.createdAt,
        });
        expect(
          JSON.parse(
            String(
              (assistantPersistCall?.[3] as { metadata?: string } | undefined)
                ?.metadata ?? "{}",
            ),
          ),
        ).toMatchObject({ stopped: true });
      } finally {
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("vetoes lifecycle authority when stopped Agent persistence fails", async () => {
      Object.assign(globalThis, {
        [LIFECYCLE_TRACE_OPT_IN_KEY]: true,
      });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        agentMode: true,
      });
      let rejectSecondCall!: (error: Error) => void;
      mockSendAgentMessage
        .mockResolvedValueOnce({
          blocks: [
            { type: "text", content: "停止前のAgent回答" },
            {
              type: "tool_use",
              id: "tool-stop-persist",
              name: "undeclared_tool",
              input: {},
            },
          ],
          stopReason: "tool_use",
        })
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectSecondCall = reject;
            }),
        );
      const persistenceFailure = new Error("stopped Agent write failed");
      mockAddMessage.mockRejectedValue(persistenceFailure);
      const events: LifecycleTraceEvent[] = [];
      const unsubscribe = subscribeLifecycleTrace((event) =>
        events.push(event),
      );
      const send = useChatStore.getState().sendMessage("Agentを停止する");
      await vi.waitFor(() =>
        expect(useChatStore.getState().messages.at(-1)?.content).toBe(
          "停止前のAgent回答",
        ),
      );
      const lease = acquireQuiescenceLease("project-load", {
        transition: {
          kind: "project",
          from: {
            workspacePath: "/workspace/chat-store-test",
            workspaceOpenRevision: 1,
            projectId: "proj-1",
          },
          to: {
            workspacePath: "/workspace/chat-store-test",
            workspaceOpenRevision: 1,
            projectId: "proj-2",
          },
        },
      });
      const providerEntered = deferred<void>();
      let authorityCommitted = false;
      const switching = (async () => {
        await flushStrictQuiescence(
          chatQuiescenceDependencies({
            onScopedMutations: () => providerEntered.resolve(),
          }),
          { transition: lease.transition },
        );
        authorityCommitted = true;
        lease.transition?.advance("authority-commit");
      })();
      const sendFailure = expect(send).rejects.toMatchObject({
        name: "ChatTurnPersistenceError",
        cause: persistenceFailure,
      });
      const switchFailure = expect(switching).rejects.toMatchObject({
        name: "StrictQuiescenceError",
      });

      try {
        await providerEntered.promise;
        useChatStore.getState().stopGeneration();
        rejectSecondCall(new Error("aborted by stop"));

        await sendFailure;
        await switchFailure;
        expect(authorityCommitted).toBe(false);
        expect(
          events
            .filter(
              (event) => event.transitionId === lease.transition?.transitionId,
            )
            .map((event) => event.phase),
        ).toEqual([
          "switch-requested",
          "quiescence-started",
          "old-stream-completed",
        ]);
      } finally {
        lease.release();
        mockAddMessage.mockResolvedValue(msg1);
        await flushQuiescenceProviderStage("scoped-mutations");
        unsubscribe();
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it.each(["project", "workspace"] as const)(
      "propagates Agent persistence failure through %s strict lifecycle quiescence",
      async (transitionKind) => {
        Object.assign(globalThis, {
          [LIFECYCLE_TRACE_OPT_IN_KEY]: true,
        });
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "openrouter/anthropic/claude-sonnet-4.6",
          },
        });
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          messages: [],
          agentMode: true,
        });
        const agentResponse =
          deferred<Awaited<ReturnType<typeof chatApi.sendAgentMessage>>>();
        mockSendAgentMessage.mockImplementationOnce(
          () => agentResponse.promise,
        );
        const persistenceFailure = new Error("Agent chat write failed");
        mockAddMessage.mockRejectedValue(persistenceFailure);
        const events: LifecycleTraceEvent[] = [];
        const unsubscribe = subscribeLifecycleTrace((event) =>
          events.push(event),
        );
        const send = useChatStore.getState().sendMessage("Agentで調べて");
        await vi.waitFor(() => expect(mockSendAgentMessage).toHaveBeenCalled());
        const lease = acquireQuiescenceLease(
          transitionKind === "project" ? "project-load" : "workspace-open",
          {
            transition: {
              kind: transitionKind,
              from: {
                workspacePath: "/workspace/chat-store-test",
                workspaceOpenRevision: 1,
                projectId: "proj-1",
              },
              to: {
                workspacePath:
                  transitionKind === "workspace"
                    ? "/workspace/next"
                    : "/workspace/chat-store-test",
                workspaceOpenRevision: transitionKind === "workspace" ? 2 : 1,
                projectId: "proj-2",
              },
            },
          },
        );
        const providerEntered = deferred<void>();
        let authorityCommitted = false;
        const switching = (async () => {
          await flushStrictQuiescence(
            chatQuiescenceDependencies({
              onScopedMutations: () => providerEntered.resolve(),
            }),
            { transition: lease.transition },
          );
          authorityCommitted = true;
          lease.transition?.advance("authority-commit");
        })();

        try {
          await providerEntered.promise;
          agentResponse.resolve({
            blocks: [{ type: "text", content: "Agent回答" }],
            stopReason: "end_turn",
          });

          await expect(send).rejects.toMatchObject({
            name: "ChatTurnPersistenceError",
            cause: persistenceFailure,
          });
          await expect(switching).rejects.toMatchObject({
            name: "StrictQuiescenceError",
          });

          expect(authorityCommitted).toBe(false);
          expect(
            events
              .filter(
                (event) =>
                  event.transitionId === lease.transition?.transitionId,
              )
              .map((event) => event.phase),
          ).toEqual([
            "switch-requested",
            "quiescence-started",
            "old-stream-completed",
          ]);
        } finally {
          lease.release();
          mockAddMessage.mockResolvedValue(msg1);
          await flushQuiescenceProviderStage("scoped-mutations");
          unsubscribe();
          Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
          useChatStore.setState({ agentMode: false, ragEnabled: false });
          useAiSettingsStore.setState({ settings: null });
        }
      },
    );

    it("holds workspace quiescence until first Agent title persistence finishes", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        agentMode: true,
        ragEnabled: false,
      });
      const agentResponse =
        deferred<Awaited<ReturnType<typeof chatApi.sendAgentMessage>>>();
      const titleGeneration = deferred<string | null>();
      const titleUpdateWorkspacePaths: Array<string | null> = [];
      mockSendAgentMessage.mockImplementationOnce(() => agentResponse.promise);
      mockGenerateSessionTitle.mockReturnValueOnce(titleGeneration.promise);
      mockUpdateSessionTitleIfAutomatic.mockImplementationOnce(async () => {
        titleUpdateWorkspacePaths.push(
          getCurrentImeWorkspaceIdentity()?.path ?? null,
        );
        return true;
      });

      const send = useChatStore
        .getState()
        .sendMessage("workspace-scoped Agent title");
      await vi.waitFor(() => expect(mockSendAgentMessage).toHaveBeenCalled());
      const providerEntered = deferred<void>();
      let switchSettled = false;
      const switching = flushStrictQuiescence(
        chatQuiescenceDependencies({
          onScopedMutations: () => providerEntered.resolve(),
        }),
      ).then(() => {
        setCurrentImeWorkspaceIdentity({
          path: "/workspace/next",
          openRevision: 2,
        });
        switchSettled = true;
      });

      try {
        await providerEntered.promise;
        agentResponse.resolve({
          blocks: [{ type: "text", content: "first Agent response" }],
          stopReason: "end_turn",
        });
        await send;
        await vi.waitFor(() =>
          expect(mockGenerateSessionTitle).toHaveBeenCalledOnce(),
        );
        await Promise.resolve();

        expect(switchSettled).toBe(false);

        titleGeneration.resolve("Scoped Agent title");
        await switching;

        expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledWith(
          session1.id,
          "Scoped Agent title",
        );
        expect(titleUpdateWorkspacePaths).toEqual([
          "/workspace/chat-store-test",
        ]);
        expect(useChatStore.getState().sessions[0]?.title).toBe(
          "Scoped Agent title",
        );
      } finally {
        titleGeneration.resolve("Scoped Agent title");
        await switching;
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("does not publish a generated Agent title after a manual rename wins", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        agentMode: true,
        ragEnabled: false,
      });
      const titleGeneration = deferred<string | null>();
      const manualSession = {
        ...session1,
        title: "Manual Agent title",
        titleManual: 1,
      };
      mockSendAgentMessage.mockResolvedValueOnce({
        blocks: [{ type: "text", content: "first Agent response" }],
        stopReason: "end_turn",
      });
      mockGenerateSessionTitle.mockReturnValueOnce(titleGeneration.promise);
      mockUpdateSessionTitleIfAutomatic.mockResolvedValueOnce(false);

      try {
        await useChatStore.getState().sendMessage("Agent question");
        await vi.waitFor(() =>
          expect(mockGenerateSessionTitle).toHaveBeenCalledOnce(),
        );

        await chatApi.updateSessionTitle(session1.id, manualSession.title);
        useChatStore.setState({ sessions: [manualSession] });
        titleGeneration.resolve("Stale Agent title");
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledWith(
          session1.id,
          "Stale Agent title",
        );
        expect(useChatStore.getState().sessions).toEqual([manualSession]);
      } finally {
        titleGeneration.resolve("Stale Agent title");
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("does not publish a generated Agent title when a manual rename commits before session reload", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        agentMode: true,
        ragEnabled: false,
      });
      const titleGeneration = deferred<string | null>();
      const titleUpdate = deferred<boolean>();
      const persistedRead = deferred<ChatSession | null>();
      const persistedReadStarted = deferred<void>();
      const manualSession = {
        ...session1,
        title: "Manual Agent title during IPC",
        titleManual: 1,
      };
      mockSendAgentMessage.mockResolvedValueOnce({
        blocks: [{ type: "text", content: "first Agent response" }],
        stopReason: "end_turn",
      });
      mockGenerateSessionTitle.mockReturnValueOnce(titleGeneration.promise);
      mockUpdateSessionTitleIfAutomatic.mockReturnValueOnce(
        titleUpdate.promise,
      );

      try {
        await useChatStore.getState().sendMessage("Agent question");
        await vi.waitFor(() =>
          expect(mockGenerateSessionTitle).toHaveBeenCalledOnce(),
        );

        titleGeneration.resolve("Stale Agent title");
        await vi.waitFor(() =>
          expect(mockUpdateSessionTitleIfAutomatic).toHaveBeenCalledOnce(),
        );
        mockGetSessionForProject.mockImplementationOnce(() => {
          persistedReadStarted.resolve();
          return persistedRead.promise;
        });
        titleUpdate.resolve(true);
        await persistedReadStarted.promise;

        await chatApi.updateSessionTitle(session1.id, manualSession.title);
        mockListSessions.mockResolvedValueOnce([manualSession]);
        await expect(
          useChatStore.getState().loadSessions("scene-1"),
        ).resolves.toBe(true);
        expect(useChatStore.getState().sessions).toEqual([manualSession]);

        // The query started before the manual commit and resolves with its
        // captured titleManual=0 snapshot after loadSessions publishes 1.
        persistedRead.resolve({
          ...session1,
          title: "Stale Agent title",
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(mockUpdateSessionTitle).toHaveBeenCalledWith(
          session1.id,
          manualSession.title,
        );
        expect(useChatStore.getState().sessions).toEqual([manualSession]);
        expect(mockGetSessionForProject).toHaveBeenLastCalledWith(
          session1.id,
          session1.projectId,
        );
      } finally {
        titleGeneration.resolve("Stale Agent title");
        titleUpdate.resolve(true);
        persistedRead.resolve(manualSession);
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("public RAG excludes private history and records truncation without Agent continuation", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [makeMessage("assistant", "PRIVATE HISTORY")],
        agentMode: false,
        ragEnabled: true,
      });
      mockSendAgentMessage.mockResolvedValueOnce({
        blocks: [{ type: "text", content: "public partial answer" }],
        stopReason: "max_tokens",
      });

      try {
        await useChatStore
          .getState()
          .sendMessage("public question", "TRUSTED COMMAND INSTRUCTION");

        const sentMessages = mockSendAgentMessage.mock.calls.at(-1)?.[0] ?? [];
        expect(sentMessages).toContainEqual({
          role: "system",
          content: expect.stringContaining("TRUSTED COMMAND INSTRUCTION"),
        });
        expect(sentMessages).toContainEqual({
          role: "user",
          content: "public question",
        });
        expect(JSON.stringify(sentMessages)).not.toContain("PRIVATE HISTORY");
        const assistant = useChatStore.getState().messages.at(-1)!;
        expect(JSON.parse(assistant.metadata ?? "{}")).toMatchObject({
          output_truncated: true,
        });
        expect(useChatStore.getState().agentContinuation).toBeNull();
        expect(mockSendAgentMessage.mock.calls[0]?.[1]).toEqual([]);
        expect(mockAddMessage).toHaveBeenCalledWith(
          session1.id,
          "assistant",
          "public partial answer",
          expect.objectContaining({
            metadata: expect.stringContaining('"output_truncated":true'),
          }),
        );
      } finally {
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("accumulates parent and research Agent drift without changing aggregate tokens", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
        agentMode: true,
        ragEnabled: false,
      });
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "agent telemetry system prompt",
        totalTokens: 42,
        layers: [],
        contextPlan: {
          requestId: "request-agent-telemetry",
          items: [],
          decisions: [],
          usage: {
            candidateTokens: 0,
            selectedTokens: 0,
            trimmedTokens: 0,
            budgetTokens: 1_000,
          },
          digest: "ctx-agent-telemetry",
        },
      });
      mockSendAgentMessage
        .mockResolvedValueOnce({
          blocks: [
            {
              type: "tool_use",
              id: "research-1",
              name: "run_research",
              input: { task: "moon archives" },
            },
          ],
          stopReason: "tool_use",
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 100,
          cacheWriteTokens: 20,
        })
        .mockResolvedValueOnce({
          blocks: [{ type: "text", content: "research findings" }],
          stopReason: "end_turn",
          inputTokens: 30,
          outputTokens: 6,
          cacheReadTokens: 200,
          cacheWriteTokens: 40,
        })
        .mockResolvedValueOnce({
          blocks: [{ type: "text", content: "final answer" }],
          stopReason: "end_turn",
          inputTokens: 20,
          outputTokens: 7,
          cacheReadTokens: 300,
          cacheWriteTokens: 60,
        });

      try {
        await useChatStore.getState().sendMessage("調べて");

        const sendSignals = mockSendAgentMessage.mock.calls.map(
          (call) => call[16],
        );
        expect(sendSignals[0]).toBeInstanceOf(AbortSignal);
        expect(sendSignals[1]).toBe(sendSignals[0]);
        expect(sendSignals[2]).toBe(sendSignals[0]);

        const agentUsage = mockRecordAiUsage.mock.calls
          .map(([input]) => input)
          .filter((input) => input.surface === "agent");
        const byScope = new Map(
          agentUsage.map((input) => {
            const drift = input.metadata?.["inputTokenDrift"] as Record<
              string,
              unknown
            >;
            return [drift["scope"], { input, drift }];
          }),
        );
        const research = byScope.get("agent-research");
        const parent = byScope.get("agent-parent");

        expect(research?.input).toMatchObject({
          provider: "anthropic",
          projectId: "proj-1",
          tokensIn: 30,
          tokensOut: 6,
          cacheReadTokens: 200,
          cacheWriteTokens: 40,
        });
        expect(research?.drift).toMatchObject({
          contextPlanDigest: null,
          language: "ja",
          normalizedActualInputTokens: 270,
          requestCount: 1,
        });
        expect(parent?.input).toMatchObject({
          provider: "anthropic",
          projectId: "proj-1",
          // Existing Agent aggregate semantics stay as raw provider input sums.
          tokensIn: 30,
          tokensOut: 12,
          cacheReadTokens: 400,
          cacheWriteTokens: 80,
        });
        expect(parent?.drift).toMatchObject({
          contextPlanDigest: expect.stringMatching(/^ctx-/),
          language: "ja",
          normalizedActualInputTokens: 510,
          requestCount: 2,
          safetyMarginTokens: 64,
        });
        expect(parent?.drift["deltaInputTokens"]).toBe(
          510 - Number(parent?.drift["estimatedInputTokens"]),
        );
      } finally {
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("sets isStreaming to true during API call", async () => {
      let streamingDuringCall = false;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks: StreamCallbacks) => {
          streamingDuringCall = useChatStore.getState().isStreaming;
          callbacks.onTextDelta("");
          callbacks.onDone({ stopReason: "end_turn" });
          return () => {};
        },
      );

      await useChatStore.getState().sendMessage("テスト");

      expect(streamingDuringCall).toBe(true);
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it("sets error on API failure", async () => {
      mockStreamError("API error");

      await useChatStore.getState().sendMessage("テスト");

      const { error, isStreaming } = useChatStore.getState();
      expect(error).toBe("API error");
      expect(isStreaming).toBe(false);
    });

    it.each(cliFailureCases)(
      "CLI の起動時の表示: %s %s",
      async (locale, message, expected, kind, model) => {
        const { changeUiLanguage } = await import("@/lib/i18n");
        const cliApi = await import("./cliApi");
        const previous = useAiSettingsStore.getState().settings;
        const send = vi
          .spyOn(cliApi, "sendCliChatStream")
          .mockImplementation(async (_payload, _context, callbacks) => {
            vi.useFakeTimers();
            callbacks.onError(message);
            return () => {};
          });
        onTestFinished(async () => {
          vi.useRealTimers();
          send.mockRestore();
          useAiSettingsStore.setState({ settings: previous });
          await changeUiLanguage("ja");
        });
        await changeUiLanguage(locale);
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "cli",
            model,
            cli: { kind, binaryPath: `/opt/${kind}`, model },
          },
        });
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        vi.mocked(toast.error).mockClear();
        vi.mocked(toast.warning).mockClear();
        await useChatStore.getState().sendMessage("テスト");
        expect(send).toHaveBeenCalledOnce();
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(expected);
        expect(toast.warning).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toBe(expected);
        expect(useChatStore.getState().isStreaming).toBe(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(send).toHaveBeenCalledOnce();
        const { chatFailure } =
          await import("@/application/chat/chatStoreSupport");
        expect(chatFailure(new Error(message))).toEqual({
          msg: message,
          fixed: expected,
          kind: null,
        });
      },
    );

    it("codex の自動選択時の表示", async () => {
      const [, message, expected] = cliFailureCases[0];
      await import("./cliApi");
      const previous = useAiSettingsStore.getState().settings;
      onTestFinished(() => useAiSettingsStore.setState({ settings: previous }));
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/opt/codex",
            model: "gpt-5",
            codexTransport: "auto",
          },
        },
      });
      useChatStore.setState({ agentMode: false, ragEnabled: false });
      mockSendCodexAppTurn.mockImplementationOnce(async (_, callbacks) => {
        callbacks.onFallback?.();
        callbacks.onError(message);
        return () => {};
      });
      vi.mocked(toast.error).mockClear();
      await useChatStore.getState().sendMessage("テスト");
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(expected);
      expect(useChatStore.getState().error).toBe(expected);
    });

    it("toasts the reason of the profile activation's AI terminal, keeping the raw code in the store (DA-2 D-10 (a))", async () => {
      const { ensureProfileEgressAiStopTranslations } =
        await import("@/features/profile-egress/profileEgressAiStopText");
      ensureProfileEgressAiStopTranslations();
      vi.mocked(toast.error).mockClear();
      mockStreamError("D2A_EGRESS_DENIED: profile-activation-stopped");

      await useChatStore.getState().sendMessage("テスト");

      expect(useChatStore.getState().error).toBe(
        "D2A_EGRESS_DENIED: profile-activation-stopped",
      );
      expect(toast.error).toHaveBeenCalledOnce();
      const shown = String(vi.mocked(toast.error).mock.calls[0]?.[0]);
      expect(shown).not.toContain("D2A_EGRESS_DENIED");
      expect(shown).toBe(
        "外部送信の制限を有効にする処理が始まったため、AI の処理を止めました。",
      );
    });

    it("toasts the reason of a discarded legacy AI result on the Agent path (DA-2 D-10 (a), R3-6)", async () => {
      const { ensureProfileEgressAiStopTranslations } =
        await import("@/features/profile-egress/profileEgressAiStopText");
      ensureProfileEgressAiStopTranslations();
      const discarded =
        "D2A_EGRESS_DENIED: old-external-ai: route send_agent_message completed after profile restriction began";
      const previousSettings = useAiSettingsStore.getState().settings;
      configurePlainCaptureTurn();
      useChatStore.setState({
        agentMode: true,
        sessionAgentToolsSnapshot: null,
      });
      installChatCaptureBridge(async () => ({ ok: true, value: [] }));
      mockSendAgentMessage.mockRejectedValueOnce(new Error(discarded));
      vi.mocked(toast.error).mockClear();
      try {
        await useChatStore.getState().sendMessage("Agent の質問");

        expect(mockSendAgentMessage).toHaveBeenCalledOnce();
        expect(useChatStore.getState().error).toBe(discarded);
        expect(toast.error).toHaveBeenCalledOnce();
        expect(String(vi.mocked(toast.error).mock.calls[0]?.[0])).toBe(
          "外部送信の制限が始まった後に完了した AI の結果は返しません。",
        );
      } finally {
        useAiSettingsStore.setState({ settings: previousSettings });
        vi.unstubAllGlobals();
      }
    });

    it("does not send when already streaming", async () => {
      useChatStore.setState({ isStreaming: true });

      await useChatStore.getState().sendMessage("テスト");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
    });

    it.each(["isLoadingSessions", "isLoadingMessages"] as const)(
      "does not send while %s is true",
      async (loadingKey) => {
        useChatStore.setState({ [loadingKey]: true });

        await useChatStore.getState().sendMessage("テスト");

        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([]);
      },
    );

    it("does not send empty messages", async () => {
      await useChatStore.getState().sendMessage("   ");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
    });

    it("policy bypass: chat=off blocks send before streaming or appending", async () => {
      // Send ボタンは hide/disabled になるが、Enter / Cmd+Enter / regenerate /
      // agent 再入は sendMessage に直行する。chat=off ならここで弾けていること。
      useProjectStore.setState({
        currentProjectId: "proj-1",
        projects: [
          {
            id: "proj-1",
            aiPolicy: JSON.stringify({
              preset: "review-only",
              toggles: { chat: false, bodyWrite: false, analysis: true },
            }),
          },
        ] as never,
      });
      mockStreamResponse("返信");

      await useChatStore.getState().sendMessage("テスト");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toHaveLength(0);
    });

    it("rechecks chat policy after context preparation and before transport", async () => {
      let releaseTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTokenizer = resolve;
        }),
      );
      useProjectStore.setState({
        currentProjectId: "proj-1",
        projects: [
          {
            id: "proj-1",
            aiPolicy: JSON.stringify({
              preset: "full",
              toggles: { chat: true, bodyWrite: true, analysis: true },
            }),
          },
        ] as never,
      });
      useChatStore.setState({
        activeProjectId: "proj-1",
        activeSessionId: session1.id,
        sessions: [session1],
        messages: [],
      });
      const onAccepted = vi.fn();

      const send = useChatStore
        .getState()
        .sendMessage("policy race", undefined, { _onAccepted: onAccepted });
      await vi.waitFor(() =>
        expect(useChatStore.getState().isStreaming).toBe(true),
      );
      useProjectStore.setState({
        currentProjectId: "proj-1",
        projects: [
          {
            id: "proj-1",
            aiPolicy: JSON.stringify({
              preset: "review-only",
              toggles: { chat: false, bodyWrite: false, analysis: true },
            }),
          },
        ] as never,
      });
      releaseTokenizer();
      await send;

      expect(onAccepted).not.toHaveBeenCalled();
      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(mockSendAgentMessage).not.toHaveBeenCalled();
      expect(chatApi.addMessage).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([]);
    });

    it("passes full message history to API with system prompt prepended", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [
          makeMessage("user", "前の質問"),
          makeMessage("assistant", "前の回答"),
        ],
      });
      mockStreamResponse("新しい回答");

      await useChatStore.getState().sendMessage("新しい質問");

      const passedMessages = mockSendChatMessageStream.mock.calls[0][0];
      // system + 前の質問 + 前の回答 + 新しい質問 = 4
      expect(passedMessages).toHaveLength(4);
      expect(passedMessages[0].role).toBe("system");
      expect(passedMessages[1].content).toBe("前の質問");
      expect(passedMessages[2].content).toBe("前の回答");
      expect(passedMessages[3].content).toBe("新しい質問");
    });
  });

  describe("cacheInvalidatedReason (prefix cache rebuilt badge)", () => {
    afterEach(() => {
      // モデル / バッジ state は resetStore が触らないため、テスト間で漏れると
      // 後続 send 系テストの分岐に影響する。明示的に初期状態へ戻す。
      useAiSettingsStore.setState({ settings: null });
      useChatStore.setState({
        _lastCachedModel: null,
        cacheInvalidatedReason: null,
      });
    });

    it("flags 'model' and keeps it through the turn when the model changed since last send", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "model-B",
        },
      });
      useChatStore.setState({
        _lastCachedModel: "model-A",
        cacheInvalidatedReason: null,
      });
      mockStreamResponse("ok");

      await useChatStore.getState().sendMessage("テスト");

      // 以前は scene 経路のコンテキスト再構築 set() が同一ターン内で null に
      // 戻していたため scene 送信ではバッジが一切見えなかった。クリアを冒頭へ
      // 一元化したのでバッジは自分のターンを生き残る。
      expect(useChatStore.getState().cacheInvalidatedReason).toBe("model");
      expect(useChatStore.getState()._lastCachedModel).toBe("model-B");
    });

    it("clears a stale badge on the next send when the model is unchanged", async () => {
      // バグ再現: agent / RAG / global 経路には後段クリアが無く、モデル変更後に
      // 立てたバッジが同一モデルで送り続けても消えなかった。冒頭の一致判定で
      // 消灯を一元化したので、同一モデルの次送信で必ず消える。
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "model-A",
        },
      });
      useChatStore.setState({
        _lastCachedModel: "model-A",
        cacheInvalidatedReason: "model",
      });
      mockStreamResponse("ok");

      await useChatStore.getState().sendMessage("テスト");

      expect(useChatStore.getState().cacheInvalidatedReason).toBeNull();
    });

    it("does not flag when the current model is empty (no model selected)", async () => {
      // プロバイダチップ再クリック等で model が "" になった送信では、キャッシュの
      // 概念が無いのでバッジを立てない (誤点灯防止)。
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "",
        },
      });
      useChatStore.setState({
        _lastCachedModel: "model-A",
        cacheInvalidatedReason: null,
      });
      mockStreamResponse("ok");

      await useChatStore.getState().sendMessage("テスト");

      expect(useChatStore.getState().cacheInvalidatedReason).toBeNull();
    });

    it.each([
      ["scene", null, "scene-1"],
      ["project", null, ""],
      ["folder", "folder-1", ""],
      ["codex", "entry-1", ""],
      ["snippet", "snippet-1", ""],
    ] as const)(
      "%s の会話を開き直した後の送信に、保存済みの要約を 1 回だけ入れる",
      async (chatScope, scopeAnchorId, activeSceneId) => {
        const { buildSystemPrompt } = await import("./contextBuilder");
        vi.mocked(buildSystemPrompt).mockClear();
        const rows = (["user", "assistant", "user", "assistant"] as const).map(
          (role, i) => ({
            ...makeMessage(role, i < 2 ? "畳んだ行" : "続きの行", `row-${i}`),
            sessionId: "reopened",
            isSummarized: i === 1 ? 1 : 0,
            createdAt: `2026-01-01T00:00:0${i}.000Z`,
          }),
        );
        const target = {
          ...session1,
          id: "reopened",
          nodeId:
            chatScope === "scene"
              ? activeSceneId
              : chatScope === "folder"
                ? scopeAnchorId
                : null,
          codexAnchorId: chatScope === "codex" ? scopeAnchorId : null,
          snippetAnchorId: chatScope === "snippet" ? scopeAnchorId : null,
        };
        vi.mocked(chatApi.getSessionForProject).mockResolvedValue(target);
        mockListMessages.mockResolvedValue(rows);
        vi.mocked(chatApi.listSummaries).mockResolvedValue([
          {
            id: "g1",
            sessionId: "reopened",
            summary: "保存された要約",
            sourceMessageIds: ["row-1"],
            sourceMsgCount: 1,
            generation: 1,
            createdAt: "2026-01-01T00:00:05.000Z",
          },
        ]);
        const { useTreeStore } = await import("@/features/tree/treeStore");
        const { listCodexEntriesForContext } =
          await import("@/features/codex/api");
        const { getSnippet } = await import("@/features/snippets/api");
        vi.mocked(useTreeStore.getState).mockReturnValue({
          nodes: [
            {
              id: "folder-1",
              projectId: "proj-1",
              parentId: null,
              nodeType: "folder",
              title: "章",
              sortOrder: "a0",
              synopsis: null,
              charCount: 0,
            },
          ],
          projectId: "proj-1",
        } as never);
        vi.mocked(listCodexEntriesForContext).mockResolvedValue([
          {
            id: "entry-1",
            projectId: "proj-1",
            name: "項目",
            type: "character",
            contextMode: "mentioned",
            childrenBudget: "compact",
          } as never,
        ]);
        vi.mocked(getSnippet).mockResolvedValue({
          id: "snippet-1",
          projectId: "proj-1",
          title: "断片",
          content: "{}",
        } as never);
        onTestFinished(() => {
          vi.mocked(chatApi.listSummaries).mockResolvedValue([]);
          vi.mocked(useTreeStore.getState).mockReturnValue({
            nodes: [],
          } as never);
          vi.mocked(listCodexEntriesForContext).mockResolvedValue([]);
          vi.mocked(getSnippet).mockResolvedValue(undefined);
        });
        useChatStore.setState({
          agentMode: false,
          ragEnabled: false,
          activeSceneId,
          chatScope,
          scopeAnchorId,
          activeSessionId: null,
          sessions: [target],
        });
        await useChatStore.getState().selectSession("reopened");
        mockStreamResponse("ok");
        await useChatStore.getState().sendMessage("続き");

        expect(useChatStore.getState().error).toBeNull();
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
        const history = mockSendChatMessageStream.mock.calls[0]![0].filter(
          ({ role }) => role !== "system",
        ).map(({ content }) => content);
        expect(history).toEqual(["畳んだ行", "続きの行", "続きの行", "続き"]);
        expect(
          vi.mocked(buildSystemPrompt).mock.lastCall?.[0].conversationSummary,
        ).toBe("保存された要約");
      },
    );

    it("clears a stale badge on a non-scene (global) send where the old in-turn clear never ran", async () => {
      // 本バグの本丸: scene 以外のスコープ (project/folder/codex/snippet) は
      // 旧コードの唯一のクリア箇所 (scene コンテキスト再構築 set()) を通らず、
      // バッジが居座り続けた。冒頭一元化が non-scene 経路でも効くことを直接 gate
      // する (scene 経路だけの 3 テストでは本丸経路に網がかからないため)。
      useChatStore.setState({
        activeSceneId: "",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "フォールバックプロンプト",
        _lastCachedModel: "model-A",
        cacheInvalidatedReason: "model",
      });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "model-A",
        },
      });
      mockStreamResponse("ok");

      await useChatStore.getState().sendMessage("テスト");

      expect(useChatStore.getState().cacheInvalidatedReason).toBeNull();
    });
  });

  describe("clearMessages", () => {
    it("clears all messages", () => {
      useChatStore.setState({
        messages: [makeMessage("user", "テスト")],
      });

      useChatStore.getState().clearMessages();

      expect(useChatStore.getState().messages).toHaveLength(0);
    });

    it("preserves a manually renamed folder title after a stream switches scope", async () => {
      const { useTreeStore } = await import("@/features/tree/treeStore");
      vi.mocked(useTreeStore.getState).mockReturnValue({
        nodes: [
          {
            id: "folder-a",
            parentId: null,
            nodeType: "folder",
            title: "Folder A",
            sortOrder: "a0",
            synopsis: null,
            charCount: 0,
          },
          {
            id: "folder-b",
            parentId: null,
            nodeType: "folder",
            title: "Folder B",
            sortOrder: "a1",
            synopsis: null,
            charCount: 0,
          },
        ],
        projectId: "proj-1",
      } as never);
      let callbacks: StreamCallbacks | undefined;
      const folderSession = {
        ...session1,
        id: "folder-a-session",
        nodeId: "folder-a",
        title: "Manually renamed A",
        titleManual: 1,
      };
      await chatApi.updateSessionTitle(folderSession.id, folderSession.title);
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: folderSession.id,
        sessions: [folderSession],
        chatScope: "folder",
        scopeAnchorId: "folder-a",
      });

      const send = useChatStore.getState().sendMessage("folder A prompt");
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      callbacks?.onTextDelta("FOLDER-EARLY-");
      await vi.waitFor(() =>
        expect(useChatStore.getState().streamingDraft?.content).toBe(
          "FOLDER-EARLY-",
        ),
      );

      useChatStore.getState().setChatScope("folder", "folder-b");
      expect(useChatStore.getState()).toMatchObject({
        chatScope: "folder",
        scopeAnchorId: "folder-b",
        activeSessionId: null,
        sessions: [],
        messages: [],
        streamingDraft: null,
        isStreaming: false,
        streamingSessionIds: new Set([folderSession.id]),
      });

      callbacks?.onTextDelta("FOLDER-LATE");
      callbacks?.onDone({ stopReason: "end_turn" });
      await send;
      vi.mocked(useTreeStore.getState).mockReturnValue({ nodes: [] } as never);

      expect(mockAddMessage.mock.calls).toEqual(
        expect.arrayContaining([
          [folderSession.id, "user", "folder A prompt", expect.any(Object)],
          [
            folderSession.id,
            "assistant",
            "FOLDER-EARLY-FOLDER-LATE",
            expect.any(Object),
          ],
        ]),
      );
      expect(mockGenerateSessionTitle).not.toHaveBeenCalled();
      expect(mockUpdateSessionTitle).toHaveBeenCalledWith(
        folderSession.id,
        "Manually renamed A",
      );
      expect(mockUpdateSessionTitleIfAutomatic).not.toHaveBeenCalled();
      expect(useChatStore.getState()).toMatchObject({
        chatScope: "folder",
        scopeAnchorId: "folder-b",
        sessions: [],
        messages: [],
        streamingDraft: null,
        isStreaming: false,
      });
    });

    it("persists a snippet stream switch only to its captured snippet A", async () => {
      const { getSnippet } = await import("@/features/snippets/api");
      vi.mocked(getSnippet).mockResolvedValueOnce({
        id: "snippet-a",
        projectId: "proj-1",
        title: "Snippet A",
        content: "snippet A content",
      } as never);
      let callbacks: StreamCallbacks | undefined;
      const snippetSession: ChatSession = {
        ...session1,
        id: "snippet-a-session",
        nodeId: null,
        snippetAnchorId: "snippet-a",
        title: "Manually renamed snippet A",
        titleManual: 1,
      };
      await chatApi.updateSessionTitle(snippetSession.id, snippetSession.title);
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: snippetSession.id,
        sessions: [snippetSession],
        chatScope: "snippet",
        scopeAnchorId: "snippet-a",
      });

      const send = useChatStore.getState().sendMessage("snippet A prompt");
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      callbacks?.onTextDelta("SNIPPET-EARLY-");
      await vi.waitFor(() =>
        expect(useChatStore.getState().streamingDraft?.content).toBe(
          "SNIPPET-EARLY-",
        ),
      );

      useChatStore.getState().setChatScope("snippet", "snippet-b");
      expect(useChatStore.getState()).toMatchObject({
        chatScope: "snippet",
        scopeAnchorId: "snippet-b",
        activeSessionId: null,
        sessions: [],
        messages: [],
        streamingDraft: null,
        isStreaming: false,
        streamingSessionIds: new Set([snippetSession.id]),
      });

      // 再移動しても、送信先は変わらない。
      useChatStore.getState().setChatScope("snippet", "snippet-c");
      useChatStore.getState().setChatScope("folder", "folder-b");
      expect(useChatStore.getState()).toMatchObject({
        chatScope: "folder",
        scopeAnchorId: "folder-b",
        isStreaming: false,
        streamingSessionIds: new Set([snippetSession.id]),
      });

      callbacks?.onTextDelta("SNIPPET-LATE");
      callbacks?.onDone({ stopReason: "end_turn" });
      await send;

      expect(mockAddMessage.mock.calls).toEqual(
        expect.arrayContaining([
          [snippetSession.id, "user", "snippet A prompt", expect.any(Object)],
          [
            snippetSession.id,
            "assistant",
            "SNIPPET-EARLY-SNIPPET-LATE",
            expect.any(Object),
          ],
        ]),
      );
      expect(mockGenerateSessionTitle).not.toHaveBeenCalled();
      expect(mockUpdateSessionTitleIfAutomatic).not.toHaveBeenCalled();
      expect(useChatStore.getState()).toMatchObject({
        chatScope: "folder",
        scopeAnchorId: "folder-b",
        sessions: [],
        messages: [],
        streamingDraft: null,
        isStreaming: false,
      });
    });

    it.each(["folder", "codex", "snippet"] as const)(
      "%s の対象を移った後の 429 は元の会話の行に一度保存する",
      async (scope) => {
        const restoreContext = registerChatTurnContextFixture();
        const previousSettings = useAiSettingsStore.getState().settings;
        const tree = useTreeStore.getState();
        vi.mocked(useTreeStore.getState).mockReturnValue({
          ...tree,
          projectId: session1.projectId,
          nodes: [{ id: "a", nodeType: "folder", title: "章" }],
        } as never);
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "anthropic",
            model: "claude-sonnet-4-5",
          },
        });
        const active = {
          ...session1,
          nodeId: scope === "folder" ? "a" : null,
          codexAnchorId: scope === "codex" ? "a" : null,
          snippetAnchorId: scope === "snippet" ? "a" : null,
          titleManual: 1,
        };
        useChatStore.setState({
          activeProjectId: active.projectId,
          activeSessionId: active.id,
          sessions: [active],
          chatScope: scope,
          scopeAnchorId: "a",
        });
        const saving = deferred<void>();
        const restore = vi.fn(() => true);
        mockAddMessage.mockImplementationOnce(async () => {
          await saving.promise;
          return msg1;
        });
        mockSendChatMessageStream.mockImplementationOnce(async () => () => {});
        try {
          const send = useChatStore.getState().sendMessage("質問A", undefined, {
            _onCliNoResponse: restore,
          });
          await vi.waitFor(() =>
            expect(mockSendChatMessageStream).toHaveBeenCalledOnce(),
          );
          useChatStore.getState().setChatScope(scope, "b");
          mockSendChatMessageStream.mock.lastCall![2].onError("429");
          await vi.waitFor(() => expect(mockAddMessage).toHaveBeenCalledOnce());
          if (scope !== "folder") getActiveTurnStopper()!.stop();
          saving.resolve();
          await send;
          expect(mockAddMessage).toHaveBeenCalledExactlyOnceWith(
            active.id,
            "user",
            "質問A",
            expect.anything(),
          );
          expect(restore).not.toHaveBeenCalled();
          expect(useChatStore.getState().isRateLimitRetryPending).toBe(false);
        } finally {
          saving.resolve();
          restoreContext();
          useAiSettingsStore.setState({ settings: previousSettings });
          vi.mocked(useTreeStore.getState).mockReturnValue(tree);
        }
      },
    );

    it("retains a failed anchored stream for its captured scope after switching", async () => {
      const { useTreeStore } = await import("@/features/tree/treeStore");
      vi.mocked(useTreeStore.getState).mockReturnValue({
        nodes: [
          {
            id: "folder-a",
            parentId: null,
            nodeType: "folder",
            title: "Folder A",
            sortOrder: "a0",
            synopsis: null,
            charCount: 0,
          },
        ],
        projectId: "proj-1",
      } as never);
      const folderSession = {
        ...session1,
        id: "folder-a-failed-session",
        nodeId: "folder-a",
        titleManual: 1,
      };
      const persistenceFailure = new Error("old-scope assistant write failed");
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => {
          if (role === "assistant") throw persistenceFailure;
          return {
            id: extra?.id ?? crypto.randomUUID(),
            sessionId,
            role,
            content,
            model: extra?.model ?? null,
            tokensIn: extra?.tokensIn ?? null,
            tokensOut: extra?.tokensOut ?? null,
            durationMs: extra?.durationMs ?? null,
            metadata: extra?.metadata ?? null,
            createdAt: extra?.createdAt ?? "2026-01-01T00:00:00.000Z",
          };
        },
      );
      let callbacks: StreamCallbacks | undefined;
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        activeSceneId: "scene-a",
        activeProjectId: "proj-1",
        activeSessionId: folderSession.id,
        sessions: [folderSession],
        chatScope: "folder",
        scopeAnchorId: "folder-a",
      });

      try {
        const send = useChatStore
          .getState()
          .sendMessage("folder A failed prompt");
        await vi.waitFor(() => expect(callbacks).toBeDefined());
        callbacks?.onTextDelta("PARTIAL-OLD-ANSWER");
        await vi.waitFor(() =>
          expect(useChatStore.getState().streamingDraft?.content).toBe(
            "PARTIAL-OLD-ANSWER",
          ),
        );

        useChatStore.getState().setChatScope("folder", "folder-b");
        expect(useChatStore.getState()).toMatchObject({
          chatScope: "folder",
          scopeAnchorId: "folder-b",
          isStreaming: false,
          streamingSessionIds: new Set([folderSession.id]),
        });
        expect(isChatSceneTransitionBlocked()).toBe(false);
        useChatStore.getState().setActiveSceneId("scene-c");
        expect(useChatStore.getState()).toMatchObject({
          activeSceneId: "scene-c",
          chatScope: "folder",
          scopeAnchorId: "folder-b",
          isStreaming: false,
          streamingSessionIds: new Set([folderSession.id]),
        });
        callbacks?.onError("network connection failed");
        await send;

        expect(mockAddMessage.mock.calls).toEqual([
          [
            folderSession.id,
            "user",
            "folder A failed prompt",
            expect.any(Object),
          ],
          [
            folderSession.id,
            "assistant",
            "PARTIAL-OLD-ANSWER",
            expect.any(Object),
          ],
        ]);
        expect(useChatStore.getState()).toMatchObject({
          chatScope: "folder",
          scopeAnchorId: "folder-b",
          activeSessionId: null,
          messages: [],
          streamingDraft: null,
          isStreaming: false,
          error: null,
        });
        expect(collectQuiescenceProviderRecovery()).toContainEqual(
          expect.objectContaining({
            kind: "chat-completed-turn",
            projectId: "proj-1",
            sessionId: folderSession.id,
            userMessage: expect.objectContaining({
              content: "folder A failed prompt",
            }),
            assistantMessage: expect.objectContaining({
              content: "PARTIAL-OLD-ANSWER",
              metadata: expect.stringContaining("network connection failed"),
            }),
          }),
        );
        expect(toast.error).toHaveBeenCalled();
      } finally {
        __discardPendingCompletedChatTurnsForTests();
        mockAddMessage.mockReset();
        mockSendChatMessageStream.mockReset();
        vi.mocked(useTreeStore.getState).mockReturnValue({
          nodes: [],
        } as never);
      }
    });

    it("toasts the reason of the profile activation's AI terminal for a failed anchored stream kept after switching (DA-2 D-10 (a), R3-6)", async () => {
      const { ensureProfileEgressAiStopTranslations } =
        await import("@/features/profile-egress/profileEgressAiStopText");
      ensureProfileEgressAiStopTranslations();
      const { useTreeStore } = await import("@/features/tree/treeStore");
      vi.mocked(useTreeStore.getState).mockReturnValue({
        nodes: [
          {
            id: "folder-a",
            parentId: null,
            nodeType: "folder",
            title: "Folder A",
            sortOrder: "a0",
            synopsis: null,
            charCount: 0,
          },
        ],
        projectId: "proj-1",
      } as never);
      const folderSession = {
        ...session1,
        id: "folder-a-stopped-session",
        nodeId: "folder-a",
        titleManual: 1,
      };
      mockAddMessage.mockImplementation(
        async (sessionId, role, content, extra) => ({
          id: extra?.id ?? crypto.randomUUID(),
          sessionId,
          role,
          content,
          model: extra?.model ?? null,
          tokensIn: extra?.tokensIn ?? null,
          tokensOut: extra?.tokensOut ?? null,
          durationMs: extra?.durationMs ?? null,
          metadata: extra?.metadata ?? null,
          createdAt: extra?.createdAt ?? "2026-01-01T00:00:00.000Z",
        }),
      );
      let callbacks: StreamCallbacks | undefined;
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        activeSceneId: "scene-a",
        activeProjectId: "proj-1",
        activeSessionId: folderSession.id,
        sessions: [folderSession],
        chatScope: "folder",
        scopeAnchorId: "folder-a",
      });
      vi.mocked(toast.error).mockClear();

      try {
        const send = useChatStore
          .getState()
          .sendMessage("folder A stopped prompt");
        await vi.waitFor(() => expect(callbacks).toBeDefined());
        callbacks?.onTextDelta("PARTIAL");
        await vi.waitFor(() =>
          expect(useChatStore.getState().streamingDraft?.content).toBe(
            "PARTIAL",
          ),
        );
        useChatStore.getState().setChatScope("folder", "folder-b");
        callbacks?.onError("D2A_EGRESS_DENIED: profile-activation-stopped");
        await send;

        expect(mockAddMessage).toHaveBeenCalledWith(
          folderSession.id,
          "assistant",
          "PARTIAL",
          expect.any(Object),
        );
        const shown = vi
          .mocked(toast.error)
          .mock.calls.map(([message]) => String(message));
        expect(shown).toEqual([
          "外部送信の制限を有効にする処理が始まったため、AI の処理を止めました。",
        ]);
      } finally {
        __discardPendingCompletedChatTurnsForTests();
        mockAddMessage.mockReset();
        mockSendChatMessageStream.mockReset();
        vi.mocked(useTreeStore.getState).mockReturnValue({
          nodes: [],
        } as never);
      }
    });

    it("persists a Codex stream switch only to its captured Codex A", async () => {
      const restoreContext = registerChatTurnContextFixture();
      const previousSettings = useAiSettingsStore.getState().settings;
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      let callbacks: StreamCallbacks | undefined;
      const codexSession: ChatSession = {
        ...session1,
        id: "codex-a-session",
        nodeId: null,
        codexAnchorId: "codex-a",
        titleManual: 1,
      };
      mockSendChatMessageStream.mockImplementationOnce(
        async (_messages, _params, streamCallbacks: StreamCallbacks) => {
          callbacks = streamCallbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: codexSession.id,
        sessions: [codexSession],
        chatScope: "codex",
        scopeAnchorId: "codex-a",
      });

      let send: Promise<void> | undefined;
      let streamFinished = false;
      try {
        send = useChatStore.getState().sendMessage("Codex A prompt");
        await vi.waitFor(() => expect(callbacks).toBeDefined());
        callbacks?.onTextDelta("CODEX-EARLY-");
        await vi.waitFor(() =>
          expect(useChatStore.getState().streamingDraft?.content).toBe(
            "CODEX-EARLY-",
          ),
        );

        useChatStore.getState().setChatScope("codex", "codex-b");
        expect(useChatStore.getState()).toMatchObject({
          chatScope: "codex",
          scopeAnchorId: "codex-b",
          activeSessionId: null,
          sessions: [],
          messages: [],
          streamingDraft: null,
          isStreaming: false,
          streamingSessionIds: new Set([codexSession.id]),
        });

        useChatStore.getState().setChatScope("codex", "codex-c");
        useChatStore.getState().setChatScope("snippet", "snippet-b");
        expect(useChatStore.getState()).toMatchObject({
          chatScope: "snippet",
          scopeAnchorId: "snippet-b",
          isStreaming: false,
          streamingSessionIds: new Set([codexSession.id]),
        });

        callbacks?.onTextDelta("CODEX-LATE");
        callbacks?.onDone({ stopReason: "end_turn" });
        streamFinished = true;
        await send;

        const userWrite = mockAddMessage.mock.calls.find(
          ([sessionId, role, content]) =>
            sessionId === codexSession.id &&
            role === "user" &&
            content === "Codex A prompt",
        );
        expect(userWrite).toBeDefined();
        expect(mockAddMessage.mock.calls).toEqual(
          expect.arrayContaining([
            [codexSession.id, "user", "Codex A prompt", expect.any(Object)],
            [
              codexSession.id,
              "assistant",
              "CODEX-EARLY-CODEX-LATE",
              expect.any(Object),
            ],
          ]),
        );
        expect(chatApi.saveMessagePrompt).toHaveBeenCalledWith(
          userWrite?.[3]?.id,
          expect.objectContaining({ systemPrompt: expect.any(String) }),
        );
        expect(mockSendChatMessageStream.mock.calls[0]?.[3]).toMatchObject({
          pathId: "chat_stream_non_agent",
        });
        expect(mockGenerateSessionTitle).not.toHaveBeenCalled();
        expect(useChatStore.getState()).toMatchObject({
          chatScope: "snippet",
          scopeAnchorId: "snippet-b",
          sessions: [],
          messages: [],
          streamingDraft: null,
          isStreaming: false,
        });
      } finally {
        if (!streamFinished && callbacks && send) {
          callbacks.onDone({ stopReason: "end_turn" });
          await send;
        }
        restoreContext();
        useAiSettingsStore.setState({ settings: previousSettings });
      }
    });

    it("Codex App Server の送信を続けたまま別の Codex に移る", async () => {
      const restoreContext = registerChatTurnContextFixture();
      const previousSettings = useAiSettingsStore.getState().settings;
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "cli",
          model: "gpt-5",
          cli: {
            kind: "codex",
            binaryPath: "/usr/bin/codex",
            model: "gpt-5",
            codexTransport: "app-server",
          },
        },
      });
      let callbacks:
        | Parameters<typeof codexAppApi.sendCodexAppTurn>[1]
        | undefined;
      mockSendCodexAppTurn.mockImplementationOnce(async (_payload, stream) => {
        callbacks = stream;
        stream.onTextDelta("Codex App Server early");
        return () => {};
      });
      const codexSession: ChatSession = {
        ...session1,
        id: "codex-app-server-session",
        nodeId: null,
        codexAnchorId: "codex-a",
        titleManual: 1,
      };
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: codexSession.id,
        sessions: [codexSession],
        chatScope: "codex",
        scopeAnchorId: "codex-a",
      });

      const send = useChatStore
        .getState()
        .sendMessage("Codex App Server prompt");
      try {
        await vi.waitFor(() =>
          expect(mockSendCodexAppTurn).toHaveBeenCalledOnce(),
        );
        await vi.waitFor(() =>
          expect(useChatStore.getState().streamingDraft?.content).toBe(
            "Codex App Server early",
          ),
        );
        useChatStore.getState().setChatScope("codex", "codex-b");
        expect(useChatStore.getState()).toMatchObject({
          isStreaming: false,
          streamingSessionIds: new Set([codexSession.id]),
          chatScope: "codex",
          scopeAnchorId: "codex-b",
          activeSessionId: null,
        });
      } finally {
        callbacks?.onDone({ stopReason: "completed" });
        await send;
        restoreContext();
        useAiSettingsStore.setState({ settings: previousSettings });
      }
    });

    it("表示中の会話が送信中は、場面から別の範囲へ切り替えない", () => {
      useChatStore.setState({
        activeProjectId: "proj-1",
        activeSceneId: "scene-a",
        activeSessionId: "scene-session",
        sessions: [],
        chatScope: "scene",
        scopeAnchorId: null,
        isStreaming: true,
        streamingSessionIds: new Set(["scene-session"]),
      });

      useChatStore.getState().setChatScope("folder", "folder-b");

      expect(useChatStore.getState()).toMatchObject({
        chatScope: "scene",
        scopeAnchorId: null,
        activeSessionId: "scene-session",
        streamingSessionIds: new Set(["scene-session"]),
      });
    });

    it("会話の行がまだ無い最初の送信中は、範囲を切り替えず送信を保つ", () => {
      useChatStore.setState({
        activeProjectId: "proj-1",
        activeSceneId: "scene-a",
        activeSessionId: null,
        sessions: [],
        chatScope: "scene",
        scopeAnchorId: null,
        isStreaming: true,
        streamingSessionIds: new Set<string | null>([
          null,
        ]) as unknown as Set<string>,
      });

      useChatStore.getState().setChatScope("folder", "folder-b");

      expect(useChatStore.getState()).toMatchObject({
        chatScope: "scene",
        scopeAnchorId: null,
        activeSessionId: null,
        isStreaming: true,
      });
    });

    it("会話の行が無い送信中は、同じ種類の anchor の差し替えも切り替えない", () => {
      useChatStore.setState({
        activeProjectId: "proj-1",
        activeSceneId: "scene-a",
        activeSessionId: null,
        sessions: [],
        chatScope: "folder",
        scopeAnchorId: "folder-a",
        isStreaming: true,
        streamingSessionIds: new Set<string | null>([
          null,
        ]) as unknown as Set<string>,
      });

      useChatStore.getState().setChatScope("folder", "folder-b");

      expect(useChatStore.getState()).toMatchObject({
        chatScope: "folder",
        scopeAnchorId: "folder-a",
        activeSessionId: null,
        isStreaming: true,
      });
    });

    it("Agent の送信を続けたまま別のスニペットに移る", async () => {
      const { getSnippet } = await import("@/features/snippets/api");
      vi.mocked(getSnippet).mockResolvedValueOnce({
        id: "snippet-a",
        projectId: "proj-1",
        title: "Snippet A",
        content: "snippet A content",
      } as never);
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/anthropic/claude-sonnet-4.6",
        },
      });
      const snippetSession: ChatSession = {
        ...session1,
        id: "agent-snippet-session",
        nodeId: null,
        snippetAnchorId: "snippet-a",
      };
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: snippetSession.id,
        sessions: [snippetSession],
        chatScope: "snippet",
        scopeAnchorId: "snippet-a",
        agentMode: true,
      });
      const agentResponse =
        deferred<Awaited<ReturnType<typeof chatApi.sendAgentMessage>>>();
      mockSendAgentMessage.mockImplementationOnce(() => agentResponse.promise);
      const send = useChatStore.getState().sendMessage("Agent snippet turn");

      try {
        await vi.waitFor(() => expect(mockSendAgentMessage).toHaveBeenCalled());
        useChatStore.getState().setChatScope("snippet", "snippet-b");
        expect(useChatStore.getState()).toMatchObject({
          isStreaming: false,
          streamingSessionIds: new Set([snippetSession.id]),
          chatScope: "snippet",
          scopeAnchorId: "snippet-b",
          activeSessionId: null,
        });
      } finally {
        agentResponse.resolve({
          blocks: [{ type: "text", content: "Agent response" }],
          stopReason: "end_turn",
        });
        await send;
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("blocks a folder switch without an active folder chat turn", () => {
      useChatStore.setState({
        isStreaming: true,
        chatScope: "folder",
        scopeAnchorId: "folder-a",
      });

      useChatStore.getState().setChatScope("folder", "folder-b");

      expect(useChatStore.getState()).toMatchObject({
        isStreaming: true,
        chatScope: "folder",
        scopeAnchorId: "folder-a",
      });
    });

    it("preserves destructive scope and history mutations during a stream", () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });

      useChatStore.getState().clearMessages();
      useChatStore.getState().setChatScope("project");
      useChatStore.getState().setActiveProjectId("proj-2");
      useChatStore.getState().resetForProject("proj-3");

      expect(useChatStore.getState()).toMatchObject({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });
    });

    it("場面の切替では、新しい場面の表示だけを初期化する", () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [msg1],
        isStreaming: true,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });

      useChatStore.getState().setActiveSceneId("scene-2");

      expect(useChatStore.getState()).toMatchObject({
        sessions: [],
        activeSessionId: null,
        messages: [],
        isStreaming: false,
        activeSceneId: "scene-2",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });
    });

    it("mirrors a created Tree Scene before its creation lease releases", () => {
      useChatStore.setState({
        activeSceneId: "scene-1",
        chatScope: "scene",
      });
      const creation = tryAcquireTreeCreationLease();
      expect(creation).not.toBeNull();

      try {
        useChatStore.getState().setActiveSceneId("scene-2");

        expect(useChatStore.getState().activeSceneId).toBe("scene-2");
      } finally {
        creation?.release();
      }
    });

    it("mirrors a Tree-owned Scene commit that drains during lifecycle quiescence", () => {
      useChatStore.setState({
        activeSceneId: "scene-1",
        chatScope: "scene",
      });
      const creation = tryAcquireTreeCreationLease();
      expect(creation).not.toBeNull();
      const lifecycle = acquireQuiescenceLease("project-load");

      try {
        useChatStore.getState().setActiveSceneId("scene-2");

        expect(useChatStore.getState().activeSceneId).toBe("scene-2");
      } finally {
        lifecycle.release();
        creation?.release();
      }
    });
  });

  describe("clearError", () => {
    it("clears the error state", () => {
      useChatStore.setState({ error: "some error" });

      useChatStore.getState().clearError();

      expect(useChatStore.getState().error).toBeNull();
    });
  });

  describe("classifyError — streaming errors", () => {
    it("sets error state when streaming fails", async () => {
      mockStreamError("context_length_exceeded");

      await useChatStore.getState().sendMessage("テスト");

      const { error } = useChatStore.getState();
      expect(error).toBeTruthy();
    });

    it("sets error state when streaming fails with network error", async () => {
      mockStreamError("network connection failed");

      await useChatStore.getState().sendMessage("テスト");

      const { error } = useChatStore.getState();
      expect(error).toBeTruthy();
    });
  });

  describe("context injection", () => {
    it("passes system prompt to sendChatMessageStream", async () => {
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "テスト用システムプロンプト",
        totalTokens: 50,
        layers: [],
      });
      mockStreamResponse("回答");

      await useChatStore.getState().sendMessage("質問");

      expect(mockSendChatMessageStream).toHaveBeenCalled();
      const callArgs = mockSendChatMessageStream.mock.calls[0];
      const messages = callArgs[0];
      expect(messages[0].role).toBe("system");
      expect(messages[0].content).toBe("テスト用システムプロンプト");
    });

    it("updates contextTokenCount when context changes", async () => {
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "mock system prompt",
        totalTokens: 100,
        layers: [],
      });
      mockStreamResponse("回答");

      await useChatStore.getState().sendMessage("質問");

      const { contextTokenCount, contextPlan } = useChatStore.getState();
      expect(contextTokenCount).toBe(100);
      expect(contextPlan).toMatchObject({
        items: [],
        decisions: [],
      });
    });

    it("excludes scene body from the actual send when includeBodies=false (eco)", async () => {
      // refreshContextLayers だけでなく実送信でも本文が除外されること
      // (UI 表示と送信内容の一致)。
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 10,
        layers: [],
      });
      mockStreamResponse("回答");
      useChatStore.setState({ includeBodies: false });

      await useChatStore.getState().sendMessage("質問");

      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene.content).toBe("");
    });

    it("snapshots scene authority before async reads during send", async () => {
      const { getNode, loadSceneContent } = await import("@/features/tree/api");
      const mockGetNode = vi.mocked(getNode);
      const mockLoadScene = vi.mocked(loadSceneContent);
      let resolveNode!: (node: {
        id: string;
        title: string;
        synopsis: string;
      }) => void;

      mockGetNode.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveNode = resolve;
        }) as never,
      );
      mockLoadScene.mockResolvedValueOnce("切替前シーンの本文");
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "snapshot prompt",
        totalTokens: 10,
        layers: [],
      });
      mockStreamResponse("回答");
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
        includeBodies: true,
      });

      const sendPromise = useChatStore.getState().sendMessage("質問");
      expect(useChatStore.getState().isStreaming).toBe(true);

      // The user may navigate or toggle eco mode while source IO is pending.
      // The in-flight turn must still use the authority captured at invocation.
      useChatStore.setState({
        activeSceneId: "scene-2",
        includeBodies: false,
      });
      resolveNode({
        id: "scene-1",
        title: "切替前シーン",
        synopsis: "切替前の要約",
      });

      await sendPromise;

      expect(mockGetNode).toHaveBeenCalledWith("scene-1");
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene).toMatchObject({
        id: "scene-1",
        title: "切替前シーン",
        content: "切替前シーンの本文",
      });
    });

    it("does not start a transport after Stop during context preparation", async () => {
      let releaseTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTokenizer = resolve;
        }),
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });

      const sendPromise = useChatStore.getState().sendMessage("止める質問");
      expect(useChatStore.getState().isStreaming).toBe(true);
      useChatStore.getState().stopGeneration();
      releaseTokenizer();

      await sendPromise;

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().streamingDraft).toBeNull();
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it("cancels a pre-transport turn that resumes during strict quiescence", async () => {
      let releaseTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTokenizer = resolve;
        }),
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });

      const sendPromise = useChatStore
        .getState()
        .sendMessage("切替前の準備中質問");
      expect(useChatStore.getState().isStreaming).toBe(true);
      const lease = acquireQuiescenceLease("project-load");
      let flushSettled = false;
      const providerEntered = deferred<void>();
      try {
        const flushing = flushStrictQuiescence(
          chatQuiescenceDependencies({
            onScopedMutations: () => providerEntered.resolve(),
          }),
        ).then(() => {
          flushSettled = true;
        });
        await providerEntered.promise;
        expect(flushSettled).toBe(false);

        releaseTokenizer();
        await sendPromise;
        await flushing;

        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([]);
        expect(useChatStore.getState().streamingDraft).toBeNull();
        expect(useChatStore.getState().isStreaming).toBe(false);
      } finally {
        releaseTokenizer();
        lease.release();
      }
    });

    it("does not admit a new turn while lifecycle quiescence is active", async () => {
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
      });
      const lease = acquireQuiescenceLease("project-load");
      try {
        await useChatStore.getState().sendMessage("切替開始後の質問");

        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toEqual([]);
        expect(useChatStore.getState().isStreaming).toBe(false);
      } finally {
        lease.release();
      }
    });

    it("keeps a replacement turn authoritative when the stopped pre-transport turn resumes", async () => {
      let releaseFirstTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseFirstTokenizer = resolve;
        }),
      );
      let replacementCallbacks!: StreamCallbacks;
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, callbacks) => {
          replacementCallbacks = callbacks;
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
      });

      const firstSend = useChatStore.getState().sendMessage("古い質問");
      useChatStore.getState().stopGeneration();
      const replacementSend = useChatStore.getState().sendMessage("新しい質問");
      await vi.waitFor(() => {
        expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      });

      releaseFirstTokenizer();
      await firstSend;

      expect(useChatStore.getState().isStreaming).toBe(true);
      expect(
        useChatStore.getState().messages.map((message) => message.content),
      ).toEqual(["新しい質問", ""]);

      replacementCallbacks.onTextDelta("新しい回答");
      replacementCallbacks.onDone({ stopReason: "end_turn" });
      await replacementSend;
      expect(useChatStore.getState().messages.at(-1)?.content).toBe(
        "新しい回答",
      );
    });

    it("ignores late callbacks from a stopped stream after a replacement starts", async () => {
      const callbacks: StreamCallbacks[] = [];
      mockSendChatMessageStream.mockImplementation(
        async (_messages, _params, streamCallbacks) => {
          callbacks.push(streamCallbacks);
          return () => {};
        },
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
      });

      const firstSend = useChatStore.getState().sendMessage("古い質問");
      await vi.waitFor(() => expect(callbacks).toHaveLength(1));
      useChatStore.getState().stopGeneration();
      const replacementSend = useChatStore.getState().sendMessage("新しい質問");
      await vi.waitFor(() => expect(callbacks).toHaveLength(2));

      callbacks[0].onError("古いターンの遅延エラー");
      await firstSend;

      expect(useChatStore.getState().isStreaming).toBe(true);
      expect(useChatStore.getState().error).toBeNull();
      expect(
        useChatStore
          .getState()
          .messages.slice(-2)
          .map((message) => message.content),
      ).toEqual(["新しい質問", ""]);

      callbacks[1].onTextDelta("新しい回答");
      callbacks[1].onDone({ stopReason: "end_turn" });
      await replacementSend;
      expect(useChatStore.getState().messages.at(-1)?.content).toBe(
        "新しい回答",
      );
    });

    it("does not publish or persist a summary after the turn loses authority", async () => {
      const history = Array.from({ length: 5 }, (_, index) => [
        makeMessage("user", `user-${index}`, `user-${index}`),
        makeMessage("assistant", `assistant-${index}`, `assistant-${index}`),
      ]).flat();
      mockListMessages.mockResolvedValue(history);
      vi.mocked(contextBuilder.allocateLayerBudgets).mockReturnValueOnce({
        responseReservation: 1,
        l1: 1,
        l2: 1,
        l3: 1,
        l4: 1,
        l5: 1,
        degraded: false,
      });
      let resolveSummary!: (value: ChatMessageResult) => void;
      vi.mocked(chatApi.sendChatMessageWithThinking).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSummary = resolve;
        }),
      );
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: history,
        summaryCount: 0,
      });

      const send = useChatStore.getState().sendMessage("要約を発火する質問");
      await vi.waitFor(() => {
        expect(chatApi.sendChatMessageWithThinking).toHaveBeenCalledOnce();
      });
      useChatStore.getState().stopGeneration();
      const replacement = [makeMessage("user", "replacement", "replacement")];
      useChatStore.setState({ messages: replacement, summaryCount: 0 });
      resolveSummary({
        text: "old summary",
        thinkingBlocks: [],
        inputTokens: 1,
        outputTokens: 1,
      });
      await send;

      expect(chatApi.addSummary).not.toHaveBeenCalled();
      expect(chatApi.markMessagesSummarized).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual(replacement);
      expect(useChatStore.getState().summaryCount).toBe(0);
    });

    it("fails closed when a stale scene id resolves to another project", async () => {
      const { getNode, loadSceneContent } = await import("@/features/tree/api");
      vi.mocked(getNode).mockResolvedValueOnce({
        id: "scene-1",
        projectId: "foreign-project",
        title: "別プロジェクトのシーン",
      } as never);
      vi.mocked(loadSceneContent).mockResolvedValueOnce("漏れてはいけない本文");
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });

      await useChatStore.getState().sendMessage("質問");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
      expect(useChatStore.getState().error).toContain(
        "scene context project mismatch",
      );
    });

    it("fails closed when required project context cannot be loaded", async () => {
      const { getProject } = await import("@/features/project/api");
      vi.mocked(getProject).mockRejectedValueOnce(new Error("project db down"));
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        messages: [],
      });

      await useChatStore.getState().sendMessage("質問");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().error).toBe(
        "required project context is unavailable",
      );
    });

    it("aborts send when the selected scene cannot be loaded", async () => {
      const { getNode } = await import("@/features/tree/api");
      vi.mocked(getNode).mockResolvedValueOnce(null as never);
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "missing-scene",
        activeProjectId: "proj-1",
        chatScope: "scene",
      });

      await useChatStore.getState().sendMessage("質問");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().error).toContain(
        "required scene context is unavailable",
      );
    });

    it("rejects a captured map board that belongs to another project", async () => {
      const { getMapBoard } = await import("@/features/map/mapApi");
      vi.mocked(getMapBoard).mockResolvedValueOnce({
        id: "foreign-board",
        projectId: "foreign-project",
        title: "Foreign secrets",
      } as never);
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "safe prompt",
        totalTokens: 1,
        layers: [],
      });
      mockStreamResponse("回答");
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
        includeMapBoard: true,
        mapBoardId: "foreign-board",
      });

      await useChatStore.getState().sendMessage("質問");

      expect(
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0].mapBoardMarkdown,
      ).toBe(undefined);
    });

    it("passes volatileTail through to sendChatMessageStream", async () => {
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 10,
        layers: [],
        cacheSegments: ["seg1"],
        volatileTail: "L5 要約",
      });
      mockStreamResponse("回答");

      await useChatStore.getState().sendMessage("質問");

      const callArgs = mockSendChatMessageStream.mock.calls[0];
      // (messages, thinking, callbacks, systemCacheSegments, apiVariant, systemVolatileTail)
      expect(callArgs[4]).toEqual(["seg1"]);
      expect(callArgs[6]).toBe("L5 要約");
    });

    it("sets activeSceneId and updates context", () => {
      useChatStore.getState().setActiveSceneId("scene-2");

      expect(useChatStore.getState().activeSceneId).toBe("scene-2");
    });

    it("sets activeProjectId", () => {
      useChatStore.getState().setActiveProjectId("proj-2");

      expect(useChatStore.getState().activeProjectId).toBe("proj-2");
    });
  });

  // --- シーンなし時のシステムプロンプトフォールバック ---

  describe("lastSystemPrompt fallback (no active scene)", () => {
    it("fails closed when the captured session belongs to another project", async () => {
      useChatStore.setState({
        sessions: [{ ...session1, projectId: "foreign-project" }],
        activeSessionId: session1.id,
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
      });

      await useChatStore.getState().sendMessage("テスト");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().error).toBe(
        "chat session project mismatch",
      );
    });

    it("sendMessage rebuilds instead of trusting lastSystemPrompt when no scene", async () => {
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: null,
        lastSystemPrompt: "フォールバックプロンプト",
      });
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "ターン専用プロンプト",
        totalTokens: 1,
        layers: [],
      });
      mockStreamResponse("回答");

      await useChatStore.getState().sendMessage("テスト");

      const passedMessages = mockSendChatMessageStream.mock.calls[0][0];
      expect(passedMessages[0].role).toBe("system");
      expect(passedMessages[0].content).toBe("ターン専用プロンプト");
    });

    it("uses the exact non-scene planner result instead of reading UI prompt state", async () => {
      const realRefresh = useChatStore.getState().refreshContextLayers;
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
        lastSystemPrompt: "OLD UI PROMPT",
        refreshContextLayers: async () => {
          // Simulate another UI refresh overwriting the display cache before
          // the send continuation resumes.
          useChatStore.setState({ lastSystemPrompt: "OTHER UI PROMPT" });
          return {
            prompt: "DIRECT TURN PROMPT",
            totalTokens: 1,
            layers: [],
            contextPlan: {} as never,
            cacheSegments: ["DIRECT CACHE"],
            volatileTail: "DIRECT TAIL",
            fullyInjectedIds: [],
            contextWindowUsage: null,
          };
        },
      });
      mockStreamResponse("回答");

      try {
        await useChatStore.getState().sendMessage("テスト");
      } finally {
        useChatStore.setState({ refreshContextLayers: realRefresh });
      }

      const call = mockSendChatMessageStream.mock.calls[0];
      expect(call[0][0]).toMatchObject({
        role: "system",
        content: "DIRECT TURN PROMPT",
      });
      expect(call[4]).toEqual(["DIRECT CACHE"]);
      expect(call[6]).toBe("DIRECT TAIL");
    });

    it("sendMessage sends no system message when lastSystemPrompt is empty", async () => {
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: null,
        lastSystemPrompt: "",
      });
      // 空プロンプトは送信前に同期 refresh を試みる（B2: スコープ切替直後の
      // 即送信レース対策）。再構築しても空なら従来どおり system 無しで送る。
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "",
        totalTokens: 0,
        layers: [],
      });
      mockStreamResponse("回答");

      await useChatStore.getState().sendMessage("テスト");

      const passedMessages = mockSendChatMessageStream.mock.calls[0][0];
      expect(passedMessages[0].role).toBe("user");
    });

    it("sendMessage rebuilds instead of reusing a prompt from another scope", async () => {
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: "session-1",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "OLD PROMPT (scene scope)",
        includeMapBoard: false,
        mapBoardId: null,
      });
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "NEW PROMPT (project scope)",
        totalTokens: 0,
        layers: [],
      });
      mockStreamResponse("回答");

      await useChatStore.getState().sendMessage("テスト");

      const passedMessages = mockSendChatMessageStream.mock.calls[0][0];
      expect(passedMessages[0].role).toBe("system");
      expect(passedMessages[0].content).toBe("NEW PROMPT (project scope)");
    });

    it("sendMessage always rebuilds even when the UI prompt is populated", async () => {
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: "session-1",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "CURRENT PROMPT",
        includeMapBoard: false,
        mapBoardId: null,
      });
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "FRESH TURN PROMPT",
        totalTokens: 1,
        layers: [],
      });
      mockStreamResponse("回答");

      await useChatStore.getState().sendMessage("テスト");

      const passedMessages = mockSendChatMessageStream.mock.calls[0][0];
      expect(passedMessages[0].role).toBe("system");
      expect(passedMessages[0].content).toBe("FRESH TURN PROMPT");
      expect(mockBuildSystemPrompt).toHaveBeenCalled();
    });

    it("captures non-scene map selection at the send click", async () => {
      const { getMapBoard } = await import("@/features/map/mapApi");
      let releaseTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTokenizer = resolve;
        }),
      );
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "captured project prompt",
        totalTokens: 1,
        layers: [],
      });
      mockStreamResponse("回答");
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
        includeMapBoard: false,
        mapBoardId: null,
      });

      const send = useChatStore.getState().sendMessage("テスト");
      useChatStore.setState({
        includeMapBoard: true,
        mapBoardId: "board-late",
      });
      releaseTokenizer();
      await send;

      expect(getMapBoard).not.toHaveBeenCalled();
      expect(
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0].mapBoardMarkdown,
      ).toBe(undefined);
    });

    it("captures the non-scene active tab at the send click", async () => {
      const { getSnippet } = await import("@/features/snippets/api");
      let releaseTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTokenizer = resolve;
        }),
      );
      vi.mocked(getSnippet).mockResolvedValueOnce({
        id: "snippet-captured",
        projectId: "proj-1",
        title: "Captured Snippet",
        content: "captured body",
      } as never);
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "captured active-tab prompt",
        totalTokens: 1,
        layers: [],
      });
      mockStreamResponse("回答");
      useTabStore.setState({
        tabs: [
          {
            nodeId: "snippet-captured",
            contentType: "snippet",
            isPreview: false,
          },
        ],
        activeTabId: "snippet-captured",
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
      });

      const send = useChatStore.getState().sendMessage("テスト");
      useTabStore.setState({
        tabs: [
          {
            nodeId: "snippet-late",
            contentType: "snippet",
            isPreview: false,
          },
        ],
        activeTabId: "snippet-late",
      });
      releaseTokenizer();
      await send;

      expect(getSnippet).toHaveBeenCalledWith("proj-1", "snippet-captured");
      expect(
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0].activeTabContent,
      ).toEqual({
        type: "snippet",
        title: "Captured Snippet",
        content: "captured body",
      });
    });

    it("does not let an older same-key refresh overwrite the newer result", async () => {
      const { getProject } = await import("@/features/project/api");
      let resolveOldProject!: (value: {
        id: string;
        title: string;
        language: string;
      }) => void;
      vi.mocked(getProject)
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolveOldProject = resolve;
          }) as never,
        )
        .mockResolvedValueOnce({
          id: "proj-1",
          title: "New Project",
          language: "ja",
        } as never);
      mockBuildSystemPrompt
        .mockReturnValueOnce({
          prompt: "NEW REFRESH",
          totalTokens: 2,
          layers: [],
        })
        .mockReturnValueOnce({
          prompt: "OLD REFRESH",
          totalTokens: 1,
          layers: [],
        });
      useChatStore.setState({
        sessions: [],
        activeSessionId: null,
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
      });

      const oldRefresh = useChatStore
        .getState()
        .refreshContextLayers({ purpose: "live" });
      await vi.waitFor(() => expect(getProject).toHaveBeenCalledTimes(1));
      await useChatStore.getState().refreshContextLayers({ purpose: "live" });
      resolveOldProject({
        id: "proj-1",
        title: "Old Project",
        language: "ja",
      });
      await oldRefresh;

      expect(useChatStore.getState().lastSystemPrompt).toBe("NEW REFRESH");
      expect(useChatStore.getState().contextTokenCount).toBe(2);
    });

    it("clears stale prompt state and aborts send when non-scene planning fails", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      vi.mocked(listCodexEntriesForContext).mockRejectedValueOnce(
        new Error("source unavailable"),
      );
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: "session-1",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "STALE OTHER PROJECT PROMPT",
      });

      await useChatStore.getState().sendMessage("テスト");

      expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().lastSystemPrompt).toBe("");
    });

    it("buildPromptForCopy rebuilds instead of reading lastSystemPrompt", async () => {
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "FRESH GLOBAL COPY",
        totalTokens: 2,
        layers: [],
      });
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        lastSystemPrompt: "STALE PROMPT",
        messages: [],
      });

      const result = await useChatStore
        .getState()
        .buildPromptForCopy("ユーザー入力");

      expect(result).toContain("[system]\nFRESH GLOBAL COPY");
      expect(result).not.toContain("STALE PROMPT");
      expect(result).toContain("[user]\nユーザー入力");
    });

    describe("複写と A/B の文を、実際の送信とそろえる", () => {
      const summary = (generation: number, sources: string[]): ChatSummary => ({
        id: String(generation),
        sessionId: session1.id,
        summary: `<!-- gen=${generation} source_msg_count=${sources.length} last_msg_id=a generated_at=b -->\n\n${generation} 世代目の要約`,
        sourceMessageIds: sources,
        sourceMsgCount: sources.length,
        generation,
        createdAt: `2026-01-0${generation}T00:00:00.000Z`,
      });
      const marker = (row: ChatSummary): ChatMessage => ({
        ...makeMessage("assistant", row.summary, `summary-${row.id}`),
        metadata: JSON.stringify({ summary_id: row.id }),
      });
      /**
       * 3 往復と、前の会話への参照の行を持つ会話。`folded` の返答を畳み、要約の行は `after` の後ろ
       * （無ければ最後）に置く。
       */
      const open = (
        folded: string[],
        markers: ChatMessage[] = [],
        after?: string,
      ) => {
        const rows = [
          {
            ...makeMessage("user", "前の会話への参照", "link"),
            role: "system" as const,
          },
          ...[1, 2, 3].flatMap((n) => [
            makeMessage("user", `依頼${n}`, `u${n}`),
            makeMessage(
              "assistant",
              `返答${n}<tool_call>道具${n}</tool_call>`,
              `a${n}`,
            ),
          ]),
        ].map((row) =>
          folded.includes(row.id) ? { ...row, isSummarized: 1 } : row,
        );
        useChatStore.setState({
          sessions: [session1],
          activeSessionId: session1.id,
          activeProjectId: "proj-1",
          activeSceneId: "scene-1",
          chatScope: "scene",
          messages: after
            ? rows.flatMap((row) =>
                row.id === after ? [row, ...markers] : [row],
              )
            : [...rows, ...markers],
        });
      };
      /** 複写の文と、続けて送った時の中身。 */
      const copyThenSend = async (agentMode: boolean) => {
        const before = useChatStore.getState();
        onTestFinished(() =>
          useChatStore.setState({
            agentMode: before.agentMode,
            ragEnabled: before.ragEnabled,
          }),
        );
        useChatStore.setState({ agentMode, ragEnabled: false });
        onTestFinished(() => void mockBuildSystemPrompt.mockReset());
        mockBuildSystemPrompt.mockImplementation(({ conversationSummary }) => ({
          prompt: `指示 ${conversationSummary ?? "要約なし"}`,
          totalTokens: 1,
          layers: [],
        }));
        const copy = await useChatStore.getState().buildPromptForCopy("続き");
        mockStreamResponse("次の返答");
        if (agentMode)
          mockSendAgentMessage.mockResolvedValueOnce({
            blocks: [{ type: "text", content: "次の返答" }],
            stopReason: "end_turn",
          });
        await useChatStore.getState().sendMessage("続き");
        const [sent] = (
          agentMode ? mockSendAgentMessage : mockSendChatMessageStream
        ).mock.calls.at(-1)!;
        return {
          copy,
          sent: sent
            .map(({ role, content }) => `[${role}]\n${content as string}`)
            .join("\n\n---\n\n"),
        };
      };
      const first = summary(1, ["a1"]);
      const second = summary(2, ["a2"]);
      const cut = {
        ...second,
        summary: second.summary.replace(" -->", " cut=1 -->"),
      };
      const save = (...rows: ChatSummary[]) => {
        vi.mocked(chatApi.listSummaries).mockResolvedValue(rows);
        onTestFinished(() => {
          vi.mocked(chatApi.listSummaries).mockResolvedValue([]);
        });
      };

      describe.each([
        ["通常の会話", false],
        ["Agent", true],
      ])("%s", (_, agentMode) => {
        it.each([
          ["畳んでいない", [], [], [], "要約なし"],
          ["1 回畳んで開き直した", ["a1"], [first], [], "1 世代目の要約"],
          ["1 回畳んだまま続けた", ["a1"], [first], [marker(first)], ""],
          [
            "2 回畳んで開き直した",
            ["a1", "a2"],
            [first, second],
            [],
            "2 世代目の要約",
          ],
          [
            "2 回畳んだまま続けた",
            ["a1", "a2"],
            [first, second],
            [marker(first), marker(second)],
            "",
          ],
        ])("%s会話", async (_, folded, saved, markers, inSystem) => {
          save(...saved);
          open(folded, markers);
          const { copy, sent } = await copyThenSend(agentMode);
          expect(copy).toBe(sent);
          for (const n of [1, 2, 3])
            expect(copy.split(`返答${n}`)).toHaveLength(
              folded.includes(`a${n}`) ? 1 : 2,
            );
          expect(copy).toContain(inSystem);
          expect(copy).not.toContain("道具");
          // Agent の送信には、会話の system の行は入らない。
          expect(copy.split("[system]\n前の会話への参照")).toHaveLength(
            agentMode ? 1 : 2,
          );
          // 要約は、指示か本文のどちらかに 1 回だけ入る。
          const last = saved.at(-1);
          if (last)
            expect(copy.split(`${last.generation} 世代目の要約`)).toHaveLength(
              2,
            );
        });

        it.each([
          ["前の世代が無い", [], [first], [], "要約なし"],
          ["前の世代がある", ["a1"], [first, second], [], first.summary],
          [
            "前の世代の行が一覧にある",
            ["a1"],
            [first, second],
            [marker(first)],
            "要約なし",
          ],
        ])(
          "要約を保存した後、畳む前に止めた会話では、その返答を原文だけで送る：%s時",
          async (_, folded, saved, markers, inSystem) => {
            save(...saved);
            open(folded, markers, "a1");
            const { copy, sent } = await copyThenSend(agentMode);
            expect(copy).toBe(sent);
            expect(copy).toContain(`[system]\n指示 ${inSystem}\n`);
            for (const n of [1, 2, 3])
              expect(copy.split(`返答${n}`)).toHaveLength(
                folded.includes(`a${n}`) ? 1 : 2,
              );
            expect(copy.split("1 世代目の要約")).toHaveLength(
              folded.length ? 2 : 1,
            );
            expect(copy).not.toContain("2 世代目の要約");
          },
        );

        it("途中で切れた要約が 3 つ続いても、送る文は変えず、外れた返答の数を記録する", async () => {
          const cuts = [
            summary(1, ["a1"]),
            summary(2, ["old"]),
            summary(3, ["a2"]),
          ].map((row) => ({
            ...row,
            summary: row.summary.replace(" -->", " cut=1 -->"),
          }));
          save(...cuts);
          open(["a1", "a2"]);
          const { copy, sent } = await copyThenSend(agentMode);
          const recorded = () =>
            mockBuildSystemPrompt.mock.calls
              .splice(0)
              .map(([input]) =>
                input.contextDecisions
                  ?.filter(({ reason }) => reason === "missing-from-summary")
                  .map(({ count }) => count),
              );
          expect(recorded()).toEqual([[1], [1]]);
          expect(copy).toBe(sent);
          expect(copy).toContain(
            `[system]\n指示 ${cuts[1]!.summary}\n\n${cuts[2]!.summary}\n\n---\n\n`,
          );
          expect(copy).not.toMatch(/1 世代目の要約|返答[12]|missing-from/);

          // 作り直しは、元の送信と同じ文を送る。
          const reply = useChatStore.getState().messages.at(-1)!;
          expect(reply.content).toBe("次の返答");
          mockStreamResponse("作り直した返答");
          if (agentMode)
            mockSendAgentMessage.mockResolvedValueOnce({
              blocks: [{ type: "text", content: "作り直した返答" }],
              stopReason: "end_turn",
            });
          const { calls } = (
            agentMode ? mockSendAgentMessage : mockSendChatMessageStream
          ).mock;
          const before = calls.length;
          await useChatStore.getState().regenerate(reply.id);
          expect(calls).toHaveLength(before + 1);
          expect(
            calls
              .at(-1)![0]
              .map(({ role, content }) => `[${role}]\n${content as string}`)
              .join("\n\n---\n\n"),
          ).toBe(sent);
          expect(recorded()).toEqual([[1]]);
        });

        it("別の窓で捨てられた要約の元の行は、どちらにも並ぶ", async () => {
          save();
          open(["a1"], [marker(first)]);
          mockListMessages.mockResolvedValue(
            useChatStore
              .getState()
              .messages.filter(({ id }) => id !== "summary-1")
              .map((row) => ({ ...row, isSummarized: 0 })),
          );
          const { copy, sent } = await copyThenSend(agentMode);
          expect(copy).toBe(sent);
          expect(copy).toContain("返答1");
          expect(copy).not.toContain("世代目の要約");
        });

        // 要約を読む順は、複写で 1 回、送信で 2 回（要約の前と、送る直前）。複写の 1 回と送る直前は、
        // 失敗したらもう 1 回読む。並びが足りない分は、最後の値を使う。
        it.each([
          {
            name: "どの読取りも失敗する",
            reads: [false],
            included: ["返答1", "返答2"],
          },
          {
            name: "送る直前の読取りだけ失敗する",
            reads: [false, false, true, false],
            included: ["返答1", "返答2"],
          },
          // 要約と元の行の両方を読めない時も、どちらも無いままでは送らない。画面の行の原文を送る。
          {
            name: "要約も保存した行も読めない",
            reads: [false],
            rows: "failed",
            included: ["返答1", "返答2"],
          },
          {
            name: "元の行が保存に無い",
            reads: [false],
            rows: "without-a1",
            included: ["返答2"],
          },
          {
            name: "読み直すと読める",
            reads: [false, true, true, false, true],
            included: ["1 世代目の要約", "返答2"],
          },
          {
            name: "一覧に要約の行がある",
            reads: [false],
            markers: [marker(first)],
            included: ["1 世代目の要約", "返答2"],
          },
          {
            name: "一覧の要約の行より後ろに、畳んだ返答がある",
            reads: [false],
            folded: ["a1", "a2"],
            saved: [first, second],
            markers: [marker(first)],
            after: "a1",
            included: ["返答1", "返答2"],
          },
          {
            name: "一覧に要約の行があり、元の行が保存に無い",
            reads: [false],
            markers: [marker(first)],
            rows: "without-a1",
            included: ["返答2"],
          },
          {
            name: "一覧の要約の行が途中で切れていて、前の要約が一覧に無い",
            reads: [false],
            folded: ["a1", "a2"],
            saved: [first, cut],
            markers: [marker(cut)],
            included: ["返答1", "返答2"],
          },
          {
            name: "要約が捨てられていて、保存した行を読めない",
            reads: [true],
            saved: [],
            rows: "failed",
            included: ["返答1", "返答2"],
          },
          {
            name: "捨てられた要約の行が一覧に残り、1 度目だけ読めない",
            reads: [false, true, false, false, true],
            saved: [],
            markers: [marker(first)],
            included: ["返答1", "返答2"],
          },
        ])(
          "要約の読取りで、$name時",
          async ({
            reads,
            folded = ["a1"],
            saved = [first],
            markers = [],
            after,
            rows: savedRows,
            included,
          }) => {
            let count = 0;
            vi.mocked(chatApi.listSummaries).mockImplementation(async () => {
              if (reads[count++] ?? reads.at(-1)) return saved;
              throw new Error("summaries unavailable");
            });
            onTestFinished(() => {
              vi.mocked(chatApi.listSummaries).mockResolvedValue([]);
            });
            open(folded, markers, after);
            const rows = useChatStore
              .getState()
              .messages.filter(
                ({ id }) =>
                  !id.startsWith("summary-") &&
                  !(savedRows === "without-a1" && id === "a1"),
              );
            mockListMessages.mockImplementation(async () => {
              if (savedRows === "failed") throw new Error("rows unavailable");
              return rows;
            });
            onTestFinished(() => void mockListMessages.mockResolvedValue([]));
            const { copy, sent } = await copyThenSend(agentMode);
            expect(copy).toBe(sent);
            for (const text of [
              "返答1",
              "返答2",
              "1 世代目の要約",
              "2 世代目の要約",
            ])
              expect(copy.split(text)).toHaveLength(
                included.includes(text) ? 2 : 1,
              );
            expect(copy).toContain("返答3");
            expect(copy).not.toContain("道具");
            // 画面では畳んだままにする。
            expect(
              useChatStore.getState().messages.find(({ id }) => id === "a1"),
            ).toMatchObject({ isSummarized: 1 });
          },
        );
      });

      it.each([
        ["要約を読める", false, true],
        ["要約を読めず、原文が窓に収まらない", true, false],
      ])("%s時の送信", async (_, unreadable, sends) => {
        const { settings } = useAiSettingsStore.getState();
        onTestFinished(() => useAiSettingsStore.setState({ settings }));
        configurePlainCaptureTurn();
        mockCountTokens.mockImplementation((text) =>
          Math.ceil(text.length / 4),
        );
        onTestFinished(() => void mockCountTokens.mockReset());
        save(first);
        if (unreadable)
          vi.mocked(chatApi.listSummaries).mockRejectedValue(
            new Error("summaries unavailable"),
          );
        const rows = [
          makeMessage("user", "依頼1", "u1"),
          {
            ...makeMessage("assistant", "長い返答".repeat(20_000), "a1"),
            isSummarized: 1,
          },
        ];
        mockListMessages.mockResolvedValue(rows);
        useChatStore.setState({ messages: rows });
        mockStreamResponse("次の返答");
        const onAccepted = vi.fn();
        await useChatStore.getState().sendMessage("続き", undefined, {
          _onAccepted: onAccepted,
        });
        expect(mockSendChatMessageStream).toHaveBeenCalledTimes(sends ? 1 : 0);
        expect(onAccepted).toHaveBeenCalledTimes(sends ? 1 : 0);
        const { error } = useChatStore.getState();
        if (sends) expect(error).toBeNull();
        else expect(error).toBe(i18next.t("chat.contextLimitExceeded"));
      });

      it("作品の会話でも、要約を読めない時は原文を 1 回だけ並べる", async () => {
        open(["a1"]);
        useChatStore.setState({ chatScope: "project", activeSceneId: "" });
        // 複写の 2 回だけ読めない。文脈を組む時に読み直すと、要約が重なる。
        let count = 0;
        vi.mocked(chatApi.listSummaries).mockImplementation(async () => {
          if (count++ < 2) throw new Error("summaries unavailable");
          return [first];
        });
        mockListMessages.mockRejectedValue(new Error("rows unavailable"));
        onTestFinished(() => {
          vi.mocked(chatApi.listSummaries).mockResolvedValue([]);
          mockListMessages.mockResolvedValue([]);
        });
        const { copy, sent } = await copyThenSend(false);
        expect(copy.split("返答1")).toHaveLength(2);
        expect(copy).not.toContain("1 世代目の要約");
        // 続けて送る時は読めるので、要約で送る。
        expect(sent).not.toContain("返答1");
        expect(sent.split("1 世代目の要約")).toHaveLength(2);
        // 文脈は、複写と送信で 1 回ずつ組む。
        expect(mockBuildSystemPrompt).toHaveBeenCalledTimes(2);
      });

      it("送る直前に要約を読む間に止めた送信は、文脈を組まない", async () => {
        save(first);
        const read = deferred<ChatSummary[]>();
        onTestFinished(() => read.resolve([first]));
        const calls = vi.mocked(chatApi.listSummaries).mock.calls.length;
        vi.mocked(chatApi.listSummaries)
          .mockResolvedValueOnce([first])
          .mockReturnValueOnce(read.promise);
        open(["a1"]);
        useChatStore.setState({ agentMode: false, ragEnabled: false });
        mockBuildSystemPrompt.mockClear();
        mockSendChatMessageStream.mockClear();
        const sending = useChatStore.getState().sendMessage("続き");
        await vi.waitFor(() =>
          expect(chatApi.listSummaries).toHaveBeenCalledTimes(calls + 2),
        );
        useChatStore.getState().stopGeneration();
        read.resolve([first]);
        await sending;
        expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
      });

      /** 要約を読む間に `change` を挟んで複写する。 */
      const copyAround = (change: () => void) => {
        const read = deferred<ChatSummary[]>();
        onTestFinished(() => read.resolve([]));
        save(first);
        vi.mocked(chatApi.listSummaries).mockReturnValueOnce(read.promise);
        open(["a1"]);
        const copying = useChatStore.getState().buildPromptForCopy("続き");
        change();
        read.resolve([first]);
        return copying;
      };

      it.each([
        ["別の会話に変わった", { activeSessionId: session2.id, messages: [] }],
        ["同じ会話を読み直している", { messages: [], isLoadingMessages: true }],
        [
          "返答を新しく畳んだ",
          ({ messages }: ChatState) => ({
            messages: messages.map((row) =>
              row.id === "a2" ? { ...row, isSummarized: 1 } : row,
            ),
          }),
        ],
      ])("要約を読む間に%s時は、文を作らない", async (_, change) => {
        onTestFinished(() =>
          useChatStore.setState({ isLoadingMessages: false }),
        );
        await expect(
          copyAround(() => useChatStore.setState(change)),
        ).rejects.toThrow();
        expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
      });

      it("会話を読み込んでいる間は、文を作らない", async () => {
        open([]);
        useChatStore.setState({ messages: [], isLoadingMessages: true });
        onTestFinished(() =>
          useChatStore.setState({ isLoadingMessages: false }),
        );
        await expect(
          useChatStore.getState().buildPromptForCopy("続き"),
        ).rejects.toThrow();
      });

      it("要約を読む間に削除した行は外し、送った行は足さず、今の本文を並べる", async () => {
        const copy = await copyAround(() =>
          useChatStore.setState(({ messages }) => ({
            messages: [
              ...messages
                .filter(({ id }) => id !== "a2")
                .map((row) =>
                  row.id === "a3" ? { ...row, content: "返答3の続き" } : row,
                ),
              makeMessage("user", "続き", "sent"),
            ],
          })),
        );
        expect(copy).not.toContain("返答2");
        expect(copy).toContain("返答3の続き");
        expect(copy.split("[user]\n続き")).toHaveLength(2);
      });

      it.each([
        ["畳んでいない会話", [], false, 1],
        ["公開の検索", ["a1"], true, 0],
      ])(
        "%sでは、複写のための読取りを足さない",
        async (_, folded, ragEnabled, reads) => {
          const { agentMode, ragEnabled: previous } = useChatStore.getState();
          const { settings } = useAiSettingsStore.getState();
          onTestFinished(() => {
            useChatStore.setState({ agentMode, ragEnabled: previous });
            useAiSettingsStore.setState({ settings });
          });
          useAiSettingsStore.setState({
            settings: { ...DEFAULT_AI_SETTINGS, provider: "openrouter" },
          });
          open(folded);
          useChatStore.setState({ agentMode: false, ragEnabled });
          await useChatStore.getState().buildPromptForCopy("続き");
          // 場面の会話の文脈を組む時の 1 回だけ。
          expect(chatApi.listSummaries).toHaveBeenCalledTimes(reads);
          expect(mockListMessages).not.toHaveBeenCalled();
        },
      );
    });

    it("公開の検索の複写は、文脈を組めなくても、今の入力だけの文を作る", async () => {
      const before = useChatStore.getState();
      const { settings } = useAiSettingsStore.getState();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => {
        log.mockRestore();
        useAiSettingsStore.setState({ settings });
        useChatStore.setState({
          agentMode: before.agentMode,
          ragEnabled: before.ragEnabled,
          messages: [],
        });
      });
      useAiSettingsStore.setState({
        settings: { ...DEFAULT_AI_SETTINGS, provider: "openrouter" },
      });
      useChatStore.setState({
        sessions: [session1],
        activeSessionId: session1.id,
        activeProjectId: "proj-1",
        agentMode: false,
        ragEnabled: true,
        messages: [
          { ...makeMessage("assistant", "前の返答", "a1"), isSummarized: 1 },
        ],
      });
      mockGetSessionForProject.mockRejectedValueOnce(
        new Error("planning failed"),
      );
      expect(await useChatStore.getState().buildPromptForCopy("続き")).toBe(
        "[user]\n続き",
      );
      expect(log).toHaveBeenCalledWith(
        "[buildPromptForCopy] context fetch failed:",
        expect.objectContaining({ message: "planning failed" }),
      );
    });

    it("buildPromptForCopy never falls back to stale state after planning fails", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      vi.mocked(listCodexEntriesForContext).mockRejectedValueOnce(
        new Error("source unavailable"),
      );
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        lastSystemPrompt: "STALE PROMPT",
        messages: [],
      });

      const result = await useChatStore
        .getState()
        .buildPromptForCopy("ユーザー入力");

      expect(result).not.toContain("[system]");
      expect(result).not.toContain("STALE PROMPT");
      expect(result).toContain("[user]\nユーザー入力");
    });

    it("buildPromptForCopy rebuilds a project-scope TurnRequest", async () => {
      mockBuildSystemPrompt.mockClear();
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "FRESH PROJECT COPY",
        totalTokens: 2,
        layers: [],
      });
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "=== Act 1 ===\nOutline: 集約済みプロンプト",
        messages: [],
      });

      const result = await useChatStore
        .getState()
        .buildPromptForCopy("ユーザー入力");

      expect(result).toContain("[system]\nFRESH PROJECT COPY");
      expect(result).not.toContain("集約済みプロンプト");
      expect(mockBuildSystemPrompt).toHaveBeenCalled();
    });

    it("captures scene scope before tokenizer initialization during copy", async () => {
      const { getNode } = await import("@/features/tree/api");
      let releaseTokenizer!: () => void;
      vi.mocked(contextBuilder.ensureTokenizer).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTokenizer = resolve;
        }),
      );
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "SCENE COPY",
        totalTokens: 1,
        layers: [],
      });
      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
        messages: [],
      });

      const copyPromise = useChatStore
        .getState()
        .buildPromptForCopy("ユーザー入力");
      useChatStore.setState({ activeSceneId: "scene-2" });
      releaseTokenizer();

      await copyPromise;

      expect(vi.mocked(getNode)).toHaveBeenCalledWith("scene-1");
    });

    it("buildPromptForCopy refreshes context when lastSystemPrompt is empty in project scope", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder" as const,
        title: "Ch",
        sortOrder: "a0",
        synopsis: "章",
        charCount: 0,
      };
      const scene = {
        id: "s1",
        parentId: "ch1",
        nodeType: "scene" as const,
        title: "S1",
        sortOrder: "a0",
        synopsis: "あらすじ",
        charCount: 10,
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error stub
        nodes: [folder, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "refresh で組み立てたプロンプト",
        totalTokens: 10,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "",
        messages: [],
        includeBodies: false,
      });

      const result = await useChatStore
        .getState()
        .buildPromptForCopy("コピー用");

      expect(result).toContain("[system]\nrefresh で組み立てたプロンプト");
      expect(mockBuildSystemPrompt).toHaveBeenCalled();
    });

    it("buildPromptForCopy with mentions does not publish private preview state", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder" as const,
        title: "Ch",
        sortOrder: "a0",
        synopsis: "章",
        charCount: 0,
      };
      const scene = {
        id: "s1",
        parentId: "ch1",
        nodeType: "scene" as const,
        title: "S1",
        sortOrder: "a0",
        synopsis: "シーン1",
        charCount: 10,
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error stub
        nodes: [folder, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);

      let refreshCount = 0;
      mockBuildSystemPrompt.mockImplementation((args) => {
        refreshCount++;
        const withMentions =
          args.mentionedScenes && args.mentionedScenes.length > 0;
        return {
          prompt: withMentions
            ? `mention付き-${refreshCount}`
            : `mentionなし-${refreshCount}`,
          totalTokens: 10,
          layers: [],
        };
      });

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "",
        messages: [],
        includeBodies: false,
      });

      const result = await useChatStore
        .getState()
        .buildPromptForCopy("コピー用", { mentionedSceneIds: ["s1"] });

      // Copy 結果には mention 込みの prompt が乗る
      expect(result).toContain("[system]\nmention付き-");
      // Copy はライブ表示用 state を一切変更しない。
      expect(useChatStore.getState().lastSystemPrompt).toBe("");
      expect(refreshCount).toBe(1);
    });

    it("buildPromptForCopy scene スコープ: 入力を seed に related_scenes を含め、eco で本文を空にする", async () => {
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { getNode, loadSceneContent } = await import("@/features/tree/api");
      const { semanticSearch } = await import("@/features/semantic-search/api");
      const mockSearch = vi.mocked(semanticSearch);
      const mockTreeState = vi.mocked(useTreeStore.getState);
      mockTreeState.mockReturnValue({
        nodes: [
          {
            id: "scene-1",
            parentId: null,
            nodeType: "scene",
            title: "テストシーン",
            sortOrder: "a0",
            synopsis: "要約",
            charCount: 100,
          },
        ],
        projectId: "proj-1",
      } as never);
      vi.mocked(getNode).mockResolvedValue({
        id: "scene-1",
        title: "テストシーン",
        synopsis: "要約",
      } as never);
      vi.mocked(loadSceneContent).mockResolvedValue(
        "これは長いシーン本文" as never,
      );
      mockSearch.mockResolvedValueOnce([await pastSceneHit(0.9)]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "COPY SYS",
        totalTokens: 1,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
        includeBodies: false, // eco
        messages: [],
      });

      const result = await useChatStore
        .getState()
        .buildPromptForCopy("今書いてる入力");

      // ① 入力を seed に意味検索が走り related_scenes が buildSystemPrompt へ
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-1",
          query: expect.stringContaining("今書いてる入力"),
        }),
      );
      expect(
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.semanticRecall,
      ).toBeDefined();
      // ④ eco: 本文ブランク
      expect(mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.scene.content).toBe(
        "",
      );
      // system + 末尾の入力行
      expect(result).toContain("[system]\nCOPY SYS");
      expect(result).toContain("[user]\n今書いてる入力");
    });
  });

  // --- G21: inputPinnedEntryIds ---

  describe("setInputPinnedEntryIds", () => {
    it("stores IDs in state", () => {
      useChatStore.getState().setInputPinnedEntryIds(["a", "b"]);
      expect(useChatStore.getState().inputPinnedEntryIds).toEqual(["a", "b"]);
    });

    it("does not trigger refresh when IDs are unchanged", () => {
      useChatStore.setState({ inputPinnedEntryIds: ["a", "b"] });
      const spy = vi.spyOn(useChatStore.getState(), "refreshContextLayers");
      useChatStore.getState().setInputPinnedEntryIds(["b", "a"]); // same IDs, different order
      expect(spy).not.toHaveBeenCalled();
    });

    it("does not update when streaming", () => {
      useChatStore.setState({ isStreaming: true, inputPinnedEntryIds: [] });
      useChatStore.getState().setInputPinnedEntryIds(["x"]);
      expect(useChatStore.getState().inputPinnedEntryIds).toEqual([]);
    });
  });

  // --- Regression: global chat pin + mention should not duplicate summary ---

  describe("refreshContextLayers global chat pinned+mention dedup", () => {
    it("treats every visible direct child of a DB-pinned withChildren parent as an explicit child pin", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockListPinnedCodex = vi.mocked(chatApi.listPinnedCodexEntries);

      const now = new Date().toISOString();
      const parent = {
        id: "A",
        projectId: "proj-1",
        parentId: null,
        type: "character",
        name: "親A",
        aliases: null,
        excludedAliases: null,
        readings: null,
        summary: "A-summary",
        content: "{}",
        icon: null,
        tagsCache: null,
        contextMode: "mentioned",
        childrenBudget: "compact",
        sourceChatMessageId: null,
        notes: null,
        version: 0,
        createdAt: now,
        updatedAt: now,
      };
      const childX = {
        ...parent,
        id: "X",
        parentId: "A",
        name: "子X",
        summary: "X-summary",
      };
      const childY = {
        ...parent,
        id: "Y",
        parentId: "A",
        name: "子Y",
        summary: "Y-summary",
        contextMode: "always",
      };

      mockListCodex.mockResolvedValue([parent, childX, childY]);
      mockListPinnedCodex.mockResolvedValue([
        {
          ...parent,
          withChildren: true,
          pinnedType: "codex",
          pinSource: "manual",
        },
      ]);

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: "session-1",
        chatScope: "project",
        scopeAnchorId: null,
        inputPinnedEntryIds: ["X"],
      });

      await useChatStore.getState().refreshContextLayers();

      expect(mockBuildSystemPrompt).toHaveBeenCalled();
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const pinned = args?.pinnedCodexEntries ?? [];
      const detected = args?.codexEntries ?? [];
      const parentCtx = pinned.find((p) => p.id === "A");
      const childCtx = detected.find((entry) => entry.id === "X");

      expect(parentCtx).toBeDefined();
      expect(childCtx).toBeUndefined();

      // withChildren は直下子を個別の explicit selection として扱うため、
      // current mention の有無に関係なく X/Y は full child block になる。
      expect(parentCtx?.children?.map((c) => c.id) ?? []).toEqual(
        expect.arrayContaining(["X", "Y"]),
      );
      // direct child の summary は childrenContext に重ねて出さない。
      expect(parentCtx?.childrenContext ?? "").not.toContain("X-summary");
      expect(parentCtx?.childrenContext ?? "").not.toContain("Y-summary");
    });

    it("resolves non-scene mentions from the captured project tree", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent, loadSceneContents } =
        await import("@/features/tree/api");
      const mockTreeState = vi.mocked(useTreeStore.getState);
      const capturedScene = {
        id: "mentioned-scene",
        projectId: "proj-1",
        parentId: null,
        nodeType: "scene" as const,
        title: "Captured title",
        sortOrder: "a0",
        synopsis: null,
        charCount: 10,
      };
      mockTreeState
        .mockReturnValueOnce({ nodes: [capturedScene] } as ReturnType<
          typeof useTreeStore.getState
        >)
        .mockReturnValue({ nodes: [] } as unknown as ReturnType<
          typeof useTreeStore.getState
        >);
      vi.mocked(listCodexEntriesForContext).mockResolvedValue([]);
      vi.mocked(loadSceneContent).mockResolvedValue("captured body");
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "captured prompt",
        totalTokens: 10,
        layers: [],
      });
      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "project",
        scopeAnchorId: null,
      });

      await useChatStore
        .getState()
        .refreshContextLayers({ mentionedSceneIds: [capturedScene.id] });

      expect(
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.mentionedScenes,
      ).toEqual([
        {
          id: capturedScene.id,
          title: "Captured title",
          content: "captured body",
        },
      ]);
      expect(vi.mocked(loadSceneContents)).toHaveBeenCalledWith([
        capturedScene.id,
      ]);
    });
  });

  // --- Phase 2: folder scope での子シーン本文集約 ---

  describe("refreshContextLayers folder scope aggregation", () => {
    it("aggregates descendant scene bodies and detects codex from joined text", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent, loadSceneContents } =
        await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockLoadScenes = vi.mocked(loadSceneContents);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Chapter 1",
        sortOrder: "a0",
        synopsis: "章 outline",
        charCount: 0,
      };
      const sceneA = {
        id: "sA",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンA",
        sortOrder: "a0",
        synopsis: "Aのあらすじ",
        charCount: 100,
      };
      const sceneB = {
        id: "sB",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンB",
        sortOrder: "a1",
        synopsis: null,
        charCount: 100,
      };

      const codexEntry = {
        id: "char1",
        projectId: "proj-1",
        parentId: null,
        type: "character",
        name: "アリス",
        aliases: null,
        excludedAliases: null,
        readings: null,
        summary: "ヒロイン",
        content: "{}",
        icon: null,
        tagsCache: null,
        contextMode: "mentioned",
        phaseLabel: null,
        notes: null,
        childrenBudget: "compact",
        sourceChatMessageId: null,
        version: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用に nodes だけ持つ tree state を返す
        nodes: [folder, sceneA, sceneB],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([codexEntry]);
      mockLoadScene
        .mockResolvedValueOnce("シーンA の本文")
        .mockResolvedValueOnce("シーンB の本文");
      mockMatcher.mockResolvedValue([
        { id: "char1", name: "アリス", type: "character" },
      ]);

      useChatStore.setState({
        activeSceneId: "sA",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "folder",
        scopeAnchorId: "ch1",
        inputPinnedEntryIds: [],
        // Tier 1 を発火させるため明示的に includeBodies=true
        includeBodies: true,
      });

      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 100,
        layers: [],
      });

      await useChatStore.getState().refreshContextLayers();

      // buildSystemPrompt が aggregated content と Chapter title で呼ばれている
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene.title).toBe("Chapter 1");
      const content = args?.scene.content ?? "";
      // active scene には [current edit] マーカー、それ以外は素のタイトル
      expect(content).toContain("--- シーンA [current edit] ---");
      expect(content).toContain("--- シーンB ---");
      expect(content).toContain("シーンA の本文");
      expect(content).toContain("シーンB の本文");
      // 各シーンに synopsis が付く（sceneA のみ synopsis あり、sceneB は無いので
      // Synopsis 行は sceneA セクションだけに出る）
      expect(content).toContain("Synopsis: Aのあらすじ");
      // reading order (sortOrder) を維持: sceneA (a0) が sceneB (a1) より先
      expect(content.indexOf("シーンA")).toBeLessThan(
        content.indexOf("シーンB"),
      );
      expect(mockLoadScenes).toHaveBeenCalledOnce();
      expect(mockLoadScenes).toHaveBeenCalledWith(["sA", "sB"]);

      // 検出された codex が detectedEntries に乗っている
      const state = useChatStore.getState();
      expect(state.detectedEntries.map((e) => e.id)).toEqual(["char1"]);

      // folder/project スコープでも trimToFit が効くよう、モデル能力と会話
      // トークンが渡される (contextWindow と conversationTokens の両方が
      // 揃わないと buildSystemPrompt はトリムしない)。
      expect(args?.contextWindow).toBeGreaterThan(0);
      expect(args?.conversationTokens).toBeDefined();
    });

    it("uses Tier 2 (synopsis-only aggregate) when includeBodies=false even within Tier 1 size", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Small Chapter",
        sortOrder: "a0",
        synopsis: "outline",
        charCount: 0,
      };
      const sceneA = {
        id: "sA",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンA",
        sortOrder: "a0",
        synopsis: "Aのあらすじ",
        charCount: 100,
      };
      const sceneB = {
        id: "sB",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンB",
        sortOrder: "a1",
        synopsis: null,
        charCount: 100,
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, sceneA, sceneB],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockMatcher.mockClear();
      mockMatcher.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "sA",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "folder",
        scopeAnchorId: "ch1",
        inputPinnedEntryIds: [],
        includeBodies: false, // eco mode 強制
      });

      await useChatStore.getState().refreshContextLayers();

      // 本文ロードは走らない
      expect(mockLoadScene).not.toHaveBeenCalled();
      // synopsis 集約 content が組み立てられている
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      expect(content).toContain("--- シーンA [current edit] ---");
      expect(content).toContain("Synopsis: Aのあらすじ");
      expect(content).toContain("--- シーンB ---");
      expect(content).toContain("(synopsis 未記入)");
      // eco モードのプロローグ
      expect(content).toContain("eco モード");
    });

    it("uses Tier 2 with a non-eco overflow note (not 'eco モード') when includeBodies=true but bodies exceed the size threshold", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Big Chapter",
        sortOrder: "a0",
        synopsis: "outline",
        charCount: 0,
      };
      // シーン数は 2 (≤30) だが totalChars が 100_000 を超えるため Tier 1 から
      // overflow して Tier 2 に落ちる。シーン数は少ないので「シーン数が多いため」
      // 系の文言だと誤りになる経路を意図的に踏む。
      const sceneA = {
        id: "sA",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンA",
        sortOrder: "a0",
        synopsis: "Aのあらすじ",
        charCount: 60_000,
      };
      const sceneB = {
        id: "sB",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンB",
        sortOrder: "a1",
        synopsis: null,
        charCount: 60_000,
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, sceneA, sceneB],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockMatcher.mockClear();
      mockMatcher.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "sA",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "folder",
        scopeAnchorId: "ch1",
        inputPinnedEntryIds: [],
        includeBodies: true, // eco は OFF。それでも overflow で Tier 2 に落ちる
      });

      await useChatStore.getState().refreshContextLayers();

      // overflow でも本文ロードは走らない (synopsis 集約)
      expect(mockLoadScene).not.toHaveBeenCalled();
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      // synopsis 集約として組み立てられている (Tier 2 に到達している証跡)
      expect(content).toContain("--- シーンA [current edit] ---");
      expect(content).toContain("Synopsis: Aのあらすじ");
      expect(content).toContain("(synopsis 未記入)");
      // eco モードではないので「eco モード」表記を出さない (本件の回帰 gate)
      expect(content).not.toContain("eco モード");
      // 代わりに本文省略理由を上限超過として伝える (本文が無いことはモデルに明示)
      expect(content).toContain("本文集約の上限を超えた");
      expect(content).toContain("本文は注入されていません");
    });

    it("Tier 2 folder: injects placed and unplaced beats into each scene part", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent, loadSceneFull, loadScenesFull } =
        await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockLoadSceneFull = vi.mocked(loadSceneFull);
      const mockLoadScenesFull = vi.mocked(loadScenesFull);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const beatDoc = (beatId: string, text: string) =>
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "sceneBeat",
              attrs: {
                id: beatId,
                beatType: "dialogue",
                pov: null,
                collapsed: false,
              },
              content: [{ type: "text", text }],
            },
          ],
        });
      const unplacedDoc = JSON.stringify([
        {
          id: "u1",
          beatType: "micro",
          pov: null,
          collapsed: false,
          content: [{ type: "text", text: "未配置ヒント" }],
        },
      ]);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Chapter",
        sortOrder: "a0",
        synopsis: "outline",
        charCount: 0,
      };
      const sceneA = {
        id: "sA",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンA",
        sortOrder: "a0",
        synopsis: "Aのあらすじ",
        charCount: 100,
      };
      const sceneB = {
        id: "sB",
        parentId: "ch1",
        nodeType: "scene",
        title: "シーンB",
        sortOrder: "a1",
        synopsis: "Bのあらすじ",
        charCount: 100,
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, sceneA, sceneB],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockLoadScenesFull.mockClear();
      mockLoadSceneFull.mockImplementation((id: string) => {
        if (id === "sA") {
          return Promise.resolve({
            content: beatDoc("b1", "シーンAのビート"),
            unplacedBeatsDoc: unplacedDoc,
            projectId: "proj-1",
            version: 0,
          });
        }
        if (id === "sB") {
          return Promise.resolve({
            content: beatDoc("b2", "シーンBのビート"),
            unplacedBeatsDoc: "[]",
            projectId: "proj-1",
            version: 0,
          });
        }
        return Promise.resolve({
          content: "{}",
          unplacedBeatsDoc: "[]",
          projectId: "proj-1",
          version: 0,
        });
      });
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "sA",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "folder",
        scopeAnchorId: "ch1",
        inputPinnedEntryIds: [],
        includeBodies: false,
      });

      await useChatStore.getState().refreshContextLayers();

      expect(mockLoadScene).not.toHaveBeenCalled();
      const content =
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.scene.content ?? "";
      const partA = content.slice(
        content.indexOf("--- シーンA"),
        content.indexOf("--- シーンB"),
      );
      const partB = content.slice(content.indexOf("--- シーンB"));
      expect(partA).toContain("## このシーンの予定ビート");
      expect(partA).toMatch(/(^|\n)## このシーンの予定ビート/);
      expect(partA).toContain("Placed #1");
      expect(partA).toContain("シーンAのビート");
      expect(partA).toContain("Unplaced");
      expect(partA).toContain("未配置ヒント");
      expect(partB).toContain("## このシーンの予定ビート");
      expect(partB).toMatch(/(^|\n)## このシーンの予定ビート/);
      expect(partB).toContain("Placed #1");
      expect(partB).toContain("シーンBのビート");
      expect(partB).not.toContain("未配置ヒント");
      // descendant 数に関わらず本文取得は 1 バッチに畳まれる (N 往復回帰のガード)。
      expect(mockLoadScenesFull).toHaveBeenCalledTimes(1);
      expect(mockLoadScenesFull).toHaveBeenCalledWith(["sA", "sB"]);
    });

    it("Tier 2 folder: beat.injectIntoContext=false skips beats and loadSceneFull", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent, loadSceneFull } =
        await import("@/features/tree/api");
      const { useSettingsStore } =
        await import("@/features/settings/settingsStore");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockLoadSceneFull = vi.mocked(loadSceneFull);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Chapter",
        sortOrder: "a0",
        synopsis: null,
        charCount: 0,
      };
      const scene = {
        id: "s1",
        parentId: "ch1",
        nodeType: "scene",
        title: "S1",
        sortOrder: "a0",
        synopsis: "syn",
        charCount: 100,
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      useSettingsStore.setState((s) => ({
        cache: { ...s.cache, "beat.injectIntoContext": "false" },
      }));
      mockLoadSceneFull.mockClear();
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      try {
        useChatStore.setState({
          activeSceneId: "s1",
          activeProjectId: "proj-1",
          chatScope: "folder",
          scopeAnchorId: "ch1",
          includeBodies: false,
        });

        await useChatStore.getState().refreshContextLayers();

        const content =
          mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.scene.content ?? "";
        expect(content).not.toContain("予定ビート");
        expect(mockLoadSceneFull.mock.calls.length).toBe(0);
      } finally {
        useSettingsStore.setState((s) => ({
          cache: { ...s.cache, "beat.injectIntoContext": "true" },
        }));
      }
    });

    it("Tier 2 folder: unplaced beats still inject when scene content is not PM-JSON", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneFull } = await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadSceneFull = vi.mocked(loadSceneFull);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Chapter",
        sortOrder: "a0",
        synopsis: null,
        charCount: 0,
      };
      const scene = {
        id: "s1",
        parentId: "ch1",
        nodeType: "scene",
        title: "Legacy",
        sortOrder: "a0",
        synopsis: null,
        charCount: 100,
      };

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadSceneFull.mockResolvedValue({
        content: "<p>old html</p>",
        unplacedBeatsDoc: JSON.stringify([
          {
            id: "u1",
            beatType: "micro",
            pov: null,
            collapsed: false,
            content: [{ type: "text", text: "レガシー未配置" }],
          },
        ]),
        projectId: "proj-1",
        version: 0,
      });
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "s1",
        activeProjectId: "proj-1",
        chatScope: "folder",
        scopeAnchorId: "ch1",
        includeBodies: false,
      });

      await useChatStore.getState().refreshContextLayers();

      const content =
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.scene.content ?? "";
      expect(content).toContain("Unplaced");
      expect(content).toContain("レガシー未配置");
      expect(content).not.toContain("Placed #");
    });

    it("falls back to Tier 3 (outline only) when scene count exceeds Tier 2 threshold (200)", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Mega Act",
        sortOrder: "a0",
        synopsis: "outline",
        charCount: 0,
      };
      // 201 個のシーン = Tier 2 (200) を超える
      const scenes = Array.from({ length: 201 }, (_, i) => ({
        id: `s${i}`,
        parentId: "ch1",
        nodeType: "scene" as const,
        title: `S${i}`,
        sortOrder: `a${i.toString(36)}`,
        synopsis: null,
        charCount: 100,
      }));

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, ...scenes],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockMatcher.mockClear();
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "folder",
        scopeAnchorId: "ch1",
        inputPinnedEntryIds: [],
        includeBodies: true, // Tier 1 願望でも閾値超過で Tier 3 に落ちる
      });

      await useChatStore.getState().refreshContextLayers();

      // 本文 load も matcher も呼ばれない
      expect(mockLoadScene).not.toHaveBeenCalled();
      expect(mockMatcher).not.toHaveBeenCalled();
      // buildSystemPrompt は scene.content 空で呼ばれている (outline only)
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene.content).toBe("");
    });

    it("drops from Tier 1 to Tier 2 when scene count exceeds Tier 1 threshold (30) but within Tier 2 (200)", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = {
        id: "ch1",
        parentId: null,
        nodeType: "folder",
        title: "Big Chapter",
        sortOrder: "a0",
        synopsis: "outline",
        charCount: 0,
      };
      const scenes = Array.from({ length: 31 }, (_, i) => ({
        id: `s${i}`,
        parentId: "ch1",
        nodeType: "scene" as const,
        title: `S${i}`,
        sortOrder: `a${i.toString(36)}`,
        synopsis: null,
        charCount: 100,
      }));

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, ...scenes],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockMatcher.mockClear();
      mockMatcher.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "folder",
        scopeAnchorId: "ch1",
        inputPinnedEntryIds: [],
        // includeBodies=true でも 31 シーンは Tier 1 を超えるので Tier 2 へ降りる
        includeBodies: true,
      });

      await useChatStore.getState().refreshContextLayers();

      // Tier 2 では本文ロードは走らない
      expect(mockLoadScene).not.toHaveBeenCalled();
      // ただし synopsis 集約で content は組まれる
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      expect(content).toContain("--- S0 ---");
      expect(content).toContain("(synopsis 未記入)");
    });

    it("applies eco mode for scene scope by blanking sceneCtx.content when includeBodies=false", async () => {
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent, getNode } = await import("@/features/tree/api");

      const mockTreeState = vi.mocked(useTreeStore.getState);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockGetNode = vi.mocked(getNode);

      mockTreeState.mockReturnValue({
        nodes: [
          {
            id: "scene-1",
            parentId: null,
            nodeType: "scene",
            title: "テストシーン",
            sortOrder: "a0",
            synopsis: "シーンの要約",
            charCount: 1000,
          },
        ],
        projectId: "proj-1",
      } as never);
      mockGetNode.mockResolvedValue({
        id: "scene-1",
        title: "テストシーン",
        synopsis: "シーンの要約",
      } as never);
      mockLoadScene.mockClear();
      mockLoadScene.mockResolvedValue("これは長いシーン本文");
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
        includeBodies: false, // scene scope eco
      });

      await useChatStore.getState().refreshContextLayers();

      // composition は scene を取得し、planner が eco 指定に従って本文を空にする。
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene.content).toBe("");
      // 一方 synopsis は残り、scene.title も残る
      expect(args?.scene.title).toBe("テストシーン");
    });

    it("snapshots conversation history before scene refresh awaits", async () => {
      const { getNode, loadSceneContent } = await import("@/features/tree/api");
      let resolveNode!: (node: { id: string; title: string }) => void;
      vi.mocked(getNode).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveNode = resolve;
        }) as never,
      );
      vi.mocked(loadSceneContent).mockResolvedValueOnce("本文");
      const mockCountTokens = vi.mocked(contextBuilder.countTokens);
      mockCountTokens.mockClear();
      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        chatScope: "scene",
        includeBodies: true,
        messages: [makeMessage("user", "refresh 開始前の履歴", "before")],
      });

      const refreshPromise = useChatStore.getState().refreshContextLayers();
      useChatStore.setState({
        messages: [makeMessage("user", "refresh 開始後の履歴", "after")],
      });
      resolveNode({ id: "scene-1", title: "テストシーン" });

      await refreshPromise;

      expect(mockCountTokens).toHaveBeenCalledWith("refresh 開始前の履歴");
      expect(mockCountTokens).not.toHaveBeenCalledWith("refresh 開始後の履歴");
    });
  });

  // プレビューは開いた瞬間に意味検索を1回走らせ related_scenes 込みで
  // プロンプトを組む（ライブの lastSystemPrompt には RAG が含まれないため）。
  describe("buildPreviewPrompt", () => {
    it("scene スコープ: 意味検索を seed 付きで走らせ related_scenes を含めて返す", async () => {
      const { getNode } = await import("@/features/tree/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { semanticSearch } = await import("@/features/semantic-search/api");
      const mockSearch = vi.mocked(semanticSearch);
      vi.mocked(useTreeStore.getState).mockReturnValue({
        nodes: [
          {
            id: "scene-1",
            parentId: null,
            nodeType: "scene",
            title: "テストシーン",
            sortOrder: "a0",
            synopsis: null,
            charCount: 100,
          },
        ],
        projectId: "proj-1",
      } as never);
      vi.mocked(getNode).mockResolvedValue({
        id: "scene-1",
        title: "テストシーン",
      } as never);
      mockSearch.mockResolvedValueOnce([await pastSceneHit(0.92)]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "PREVIEW PROMPT",
        totalTokens: 7,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
        includeBodies: true,
        messages: [
          {
            id: "u1",
            sessionId: "",
            role: "user",
            content: "次の展開を相談したい",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      });

      const result = await useChatStore.getState().buildPreviewPrompt();

      // 直近ユーザー発話を seed に検索が走る
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-1",
          query: expect.stringContaining("次の展開を相談したい"),
        }),
      );
      // related_scenes が buildSystemPrompt に渡る
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.semanticRecall).toBeDefined();
      expect(args?.semanticRecall?.[0]?.chunkText).toContain("関連する過去");
      expect(result.prompt).toBe("PREVIEW PROMPT");
    });

    it("非 scene スコープ: 検索せずpreview TurnRequestを再構築する", async () => {
      const { semanticSearch } = await import("@/features/semantic-search/api");
      const mockSearch = vi.mocked(semanticSearch);
      mockSearch.mockClear();
      mockBuildSystemPrompt.mockReturnValueOnce({
        prompt: "PREVIEW PROJECT PROMPT",
        totalTokens: 8,
        layers: [],
      });
      const liveContextPlan = { requestId: "live-context-plan" } as never;

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        chatScope: "project",
        scopeAnchorId: null,
        lastSystemPrompt: "LIVE PROJECT PROMPT",
        contextLayers: [],
        contextTokenCount: 99,
        contextPlan: liveContextPlan,
      });

      const result = await useChatStore.getState().buildPreviewPrompt();

      expect(mockSearch).not.toHaveBeenCalled();
      expect(result).toEqual({
        status: "ready",
        prompt: "PREVIEW PROJECT PROMPT",
        layers: [],
        totalTokens: 8,
        contextWindowUsage: null,
        userMessage: "",
      });
      expect(useChatStore.getState().lastSystemPrompt).toBe(
        "LIVE PROJECT PROMPT",
      );
      expect(useChatStore.getState().contextPlan).toBe(liveContextPlan);
    });

    it("scene が取得不能なら live-estimate cache を返さず unavailable にする", async () => {
      const { getNode } = await import("@/features/tree/api");
      vi.mocked(getNode).mockResolvedValueOnce(undefined);
      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        lastSystemPrompt: "STALE LIVE ESTIMATE PROMPT",
        contextLayers: [],
        contextTokenCount: 999,
      });
      useChatStore.getState().registerInputDraftProvider(() => ({
        markdown: "未送信の入力",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
      }));

      const result = await useChatStore.getState().buildPreviewPrompt();

      expect(result).toEqual({
        status: "unavailable",
        prompt: "",
        layers: [],
        totalTokens: 0,
        contextWindowUsage: null,
        userMessage: "未送信の入力",
      });
      expect(result.prompt).not.toContain("STALE LIVE ESTIMATE PROMPT");
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
    });

    it("exact preview の構築例外時も live-estimate cache を返さない", async () => {
      vi.mocked(contextBuilder.ensureTokenizer).mockRejectedValueOnce(
        new Error("tokenizer unavailable"),
      );
      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        lastSystemPrompt: "STALE LIVE ESTIMATE PROMPT",
        contextLayers: [],
        contextTokenCount: 999,
      });

      const result = await useChatStore.getState().buildPreviewPrompt();

      expect(result).toEqual({
        status: "unavailable",
        prompt: "",
        layers: [],
        totalTokens: 0,
        contextWindowUsage: null,
        userMessage: "",
      });
      expect(result.prompt).not.toContain("STALE LIVE ESTIMATE PROMPT");
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
    });

    it("scene スコープ: 入力ドラフトを seed に使い userMessage を返す", async () => {
      const { getNode } = await import("@/features/tree/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { semanticSearch } = await import("@/features/semantic-search/api");
      const mockSearch = vi.mocked(semanticSearch);
      vi.mocked(useTreeStore.getState).mockReturnValue({
        nodes: [
          {
            id: "scene-1",
            parentId: null,
            nodeType: "scene",
            title: "テストシーン",
            sortOrder: "a0",
            synopsis: null,
            charCount: 100,
          },
        ],
        projectId: "proj-1",
      } as never);
      vi.mocked(getNode).mockResolvedValue({
        id: "scene-1",
        title: "テストシーン",
      } as never);
      mockSearch.mockResolvedValueOnce([] as never);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "P",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
        includeBodies: true,
        messages: [
          {
            id: "u1",
            sessionId: "",
            role: "user",
            content: "履歴の発話",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      });

      useChatStore.getState().registerInputDraftProvider(() => ({
        markdown: "入力中のテキスト",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
      }));

      const result = await useChatStore.getState().buildPreviewPrompt();

      // seed は履歴ではなく入力ドラフト(②)
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.stringContaining("入力中のテキスト"),
        }),
      );
      // 入力メッセージをモーダルへ返す(③)
      expect(result.userMessage).toBe("入力中のテキスト");
    });

    it("不変条件: 同一入力で preview の prompt と copy の [system] が一致する", async () => {
      const { getNode } = await import("@/features/tree/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { semanticSearch } = await import("@/features/semantic-search/api");
      vi.mocked(useTreeStore.getState).mockReturnValue({
        nodes: [
          {
            id: "scene-1",
            parentId: null,
            nodeType: "scene",
            title: "テストシーン",
            sortOrder: "a0",
            synopsis: null,
            charCount: 100,
          },
        ],
        projectId: "proj-1",
      } as never);
      vi.mocked(getNode).mockResolvedValue({
        id: "scene-1",
        title: "テストシーン",
      } as never);
      vi.mocked(semanticSearch).mockResolvedValue([] as never);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "UNIFIED SYS",
        totalTokens: 3,
        layers: [],
      });

      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
        includeBodies: true,
        messages: [],
      });
      useChatStore.getState().registerInputDraftProvider(() => ({
        markdown: "共通入力",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
      }));

      mockBuildSystemPrompt.mockClear();
      const preview = await useChatStore.getState().buildPreviewPrompt();
      const copy = await useChatStore.getState().buildPromptForCopy("共通入力");

      // 両経路とも同じ application preparation port から planner に到達する。
      expect(mockBuildSystemPrompt).toHaveBeenCalledTimes(2);
      // 両経路とも同一 system prompt を返す
      expect(preview.prompt).toBe("UNIFIED SYS");
      expect(copy).toContain(`[system]\n${preview.prompt}`);
    });

    it("public RAG preview does not build a private scene/history prompt", async () => {
      const { getNode } = await import("@/features/tree/api");
      const { semanticSearch } = await import("@/features/semantic-search/api");
      const { useAiSettingsStore, DEFAULT_AI_SETTINGS } =
        await import("./store");
      vi.mocked(getNode).mockResolvedValue({
        id: "scene-1",
        title: "テストシーン",
      } as never);
      vi.mocked(semanticSearch).mockResolvedValue([] as never);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "P",
        totalTokens: 0,
        layers: [],
      });

      const prevSettings = useAiSettingsStore.getState().settings;
      useAiSettingsStore.setState({
        settings: { ...DEFAULT_AI_SETTINGS, provider: "openrouter" },
      });
      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
        includeBodies: true,
        agentMode: false, // トグルは OFF
        ragEnabled: true, // だが RAG は ON
        messages: [makeMessage("assistant", "PRIVATE HISTORY")],
      });
      useChatStore.getState().registerInputDraftProvider(() => ({
        markdown: "質問",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
      }));

      mockBuildSystemPrompt.mockClear();
      const preview = await useChatStore.getState().buildPreviewPrompt();
      const copy = await useChatStore.getState().buildPromptForCopy("質問");

      expect(preview.status).toBe("ready");
      expect(preview.prompt).toContain("Web 検索ツール");
      expect(preview.userMessage).toBe("質問");
      expect(copy).toContain(`[system]\n${preview.prompt}`);
      expect(copy).not.toContain("PRIVATE HISTORY");
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();

      // プロバイダ設定を元に戻す(他テストへの漏れ防止)
      useAiSettingsStore.setState({ settings: prevSettings });
    });

    it("openrouter/fusion は agentMode/RAG が ON でも非エージェントで組む(tools を載せない)", async () => {
      // 回帰: fusion は tool-calling と両立できず、OpenRouter は tools[] 同梱時に
      // カスタムパネル(analysis_models)を無視して既定パネルに落とす。fusion 選択時は
      // 常に非エージェント経路へ通すこと(エージェントトグルが OFF にできない状態でも)。
      const { getNode } = await import("@/features/tree/api");
      const { semanticSearch } = await import("@/features/semantic-search/api");
      const { useAiSettingsStore, DEFAULT_AI_SETTINGS } =
        await import("./store");
      vi.mocked(getNode).mockResolvedValue({
        id: "scene-1",
        title: "テストシーン",
      } as never);
      vi.mocked(semanticSearch).mockResolvedValue([] as never);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "P",
        totalTokens: 0,
        layers: [],
      });

      const prevSettings = useAiSettingsStore.getState().settings;
      // resetStore() は agentMode/ragEnabled を戻さない(既存の分離ギャップ)ため、
      // 本テストで立てたフラグが後続 describe へ漏れないよう自前で退避・復元する。
      const prevAgentMode = useChatStore.getState().agentMode;
      const prevRagEnabled = useChatStore.getState().ragEnabled;
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "openrouter/fusion",
        },
        chatModelOverride: null,
      });
      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
        includeBodies: true,
        agentMode: true, // トグル ON でも…
        ragEnabled: true, // RAG ON でも…
        messages: [],
      });
      useChatStore.getState().registerInputDraftProvider(() => ({
        markdown: "質問",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
      }));

      await useChatStore.getState().buildPreviewPrompt();

      // …fusion なので非エージェント(agentMode:false)で組まれること。
      expect(mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.agentMode).toBe(
        false,
      );

      useAiSettingsStore.setState({
        settings: prevSettings,
        chatModelOverride: null,
      });
      useChatStore.setState({
        agentMode: prevAgentMode,
        ragEnabled: prevRagEnabled,
      });
    });
  });

  describe("refreshContextLayers project scope aggregation", () => {
    function makeScene(
      id: string,
      parentId: string,
      title: string,
      sortOrder: string,
      synopsis: string | null = null,
      charCount = 100,
    ) {
      return {
        id,
        parentId,
        nodeType: "scene" as const,
        title,
        sortOrder,
        synopsis,
        charCount,
      };
    }

    function makeFolder(
      id: string,
      sortOrder: string,
      synopsis: string | null = null,
      title = id,
    ) {
      return {
        id,
        parentId: null,
        nodeType: "folder" as const,
        title,
        sortOrder,
        synopsis,
        charCount: 0,
      };
    }

    it("Tier 1: aggregates all project scenes with bodies when includeBodies=true", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const f1 = makeFolder("act1", "a0", null, "Act 1");
      const f2 = makeFolder("act2", "a1", null, "Act 2");
      const scenes = [
        ...Array.from({ length: 5 }, (_, i) =>
          makeScene(`s1-${i}`, "act1", `A${i}`, `a${i}`),
        ),
        ...Array.from({ length: 5 }, (_, i) =>
          makeScene(`s2-${i}`, "act2", `B${i}`, `a${i}`),
        ),
      ];

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [f1, f2, ...scenes],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockImplementation((id) => Promise.resolve(`body:${id}`));
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-tier1-prompt",
        totalTokens: 100,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeSceneId: "s1-0",
        activeProjectId: "proj-1",
        includeBodies: true,
      });

      await useChatStore.getState().refreshContextLayers();

      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene.title).toBe("テストプロジェクト");
      const content = args?.scene.content ?? "";
      expect(content).toContain("=== Act 1 ===");
      expect(content).toContain("=== Act 2 ===");
      expect(content.indexOf("=== Act 1 ===")).toBeLessThan(
        content.indexOf("--- A0"),
      );
      expect(content.indexOf("=== Act 2 ===")).toBeLessThan(
        content.indexOf("--- B0"),
      );
      expect(content).toContain("--- A0 [current edit] ---");
      expect(content).toContain("body:s1-0");
      expect(content).toContain("--- B0 ---");
      expect(useChatStore.getState().lastSystemPrompt).toBe(
        "project-tier1-prompt",
      );
    });

    it("Tier 2: nests scenes under folder outline headers", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const act = {
        ...makeFolder("act1", "a0", "第一幕の骨格", "Act 1"),
        parentId: null,
      };
      const chapter = {
        ...makeFolder("ch1", "a0", "第3章の意図", "Chapter 3"),
        parentId: "act1",
      };
      const scene = makeScene("s1", "ch1", "クライマックス", "a0", "決戦");

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [act, chapter, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "nested-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeProjectId: "proj-1",
        includeBodies: false,
      });

      await useChatStore.getState().refreshContextLayers();

      const content =
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.scene.content ?? "";
      expect(content).toContain("=== Act 1 ===");
      expect(content).toContain("Outline: 第一幕の骨格");
      expect(content).toContain("=== Chapter 3 ===");
      expect(content).toContain("Outline: 第3章の意図");
      expect(content.indexOf("=== Chapter 3 ===")).toBeLessThan(
        content.indexOf("--- クライマックス"),
      );
      expect(content).toContain("Synopsis: 決戦");
    });

    it("Tier 2: synopsis-only aggregate includes root-level scenes", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const rootScene = {
        ...makeScene("root", "ch", "Opening", "a0", "ルートのあらすじ"),
        parentId: null,
      };

      const folder = makeFolder("ch", "a1", null, "Chapter");
      const folderScenes = Array.from({ length: 49 }, (_, i) =>
        makeScene(
          `s${i}`,
          "ch",
          `S${i}`,
          `a${i.toString(36)}`,
          i === 0 ? "最初のシーン" : null,
        ),
      );

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [rootScene, folder, ...folderScenes],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockMatcher.mockClear();
      mockMatcher.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-tier2-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeSceneId: "root",
        activeProjectId: "proj-1",
        includeBodies: false,
      });

      await useChatStore.getState().refreshContextLayers();

      expect(mockLoadScene).not.toHaveBeenCalled();
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      expect(content).toContain("--- Opening [current edit] ---");
      expect(content).toContain("Synopsis: ルートのあらすじ");
      expect(content.indexOf("--- Opening")).toBeLessThan(
        content.indexOf("=== Chapter ==="),
      );
      expect(content).toContain("Synopsis: 最初のシーン");
      expect(content).toContain("(synopsis 未記入)");
      expect(content).toContain("eco モード");
      expect(useChatStore.getState().lastSystemPrompt).toBe(
        "project-tier2-prompt",
      );
    });

    it("Tier 2 project-grouped: beat sections appear under each scene within folder hierarchy", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent, loadSceneFull } =
        await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockLoadSceneFull = vi.mocked(loadSceneFull);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const beatDoc = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "sceneBeat",
            attrs: {
              id: "b1",
              beatType: "dialogue",
              pov: null,
              collapsed: false,
            },
            content: [{ type: "text", text: "対決ビート" }],
          },
        ],
      });

      const act = {
        ...makeFolder("act1", "a0", "第一幕", "Act 1"),
        parentId: null,
      };
      const chapter = {
        ...makeFolder("ch1", "a0", "第3章", "Chapter 3"),
        parentId: "act1",
      };
      const scene = makeScene("s1", "ch1", "クライマックス", "a0", "決戦");

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [act, chapter, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockLoadSceneFull.mockResolvedValue({
        content: beatDoc,
        unplacedBeatsDoc: "[]",
        projectId: "proj-1",
        version: 0,
      });
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "nested-beats-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeProjectId: "proj-1",
        includeBodies: false,
      });

      await useChatStore.getState().refreshContextLayers();

      const content =
        mockBuildSystemPrompt.mock.calls.at(-1)?.[0]?.scene.content ?? "";
      const folderIdx = content.indexOf("=== Chapter 3 ===");
      const sceneIdx = content.indexOf("--- クライマックス");
      const beatsIdx = content.indexOf("## このシーンの予定ビート");
      expect(folderIdx).toBeGreaterThanOrEqual(0);
      expect(sceneIdx).toBeGreaterThan(folderIdx);
      expect(beatsIdx).toBeGreaterThan(sceneIdx);
      expect(content).toContain("Placed #1");
      expect(content).toContain("対決ビート");
    });

    it("Tier 3: outline only when scene count exceeds 200", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const f1 = makeFolder("act1", "a0", "Act one outline", "Act 1");
      const f2 = makeFolder("act2", "a1", "Act two outline", "Act 2");
      const scenes = Array.from({ length: 201 }, (_, i) =>
        makeScene(`s${i}`, "act1", `S${i}`, `a${i.toString(36)}`),
      );

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [f1, f2, ...scenes],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-tier3-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeProjectId: "proj-1",
        includeBodies: false,
      });

      await useChatStore.getState().refreshContextLayers();

      expect(mockLoadScene).not.toHaveBeenCalled();
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      expect(content).toContain("=== Act 1 ===");
      expect(content).toContain("Outline: Act one outline");
      expect(content).toContain("=== Act 2 ===");
      expect(content).toContain("Outline: Act two outline");
      expect(content).not.toContain("--- S0 ---");
      expect(args?.chapterOutlines).toBeUndefined();
    });

    it("agent mode: pull 委譲 — Tier 2 を outline only に落とし synopsis を push しない", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = makeFolder("ch1", "a0", "第3章の意図", "Chapter 3");
      const scene = makeScene("s1", "ch1", "クライマックス", "a0", "決戦");

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockMatcher.mockClear();
      mockMatcher.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-agent-pull-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeProjectId: "proj-1",
        includeBodies: false,
        agentMode: true,
      });

      await useChatStore.getState().refreshContextLayers();

      // 本文ロードは走らない（outline only）
      expect(mockLoadScene).not.toHaveBeenCalled();
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      // folder outline は残る
      expect(content).toContain("=== Chapter 3 ===");
      expect(content).toContain("Outline: 第3章の意図");
      // 個別シーンの synopsis は push しない
      expect(content).not.toContain("Synopsis: 決戦");
      expect(content).not.toContain("--- クライマックス");
      expect(content).not.toContain("eco モード");
      // pull 取得ツールを案内する
      expect(content).toContain("get_chapter_summaries");
      // agentMode は buildSystemPrompt にも反映される
      expect(args?.agentMode).toBe(true);
    });

    it("agent mode: 明示 includeBodies=true の小規模プロジェクトは Tier 1 本文を維持する", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const f1 = makeFolder("act1", "a0", null, "Act 1");
      const scenes = Array.from({ length: 3 }, (_, i) =>
        makeScene(`s${i}`, "act1", `A${i}`, `a${i}`),
      );

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [f1, ...scenes],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockImplementation((id) => Promise.resolve(`body:${id}`));
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-agent-tier1-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeProjectId: "proj-1",
        includeBodies: true,
        agentMode: true,
      });

      await useChatStore.getState().refreshContextLayers();

      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      // 明示的な本文要求は agent mode でも尊重し、pull 委譲しない
      expect(content).toContain("body:s0");
      expect(content).toContain("--- A0");
      expect(content).not.toContain("get_chapter_summaries");
    });

    it("agent mode + CLI provider: ツール無しなので pull 委譲せず全 synopsis を push する", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");
      const { useAiSettingsStore } = await import("./store");
      const { DEFAULT_AI_SETTINGS } = await import("./types");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockMatcher = vi.mocked(findMentionedEntriesAsync);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const folder = makeFolder("ch1", "a0", "第3章の意図", "Chapter 3");
      const scene = makeScene("s1", "ch1", "クライマックス", "a0", "決戦");

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [folder, scene],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockMatcher.mockClear();
      mockMatcher.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-cli-prompt",
        totalTokens: 0,
        layers: [],
      });

      // provider=CLI: ツールループが走らないので pull 委譲は無効化される。
      useAiSettingsStore.setState({
        settings: { ...DEFAULT_AI_SETTINGS, provider: "cli" },
      });
      try {
        useChatStore.getState().setChatScope("project");
        useChatStore.setState({
          activeProjectId: "proj-1",
          includeBodies: false,
          agentMode: true,
        });

        await useChatStore.getState().refreshContextLayers();

        const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
        const content = args?.scene.content ?? "";
        // CLI では agent mode でも従来どおり全 synopsis を push する（回帰 gate）
        expect(content).toContain("Synopsis: 決戦");
        expect(content).toContain("eco モード");
        expect(content).not.toContain("get_chapter_summaries");
      } finally {
        // 実ストアなので後続テストへ provider が漏れないよう戻す。
        useAiSettingsStore.setState({ settings: null });
      }
    });

    it("empty project: no aggregated scene content", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [makeFolder("empty", "a0")],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "empty-project-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({ activeProjectId: "proj-1" });

      await useChatStore.getState().refreshContextLayers();

      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene.content).toContain("=== empty ===");
      expect(useChatStore.getState().lastSystemPrompt).toBe(
        "empty-project-prompt",
      );
    });

    it("Tier 3: top-level scenes get a pseudo-group with title rows", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContent } = await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScene = vi.mocked(loadSceneContent);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const f1 = makeFolder("act1", "a1", "Act one outline", "Act 1");
      const topLevelScenes = [
        makeScene("root-s0", "" as unknown as string, "Root Zero", "a0"),
        makeScene("root-s1", "" as unknown as string, "Root One", "a2"),
      ].map((s) => ({ ...s, parentId: null }));
      const foldered = Array.from({ length: 200 }, (_, i) =>
        makeScene(`s${i}`, "act1", `S${i}`, `a${i.toString(36)}`),
      );

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [f1, ...topLevelScenes, ...foldered],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScene.mockClear();
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-tier3-toplevel",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeSceneId: "root-s0",
        activeProjectId: "proj-1",
        includeBodies: false,
      });

      await useChatStore.getState().refreshContextLayers();

      expect(mockLoadScene).not.toHaveBeenCalled();
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      expect(content).toContain("=== (top level) ===");
      expect(content).toContain("- Root Zero [current edit]");
      expect(content).toContain("- Root One");
      expect(content).toContain("=== Act 1 ===");
      expect(content).toContain("Outline: Act one outline");
      // Tier 3 では nested scene 個別の synopsis 行は出ない
      expect(content).not.toContain("--- S0 ---");
    });

    it("completely empty tree (no nodes) returns empty scene", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      mockTreeState.mockReturnValue({
        nodes: [],
        projectId: "proj-1",
      } as unknown as ReturnType<typeof useTreeStore.getState>);
      mockListCodex.mockResolvedValue([]);
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "empty-tree-prompt",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({ activeProjectId: "proj-1" });

      await useChatStore.getState().refreshContextLayers();

      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect(args?.scene.id).toBe("");
      expect(args?.scene.title).toBe("");
      expect(args?.scene.content).toBe("");
    });

    it("Tier 1: a sparse batch does not kill the aggregate", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { loadSceneContents } = await import("@/features/tree/api");

      const mockListCodex = vi.mocked(listCodexEntriesForContext);
      const mockLoadScenes = vi.mocked(loadSceneContents);
      const mockTreeState = vi.mocked(useTreeStore.getState);

      const f1 = makeFolder("act1", "a0", null, "Act 1");
      const scenes = Array.from({ length: 3 }, (_, i) =>
        makeScene(`s${i}`, "act1", `S${i}`, `a${i}`),
      );

      mockTreeState.mockReturnValue({
        // @ts-expect-error テスト用 stub
        nodes: [f1, ...scenes],
        projectId: "proj-1",
      });
      mockListCodex.mockResolvedValue([]);
      mockLoadScenes.mockResolvedValue(
        new Map([
          ["s0", "body:s0"],
          ["s2", "body:s2"],
        ]),
      );
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "project-tier1-partial-fail",
        totalTokens: 0,
        layers: [],
      });

      useChatStore.getState().setChatScope("project");
      useChatStore.setState({
        activeProjectId: "proj-1",
        includeBodies: true,
      });

      await useChatStore.getState().refreshContextLayers();

      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const content = args?.scene.content ?? "";
      // 失敗した s1 は本文空、残り s0/s2 は本文込みで生き残る
      expect(content).toContain("body:s0");
      expect(content).toContain("body:s2");
      expect(content).toContain("--- S1 ---");
      expect(content).not.toContain("body:s1");
      expect(mockLoadScenes).toHaveBeenCalledOnce();
      expect(mockLoadScenes).toHaveBeenCalledWith(["s0", "s1", "s2"]);
      expect(useChatStore.getState().lastSystemPrompt).toBe(
        "project-tier1-partial-fail",
      );
    });
  });

  describe("setChatScope codex", () => {
    it("sets codex scope with anchor and includeBodies=false", () => {
      useChatStore.getState().setChatScope("codex", "codex-hero");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("codex");
      expect(s.scopeAnchorId).toBe("codex-hero");
      expect(s.includeBodies).toBe(false);
    });

    it("clears the materialized anchor synchronously when scope authority changes", () => {
      useChatStore.setState({
        chatScope: "codex",
        scopeAnchorId: "codex-old",
        scopeAnchor: { kind: "codex", id: "codex-old", name: "Old" },
      });

      useChatStore.getState().setChatScope("codex", "codex-new");

      expect(useChatStore.getState().scopeAnchor).toBeNull();
    });

    it("falls back to scene when codex anchor is missing", () => {
      useChatStore.getState().setChatScope("codex");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("scene");
      expect(s.includeBodies).toBe(true);
    });

    it("loadSessions shows a D2a refusal as the load failure, not an empty history (DR-DA2B-R5)", async () => {
      vi.mocked(toast.error).mockClear();
      mockListSessions.mockRejectedValueOnce(
        new Error(
          "db_execute rejected: D2A_EGRESS_DENIED: plaintext-publication: route db_execute is unavailable in profile local-only mode",
        ),
      );
      useChatStore.setState({ chatScope: "codex", scopeAnchorId: "codex-1" });
      await expect(
        useChatStore.getState().loadSessions(undefined, "codex-1"),
      ).resolves.toBe(false);
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(String(vi.mocked(toast.error).mock.calls[0][0])).not.toContain(
        "D2A_EGRESS_DENIED",
      );
      expect(useChatStore.getState().isLoadingSessions).toBe(false);
    });

    it("loadSessions passes codexAnchorId to chatApi", async () => {
      mockListSessions.mockResolvedValueOnce([]);
      useChatStore.setState({
        chatScope: "codex",
        scopeAnchorId: "codex-1",
      });
      await useChatStore.getState().loadSessions(undefined, "codex-1");
      expect(mockListSessions).toHaveBeenCalledWith(
        "proj-1",
        undefined,
        "codex-1",
        undefined,
      );
    });

    it("ensureSession creates session with codexAnchorId in codex scope", async () => {
      mockCreateSession.mockResolvedValueOnce({
        ...session1,
        id: "new-codex-session",
        nodeId: null,
        codexAnchorId: "codex-hero",
      });
      useChatStore.setState({
        activeSessionId: null,
        chatScope: "codex",
        scopeAnchorId: "codex-hero",
        activeProjectId: "proj-1",
      });
      const id = await useChatStore.getState().ensureSession();
      expect(mockCreateSession).toHaveBeenCalledWith(
        "proj-1",
        "New session",
        undefined,
        "codex-hero",
        undefined,
      );
      expect(id).toBe("new-codex-session");
    });

    it("setActiveSceneId keeps codex scope session anchor", async () => {
      useChatStore.setState({
        chatScope: "codex",
        scopeAnchorId: "codex-hero",
        activeSessionId: "session-codex",
        activeSceneId: "scene-old",
      });
      useChatStore.getState().setActiveSceneId("scene-new");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("codex");
      expect(s.scopeAnchorId).toBe("codex-hero");
      expect(s.activeSessionId).toBe("session-codex");
    });
  });

  describe("setChatScope snippet", () => {
    it("sets snippet scope with anchor and includeBodies=false", () => {
      useChatStore.getState().setChatScope("snippet", "snip-1");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("snippet");
      expect(s.scopeAnchorId).toBe("snip-1");
      expect(s.includeBodies).toBe(false);
    });

    it("preserves session state when the exact scope and anchor are unchanged", () => {
      const snippetSession = {
        ...session1,
        nodeId: null,
        snippetAnchorId: "snip-1",
      };
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-1",
        sessions: [snippetSession],
        activeSessionId: snippetSession.id,
        messages: [msg1],
        summaryCount: 2,
        maxSummaryGeneration: 1,
      });

      useChatStore.getState().setChatScope("snippet", "snip-1");

      expect(useChatStore.getState()).toMatchObject({
        sessions: [snippetSession],
        activeSessionId: snippetSession.id,
        messages: [msg1],
        summaryCount: 2,
        maxSummaryGeneration: 1,
      });
    });

    it("falls back to scene when snippet anchor is missing", () => {
      useChatStore.getState().setChatScope("snippet");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("scene");
      expect(s.includeBodies).toBe(true);
    });

    it("loadSessions passes snippetAnchorId to chatApi", async () => {
      mockListSessions.mockResolvedValueOnce([]);
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "sn-1",
      });
      await useChatStore.getState().loadSessions(undefined, undefined, "sn-1");
      expect(mockListSessions).toHaveBeenCalledWith(
        "proj-1",
        undefined,
        undefined,
        "sn-1",
      );
    });

    it("ensureSession creates session with snippetAnchorId in snippet scope", async () => {
      mockCreateSession.mockResolvedValueOnce({
        ...session1,
        id: "new-snippet-session",
        nodeId: null,
        snippetAnchorId: "snip-1",
      });
      useChatStore.setState({
        activeSessionId: null,
        chatScope: "snippet",
        scopeAnchorId: "snip-1",
        activeProjectId: "proj-1",
      });
      const id = await useChatStore.getState().ensureSession();
      expect(mockCreateSession).toHaveBeenCalledWith(
        "proj-1",
        "New session",
        undefined,
        undefined,
        "snip-1",
      );
      expect(id).toBe("new-snippet-session");
    });

    // Phase 3b: 非永続スレッド focus は session 保存先（resolveScopeSessionKey 経由）を
    // 変えてはいけない。下地 scope（scene）の nodeId のまま createSession される。
    it("threadFocusOverride does not change the session save target (scene scope)", async () => {
      mockCreateSession.mockResolvedValueOnce({
        ...session1,
        id: "new-thread-session",
        nodeId: "scene-7",
      });
      useChatStore.setState({
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        activeSceneId: "scene-7",
        activeProjectId: "proj-1",
        threadFocusOverride: { threadId: "thread-1", title: "Aの真実" },
      });
      await useChatStore.getState().ensureSession();
      expect(mockCreateSession).toHaveBeenCalledWith(
        "proj-1",
        "New session",
        "scene-7",
        undefined,
        undefined,
      );
    });

    it("contextPromptKey changes with threadFocusOverride but keeps other fields", () => {
      const base = {
        chatScope: "scene" as const,
        scopeAnchorId: null,
        activeSceneId: "scene-7",
        activeSessionId: "session-1",
      };
      const without = contextPromptKey({ ...base, threadFocusOverride: null });
      const withFocus = contextPromptKey({
        ...base,
        threadFocusOverride: { threadId: "thread-1", title: "Aの真実" },
      });
      expect(withFocus).not.toBe(without);
      // 下地スコープ識別子は両者で共通（session 保存先は不変）。
      expect(withFocus.startsWith("scene")).toBe(true);
      expect(without.startsWith("scene")).toBe(true);
    });

    it("setChatScope clears a non-persistent threadFocusOverride", () => {
      useChatStore.setState({
        chatScope: "scene",
        threadFocusOverride: { threadId: "thread-1", title: "Aの真実" },
      });
      useChatStore.getState().setChatScope("project");
      expect(useChatStore.getState().threadFocusOverride).toBeNull();
    });

    it("setActiveSceneId keeps snippet scope session anchor", async () => {
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-1",
        activeSessionId: "session-snippet",
        activeSceneId: "scene-old",
      });
      useChatStore.getState().setActiveSceneId("scene-new");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("snippet");
      expect(s.scopeAnchorId).toBe("snip-1");
      expect(s.activeSessionId).toBe("session-snippet");
    });
  });

  describe("onSnippetAnchorDeleted", () => {
    it("falls back to scene scope when deleted snippet matches anchor", () => {
      const snippetSession = {
        ...session1,
        nodeId: null,
        snippetAnchorId: "snip-1",
      };
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-1",
        includeBodies: false,
        sessions: [snippetSession],
        activeSessionId: snippetSession.id,
        messages: [msg1],
        summaryCount: 1,
      });
      useChatStore.getState().onSnippetAnchorDeleted("snip-1");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("scene");
      expect(s.scopeAnchorId).toBeNull();
      expect(s.includeBodies).toBe(true);
      expect(s.sessions).toEqual([]);
      expect(s.activeSessionId).toBeNull();
      expect(s.messages).toEqual([]);
      expect(s.summaryCount).toBe(0);
    });

    it("no-op when deleted snippet does not match anchor", () => {
      useChatStore.setState({
        chatScope: "snippet",
        scopeAnchorId: "snip-1",
        includeBodies: false,
      });
      useChatStore.getState().onSnippetAnchorDeleted("other-snippet");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("snippet");
      expect(s.scopeAnchorId).toBe("snip-1");
    });
  });

  describe("refreshContextLayers snippet scope", () => {
    // アンカーは L4 pinnedSnippets ではなく <focus_subject> (focusSubject) 経由で
    // フル本文注入する。scopeAnchor ストアフィールドにも反映され ContextBar に出る。
    it("injects the anchor snippet body via focusSubject, not pinnedSnippets", async () => {
      const { getSnippet } = await import("@/features/snippets/api");
      vi.mocked(getSnippet).mockResolvedValueOnce({
        id: "snip-1",
        projectId: "proj-1",
        title: "設定メモ",
        content: '{"type":"doc"}',
        tagsCache: null,
        contentSource: null,
        sceneId: null,
        sourceChatMessageId: null,
        usageCount: 0,
        version: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      });

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: "session-1",
        chatScope: "snippet",
        scopeAnchorId: "snip-1",
      });

      await useChatStore.getState().refreshContextLayers();

      expect(mockBuildSystemPrompt).toHaveBeenCalled();
      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      // focusSubject にアンカーが乗る
      const focus = args?.focusSubject;
      expect(focus).toBeDefined();
      expect(focus?.kind).toBe("snippet");
      if (focus?.kind === "snippet") {
        expect(focus.name).toBe("設定メモ");
      }
      // L4 pinnedSnippets には載らない (重複回避)
      const pinnedSnippets = args?.pinnedSnippets ?? [];
      expect(pinnedSnippets.find((s) => s.id === "snip-1")).toBeUndefined();
      // ContextBar 用の scopeAnchor も設定される
      const anchor = useChatStore.getState().scopeAnchor;
      expect(anchor).toEqual({
        kind: "snippet",
        id: "snip-1",
        title: "設定メモ",
      });
    });

    it("removes the anchor from pinnedSnippets even when it is also session-pinned (focus owns it)", async () => {
      const { getSnippet } = await import("@/features/snippets/api");
      vi.mocked(getSnippet).mockResolvedValueOnce({
        id: "snip-1",
        projectId: "proj-1",
        title: "設定メモ",
        content: '{"type":"doc"}',
        tagsCache: null,
        contentSource: null,
        sceneId: null,
        sourceChatMessageId: null,
        usageCount: 0,
        version: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      });
      vi.mocked(chatApi.listPinnedSnippetEntries).mockResolvedValueOnce([
        {
          id: "snip-1",
          title: "設定メモ",
          content: '{"type":"doc"}',
          pinnedType: "snippet",
          pinSource: "manual",
        } as never,
      ]);

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: "session-1",
        chatScope: "snippet",
        scopeAnchorId: "snip-1",
      });

      await useChatStore.getState().refreshContextLayers();

      const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      const pinnedSnippets = args?.pinnedSnippets ?? [];
      // session pin と重複するアンカーは L4 から除外され、focus 側にだけ存在する
      expect(pinnedSnippets.filter((s) => s.id === "snip-1")).toHaveLength(0);
      expect(args?.focusSubject?.kind).toBe("snippet");
    });
  });

  describe("onCodexAnchorDeleted", () => {
    it("falls back to scene scope when deleted entry matches codex anchor", () => {
      const codexSession = {
        ...session1,
        nodeId: null,
        codexAnchorId: "codex-hero",
      };
      useChatStore.setState({
        chatScope: "codex",
        scopeAnchorId: "codex-hero",
        includeBodies: false,
        sessions: [codexSession],
        activeSessionId: codexSession.id,
        messages: [msg1],
        maxSummaryGeneration: 2,
      });
      useChatStore.getState().onCodexAnchorDeleted("codex-hero");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("scene");
      expect(s.scopeAnchorId).toBeNull();
      expect(s.includeBodies).toBe(true);
      expect(s.sessions).toEqual([]);
      expect(s.activeSessionId).toBeNull();
      expect(s.messages).toEqual([]);
      expect(s.maxSummaryGeneration).toBe(0);
    });

    it("no-op when deleted entry does not match codex anchor", () => {
      useChatStore.setState({
        chatScope: "codex",
        scopeAnchorId: "codex-hero",
        includeBodies: false,
      });
      useChatStore.getState().onCodexAnchorDeleted("other-entry");
      const s = useChatStore.getState();
      expect(s.chatScope).toBe("codex");
      expect(s.scopeAnchorId).toBe("codex-hero");
    });
  });

  describe("setIncludeMapBoard (Map overlay)", () => {
    it("ON にすると includeMapBoard が true、boardId が反映される", () => {
      useChatStore
        .getState()
        .setIncludeMapBoard(true, { source: "auto", boardId: "b1" });
      const s = useChatStore.getState();
      expect(s.includeMapBoard).toBe(true);
      expect(s.mapBoardId).toBe("b1");
    });

    it("OFF にすると mapBoardId も自動的に null クリアされる (stale 防止)", () => {
      useChatStore.setState({ includeMapBoard: true, mapBoardId: "b1" });
      useChatStore.getState().setIncludeMapBoard(false);
      const s = useChatStore.getState();
      expect(s.includeMapBoard).toBe(false);
      expect(s.mapBoardId).toBeNull();
    });

    it("ON 時に boardId 未指定なら既存の mapBoardId を維持", () => {
      useChatStore.setState({ includeMapBoard: false, mapBoardId: "b-prev" });
      useChatStore.getState().setIncludeMapBoard(true);
      const s = useChatStore.getState();
      expect(s.includeMapBoard).toBe(true);
      expect(s.mapBoardId).toBe("b-prev");
    });

    it("auto と user の両方とも state を更新する (override セマンティクスなし)", () => {
      useChatStore.setState({ includeMapBoard: true, mapBoardId: "b1" });
      useChatStore.getState().setIncludeMapBoard(false, { source: "user" });
      expect(useChatStore.getState().includeMapBoard).toBe(false);
      useChatStore
        .getState()
        .setIncludeMapBoard(true, { source: "auto", boardId: "b2" });
      const s = useChatStore.getState();
      expect(s.includeMapBoard).toBe(true);
      expect(s.mapBoardId).toBe("b2");
    });
  });

  // コンテキストバーの × で always エントリを外しても、always は毎ビルドで
  // allEntries から無条件再収集されるため、表示配列の除去だけでは次の
  // refresh でプロンプト・ピルとも復活していた（B3 回帰ガード）。
  describe("excludeEntryFromAuto (always エントリの auto 除外)", () => {
    const now = "2026-01-01T00:00:00Z";
    const alwaysEntry = {
      id: "always-1",
      projectId: "proj-1",
      parentId: null,
      type: "character",
      name: "常時キャラ",
      aliases: null,
      excludedAliases: null,
      readings: null,
      summary: "always-summary",
      content: "{}",
      icon: null,
      tagsCache: null,
      contextMode: "always",
      childrenBudget: "compact",
      sourceChatMessageId: null,
      notes: null,
      createdAt: now,
      updatedAt: now,
    };

    beforeEach(() => {
      useChatStore.setState({
        excludedAutoEntryIds: [],
        detectedEntries: [],
        alwaysEntries: [],
        // 先行 describe (setIncludeMapBoard) の残留 state で scene 経路が
        // Map 読み込みに入り refresh ごと失敗するのを防ぐ
        includeMapBoard: false,
        mapBoardId: null,
      });
      mockBuildSystemPrompt.mockReturnValue({
        prompt: "p",
        totalTokens: 0,
        layers: [],
      });
    });

    it("会話ごとの送信: 従来経路の読み込み中は B を busy で断り、除外を反映した A だけを送信・保存する", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      vi.mocked(listCodexEntriesForContext).mockResolvedValue([
        alwaysEntry,
      ] as never);
      mockBuildSystemPrompt.mockImplementation(({ codexEntries }) => ({
        prompt: `entries: ${(codexEntries ?? []).map((entry) => entry.id).join()}`,
        totalTokens: 10,
        layers: [],
      }));
      mockStreamResponse("回答");
      const chat = useChatStore.getState;
      useChatStore.setState({
        sessions: [session1, session2],
        activeSessionId: session1.id,
        inputPinnedEntryIds: [],
        excludedAutoEntryIds: [alwaysEntry.id],
      });
      const reading = deferred<ChatSession>();
      mockGetSessionForProject.mockReturnValueOnce(reading.promise);
      const acceptedB = vi.fn();
      const sending = chat().sendMessage("質問 A");
      try {
        await vi.waitFor(() =>
          expect(mockGetSessionForProject).toHaveBeenCalled(),
        );
        await chat().selectSession(session2.id);
        expect(chat().activeSessionId).toBe(session2.id);
        expect(chat().excludedAutoEntryIds).toEqual([]);
        await chat().sendMessage("質問 B", undefined, {
          _onAccepted: acceptedB,
        });
        expect(acceptedB).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(
          i18next.t("chat.sendFailed", { message: i18next.t("chat.replying") }),
        );
        expect(mockSendChatMessageStream).not.toHaveBeenCalled();
        expect(chat().streamingSessionIds).toEqual(new Set([session1.id]));
      } finally {
        reading.resolve(session1);
        await sending;
      }
      expect(mockSendChatMessageStream).toHaveBeenCalledOnce();
      const [messages] = mockSendChatMessageStream.mock.calls[0];
      expect(messages.at(-1)?.content).toBe("質問 A");
      expect(messages[0].content).not.toContain(alwaysEntry.id);
      expect(mockAddMessage.mock.calls.map((args) => args.slice(0, 3))).toEqual(
        [
          [session1.id, "user", "質問 A"],
          [session1.id, "assistant", "回答"],
        ],
      );
      expect(chat().messages).toEqual([]);
    });

    it("scene スコープ: 除外した always は refresh 後も注入・ピル復活しない", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      vi.mocked(listCodexEntriesForContext).mockResolvedValue([
        alwaysEntry,
      ] as never);

      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
      });

      await useChatStore.getState().refreshContextLayers();
      let args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect((args?.codexEntries ?? []).map((e) => e.id)).toContain("always-1");
      expect(useChatStore.getState().alwaysEntries.map((e) => e.id)).toContain(
        "always-1",
      );

      useChatStore.getState().excludeEntryFromAuto("always-1");
      // excludeEntryFromAuto 内部の refresh は fire-and-forget なので、
      // 「次の refresh でも復活しない」ことを明示的な再実行で assert する
      await useChatStore.getState().refreshContextLayers();

      args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect((args?.codexEntries ?? []).map((e) => e.id)).not.toContain(
        "always-1",
      );
      expect(
        useChatStore.getState().alwaysEntries.map((e) => e.id),
      ).not.toContain("always-1");
    });

    it("project スコープ (グローバル経路): 除外 always はインライン再収集からも外れる", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      vi.mocked(listCodexEntriesForContext).mockResolvedValue([
        alwaysEntry,
      ] as never);
      vi.mocked(chatApi.listPinnedCodexEntries).mockResolvedValue([]);

      useChatStore.setState({
        activeSceneId: "",
        activeProjectId: "proj-1",
        activeSessionId: "session-1",
        chatScope: "project",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
      });

      await useChatStore.getState().refreshContextLayers();
      let args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect((args?.codexEntries ?? []).map((e) => e.id)).toContain("always-1");

      useChatStore.getState().excludeEntryFromAuto("always-1");
      await useChatStore.getState().refreshContextLayers();

      args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
      expect((args?.codexEntries ?? []).map((e) => e.id)).not.toContain(
        "always-1",
      );
      expect(
        useChatStore.getState().alwaysEntries.map((e) => e.id),
      ).not.toContain("always-1");
    });

    it("clearAutoExclusion は該当 ID のみ解除する", () => {
      useChatStore.setState({ excludedAutoEntryIds: ["a", "b"] });
      useChatStore.getState().clearAutoExclusion("a");
      expect(useChatStore.getState().excludedAutoEntryIds).toEqual(["b"]);
    });

    it("excludeEntryFromAuto は冪等で、表示配列からも即時除去する", () => {
      useChatStore.setState({
        alwaysEntries: [alwaysEntry as never],
        detectedEntries: [],
      });
      useChatStore.getState().excludeEntryFromAuto("always-1");
      useChatStore.getState().excludeEntryFromAuto("always-1");
      const s = useChatStore.getState();
      expect(s.excludedAutoEntryIds).toEqual(["always-1"]);
      expect(s.alwaysEntries).toEqual([]);
    });

    it("セッション切替で除外はクリアされる (セッション内スコープ)", async () => {
      useChatStore.setState({ excludedAutoEntryIds: ["always-1"] });
      await useChatStore.getState().selectSession(null);
      expect(useChatStore.getState().excludedAutoEntryIds).toEqual([]);
    });

    it("アクティブセッションの削除でも除外はクリアされる", async () => {
      useChatStore.setState({
        sessions: [
          {
            id: "sess-del",
            projectId: "proj-1",
            nodeId: "scene-1",
            title: "t",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          } as never,
        ],
        activeSessionId: "sess-del",
        excludedAutoEntryIds: ["always-1"],
      });
      await useChatStore.getState().deleteSession("sess-del");
      expect(useChatStore.getState().excludedAutoEntryIds).toEqual([]);
    });

    // × は detected/always を区別せず付く UI のため、除外は検出経路にも
    // 効かせる。always だけ弾くと detected の × が直後の refresh で即復活する。
    it("scene スコープ: 除外した detected エントリも再検出で復活しない", async () => {
      const { listCodexEntriesForContext } =
        await import("@/features/codex/api");
      const { findMentionedEntriesAsync } =
        await import("@/features/codex/rustMatcher");
      const detEntry = {
        ...alwaysEntry,
        id: "det-1",
        name: "検出キャラ",
        contextMode: "mentioned",
      };
      vi.mocked(listCodexEntriesForContext).mockResolvedValue([
        detEntry,
      ] as never);
      vi.mocked(findMentionedEntriesAsync).mockImplementation(() =>
        Promise.resolve([
          {
            id: "det-1",
            name: "検出キャラ",
            type: "character",
            aliases: null,
            excludedAliases: null,
            readings: null,
          },
        ] as never),
      );

      useChatStore.setState({
        activeSceneId: "scene-1",
        activeProjectId: "proj-1",
        activeSessionId: null,
        chatScope: "scene",
        scopeAnchorId: null,
        inputPinnedEntryIds: [],
      });

      try {
        await useChatStore.getState().refreshContextLayers();
        expect(
          useChatStore.getState().detectedEntries.map((e) => e.id),
        ).toContain("det-1");

        useChatStore.getState().excludeEntryFromAuto("det-1");
        await useChatStore.getState().refreshContextLayers();

        const args = mockBuildSystemPrompt.mock.calls.at(-1)?.[0];
        expect((args?.codexEntries ?? []).map((e) => e.id)).not.toContain(
          "det-1",
        );
        expect(
          useChatStore.getState().detectedEntries.map((e) => e.id),
        ).not.toContain("det-1");
      } finally {
        vi.mocked(findMentionedEntriesAsync).mockImplementation(() =>
          Promise.resolve([]),
        );
      }
    });
  });

  // --------------------------------------------------------------------------
  // chat episodic recall トグル (ai.chatRecall) の挙動 gate。
  // OFF にすると過去対話の意味検索 (fetchChatRecall → chatMessageSearch) は走らず、
  // scene RAG (fetchSemanticRecall → semanticSearch) はそのまま走る。recall の独立性を
  // 下位検索 API の call-count で固定する (どちらも @/features/semantic-search/api で
  // mock 済みの別シーム — fetchChatRecall=chatMessageSearch / fetchSemanticRecall=
  // semanticSearch を呼ぶ)。
  // (レビュー所見: 現状インライン guard のみで未テスト)
  // --------------------------------------------------------------------------
  describe("ai.chatRecall トグルが episodic recall を独立にゲートする", () => {
    let useSettingsStore: typeof import("@/features/settings/settingsStore").useSettingsStore;
    let useTreeStore: typeof import("@/features/tree/treeStore").useTreeStore;
    let mockTreeState: ReturnType<
      typeof vi.mocked<typeof useTreeStore.getState>
    >;
    // 過去対話 (episodic) recall = chatMessageSearch / scene RAG = semanticSearch。
    let mockChatMessageSearch: ReturnType<typeof vi.fn>;
    let mockSemanticSearch: ReturnType<typeof vi.fn>;

    async function setupRecallScene(chatRecall: boolean) {
      ({ useSettingsStore } =
        await import("@/features/settings/settingsStore"));
      ({ useTreeStore } = await import("@/features/tree/treeStore"));
      const searchApi = await import("@/features/semantic-search/api");
      mockTreeState = vi.mocked(useTreeStore.getState);
      mockChatMessageSearch = vi.mocked(searchApi.chatMessageSearch);
      mockSemanticSearch = vi.mocked(searchApi.semanticSearch);
      mockChatMessageSearch.mockClear();
      mockSemanticSearch.mockClear();

      // 両 recall とも projectIdForFs を要求する。既定 mock は projectId 無しで
      // 早期に空へ落ちるため、ここで projectId を持たせて recall 経路を起動可能にする。
      mockTreeState.mockReturnValue({
        nodes: [],
        projectId: "proj-1",
        // テスト用 stub: nodes/projectId 以外のフィールドは本経路で未使用。
      } as unknown as ReturnType<typeof useTreeStore.getState>);

      // scene RAG は常に ON、chat recall だけ test ごとに切替える。
      useSettingsStore.setState((s) => ({
        cache: {
          ...s.cache,
          "ai.semanticRecall": "true",
          "ai.chatRecall": chatRecall ? "true" : "false",
        },
      }));

      mockStreamResponse("ok");
    }

    function restoreSettings() {
      // 後続テストへ漏らさないよう既定 (どちらも ON) へ戻す。
      useSettingsStore.setState((s) => ({
        cache: {
          ...s.cache,
          "ai.semanticRecall": "true",
          "ai.chatRecall": "true",
        },
      }));
      mockTreeState.mockReturnValue({
        nodes: [],
      } as unknown as ReturnType<typeof useTreeStore.getState>);
    }

    it("ai.chatRecall=false なら episodic recall は走らず scene RAG は走る", async () => {
      await setupRecallScene(false);
      try {
        await useChatStore.getState().sendMessage("過去の話を思い出して");

        // episodic recall (過去対話の意味検索) は抑止される。
        expect(mockChatMessageSearch).not.toHaveBeenCalled();
        // scene RAG (シーンの意味検索) は据え置きで走る。
        expect(mockSemanticSearch).toHaveBeenCalled();
      } finally {
        restoreSettings();
      }
    });

    it("ai.chatRecall=true (既定) なら episodic recall も走る", async () => {
      await setupRecallScene(true);
      try {
        await useChatStore.getState().sendMessage("過去の話を思い出して");

        expect(mockChatMessageSearch).toHaveBeenCalled();
        expect(mockSemanticSearch).toHaveBeenCalled();
      } finally {
        restoreSettings();
      }
    });
  });

  // --------------------------------------------------------------------------
  // 送信先 (provider/apiVariant/endpoint) の優先順位を transport payload で固定する:
  //   composer cross-provider override (xprov) > per-role override > active(null)。
  // 非エージェント会話ストリーム経路 (sendChatMessageStream) で観測する。
  // role override は aiModel.role.conversation + aiModel.roleProviders で構成する。
  // (レビュー所見: インライン三項のみで未テスト)
  // --------------------------------------------------------------------------
  describe("送信先 override の優先順位 (xprov > role > active)", () => {
    let useSettingsStore: typeof import("@/features/settings/settingsStore").useSettingsStore;

    // sendChatMessageStream 引数: [5]=apiVariant, [7]=model, [8]=provider, [9]=endpointId。
    const A_VARIANT = 5;
    const A_MODEL = 7;
    const A_PROVIDER = 8;
    const A_ENDPOINT = 9;

    async function setConversationRole(
      model: string | null,
      provider: string | null,
      endpointId: string | null,
    ) {
      ({ useSettingsStore } =
        await import("@/features/settings/settingsStore"));
      const roleProviders =
        provider || endpointId
          ? JSON.stringify({
              conversation: {
                ...(provider ? { provider } : {}),
                ...(endpointId ? { endpointId } : {}),
              },
            })
          : "";
      useSettingsStore.setState((s) => ({
        cache: {
          ...s.cache,
          // conversation ロール (= chat_stream_non_agent) のモデル割り当て。
          "aiModel.role.conversation": model ?? "",
          "aiModel.roleProviders": roleProviders,
        },
      }));
    }

    function restoreRole() {
      useSettingsStore.setState((s) => ({
        cache: {
          ...s.cache,
          "aiModel.role.conversation": "",
          "aiModel.roleProviders": "",
        },
      }));
    }

    beforeEach(() => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openai",
          model: "default-model",
        },
        models: [],
        chatModelOverride: null,
        chatProviderOverride: null,
        chatModelVariantOverride: null,
      });
      // 既存セッションを確立して auto-create (createSession mock=undefined で 3221 throw)
      // を回避する。session が無いと前テストの stale stream call を拾い flaky 化する。
      // agentMode/ragEnabled は resetStore で戻されず前テスト (agent 系) から漏れる。
      // どちらかが true だと agent 経路 (sendAgentMessage) に逸れて非エージェント
      // ストリーム経路を観測できないため、ここで明示的に false へ固定する。
      useChatStore.setState({
        activeSessionId: "session-1",
        sessions: [session1],
        agentMode: false,
        ragEnabled: false,
      });
      mockStreamResponse("ok");
    });

    afterEach(() => {
      restoreRole();
      useAiSettingsStore.setState({
        settings: null,
        chatModelOverride: null,
        chatProviderOverride: null,
        chatModelVariantOverride: null,
      });
    });

    it("composer override と role override が両方あれば composer (xprov) が勝つ", async () => {
      // per-role: openrouter (別経路) を割り当てておく。
      await setConversationRole("role-model", "openrouter", null);
      // composer cross-provider: sakana/fugu (variant=responses) を選択。
      useAiSettingsStore.setState({
        chatModelOverride: "fugu",
        chatProviderOverride: "sakana",
        chatModelVariantOverride: "responses",
      });

      await useChatStore.getState().sendMessage("テスト");

      const call = mockSendChatMessageStream.mock.calls.at(-1);
      // composer override が provider/model/variant を総取りする。
      expect(call?.[A_PROVIDER]).toBe("sakana");
      expect(call?.[A_MODEL]).toBe("fugu");
      expect(call?.[A_VARIANT]).toBe("responses");
    });

    it("role override のみなら role の provider/variant/endpoint が乗る", async () => {
      // openai-compatible + 別エンドポイント。variant は overrideApiVariantForProvider
      // 由来 (openai-compatible は null=backend 既定)。
      await setConversationRole(
        "role-model",
        "openai-compatible",
        "endpoint-7",
      );

      await useChatStore.getState().sendMessage("テスト");

      const call = mockSendChatMessageStream.mock.calls.at(-1);
      expect(call?.[A_PROVIDER]).toBe("openai-compatible");
      expect(call?.[A_MODEL]).toBe("role-model");
      expect(call?.[A_ENDPOINT]).toBe("endpoint-7");
      // openai-compatible は variant override を持たない (null)。
      expect(call?.[A_VARIANT] ?? null).toBeNull();
    });

    it("role override が sakana なら variant=responses が解決される", async () => {
      await setConversationRole("role-model", "sakana", null);

      await useChatStore.getState().sendMessage("テスト");

      const call = mockSendChatMessageStream.mock.calls.at(-1);
      expect(call?.[A_PROVIDER]).toBe("sakana");
      expect(call?.[A_MODEL]).toBe("role-model");
      expect(call?.[A_VARIANT]).toBe("responses");
    });

    it("composer も role も無ければ payload は active (provider/endpoint=null)", async () => {
      // role モデルだけ割り当てて provider は付けない = active provider 据え置き。
      await setConversationRole(null, null, null);

      await useChatStore.getState().sendMessage("テスト");

      const call = mockSendChatMessageStream.mock.calls.at(-1);
      expect(call?.[A_PROVIDER] ?? null).toBeNull();
      expect(call?.[A_ENDPOINT] ?? null).toBeNull();
    });
  });
});
