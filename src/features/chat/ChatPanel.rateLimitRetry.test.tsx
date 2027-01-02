// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import * as planner from "./context/prepareTurn";
import * as sessionAuthority from "@/application/chat/chatSessionAuthority";
import * as aiSettings from "./store";
import { ollamaContextLengthSettingKey } from "./types";
import { CodexContextReadError } from "./context/codexContextReadError";
import * as paths from "./relationPath/checkRelationPathForChat";
import type { ChatRelationPathAttachment } from "./relationPath/relationPathAttachment";
import * as codex from "@/features/codex/api";
import {
  beginEntryExclusion,
  clearEntryUnverified,
  markEntryUnverified,
} from "@/features/codex/entryExclusion";
import {
  beginPhaseExclusion,
  clearPhaseUnverified,
  markPhaseUnverified,
  PhaseEntryWriteUnverifiedError,
} from "@/features/codex/phaseExclusion";
import * as relations from "@/features/codex/codexRelationApi";
import * as types from "@/features/codex/typeApi";
import * as visibility from "./context/sources/codexContextIndex";
import * as phases from "@/features/codex/phaseApi";
import {
  clearUnverifiedPhaseList,
  usePhaseStore,
} from "@/features/codex/phaseStore";
import * as legacy from "./agent/runAgentLoopLazy";
import { useRelationPathAttachmentStore as attachments } from "./relationPath/relationPathAttachmentStore";
import "./cliFailureTranslations";
import { registerChatContextPreparation } from "@/application/chat/chatContextPreparation";
import { createChatTurnRuntime } from "@/application/chat/chatTurnRuntime";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
  type QuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { StrictQuiescenceError } from "@/application/lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLeaseAfterTimelapseGenesis as acquire } from "@/features/timelapse/genesisQuiescence";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { getActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { PhoneChatSurface } from "@/features/layout/adaptive/mobile/PhoneChatSurface";
import { getProject } from "@/features/project/api";
import { useProjectStore } from "@/features/project/projectStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useTreeStore } from "@/features/tree/treeStore";
import * as ipc from "@/lib/tauri";
import { useWorkspaceStore } from "@/features/workspace/store";
import * as notify from "@/lib/agentRunNotifyApi";
import type { AiAuditEventInput } from "@/../electron/shared/aiAuditEvents";
import { ChatPanel } from "./ChatPanel";
import { resetChatInputReturnsForTests, textDraft } from "./chatInputReturns";
import * as chatApi from "./chatApi";
import { useChatStore } from "./chatStore";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "./store";
import { cliApi } from "./lazyRuntimeApi";
import {
  purgeChatInputDrafts,
  resetChatInputDraftPurgesForTests,
} from "./chatInputDraftPurge";
import {
  chatInputDraftKey,
  readChatInputDraft,
  removeChatInputDraft,
  writeChatInputDraft,
} from "./chatInputDraftStorage";

// 混んだ環境で 5 秒を超える試験があるため、この file だけ時間の上限を延ばす。
vi.setConfig({ testTimeout: 30_000 });

// 保存の打ち切りと再送時刻を別々に進める。
vi.mock("@/../electron/shared/ipcCallerTimeouts", async (original) => ({
  ...(await original<
    typeof import("@/../electron/shared/ipcCallerTimeouts")
  >()),
  IPC_TIMEOUT_MS: 20_000,
}));
const notifications = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return notifications.enabled;
  },
}));
const mastraMocks = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  listenQuestion: vi.fn(async () => () => {}),
  listenProgress: vi.fn(async () => () => {}),
}));
vi.mock("@/lib/mastraAgentTurn", () => ({
  startMastraAgentTurn: mastraMocks.start,
  cancelMastraAgentTurn: mastraMocks.cancel,
  listenMastraAgentTurnQuestion: mastraMocks.listenQuestion,
  listenMastraAgentTurnProgress: mastraMocks.listenProgress,
}));
// Mastra の回を作るのは、試験が明示的に有効にした時だけにする（既定は従来の経路）。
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
afterEach(() => {
  mastraTurnEngine.enabled = false;
});
vi.mock("./useChatSessionLifecycle", () => ({
  useChatSessionLifecycle: vi.fn(),
}));
vi.mock("@/application/chat/chatTurnRuntime", async (original) => {
  const actual =
    await original<typeof import("@/application/chat/chatTurnRuntime")>();
  return {
    ...actual,
    createChatTurnRuntime: vi.fn(actual.createChatTurnRuntime),
  };
});
vi.mock("./contextBuilder", async (original) => ({
  ...(await original<typeof import("./contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("@/features/editor/CodexPopover", () => ({ CodexPopover: () => null }));

const runtime = vi.mocked(createChatTurnRuntime).mock.results[0]
  .value as ReturnType<typeof createChatTurnRuntime>;
const A = "質問A";
const B = "質問B";
const long = A + "あ".repeat(22_000);
const session = {
  id: "s1",
  projectId: "p",
  nodeId: null,
  codexAnchorId: null,
  snippetAnchorId: null,
  title: "会話",
  titleManual: 1,
  model: "gpt-5",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};
const history = ["user", "assistant"].map((role, index) => ({
  id: String(index),
  sessionId: "s1",
  role: role as "user" | "assistant",
  content: `会話${index}`,
  createdAt: session.createdAt,
}));
const project = { id: "p", title: "作品", language: "ja" } as never;
const state = useChatStore.getState;
const leases: QuiescenceLease[] = [];
const off: Array<() => void> = [];
// 試験の中で差し替えた値の戻し。本体が時間切れで止まっても afterEach で必ず行う。
const restores: Array<() => void> = [];
registerChatContextPreparation(chatContextPreparationComposition);

beforeEach(() => {
  resetChatInputDraftPurgesForTests();
  setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
  useProjectStore.setState({
    currentProjectId: "p",
    projects: [{ id: "p", aiPolicy: null }] as never,
  });
  useTreeStore.setState({ projectId: "p" });
  useChatStore.setState({
    activeProjectId: "p",
    activeSessionId: "s1",
    sessions: [session, { ...session, id: "s2" }],
    chatScope: "project",
    isLoadingMessages: false,
    messages: history,
    agentMode: false,
    ragEnabled: false,
    error: null,
    isStreaming: false,
    streamingDraft: null,
    refreshContextLayers: vi.fn(async () => null),
  });
  vi.mocked(getProject).mockReset().mockResolvedValue(project);
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
  vi.spyOn(chatApi, "addMessage").mockResolvedValue(history[0]);
  // 再生成の保存は、元の user 行が DB にあるかを一覧で確かめる。
  vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
  vi.spyOn(chatApi, "saveMessagePrompt").mockResolvedValue(undefined as never);
  vi.spyOn(chatApi, "deleteMessage").mockResolvedValue(undefined);
  vi.spyOn(toast, "error").mockReturnValue(1);
  vi.spyOn(toast, "warning").mockReturnValue(1);
});

// 手順を一つずつ行う。一つが投げても残りを必ず行い、最初の失敗だけを投げ直す。
// 同期の手順は待たずに続けて行う。待ちを挟むと、時間切れで止まった試験の続きが割り込む。
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null)?.then === "function";
async function runAll(steps: Array<() => unknown>) {
  let failure: { error: unknown } | null = null;
  for (const step of steps) {
    try {
      const result = step();
      if (isThenable(result)) await result;
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

// 時間切れの試験は本体が後から続くことがあるため、戻しと後始末はここで必ず行う。
afterEach(async () => {
  await runAll([
    ...restores.splice(0).reverse(),
    () => off.splice(0).forEach((unsubscribe) => unsubscribe()),
    () => leases.splice(0).forEach((lease) => lease.release()),
    () => _resetQuiescenceLeasesForTests(),
    () =>
      state().isStreaming || state().isRateLimitRetryPending
        ? stop()
        : undefined,
    () => cleanup(),
    () => resetChatInputReturnsForTests(),
    () => localStorage.clear(),
    () => {
      if (vi.isFakeTimers()) vi.clearAllTimers();
    },
    () => vi.useRealTimers(),
    () => vi.restoreAllMocks(),
    () => setCurrentWorkspaceIdentity(null),
  ]);
});

function setup(transport: "cli" | "http" = "http") {
  useAiSettingsStore.setState({
    settings:
      transport === "cli"
        ? {
            ...DEFAULT_AI_SETTINGS,
            provider: "cli",
            cli: { kind: "codex", model: "gpt-5", binaryPath: "/bin/codex" },
          }
        : {
            ...DEFAULT_AI_SETTINGS,
            provider: "anthropic",
            model: "claude-sonnet-4-5",
          },
    hasApiKey: true,
  });
  return (transport === "cli"
    ? vi.spyOn(cliApi, "sendCliChatStream")
    : vi.spyOn(chatApi, "sendChatMessageStream")) as unknown as ReturnType<
    typeof vi.fn
  >;
}
function saved(sessionId: string | null = "s1", projectId = "p") {
  const key = chatInputDraftKey({
    workspacePath: "/ws",
    projectId,
    sessionId,
    scopeSlot: "project:::",
  });
  return readChatInputDraft(key)
    ?.doc.content?.map((p) => p.content?.map((n) => n.text).join(""))
    .join("\n\n");
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, promise };
}
const editor = () =>
  (screen.getByRole("textbox") as HTMLElement & { editor: Editor }).editor;
const type = (text: string) =>
  act(() => {
    editor().commands.insertContent(text);
  });
const sendClick = () =>
  act(async () => {
    fireEvent.click(screen.getByTestId("chat-send"));
  });
const stop = () =>
  act(async () => {
    getActiveTurnStopper()!.stop();
  });
// vi.dynamicImportSettled() は、同じ module の読込みが重なると完了より先に戻ることがある
// （前の予約の読込みが残っている所へ次の予約が読み込む場合）。予約時刻の前に読込みが
// 終わるように、再送処理の module を直接待つ。読込みを失敗させる試験もあるので成否は問わない。
const advance = (ms = 10_000) =>
  act(async () => {
    await vi.dynamicImportSettled();
    await import("@/application/chat/chatRateLimitRetryRun").catch(() => {});
    await vi.advanceTimersByTimeAsync(ms);
  });
const move = (activeSessionId: string, activeProjectId = "p") =>
  act(() => useChatStore.setState({ activeSessionId, activeProjectId }));
async function submit(send: ReturnType<typeof vi.fn>, text = A) {
  send.mockReset().mockResolvedValue(() => {});
  render(<ChatPanel />);
  type(text);
  await sendClick();
  expect(send).toHaveBeenCalledOnce();
  vi.useFakeTimers();
}
const rateLimit = (send: ReturnType<typeof vi.fn>) =>
  act(async () => {
    send.mock.lastCall![2].onError("429");
  });
async function wait(send: ReturnType<typeof vi.fn>, text = A) {
  await submit(send, text);
  await rateLimit(send);
  expect(state().messages).toEqual(history);
  expect(editor().isEmpty).toBe(true);
}

describe.each(["http", "cli"] as const)("関係の道の再送（%s）", (transport) => {
  const path = {
    id: "path",
    entryIds: ["entry-a", "entry-b"],
    shownText: "甲と乙は友人。",
    shownDecisions: ["entry-a", "entry-b"].map((entryId) => ({
      entryId,
      decision: "allowed" as const,
    })),
    target: {
      workspacePath: "/ws",
      workspaceOpenRevision: 1,
      projectId: "p",
      chatScope: "project" as const,
      activeSceneId: null,
      scopeAnchorId: null,
      sessionId: "s1",
    },
  };
  const other = { ...path, id: "other", shownText: "丙と丁は仲間。" };
  const ok = { ...path, kind: "ok", lang: "ja" } as const;
  const original = useChatStore.getInitialState();
  const accepted = vi.fn();
  const restore = vi.fn();
  beforeEach(() => {
    accepted.mockReset();
    restore.mockReset();
    vi.spyOn(planner, "prepareTurn").mockResolvedValue({
      prompt: "system",
      layers: [],
      totalTokens: 0,
      detectedEntries: [],
      alwaysEntries: [],
      fullyInjectedIds: [],
      stableContextIds: [],
      recalledMessages: [],
      chapterOutlines: [],
    } as never);
    vi.spyOn(paths, "checkRelationPathForChat").mockResolvedValue(ok);
    useChatStore.setState({
      refreshContextLayers: (opts) =>
        opts?.purpose === "send"
          ? original.refreshContextLayers(opts)
          : Promise.resolve(null),
    });
  });
  afterEach(async () => {
    await runAll([
      () => {
        act(() => useChatStore.setState({ sendMessage: original.sendMessage }));
      },
      () => attachments.setState(attachments.getInitialState(), true),
    ]);
  });
  function attach(attachment: ChatRelationPathAttachment = path) {
    attachments.getState().offer(attachment);
    useChatStore.setState({
      sendMessage: (text, instruction, options) => {
        if (options?._retryTurn)
          return original.sendMessage(text, instruction, options);
        if (!options?._onCliNoResponse)
          throw new Error("expected draft receiver");
        restore.mockImplementation(options._onCliNoResponse);
        return original.sendMessage(text, instruction, {
          ...options,
          relationPath: attachment,
          _onCliNoResponse: restore,
          _onAccepted: () => {
            accepted();
            options?._onAccepted?.();
          },
        });
      },
    });
  }
  // 送信 API は差し替えず、監査の追記と実際の送信を同じ IPC 境界で見る。
  function observeDispatch() {
    const previous = useWorkspaceStore.getState().activeWorkspacePath;
    useWorkspaceStore.setState({ activeWorkspacePath: "/ws" });
    restores.push(() =>
      useWorkspaceStore.setState({ activeWorkspacePath: previous }),
    );
    const requests: AiAuditEventInput[] = [];
    const sent: Record<string, unknown>[] = [];
    vi.spyOn(ipc, "invoke").mockImplementation(async (command, args) => {
      if (command === "ai_audit_append_batch") {
        const events = args!.events as AiAuditEventInput[];
        requests.push(
          ...events.filter((e) => e.eventType === "request.prepared"),
        );
      } else if (command === "send_agent_message") {
        sent.push(args!);
        return {
          blocks: [{ type: "text", content: "応答" }],
          stopReason: "end_turn",
        };
      } else if (
        command === "send_chat_message_stream" ||
        command === "send_cli_chat_stream"
      ) {
        sent.push(args!);
        await ipc.emit(
          command === "send_cli_chat_stream"
            ? "cli:stream-done"
            : "chat:stream-done",
          {
            streamId: args!.streamId,
            stop_reason: "stopped",
          },
        );
      }
    });
    return { requests, sent };
  }
  async function retry() {
    const send = setup(transport);
    attach();
    await wait(send);
    expect(accepted).toHaveBeenCalledOnce();
    expect(JSON.stringify(send.mock.calls[0])).toContain(path.shownText);
    expect(attachments.getState()).toMatchObject({
      attachment: null,
      preparingId: null,
      acceptedId: path.id,
    });
    expect(JSON.stringify(saved()) ?? "").not.toMatch(/甲と乙|entry-a/);
    vi.mocked(toast.error).mockClear();
    return send;
  }
  it.each(transport === "http" ? [false, true] : [false])(
    "添付・次回・道を外した再送で控えと監査の文が送信と一致する（agent %s）",
    async (agent) => {
      setup(transport).mockRestore();
      const { requests, sent } = observeDispatch();
      const options = { overrideAgentMode: agent, relationPath: path };
      const verify = (index: number, included: boolean) => {
        expect(sent, state().error ?? undefined).toHaveLength(index + 1);
        expect(requests).toHaveLength(index + 1);
        const { messages, payload, systemCacheSegments, systemVolatileTail } =
          sent[index];
        const snapshot = vi.mocked(chatApi.saveMessagePrompt).mock.calls[
          index
        ][1];
        const cli = transport === "cli";
        const prompt = cli ? (payload as { prompt: string }).prompt : undefined;
        const system = cli
          ? prompt!.split("\n\n[user]\n")[0].slice("[system]\n".length)
          : (messages as { role: string; content: string }[])[0].content;
        expect(snapshot.systemPrompt).toBe(system);
        expect(system.includes(path.shownText)).toBe(included);
        const visible = cli
          ? { messages: [{ role: "user", content: prompt }] }
          : {
              messages,
              modelVisibleContext: { systemCacheSegments, systemVolatileTail },
            };
        expect(requests[index].payload.request).toEqual(
          expect.objectContaining(visible),
        );
        const all = JSON.stringify([sent[index], requests[index], snapshot]);
        expect(all).not.toMatch(
          /丙|丁|entry-[ab]|resendDropped|relationPath|notice14/,
        );
        expect(all).not.toContain(i18next.t("chat.relationPath.notice14"));
        if (!included) expect(all).not.toMatch(/甲|乙/);
        return visible;
      };
      attachments.getState().offer(path);
      await original.sendMessage(A, undefined, options);
      verify(0, true);
      expect(attachments.getState().acceptedId).toBe(path.id);
      useChatStore.setState({ messages: history });
      await original.sendMessage(A, undefined, { overrideAgentMode: agent });
      const plain = verify(1, false);
      expect(paths.checkRelationPathForChat).toHaveBeenCalledOnce();
      useChatStore.setState({ messages: history });
      const send = await retry();
      send.mockRestore();
      vi.mocked(paths.checkRelationPathForChat).mockResolvedValueOnce({
        kind: "hidden",
      });
      const resend = vi.fn<typeof original.sendMessage>(
        (text, instruction, opts) =>
          original.sendMessage(text, instruction, {
            ...opts,
            overrideAgentMode: agent,
          }),
      );
      act(() => useChatStore.setState({ sendMessage: resend }));
      await advance();
      expect(resend).toHaveBeenCalledOnce();
      await act(async () => {
        await resend.mock.results[0].value;
      });
      expect(attachments.getState().notices).toEqual([14]);
      expect(verify(2, false)).toEqual(plain);
      expect(chatApi.saveMessagePrompt).toHaveBeenCalledTimes(3);
      expect(requests.map((e) => e.pathId)).toEqual(
        Array(3).fill(
          agent
            ? "chat_agent_main"
            : transport === "cli"
              ? "cli_chat_stream"
              : "chat_stream_non_agent",
        ),
      );
    },
  );
  it.each([false, true])(
    "準備中は取り消せず、別の会話に移った時だけ終了時に外す（移動 %s）",
    async (moveTarget) => {
      const send = setup(transport);
      const store = attachments.getState();
      store.offer(path);
      vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
        async () => {
          store.remove(path.id);
          if (moveTarget) store.syncTarget({ ...path.target, sessionId: "s2" });
          return { kind: "unavailable" };
        },
      );
      await original.sendMessage(A, undefined, { relationPath: path });
      expect(paths.checkRelationPathForChat).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(attachments.getState()).toMatchObject({
        attachment: moveTarget ? null : path,
        preparingId: null,
        notices: moveTarget ? [] : [10, 11],
      });
    },
  );
  it("道を添えなかった送信は受付後も選択を保つ", async () => {
    const send = setup(transport);
    attach();
    useChatStore.setState({
      refreshContextLayers: async () => {
        const store = attachments.getState();
        store.record(store.preparationToken!, "webSearch");
        return null;
      },
    });
    await submit(send);
    expect(accepted).toHaveBeenCalledOnce();
    expect(attachments.getState()).toMatchObject({
      attachment: path,
      preparingId: null,
      notices: [12],
    });
  });
  const unbound = { ...path, target: { ...path.target, sessionId: null } };
  function withoutSession() {
    useChatStore.setState({
      activeSessionId: null,
      sessions: [],
      messages: [],
    });
    return vi.spyOn(chatApi, "createSession").mockResolvedValue(session);
  }
  async function limitBeforeAcceptance(
    relationPath: ChatRelationPathAttachment,
  ) {
    const send = setup(transport).mockResolvedValue(() => {});
    attachments.getState().offer(relationPath);
    useChatStore.setState({
      refreshContextLayers: vi
        .fn(state().refreshContextLayers)
        .mockRejectedValueOnce(new Error("429")),
    });
    vi.useFakeTimers();
    await original.sendMessage(A, undefined, { relationPath });
    expect(state().isRateLimitRetryPending).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(attachments.getState().acceptedId).toBeNull();
    return send;
  }
  it("会話未定の道を外して送信を見送ると、受付せず入力欄に本文を一つだけ残す", async () => {
    const send = setup(transport);
    attach(unbound);
    render(<ChatPanel />);
    type(A);
    await sendClick();
    expect(attachments.getState()).toMatchObject({
      attachment: null,
      preparingId: null,
      notices: [9, 11],
    });
    expect(accepted).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(editor().getText()).toBe(A);
    expect(state().messages).toEqual(history);
    expect(toast.error).not.toHaveBeenCalled();
    expect(state().error).toBeNull();
  });
  it("未定の会話で受付前の429になった道を作成先に再送する", async () => {
    const create = withoutSession();
    const send = await limitBeforeAcceptance(unbound);
    expect(state().activeSessionId).toBe(session.id);
    expect(attachments.getState().attachment).toEqual(path);
    await advance();
    expect(create).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.stringify(send.mock.calls[0])).toContain(path.shownText);
    expect(attachments.getState()).toMatchObject({
      attachment: null,
      acceptedId: path.id,
    });
  });
  it("未定の会話で受付前の429を待つ間に別の会話へ移れば再送しない", async () => {
    withoutSession();
    const send = await limitBeforeAcceptance(unbound);
    await move("s2");
    await advance();
    expect(state().isRateLimitRetryPending).toBe(false);
    expect(paths.checkRelationPathForChat).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("未定から自動作成した会話では初回と同じ送信の再送に道を添える", async () => {
    const send = setup(transport);
    withoutSession();
    attach(unbound);
    await submit(send);
    expect(state().activeSessionId).toBe(session.id);
    expect(attachments.getState().attachment).toBeNull();
    await rateLimit(send);
    await advance();
    expect(send).toHaveBeenCalledTimes(2);
    for (const call of send.mock.calls)
      expect(JSON.stringify(call)).toContain(path.shownText);
  });
  describe.each(["受付前", "受付後"])("%sの429", (phase) => {
    const before = phase === "受付前";
    const waitForRetry = () => (before ? limitBeforeAcceptance(path) : retry());
    it.each(["changed", "missing", "hidden"] as const)(
      "再確認が %s なら本文だけを送り、監査にも道を残さない",
      async (kind) => {
        const send = await waitForRetry();
        vi.mocked(paths.checkRelationPathForChat).mockResolvedValueOnce({
          ...ok,
          shownText: "甲と乙は兄弟。",
          kind,
        });
        await advance();
        expect(paths.checkRelationPathForChat).toHaveBeenCalledTimes(
          before ? 1 : 2,
        );
        expect(send).toHaveBeenCalledTimes(before ? 1 : 2);
        const call = send.mock.lastCall!;
        expect(JSON.stringify(call[0])).toContain(A);
        expect(attachments.getState()).toMatchObject({
          attachment: null,
          preparingId: null,
          notices: [14],
        });
        await act(async () => {
          call[2].onDone({ stopReason: "stopped" });
        });
        expect(chatApi.saveMessagePrompt).toHaveBeenCalledOnce();
        // 再送の監査に渡る引数とプロンプトの控えに、除外名も外した印も残さない。
        const savedAndSent = JSON.stringify([
          call,
          vi.mocked(chatApi.saveMessagePrompt).mock.calls,
        ]);
        expect(savedAndSent).not.toMatch(
          /甲|乙|entry-[ab]|resendDropped|relationPath|notice14/,
        );
        expect(savedAndSent).not.toContain(
          i18next.t("chat.relationPath.notice14"),
        );
        expect(restore).not.toHaveBeenCalled();
        expect(JSON.stringify(state().messages)).not.toMatch(/甲と乙|entry-a/);
      },
    );
    it("再試行の準備開始後、作品の確認待ちで外した道も載せない", async () => {
      const send = await waitForRetry();
      const pending = holdRetryAcceptance();
      await advance();
      expect(attachments.getState().preparingId).toBe(path.id);
      attachments.getState().remove(path.id);
      await act(async () => pending.release());
      await advance(0);
      expect(send).toHaveBeenCalledTimes(before ? 1 : 2);
      expect(JSON.stringify(send.mock.lastCall![0])).not.toContain(
        path.shownText,
      );
      expect(attachments.getState().notices).toEqual([]);
    });
    it.each([
      "外す",
      "外す（確認不能）",
      "外す→選ぶ（確認不能）",
      "外す→選ぶ→外す（確認不能）",
      "AI から除外",
      "入れ替え",
    ])(
      "再確認の待ちで%s：取り消しと除外を反映し、新しい道は次回に残す",
      async (operation) => {
        const send = await waitForRetry();
        const pending = gate();
        vi.mocked(paths.checkRelationPathForChat).mockReturnValueOnce(
          pending.promise.then(() =>
            operation.endsWith("（確認不能）")
              ? { kind: "unavailable" as const }
              : ok,
          ),
        );
        await advance();
        const store = attachments.getState();
        expect(store.preparingId).toBe(path.id);
        expect(store.checkingRetry).toBe(true);
        expect(send).toHaveBeenCalledTimes(before ? 0 : 1);
        if (operation.startsWith("外す")) store.remove(path.id);
        if (operation.startsWith("外す→選ぶ")) store.offer(other);
        if (operation === "外す→選ぶ→外す（確認不能）") store.remove(other.id);
        if (operation === "入れ替え") store.offer(other);
        // 項目を読んだ後、確認が戻る前に除外の保存が完了する。
        if (operation === "AI から除外")
          beginEntryExclusion(path.entryIds[0])();
        await act(async () => pending.release());
        await advance(0);
        const selected = operation === "外す→選ぶ（確認不能）";
        const blocked = operation === "AI から除外" || selected;
        expect(send).toHaveBeenCalledTimes(
          blocked ? (before ? 0 : 1) : before ? 1 : 2,
        );
        expect(toast.error).not.toHaveBeenCalled();
        expect(state().error).toBeNull();
        if (blocked) {
          if (before) expect(restore).not.toHaveBeenCalled();
          else
            expect(restore).toHaveBeenCalledExactlyOnceWith("s1", {
              text: A,
            });
          expect(attachments.getState().notices).toEqual([10, 11]);
          expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
          expect(state().messages).toEqual(history);
          expect(attachments.getState().attachment).toEqual(
            selected ? other : before ? path : null,
          );
          return;
        }
        const request = JSON.stringify(send.mock.lastCall![0]);
        expect(request).toContain(A);
        expect(request.includes(path.shownText)).toBe(operation === "入れ替え");
        expect(request).not.toContain(other.shownText);
        expect(attachments.getState()).toMatchObject({
          attachment: operation === "入れ替え" ? other : null,
          preparingId: null,
          notices: operation === "入れ替え" && before ? [6] : [],
        });
      },
    );
    it("道を落とした送信が再び429になっても、道は戻らず14は一度だけ", async () => {
      const send = await waitForRetry();
      const notices: number[] = [];
      off.push(
        attachments.subscribe((next, prev) => {
          if (next.notices !== prev.notices) notices.push(...next.notices);
        }),
      );
      vi.mocked(paths.checkRelationPathForChat).mockResolvedValueOnce({
        kind: "hidden",
      });
      await advance();
      expect(send).toHaveBeenCalledTimes(before ? 1 : 2);
      expect(notices).toEqual([14]);
      await rateLimit(send);
      expect(state().isRateLimitRetryPending).toBe(true);
      await advance();
      expect(send).toHaveBeenCalledTimes(before ? 2 : 3);
      for (const call of send.mock.calls.slice(-2)) {
        expect(JSON.stringify(call[0])).toContain(A);
        expect(JSON.stringify(call)).not.toMatch(/甲|乙|entry-[ab]/);
      }
      expect(paths.checkRelationPathForChat).toHaveBeenCalledTimes(
        before ? 1 : 2,
      );
      expect(attachments.getState().acceptedId).toBeNull();
      expect(notices).toEqual([14]);
    });
    it("確認できない時は送らず、10と11を知らせる", async () => {
      const send = await waitForRetry();
      vi.mocked(paths.checkRelationPathForChat).mockResolvedValueOnce({
        kind: "unavailable",
      });
      await advance();
      expect(send).toHaveBeenCalledTimes(before ? 0 : 1);
      expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
      expect(attachments.getState()).toMatchObject({
        attachment: before ? path : null,
        preparingId: null,
        notices: [10, 11],
      });
    });
    it.each([
      "そのまま",
      "外す",
      "入れ替え",
      "外して入れ替え",
      "入れ替え・確認不能",
      "外して入れ替え・確認不能",
      "外して入れ替えて外す",
      "確認中に保存完了",
      "未確認",
    ])(
      "除外を保存中または確認不能なら送らず、一般のエラーではなく10と11を知らせる（%s）",
      async (operation) => {
        const send = await waitForRetry();
        if (!before) type(B);
        const id = path.entryIds[1];
        const finish =
          operation === "確認中に保存完了" ? beginEntryExclusion(id) : null;
        if (finish) restores.push(finish);
        vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
          async () => {
            const store = attachments.getState();
            if (operation.startsWith("外")) store.remove(path.id);
            if (operation.includes("入れ替え")) store.offer(other);
            if (operation === "外して入れ替えて外す") store.remove(other.id);
            if (operation.endsWith("確認不能")) return { kind: "unavailable" };
            if (finish) finish();
            else if (operation === "未確認") {
              markEntryUnverified(id);
              restores.push(() => clearEntryUnverified(id));
            } else if (!operation.endsWith("確認不能"))
              restores.push(beginEntryExclusion(id));
            return ok;
          },
        );
        await advance();
        expect(send).toHaveBeenCalledTimes(before ? 0 : 1);
        expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
        expect(attachments.getState()).toMatchObject({
          attachment:
            operation === "外して入れ替えて外す"
              ? null
              : operation.includes("入れ替え")
                ? other
                : before && operation !== "外す"
                  ? path
                  : null,
          preparingId: null,
          notices: [10, 11],
        });
        expect(state().messages).toEqual(history);
        expect(state().isRateLimitRetryPending).toBe(false);
        if (!before) {
          expect(restore).toHaveBeenCalledExactlyOnceWith("s1", { text: A });
          expect(editor().getText()).toBe(`${A}\n\n${B}`);
        }
        expect(toast.error).not.toHaveBeenCalled();
        expect(state().error).toBeNull();
      },
    );
    it("入れ替えた道を外し、元の確認が不能でも10と11を知らせる", async () => {
      const send = await waitForRetry();
      const pending = gate();
      vi.mocked(paths.checkRelationPathForChat).mockReturnValueOnce(
        pending.promise.then(() => ({ kind: "unavailable" as const })),
      );
      await advance();
      attachments.getState().offer(other);
      attachments.getState().remove(other.id);
      await act(async () => pending.release());
      await advance(0);
      expect(send).toHaveBeenCalledTimes(before ? 0 : 1);
      expect(attachments.getState().notices).toEqual([10, 11]);
      expect(toast.error).not.toHaveBeenCalled();
      expect(state().error).toBeNull();
    });
    it("外すと除外の保存中が重なって見送った文は、保存の後に送信ボタンで道を添えずに送れる", async () => {
      let send: ReturnType<typeof vi.fn>;
      if (before) {
        // limitBeforeAcceptance は画面を描かないので、ここで描いて送る。
        send = setup(transport).mockResolvedValue(() => {});
        attach();
        const refresh = state().refreshContextLayers;
        let limited = false;
        useChatStore.setState({
          refreshContextLayers: async (opts) => {
            if (opts?.purpose === "send" && !limited) {
              limited = true;
              throw new Error("429");
            }
            return refresh(opts);
          },
        });
        render(<ChatPanel />);
        type(A);
        vi.useFakeTimers();
        await sendClick();
        expect(state().isRateLimitRetryPending).toBe(true);
        expect(send).not.toHaveBeenCalled();
        expect(attachments.getState().acceptedId).toBeNull();
      } else {
        send = await retry();
        type(B);
      }
      let finishExclusion!: () => void;
      vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
        async () => {
          attachments.getState().remove(path.id);
          finishExclusion = beginEntryExclusion(path.entryIds[1]);
          restores.push(finishExclusion);
          return ok;
        },
      );
      await advance();
      expect(send).toHaveBeenCalledTimes(before ? 0 : 1);
      expect(attachments.getState()).toMatchObject({
        attachment: null,
        preparingId: null,
        notices: [10, 11],
      });
      expect(state().isRateLimitRetryPending).toBe(false);
      expect(state().messages).toEqual(history);
      expect(editor().getText()).toBe(before ? A : `${A}\n\n${B}`);
      const checks = vi.mocked(paths.checkRelationPathForChat).mock.calls
        .length;
      finishExclusion();
      await sendClick();
      await advance(0);
      expect(send).toHaveBeenCalledTimes(before ? 1 : 2);
      const request = JSON.stringify(send.mock.lastCall![0]);
      expect(request).toContain(A);
      if (!before) expect(request).toContain(B);
      expect(request).not.toContain(path.shownText);
      expect(paths.checkRelationPathForChat).toHaveBeenCalledTimes(checks);
    });
    it.each(["外す", "入れ替え", "そのまま"])(
      "待ちで%s：再送開始時に同じ道だけを使う",
      async (operation) => {
        const send = await waitForRetry();
        const store = attachments.getState();
        expect(store.attachment).toEqual(before ? path : null);
        if (operation === "外す") store.remove(path.id);
        if (operation === "入れ替え") store.offer(other);
        const include = operation === "そのまま";
        vi.mocked(paths.checkRelationPathForChat).mockClear();
        await advance();
        expect(send).toHaveBeenCalledTimes(before ? 1 : 2);
        const request = JSON.stringify(send.mock.lastCall![0]);
        expect(request).toContain(A);
        expect(request.includes(path.shownText)).toBe(include);
        expect(request).not.toContain(other.shownText);
        expect(paths.checkRelationPathForChat).toHaveBeenCalledTimes(
          include ? 1 : 0,
        );
        expect(attachments.getState()).toMatchObject({
          attachment: operation === "入れ替え" ? other : null,
          notices: operation === "入れ替え" && before ? [6] : [],
        });
        expect(restore).not.toHaveBeenCalled();
        expect(JSON.stringify(state().messages)).not.toMatch(/甲と乙|entry-a/);
      },
    );
  });
  function readPath() {
    vi.mocked(paths.checkRelationPathForChat).mockRestore();
    const read = vi
      .spyOn(codex, "listCodexEntriesForContextByIds")
      .mockResolvedValue(
        path.entryIds.map((id, i) => ({
          id,
          name: i ? "乙" : "甲",
          projectId: "p",
          contextMode: "mentioned",
          content: "",
          summary: null,
          type: "character",
        })) as never,
      );
    vi.spyOn(relations, "listCodexRelations").mockResolvedValue([
      {
        id: "edge",
        fromCodexId: "entry-a",
        toCodexId: "entry-b",
        directionality: "symmetric",
        label: "友人",
      },
    ] as never);
    vi.spyOn(types, "listCodexTypes").mockResolvedValue([]);
    vi.spyOn(phases, "listPhasesByEntryIds").mockResolvedValue([]);
    return read;
  }
  it.each(["読込失敗", "判定の欠け", "判定失敗"])(
    "再確認できない時は一度だけ知らせ、質問と待ち時間に書いた文を保持する（%s）",
    async (failure) => {
      const send = await retry();
      type(B);
      const read = readPath();
      const verify = vi
        .spyOn(visibility, "resolveCodexContextRows")
        .mockReturnValue({ resolvedById: new Map(), phasesByEntry: new Map() });
      if (failure === "読込失敗") read.mockRejectedValueOnce(new Error("read"));
      if (failure === "判定失敗")
        verify.mockImplementationOnce(() => {
          throw new Error("decision");
        });
      const notices: number[][] = [];
      off.push(attachments.subscribe((s) => notices.push([...s.notices])));
      await advance();
      expect(read).toHaveBeenCalledExactlyOnceWith("p", path.entryIds);
      expect(verify).toHaveBeenCalledTimes(failure === "読込失敗" ? 0 : 1);
      expect
        .soft(toast.error)
        .toHaveBeenCalledExactlyOnceWith(i18next.t("common.error"));
      expect.soft(state().error).toBeTruthy();
      expect.soft(notices.flat()).toEqual([10, 11]);
      expect(restore).toHaveBeenCalledExactlyOnceWith("s1", { text: A });
      expect(editor().getText()).toBe(`${A}\n\n${B}`);
      expect(send).toHaveBeenCalledOnce();
      expect(state().messages).toEqual(history);
      expect(chatApi.addMessage).not.toHaveBeenCalled();
      expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
    },
  );
  if (transport === "http") {
    const stream = () =>
      setup().mockImplementation(async (_, __, callbacks) => {
        callbacks.onDone({ stopReason: "stopped" });
        return () => {};
      });
    function limitOnce(send: ReturnType<typeof vi.fn>) {
      send.mockImplementationOnce(async (_, __, callbacks) => {
        callbacks.onError("429");
        return () => {};
      });
      vi.useFakeTimers();
    }
    function expectPlain(call: unknown[], text = A) {
      const request = JSON.stringify(call[0]);
      expect(request).toContain(text);
      expect(request).not.toContain(path.shownText);
      expect(request).not.toContain(other.shownText);
    }
    it.each(["取り消し", "入れ替え", "同じ内容を再選択"])(
      "準備前の待ちで%s：本文だけを送る",
      async (operation) => {
        const send = stream();
        const store = attachments.getState();
        store.offer(path);
        const pending = gate();
        const again = { ...path, id: "again" };
        let waitForSend;
        if (operation === "取り消し") {
          vi.spyOn(
            sessionAuthority,
            "hasPendingSessionMutations",
          ).mockReturnValueOnce(true);
          waitForSend = vi
            .spyOn(sessionAuthority, "getSessionMutationTail")
            .mockReturnValueOnce(pending.promise);
        } else if (operation === "入れ替え") {
          vi.spyOn(
            runtime,
            "hasPendingCompletedTurnPersistence",
          ).mockReturnValueOnce(true);
          waitForSend = vi
            .spyOn(runtime, "retryPendingCompletedTurns")
            .mockReturnValueOnce(pending.promise);
        } else {
          const model = "qwen2.5:latest";
          useAiSettingsStore.setState({
            settings: {
              ...DEFAULT_AI_SETTINGS,
              provider: "ollama",
              model,
              ollamaContextLengths: {
                [ollamaContextLengthSettingKey(
                  DEFAULT_AI_SETTINGS.ollamaEndpoint,
                  model,
                )]: 8192,
              },
            },
          });
          waitForSend = vi
            .spyOn(aiSettings, "refreshDynamicCapsForProvider")
            .mockReturnValueOnce(
              pending.promise.then(() => [{ id: model, name: model }]),
            );
        }
        const sending = original.sendMessage(A, undefined, {
          relationPath: path,
        });
        expect(waitForSend).toHaveBeenCalledOnce();
        expect(attachments.getState().preparingId).toBeNull();
        if (operation === "取り消し") store.remove(path.id);
        else store.offer(other);
        if (operation === "同じ内容を再選択") store.offer(again);
        pending.release();
        await sending;
        expect(send, state().error ?? undefined).toHaveBeenCalledOnce();
        expectPlain(send.mock.calls[0]);
        expect(paths.checkRelationPathForChat).not.toHaveBeenCalled();
        expect(attachments.getState()).toMatchObject({
          attachment:
            operation === "取り消し"
              ? null
              : operation === "入れ替え"
                ? other
                : again,
          notices: operation === "取り消し" ? [] : [6],
          outcome: null,
        });
      },
    );
    it("受付済みの道を指定した新しい送信には本文だけを載せる", async () => {
      const send = stream();
      const options = { relationPath: path };
      attachments.getState().offer(path);
      await original.sendMessage(A, undefined, options);
      expect(attachments.getState().acceptedId).toBe(path.id);
      await original.sendMessage(B, undefined, options);
      expect(send).toHaveBeenCalledTimes(2);
      expectPlain(send.mock.calls[1], B);
      expect(paths.checkRelationPathForChat).toHaveBeenCalledOnce();
    });
    it("初回の準備前に外した道を再送に載せない", async () => {
      const send = stream();
      const store = attachments.getState();
      store.offer(path);
      store.remove(path.id);
      limitOnce(send);
      await original.sendMessage(A, undefined, { relationPath: path });
      await advance();
      expect(send).toHaveBeenCalledTimes(2);
      expectPlain(send.mock.calls[1]);
      expectPlain(send.mock.calls[0]);
      expect(attachments.getState().notices).toEqual([]);
    });
    function expectOriginalPath(call: unknown[]) {
      const request = JSON.stringify(call[0]);
      expect(request).toContain(path.shownText);
      expect(request).not.toContain(other.shownText);
    }
    it.each(["自動作成", "既存", "既存・選択なし"])(
      "%s の会話で受付後に道を入れ替えたら本文だけを再送する",
      async (mode) => {
        const send = stream();
        limitOnce(send);
        if (mode === "自動作成") withoutSession();
        const relationPath = mode === "自動作成" ? unbound : path;
        attachments.getState().offer(relationPath);
        await original.sendMessage(A, undefined, { relationPath });
        expect(state().activeSessionId).toBe(session.id);
        expect(state().isRateLimitRetryPending).toBe(true);
        expect(attachments.getState()).toMatchObject({
          attachment: null,
          acceptedId: path.id,
        });
        const next = mode === "既存・選択なし" ? null : other;
        if (next) attachments.getState().offer(next);
        await advance();
        expect(send).toHaveBeenCalledTimes(2);
        expectOriginalPath(send.mock.calls[0]);
        if (next) expectPlain(send.mock.calls[1]);
        else expectOriginalPath(send.mock.calls[1]);
        expect(attachments.getState()).toMatchObject({
          attachment: next,
          notices: [],
        });
      },
    );
    it.each(["道なし", "道の入れ替え"])(
      "%sで準備前に選んだ未定の道は、次の送信を止めて外し、調べ直せる",
      async (mode) => {
        const send = stream();
        const create = withoutSession();
        const pending = gate();
        vi.spyOn(
          runtime,
          "hasPendingCompletedTurnPersistence",
        ).mockReturnValueOnce(true);
        const waitForSend = vi
          .spyOn(runtime, "retryPendingCompletedTurns")
          .mockReturnValueOnce(pending.promise);
        const store = attachments.getState();
        const replace = mode === "道の入れ替え";
        if (replace) store.offer(unbound);
        const first = original.sendMessage(
          A,
          undefined,
          replace ? { relationPath: unbound } : undefined,
        );
        expect(waitForSend).toHaveBeenCalledOnce();
        expect(create).not.toHaveBeenCalled();
        const next = { ...other, target: unbound.target };
        store.offer(next);
        pending.release();
        await first;
        expect(create).toHaveBeenCalledOnce();
        expect(state().activeSessionId).toBe(session.id);
        expect(send).toHaveBeenCalledOnce();
        expectPlain(send.mock.calls[0]);
        expect(attachments.getState().attachment).toBe(next);
        send.mockClear();
        vi.mocked(toast.error).mockClear();
        const sendNext = () =>
          original.sendMessage(B, undefined, {
            relationPath: attachments.getState().attachment ?? undefined,
          });
        await sendNext();
        expect(send).not.toHaveBeenCalled();
        expect(paths.checkRelationPathForChat).not.toHaveBeenCalled();
        expect(attachments.getState()).toMatchObject({
          attachment: null,
          preparingId: null,
          notices: [9, 11],
        });
        expect(toast.error).not.toHaveBeenCalled();
        expect(state().error).toBeNull();
        await sendNext();
        expect(send).toHaveBeenCalledOnce();
        expectPlain(send.mock.calls[0], B);
      },
    );
    it("Agent でも会話未定の道は9と11で断り、一般のエラーを出さない", async () => {
      const send = stream();
      const agent = vi.spyOn(legacy, "runAgentLoop");
      attachments.getState().offer(unbound);
      await original.sendMessage(A, undefined, {
        overrideAgentMode: true,
        relationPath: unbound,
      });
      expect(attachments.getState()).toMatchObject({
        attachment: null,
        notices: [9, 11],
      });
      expect(agent).not.toHaveBeenCalled();
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(state().error).toBeNull();
      expect(state().messages).toEqual(history);
    });
    it("準備前に入れ替えた道には自動作成した会話を割り当てない", async () => {
      const send = stream();
      withoutSession();
      const next = { ...other, target: unbound.target };
      attachments.getState().offer(unbound);
      attachments.getState().offer(next);
      const before = attachments.getState();
      await original.sendMessage(A, undefined, { relationPath: unbound });
      expect(state().activeSessionId).toBe(session.id);
      expect(send).toHaveBeenCalledOnce();
      expectPlain(send.mock.calls[0]);
      expect(attachments.getState()).toBe(before);
    });
    it("道なしの会話作成中に選んだ未定の道は次の送信で作成先に添える", async () => {
      const send = stream();
      const pending = gate();
      const create = withoutSession().mockReturnValueOnce(
        pending.promise.then(() => session),
      );
      const sending = original.sendMessage(A);
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      attachments.getState().offer(unbound);
      pending.release();
      await sending;
      expect(send).toHaveBeenCalledOnce();
      expectPlain(send.mock.calls[0]);
      expect(paths.checkRelationPathForChat).not.toHaveBeenCalled();
      expect(attachments.getState().attachment).toEqual(path);
      await original.sendMessage(B, undefined, {
        relationPath: attachments.getState().attachment!,
      });
      expect(send).toHaveBeenCalledTimes(2);
      expectOriginalPath(send.mock.calls[1]);
      expect(attachments.getState().attachment).toBeNull();
    });
    it.each(["作成前", "別の会話", "停止後"])(
      "道なしの会話作成で%sの道は結び付けない",
      async (mode) => {
        stream();
        const pending = gate();
        const create = withoutSession().mockReturnValueOnce(
          pending.promise.then(() => session),
        );
        const selected =
          mode === "別の会話"
            ? { ...path, target: { ...path.target, sessionId: "s2" } }
            : unbound;
        if (mode === "作成前") attachments.getState().offer(selected);
        const sending = original.sendMessage(A);
        await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
        if (mode === "停止後") state().stopGeneration();
        if (mode !== "作成前") attachments.getState().offer(selected);
        const before = attachments.getState();
        pending.release();
        await sending;
        expect(attachments.getState()).toBe(before);
      },
    );
    it.each(["s1", null])(
      "会話の作成中に選んだ道は未定の時だけ作成先に結び付け、次に送れる（会話 %s）",
      async (sessionId) => {
        const send = stream();
        const pending = gate();
        const create = withoutSession().mockReturnValueOnce(
          pending.promise.then(() => session),
        );
        const next = { ...other, target: { ...other.target, sessionId } };
        const store = attachments.getState();
        store.offer(unbound);
        const sending = original.sendMessage(A, undefined, {
          relationPath: unbound,
        });
        await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
        expect(attachments.getState().preparingId).toBe(path.id);
        store.offer(next);
        pending.release();
        await sending;
        expect(state().activeSessionId).toBe(session.id);
        expect(send).toHaveBeenCalledOnce();
        expectOriginalPath(send.mock.calls[0]);
        const bound = { ...next, target: other.target };
        expect(attachments.getState()).toMatchObject({
          attachment: bound,
          target: bound.target,
          createdSessionId: null,
          preparingId: null,
          outcome: null,
          notices: [6],
        });
        vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
          async () => {
            expect(attachments.getState().preparingId).toBe(next.id);
            return { ...ok, ...bound };
          },
        );
        await original.sendMessage(B, undefined, {
          relationPath: attachments.getState().attachment!,
        });
        expect(send).toHaveBeenCalledTimes(2);
        const request = JSON.stringify(send.mock.calls[1][0]);
        expect(request).toContain(other.shownText);
        expect(request).not.toContain(path.shownText);
        expect(attachments.getState().attachment).toBeNull();
      },
    );
    function pauseCheck() {
      const started = gate();
      const pending = gate();
      vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
        async () => {
          started.release();
          await pending.promise;
          return ok;
        },
      );
      return { started: started.promise, release: pending.release };
    }
    async function stopDuringCheck() {
      const check = pauseCheck();
      attachments.getState().offer(path);
      const first = original.sendMessage(A, undefined, { relationPath: path });
      await check.started;
      state().stopGeneration();
      return async () => {
        check.release();
        await first;
      };
    }
    it.each([false, true])(
      "停止した確認が次の開始後に戻っても次の準備と受付を奪わない（次は本文のみ %s）",
      async (plain) => {
        const send = stream();
        const finishFirst = await stopDuringCheck();
        const started = gate();
        const pending = gate();
        const refresh = state().refreshContextLayers;
        useChatStore.setState({
          refreshContextLayers: vi
            .fn(refresh)
            .mockImplementationOnce(async (opts) => {
              started.release();
              await pending.promise;
              return plain ? null : refresh(opts);
            }),
        });
        if (plain) limitOnce(send);
        const second = original.sendMessage(B, undefined, {
          relationPath: path,
        });
        await started.promise;
        await finishFirst();
        const preparing = attachments.getState();
        pending.release();
        await second;
        expect(send).toHaveBeenCalledOnce();
        if (plain) {
          expectPlain(send.mock.calls[0], B);
          expect(attachments.getState().attachment).toEqual(path);
          await advance();
          expect(send).toHaveBeenCalledTimes(2);
          expectPlain(send.mock.calls[1], B);
          expect(attachments.getState().attachment).toEqual(path);
        } else {
          expectOriginalPath(send.mock.calls[0]);
          expect(attachments.getState().attachment).toBeNull();
        }
        expect(preparing).toMatchObject({
          preparingId: path.id,
          outcome: null,
        });
      },
    );
    it("停止後に入れ替えた道を古い指定で送り直しても本文だけを送る", async () => {
      const send = stream();
      const finishFirst = await stopDuringCheck();
      attachments.getState().offer(other);
      await original.sendMessage(B, undefined, { relationPath: path });
      await finishFirst();
      expect(send).toHaveBeenCalledOnce();
      expectPlain(send.mock.calls[0], B);
      expect(paths.checkRelationPathForChat).toHaveBeenCalledOnce();
      expect(attachments.getState().attachment).toEqual(other);
    });
    it.each(["移動後", "移動前"])(
      "確認中の%sに選んだ道は終了時に移動先と照合する",
      async (order) => {
        const send = stream();
        const check = pauseCheck();
        const store = attachments.getState();
        const target = { ...path.target, sessionId: "s2" };
        const after = order === "移動後";
        const next = after ? { ...other, target } : other;
        store.offer(path);
        const sending = original.sendMessage(A, undefined, {
          relationPath: path,
        });
        await check.started;
        if (after) store.syncTarget(target);
        store.offer(next);
        if (!after) store.syncTarget(target);
        const preparing = attachments.getState();
        check.release();
        await sending;
        expect(preparing).toMatchObject({
          preparingId: path.id,
          pendingTarget: target,
          attachment: next,
        });
        expect(send).toHaveBeenCalledOnce();
        expect(attachments.getState()).toMatchObject({
          preparingId: null,
          pendingTarget: null,
          attachment: after ? next : null,
          notices: after ? [6] : [],
        });
      },
    );
    it("確認中に選んだ道を残し、作成先に本文だけを再送する", async () => {
      const send = stream();
      limitOnce(send);
      withoutSession();
      const check = pauseCheck();
      const store = attachments.getState();
      store.offer(unbound);
      const sending = original.sendMessage(A, undefined, {
        relationPath: unbound,
      });
      await check.started;
      store.offer(other);
      const preparing = attachments.getState();
      check.release();
      await sending;
      expect(preparing.preparingId).toBe(path.id);
      expect(attachments.getState()).toMatchObject({
        attachment: other,
        preparingId: null,
        acceptedId: null,
        notices: [6],
        outcome: null,
      });
      await advance();
      expect(send).toHaveBeenCalledTimes(2);
      expectOriginalPath(send.mock.calls[0]);
      expectPlain(send.mock.calls[1]);
      expect(attachments.getState()).toMatchObject({
        attachment: other,
        notices: [6],
        outcome: null,
      });
    });
    it("道を指定しない送信では選択と知らせに触れない", async () => {
      const send = stream();
      attachments.getState().offer(path);
      attachments.getState().offer(other);
      const before = attachments.getState();
      await original.sendMessage(A);
      expect(send).toHaveBeenCalledOnce();
      expectPlain(send.mock.calls[0]);
      expect(send.mock.calls[0][0]).toEqual([
        { role: "system", content: "system" },
        ...history.map(({ role, content }) => ({ role, content })),
        { role: "user", content: A },
      ]);
      expect(paths.checkRelationPathForChat).not.toHaveBeenCalled();
      expect(attachments.getState()).toBe(before);
    });
    it("Codex では今の場面で通っても最新の Phase が不明なら道を送らない", async () => {
      const send = setup().mockReset();
      readPath();
      const previous = usePhaseStore.getState();
      const { activeSceneId, chatScope, scopeAnchorId } = state();
      restores.push(
        () => usePhaseStore.setState(previous, true),
        () => {
          act(() =>
            useChatStore.setState({ activeSceneId, chatScope, scopeAnchorId }),
          );
        },
      );
      const scope = {
        activeSceneId: "now",
        chatScope: "codex" as const,
        scopeAnchorId: "entry-a",
      };
      useChatStore.setState(scope);
      usePhaseStore.setState({
        resolutionMode: "reading",
        projectResolutionModeMissing: false,
        sceneTimeIndex: {
          ...previous.sceneTimeIndex,
          readingOrder: new Map([
            ["now", 0],
            ["later", 1],
          ]),
        },
      });
      vi.mocked(phases.listPhasesByEntryIds).mockResolvedValue([
        {
          id: "future",
          entryId: "entry-b",
          anchorNodeId: "later",
          contextModeOverride: "unknown",
          summaryOverride: null,
          contentOverride: null,
          label: "",
          version: 1,
          createdAt: "",
          updatedAt: "",
        },
      ]);
      const attachment = { ...path, target: { ...path.target, ...scope } };
      expect(
        await paths.checkRelationPathForChat({
          projectId: "p",
          anchor: { kind: "scene", sceneId: "now" },
          temporalResolution: {
            sceneTimeIndex: usePhaseStore.getState().sceneTimeIndex,
            resolutionMode: "reading",
          },
          entryIds: path.entryIds,
          shown: attachment,
        }),
      ).toMatchObject({ kind: "ok", shownText: path.shownText });
      attach(attachment);
      render(<ChatPanel />);
      type(A);
      await sendClick();
      expect(send).not.toHaveBeenCalled();
      expect(accepted).not.toHaveBeenCalled();
      expect(attachments.getState().notices).toEqual([8, 11]);
      expect(editor().getText()).toBe(A);
    });
    it("再送の受付前に Agent の確認で断った時も本文を復元する", async () => {
      const send = await retry();
      const agent = vi.spyOn(legacy, "runAgentLoop");
      vi.mocked(paths.checkRelationPathForChat).mockResolvedValueOnce({
        kind: "unavailable",
      });
      const resend = vi.fn<typeof original.sendMessage>(
        (text, instruction, options) =>
          original.sendMessage(text, instruction, {
            ...options,
            overrideAgentMode: true,
          }),
      );
      act(() => useChatStore.setState({ sendMessage: resend }));
      await advance();
      expect(resend).toHaveBeenCalledOnce();
      await act(async () => {
        await resend.mock.results[0].value;
      });
      expect(vi.mocked(planner.prepareTurn).mock.lastCall?.[0].mode).toBe(
        "agent",
      );
      expect(attachments.getState().notices).toEqual([10, 11]);
      expect(agent).not.toHaveBeenCalled();
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      expect(restore).toHaveBeenCalledExactlyOnceWith("s1", { text: A });
      expect(editor().getText()).toBe(A);
    });
    it.each(["Web 検索", "再生成", "続行", "続行（通知あり）"])(
      "%s の送信文に前回の道も次の道も含めない",
      async (entry) => {
        setup().mockRestore();
        const { sent } = observeDispatch();
        attachments.getState().offer(path);
        await original.sendMessage(A, undefined, { relationPath: path });
        expect(JSON.stringify(sent[0])).toContain(path.shownText);
        attachments.getState().offer(other);
        useChatStore.setState({
          messages: history,
          lastSystemPrompt: path.shownText,
        });
        if (entry === "Web 検索") {
          state().setRagEnabled(true);
          await original.sendMessage(B, undefined, { relationPath: other });
          expect(sent[1]?.webSearch).toBeTruthy();
          expect(attachments.getState().notices).toEqual([12]);
        } else if (entry === "再生成") {
          await state().regenerate(history[1].id);
          expect(JSON.stringify(sent[1])).toContain(history[0].content);
        } else {
          notifications.enabled = entry === "続行（通知あり）";
          restores.push(() => {
            notifications.enabled = false;
          });
          vi.spyOn(notify, "notifyAgentRun").mockResolvedValue("recorded");
          const send = vi.fn(original.sendMessage);
          useChatStore.setState({
            sendMessage: send,
            agentContinuation: { sessionId: "s1", reason: "limit" },
          });
          await state().continueAgentRun();
          expect("interruptedContinuation" in send.mock.calls[0][2]!).toBe(
            notifications.enabled,
          );
          expect(state().agentContinuation).toBeNull();
        }
        expect(sent, state().error ?? undefined).toHaveLength(2);
        expect(JSON.stringify(sent[1])).not.toMatch(
          /甲と乙|丙と丁|entry-[ab]|relationPath/,
        );
        expect(paths.checkRelationPathForChat).toHaveBeenCalledOnce();
        expect(attachments.getState().attachment).toEqual(other);
      },
    );
    it("再生成・続行・コピー・比較用の文とプレビューには選択中の道を使わない", async () => {
      setup();
      attachments.getState().offer(path);
      const send = vi.fn(async () => {});
      useChatStore.setState({
        sendMessage: send,
        agentContinuation: { sessionId: "s1", reason: "limit" },
        refreshContextLayers: original.refreshContextLayers,
        lastSystemPrompt: path.shownText,
      });
      await state().regenerate(history[1].id);
      await state().continueAgentRun();
      expect(send).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(send.mock.calls)).not.toMatch(
        /relationPath|甲と乙|entry-a/,
      );
      const copy = await state().buildPromptForCopy(A);
      const preview = await state().buildPreviewPrompt();
      expect(copy).toContain("system");
      expect(preview?.prompt).toBe("system");
      expect(copy).not.toContain(path.shownText);
      expect(paths.checkRelationPathForChat).not.toHaveBeenCalled();
    });
  }
  it("道なしの再送でも文脈の失敗を通知する", async () => {
    const send = setup(transport);
    await wait(send);
    vi.mocked(toast.error).mockClear();
    vi.mocked(planner.prepareTurn).mockRejectedValueOnce(
      new CodexContextReadError(),
    );
    await advance();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      i18next.t("common.error"),
    );
    expect(state().error).toBeTruthy();
    expect(editor().getText()).toBe(A);
  });
  it.each(["停止", "会話を変更", "待つ間に変更"])(
    "%s の時は再送しない",
    async (method) => {
      const send = await retry();
      const pending = gate();
      vi.mocked(paths.checkRelationPathForChat).mockReturnValueOnce(
        pending.promise.then(() => ({ kind: "hidden" as const })),
      );
      if (method !== "待つ間に変更") await advance();
      if (method === "停止") await stop();
      else move("s2");
      await act(async () => pending.release());
      await advance();
      expect(send).toHaveBeenCalledOnce();
      expect(restore).toHaveBeenCalledExactlyOnceWith("s1", { text: A });
      expect(toast.error).not.toHaveBeenCalled();
      expect(attachments.getState().notices).toEqual([]);
      if (method === "停止") expect(editor().getText()).toBe(A);
      else {
        expect(saved()).toBe(A);
        expect(editor().isEmpty).toBe(true);
      }
    },
  );
  it.each([
    "保存中",
    "未確認",
    "確認中に保存完了",
    "確認中に保存開始",
    "確認中に保存開始と完了",
  ])(
    "初回に項目の除外が%sなら10と11で止めて入力と選択を保つ",
    async (operation) => {
      const send = setup(transport).mockReset();
      attach();
      const id = path.entryIds[1];
      if (operation === "未確認") {
        markEntryUnverified(id);
        restores.push(() => clearEntryUnverified(id));
      } else if (operation.startsWith("確認中に保存開始")) {
        vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
          async () => {
            const finish = beginEntryExclusion(id);
            restores.push(finish);
            if (operation.endsWith("完了")) finish();
            return ok;
          },
        );
      } else {
        const finish = beginEntryExclusion(id);
        restores.push(finish);
        if (operation === "確認中に保存完了")
          vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
            async () => {
              finish();
              return ok;
            },
          );
      }
      render(<ChatPanel />);
      type(A);
      await sendClick();
      expect(send).not.toHaveBeenCalled();
      expect(accepted).not.toHaveBeenCalled();
      expect(attachments.getState()).toMatchObject({
        attachment: path,
        notices: [10, 11],
        preparingId: null,
      });
      expect(editor().getText()).toBe(A);
      expect(state().messages).toEqual(history);
      expect(state().error).toBeNull();
      expect(toast.error).not.toHaveBeenCalled();
      expect(chatApi.addMessage).not.toHaveBeenCalled();
      expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
    },
  );
  describe.each([false, true])("時期の除外（再送 %s）", (resend) => {
    it.each(["保存中", "未確認", "確認中に保存完了"])(
      "一覧から読み直す時期が%sなら10と11で止める",
      async (operation) => {
        const send = resend ? await retry() : setup(transport).mockReset();
        readPath();
        const id = "phase-b";
        if (operation === "未確認") {
          markPhaseUnverified(id);
          restores.push(() => clearPhaseUnverified(id));
        }
        const finish = operation === "未確認" ? null : beginPhaseExclusion(id);
        if (finish) restores.push(finish);
        vi.mocked(phases.listPhasesByEntryIds).mockImplementation(async () => {
          if (operation === "確認中に保存完了") finish?.();
          return [
            {
              id,
              entryId: "entry-b",
              anchorNodeId: null,
              contextModeOverride: null,
              summaryOverride: null,
              contentOverride: null,
              label: "",
              version: 1,
              createdAt: "",
              updatedAt: "",
            },
          ];
        });
        if (resend) await advance();
        else {
          attach();
          render(<ChatPanel />);
          type(A);
          await sendClick();
        }
        expect(phases.listPhasesByEntryIds).toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(resend ? 1 : 0);
        expect(attachments.getState().notices).toEqual([10, 11]);
        expect(editor().getText()).toBe(A);
        expect(state().isRateLimitRetryPending).toBe(false);
        expect(state().messages).toEqual(history);
        expect(toast.error).not.toHaveBeenCalled();
      },
    );
  });
  it.each([false, true])(
    "時期の一覧が未確認なら10と11で止める（再送 %s）",
    async (resend) => {
      const send = resend ? await retry() : setup(transport).mockReset();
      const entryId = path.entryIds[1];
      // 作成後の読み戻しを確認できないと、その項目の時期の一覧が未確認になる。
      vi.spyOn(phases, "createPhase").mockRejectedValueOnce(
        new PhaseEntryWriteUnverifiedError("new", 1, new Error("read")),
      );
      restores.push(() => clearUnverifiedPhaseList(entryId));
      await expect(
        usePhaseStore.getState().createPhase({ entryId, label: "時期" }),
      ).rejects.toBeInstanceOf(PhaseEntryWriteUnverifiedError);
      if (resend) await advance();
      else {
        attach();
        render(<ChatPanel />);
        type(A);
        await sendClick();
      }
      expect(paths.checkRelationPathForChat).toHaveBeenCalledTimes(
        resend ? 2 : 1,
      );
      expect(send).toHaveBeenCalledTimes(resend ? 1 : 0);
      expect(attachments.getState().notices).toEqual([10, 11]);
      expect(editor().getText()).toBe(A);
      expect(state().isRateLimitRetryPending).toBe(false);
      expect(state().messages).toEqual(history);
      expect(toast.error).not.toHaveBeenCalled();
      expect(state().error).toBeNull();
    },
  );
  describe.each(transport === "http" ? [false, true] : [false])(
    "初回（agent %s）",
    (agentMode) => {
      it.each([
        ["hidden", "入れ替え"],
        ["changed", "入れ替え"],
        ["missing", "入れ替え"],
        ["hidden", "入れ替えて外す"],
      ] as const)(
        "最初の判定が %s で確認中に%sなら、11だけを知らせて入力を保つ",
        async (kind, operation) => {
          const send = setup(transport).mockReset();
          const agent = vi.spyOn(legacy, "runAgentLoop");
          useChatStore.setState({ agentMode });
          attach();
          vi.mocked(paths.checkRelationPathForChat).mockImplementationOnce(
            async () => {
              const store = attachments.getState();
              store.offer(other);
              if (operation === "入れ替えて外す") store.remove(other.id);
              return kind === "changed"
                ? { ...ok, kind, shownText: "甲と乙は兄弟。" }
                : { kind };
            },
          );
          render(<ChatPanel />);
          type(A);
          await sendClick();
          await act(async () => vi.dynamicImportSettled());
          expect(paths.checkRelationPathForChat).toHaveBeenCalledOnce();
          expect(attachments.getState()).toMatchObject({
            attachment: operation === "入れ替え" ? other : null,
            preparingId: null,
            notices: [11],
          });
          expect(toast.error).not.toHaveBeenCalled();
          expect(state().error).toBeNull();
          expect(accepted).not.toHaveBeenCalled();
          expect(send).not.toHaveBeenCalled();
          expect(agent).not.toHaveBeenCalled();
          expect(mastraMocks.start).not.toHaveBeenCalled();
          expect(editor().getText()).toBe(A);
          expect(state().messages).toEqual(history);
          expect(chatApi.addMessage).not.toHaveBeenCalled();
          expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
        },
      );
      it.each(["hidden", "changed", "missing", "unavailable"] as const)(
        "最初の判定が %s なら受付・送信・保存をせず入力を保つ",
        async (kind) => {
          // Mastra の回を実際に作る前提にし、受付の前の判定で止まって開始に届かないことを確かめる。
          mastraTurnEngine.enabled = true;
          const send = setup(transport).mockReset();
          const agent = vi.spyOn(legacy, "runAgentLoop");
          useChatStore.setState({ agentMode });
          attach();
          const read = readPath();
          if (kind === "unavailable")
            read.mockRejectedValueOnce(new Error("read"));
          else if (kind === "missing") read.mockResolvedValueOnce([]);
          else
            read.mockResolvedValueOnce(
              path.entryIds.map((id, i) => ({
                id,
                name: i ? "丙" : "甲",
                projectId: "p",
                contextMode: i && kind === "hidden" ? "hidden" : "mentioned",
                content: "",
                summary: null,
                type: "character",
              })) as never,
            );
          render(<ChatPanel />);
          type(A);
          await sendClick();
          await act(async () => vi.dynamicImportSettled());
          expect(accepted).not.toHaveBeenCalled();
          expect(send).not.toHaveBeenCalled();
          expect(editor().getText()).toBe(A);
          expect(state().messages).toEqual(history);
          expect(chatApi.addMessage).not.toHaveBeenCalled();
          expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
          expect(read).toHaveBeenCalledWith("p", path.entryIds);
          expect(vi.mocked(planner.prepareTurn).mock.lastCall?.[0].mode).toBe(
            agentMode ? "agent" : "chat",
          );
          expect(agent).not.toHaveBeenCalled();
          expect(mastraMocks.start).not.toHaveBeenCalled();
          expect(attachments.getState().notices).toEqual(
            {
              hidden: [8, 11],
              changed: [7],
              missing: [9, 11],
              unavailable: [10, 11],
            }[kind],
          );
          if (kind === "changed")
            expect(attachments.getState().attachment?.shownText).toContain(
              "丙",
            );
        },
      );
    },
  );
});

function holdRetryAcceptance() {
  const pending = gate();
  vi.mocked(getProject).mockReturnValueOnce(
    pending.promise.then(() => project),
  );
  return pending;
}

it("A1 再送待ちには送信の前に停止が一つある", async () => {
  await wait(setup());
  const button = screen.getByTestId("chat-stop");
  const send = screen.getByTestId("chat-send");
  expect(button.compareDocumentPosition(send)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  type(B);
  expect(send).toBeEnabled();
});

it("A2 通常は停止がなく、配信中は停止だけがある", async () => {
  setup().mockResolvedValue(() => {});
  render(<ChatPanel />);
  expect(screen.queryByTestId("chat-stop")).toBeNull();
  type(A);
  await sendClick();
  expect(state().isStreaming).toBe(true);
  expect(state().isRateLimitRetryPending).toBe(false);
  expect(screen.getAllByTestId("chat-stop")).toHaveLength(1);
  expect(screen.queryByTestId("chat-send")).toBeNull();
});

it("A3 再送時刻後の受付待ちでも停止は一つだけ", async () => {
  await wait(setup());
  const pending = holdRetryAcceptance();
  try {
    await advance();
    expect(state().isRateLimitRetryPending).toBe(true);
    expect(state().isStreaming).toBe(true);
    expect(screen.getAllByTestId("chat-stop")).toHaveLength(1);
    expect(screen.queryByTestId("chat-send")).toBeNull();
  } finally {
    await act(async () => pending.release());
  }
}, 30_000);

it("A4 停止ボタンで元の文を戻し、10 秒後も再送しない", async () => {
  const original = state().stopGeneration;
  const spy = vi.fn(original);
  restores.push(() => {
    act(() => useChatStore.setState({ stopGeneration: original }));
  });
  useChatStore.setState({ stopGeneration: spy });
  const send = setup();
  await wait(send);
  fireEvent.click(screen.getByTestId("chat-stop"));
  expect(spy).toHaveBeenCalledOnce();
  expect(state().isRateLimitRetryPending).toBe(false);
  expect(screen.queryByTestId("chat-stop")).toBeNull();
  await advance();
  expect(editor().view.dom).toHaveFocus();
  expect(editor().getText()).toBe(A);
  expect(send).toHaveBeenCalledOnce();
});

describe.each(["http", "cli"] as const)("再送の取り消し（%s）", (transport) => {
  it.each(["Escape", "停止の口", "agentMode"])(
    "%s で元の欄へ戻す",
    async (method) => {
      const send = setup(transport);
      await wait(send);
      if (method === "agentMode")
        act(() => useChatStore.setState({ agentMode: true }));
      if (method === "停止の口") await stop();
      else
        await act(async () => {
          editor().commands.keyboardShortcut("Escape");
        });
      await advance();
      expect(send).toHaveBeenCalledOnce();
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(editor().getText()).toBe(A);
      expect(state().isRateLimitRetryPending).toBe(false);
      expect(chatApi.addMessage).not.toHaveBeenCalled();
    },
  );
  it("429 の再送が成功したら作者の行は一件だけ保存する", async () => {
    const send = setup(transport);
    await wait(send);
    expect(chatApi.addMessage).not.toHaveBeenCalled();
    await advance();
    expect(send).toHaveBeenCalledTimes(2);
    await act(async () => {
      send.mock.lastCall![2].onTextDelta("返事");
      send.mock.lastCall![2].onDone({ stopReason: "end_turn" });
    });
    expect(
      vi.mocked(chatApi.addMessage).mock.calls.map((call) => call.slice(0, 3)),
    ).toEqual([
      ["s1", "user", A],
      ["s1", "assistant", "返事"],
    ]);
  });
  it("受付後の停止で利用者の行を保存する", async () => {
    const send = setup(transport);
    await wait(send);
    await advance();
    expect(send).toHaveBeenCalledTimes(2);
    await stop();
    expect(chatApi.addMessage).toHaveBeenCalledExactlyOnceWith(
      "s1",
      "user",
      A,
      expect.anything(),
    );
    expect(editor().getText()).toBe("");
    expect(state().isRateLimitRetryPending).toBe(false);
  });
});

describe("再送処理の読込み", () => {
  afterEach(async () => {
    // 次の doMock を登録する前に解除を反映する。
    vi.doUnmock("@/application/chat/chatRateLimitRetryRun");
    await import("@/application/chat/chatRateLimitRetryRun");
  });

  it.each([
    "停止",
    "会話",
    "project-load",
    "window-close",
    "新規送信",
  ] as const)("読込み中の%sを完了後も反映する", async (boundary) => {
    const pending = gate();
    const loading = vi.fn();
    vi.doMock("@/application/chat/chatRateLimitRetryRun", async (original) => {
      loading();
      await pending.promise;
      if (boundary === "新規送信") throw new Error("load");
      return original();
    });
    const send = setup();
    await wait(send);
    try {
      await vi.waitFor(() => expect(loading).toHaveBeenCalledOnce());
      expect(state().isRateLimitRetryPending).toBe(true);
      if (boundary === "停止") await stop();
      else if (boundary === "会話") {
        move("s2");
        expect(editor().isEmpty).toBe(true);
        expect(saved()).toBe(A);
        move("s1");
      } else if (boundary === "新規送信") {
        type(B);
        await sendClick();
      } else {
        if (boundary === "window-close") cleanup();
        await act(async () => {
          leases.push(await acquire(boundary));
        });
        if (boundary === "window-close") expect(saved()).toBe(A);
      }
      expect(state().isRateLimitRetryPending).toBe(false);
    } finally {
      pending.release();
      await vi.dynamicImportSettled();
    }
    await advance();
    expect(send).toHaveBeenCalledTimes(boundary === "新規送信" ? 2 : 1);
    if (boundary !== "window-close") expect(editor().getText()).toBe(A);
    expect(state().error).toBeNull();
  });

  it.each([9_999, 10_000])(
    "%i ms で読込みを終え、予約時刻で送信を判定する",
    async (ms) => {
      const pending = gate();
      // 読込みの進み方に依らず判定するため、実 module の読込みと、
      // 読込み後の続きが走ったことを合図で待つ。
      const loaded = gate();
      const created = gate();
      vi.doMock(
        "@/application/chat/chatRateLimitRetryRun",
        async (original) => {
          // 実 module は先に読み、解放後に残る待ちを microtask だけにする。
          const module =
            await original<
              typeof import("@/application/chat/chatRateLimitRetryRun")
            >();
          loaded.release();
          await pending.promise;
          return {
            ...module,
            createRetryRun: (
              ...args: Parameters<typeof module.createRetryRun>
            ) => {
              const run = module.createRetryRun(...args);
              created.release();
              return run;
            },
          };
        },
      );
      const send = setup();
      await wait(send);
      await loaded.promise;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        pending.release();
        if (ms < 10_000) await created.promise;
        else await vi.dynamicImportSettled();
      });
      expect(send).toHaveBeenCalledOnce();
      await advance(1);
      if (ms < 10_000) {
        expect(send).toHaveBeenCalledTimes(2);
      } else {
        expect(send).toHaveBeenCalledOnce();
        expect(state().error).toBe("429");
        expect(editor().getText()).toBe(A);
      }
    },
  );

  it("読込み失敗で 429 を表示し本文を一度戻す", async () => {
    vi.doMock("@/application/chat/chatRateLimitRetryRun", () => {
      throw new Error("load");
    });
    const send = setup();
    await submit(send);
    await rateLimit(send);
    await act(async () => vi.dynamicImportSettled());
    expect(state().error).toBe("429");
    expect(state().isRateLimitRetryPending).toBe(false);
    expect(state().messages).toEqual(history);
    expect(editor().getText()).toBe(A);
    await advance();
    expect(send).toHaveBeenCalledOnce();
  });
});

it("返答中の pagehide と再表示で前の本文を下書きから読む", async () => {
  const send = setup();
  await wait(send);
  type(B);
  await sendClick();
  expect(state().isStreaming).toBe(true);
  fireEvent(window, new Event("pagehide"));
  expect(saved()).toBe(A);
  cleanup();
  render(<ChatPanel />);
  expect(editor().getText()).toBe(A);
  await advance();
  expect(send).toHaveBeenCalledTimes(2);
});
it.each([B, A])("受付を見送った %s と戻す文を順に並べる", async (text) => {
  const send = setup();
  await wait(send);
  type(text);
  vi.mocked(getProject).mockRejectedValueOnce(new Error("project"));
  await sendClick();
  expect(editor().getText()).toBe(`${A}\n\n${text}`);
  expect(saved()).toBe(editor().getText());
  expect(state().messages).toEqual(history);
  await advance();
  expect(send).toHaveBeenCalledOnce();
});
it("受付待ちの pagehide で欄と戻す文を一緒に保存する", async () => {
  const send = setup();
  await wait(send);
  type(B);
  const pending = gate();
  vi.mocked(getProject).mockReturnValueOnce(
    pending.promise.then(() => project),
  );
  await sendClick();
  fireEvent(window, new Event("pagehide"));
  const draft = saved();
  expect(editor().getText()).toBe(B);
  await act(async () => pending.release());
  expect(draft).toBe(`${A}\n\n${B}`);
  expect(editor().getText()).toBe(A);
});
it("欄を破棄した後の静止で元の鍵に保存する", async () => {
  const send = setup();
  await wait(send);
  type(B);
  cleanup();
  leases.push(await acquire("window-close"));
  expect(saved()).toBe(`${A}\n\n${B}`);
  render(<ChatPanel />);
  expect(editor().getText()).toBe(saved());
});
it("新しい CLI の受付後の応答なしで両方の本文を一つずつ戻す", async () => {
  const send = setup("cli");
  await wait(send);
  type(B);
  await sendClick();
  expect(send.mock.lastCall![0].prompt).not.toContain(A);
  await act(async () => {
    send.mock.lastCall![2].onError("ENOENT");
  });
  expect(state().messages).toEqual(history);
  expect(editor().getText().split("\n\n").sort()).toEqual([A, B]);
});
it.each([
  "narrative-snapshot",
  "audit-export",
  "window-close",
  "workspace-restore",
  "workspace-open",
  "data-delete",
] as const)("%s の入口で戻す", async (reason) => {
  const send = setup();
  await wait(send);
  await act(async () => {
    leases.push(await acquire(reason));
  });
  await advance();
  expect(send).toHaveBeenCalledOnce();
  expect(editor().getText()).toBe(A);
});
it.each(["予約後", "予約前"])(
  "%s の作品切り替えの保存中に再送時刻を迎える",
  async (timing) => {
    const send = setup();
    const drain = gate();
    const flushing = gate();
    off.push(
      registerQuiescenceProvider({
        id: createQuiescenceProviderId("retry-writer"),
        stage: "autosave",
        flush: () => {
          flushing.release();
          return drain.promise;
        },
      }),
    );
    if (timing === "予約後") {
      await wait(send);
      await advance(9_999);
    }
    const switching = acquire("project-load");
    await flushing.promise;
    if (timing === "予約前") await wait(send);
    await advance(timing === "予約後" ? 2 : 10_001);
    if (timing === "予約前") vi.useRealTimers();
    drain.release();
    // 切替の準備中に新しい回が始まれば、429 で終了済みでも切替は断る。
    if (timing === "予約前")
      await expect(switching).rejects.toThrow(StrictQuiescenceError);
    else leases.push(await switching);
    expect(send).toHaveBeenCalledOnce();
    expect(editor().getText()).toBe(A);
  },
);
it.each(["workspace", "tree", "loaded", "lease", "再送の受付見送り"])(
  "再送の宛先と受付を照合する（%s）",
  async (boundary) => {
    const send = setup();
    await wait(send);
    act(() => {
      if (boundary === "workspace")
        setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 2 });
      if (boundary === "tree") useTreeStore.setState({ projectId: "q" });
      if (boundary === "loaded")
        useProjectStore.setState({ currentProjectId: "q" });
      if (boundary === "lease")
        leases.push(acquireQuiescenceLease("project-load"));
      if (boundary === "再送の受付見送り")
        vi.mocked(getProject).mockRejectedValueOnce(new Error("project"));
    });
    await advance();
    expect(send).toHaveBeenCalledOnce();
    expect(editor().getText()).toBe(A);
    expect(state().isRateLimitRetryPending).toBe(false);
  },
);
it.each(["project-load", "workspace-open"] as const)(
  "再送の受付通知から %s の保存を待つ間は元の送信だけを数える",
  async (reason) => {
    const send = setup();
    await wait(send);
    const drain = gate();
    const flush = vi.fn(() => drain.promise);
    off.push(
      registerQuiescenceProvider({
        id: createQuiescenceProviderId("retry-accept"),
        stage: "autosave",
        flush,
      }),
    );
    let switching: Promise<QuiescenceLease> | undefined;
    off.push(
      useChatStore.subscribe((next, prev) => {
        if (prev.isRateLimitRetryPending && !next.isRateLimitRetryPending)
          switching = acquire(reason);
      }),
    );
    await advance();
    try {
      expect(flush).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(editor().getText()).toBe(A);
    } finally {
      drain.release();
      if (switching) leases.push(await switching);
    }
    expect(send).toHaveBeenCalledOnce();
  },
);

it.each(["desktop", "phone"])(
  "%s の初回受付前の 429 で同じ送信の文を一度保つ",
  async (surface) => {
    const send = setup().mockReset();
    vi.mocked(state().refreshContextLayers).mockRejectedValueOnce(
      new Error("429"),
    );
    vi.useFakeTimers();
    if (surface === "phone") {
      render(<Phone />);
      phoneType(A);
      await phoneSend();
    } else {
      render(<ChatPanel />);
      type(A);
      await sendClick();
    }
    expect(state().isRateLimitRetryPending).toBe(true);
    await stop();
    await advance();
    expect(send).not.toHaveBeenCalled();
    if (surface === "phone") expect(screen.getByRole("textbox")).toHaveValue(A);
    else expect(editor().getText()).toBe(A);
  },
);

it("再送の受付前の 429 は次の札が本文を持つ", async () => {
  const send = setup();
  await wait(send);
  vi.mocked(state().refreshContextLayers).mockRejectedValueOnce(
    new Error("429"),
  );
  await advance();
  expect(state().isRateLimitRetryPending).toBe(true);
  expect(editor().isEmpty).toBe(true);
  await stop();
  expect(editor().getText()).toBe(A);
});
it.each(["停止", "project-load"])("再送前の読込み中の %s", async (method) => {
  const send = setup();
  await wait(send);
  const pending = gate();
  vi.mocked(getProject).mockReturnValueOnce(
    pending.promise.then(() => project),
  );
  await advance();
  expect(
    runtime.coordinator.current(state().activeSessionId)?.transportStarted,
  ).toBe(false);
  if (method === "停止") await stop();
  else
    await act(async () => {
      leases.push(await acquire("project-load"));
    });
  await act(async () => pending.release());
  expect(send).toHaveBeenCalledOnce();
  expect(editor().getText()).toBe(A);
});
it("受付のための保存待ちを抜けるときにも停止を反映する", async () => {
  const send = setup();
  await wait(send);
  const pending = gate();
  vi.spyOn(runtime, "hasPendingCompletedTurnPersistence").mockReturnValueOnce(
    true,
  );
  const retry = vi
    .spyOn(runtime, "retryPendingCompletedTurns")
    .mockReturnValueOnce(pending.promise);
  await advance();
  expect(retry).toHaveBeenCalledOnce();
  await stop();
  await act(async () => pending.release());
  expect(send).toHaveBeenCalledOnce();
  expect(editor().getText()).toBe(A);
});
it("初回の読込み中に停止した本文は欄にある", async () => {
  const send = setup().mockReset();
  const pending = gate();
  vi.mocked(getProject).mockReturnValueOnce(
    pending.promise.then(() => project),
  );
  render(<ChatPanel />);
  type(A);
  await sendClick();
  await stop();
  await act(async () => pending.release());
  expect(send).not.toHaveBeenCalled();
  expect(editor().getText()).toBe(A);
});
it.each([1, 2])("%i 回目の onError の同期通知から停止する", async (attempt) => {
  const send = setup();
  await submit(send);
  if (attempt === 2) {
    await rateLimit(send);
    await advance();
  }
  const timer = vi.spyOn(globalThis, "setTimeout").mockClear();
  const unsubscribe = useChatStore.subscribe((next, prev) => {
    if (prev.streamingDraft && !next.streamingDraft) {
      unsubscribe();
      getActiveTurnStopper()!.stop();
    }
  });
  off.push(unsubscribe);
  await rateLimit(send);
  expect(timer.mock.calls.some(([, ms]) => ms === 10_000)).toBe(false);
  await advance();
  expect(send).toHaveBeenCalledTimes(attempt);
  expect(editor().getText()).toBe(A);
  expect(state().messages).toEqual(history);
});
it.each([1, 2])(
  "%i 回目の送信 Promise の 429 の同期通知から停止する",
  async (attempt) => {
    const send = setup().mockRejectedValue(new Error("429"));
    render(<ChatPanel />);
    type(A);
    vi.useFakeTimers();
    const unsubscribe = useChatStore.subscribe((next, prev) => {
      if (
        send.mock.calls.length === attempt &&
        prev.streamingDraft &&
        !next.streamingDraft
      ) {
        unsubscribe();
        getActiveTurnStopper()!.stop();
      }
    });
    off.push(unsubscribe);
    await sendClick();
    if (attempt === 2) await advance();
    await advance();
    expect(send).toHaveBeenCalledTimes(attempt);
    expect(editor().getText()).toBe(A);
    expect(state().messages).toEqual(history);
    expect(chatApi.addMessage).not.toHaveBeenCalled();
  },
);
it("429 を受けた時点の静止を反映する", async () => {
  const send = setup();
  await submit(send);
  await act(async () => {
    const lease = acquireQuiescenceLease("audit-export");
    try {
      send.mock.lastCall![2].onError("429");
    } finally {
      lease.release();
    }
  });
  await advance();
  expect(send).toHaveBeenCalledOnce();
  expect(editor().getText()).toBe(A);
});
it("変換が終わったときに元の欄で受け取る", async () => {
  const send = setup();
  await wait(send);
  const composing = vi
    .spyOn(editor().view, "composing", "get")
    .mockReturnValue(true);
  await stop();
  expect(editor().isEmpty).toBe(true);
  fireEvent(window, new Event("pagehide"));
  expect(saved()).toBe(A);
  composing.mockReturnValue(false);
  await act(async () => {
    fireEvent.compositionEnd(editor().view.dom);
  });
  expect(editor().getText()).toBe(A);
});
it("各回の完了を越えて次の予約を保ち、上限で一度戻す", async () => {
  const send = setup();
  await wait(send);
  type(B);
  for (let i = 0; i < 3; i++) {
    expect(state().isRateLimitRetryPending).toBe(true);
    expect(editor().getText()).toBe(B);
    await advance();
    expect(state().isRateLimitRetryPending).toBe(false);
    await rateLimit(send);
  }
  await advance();
  expect(send).toHaveBeenCalledTimes(4);
  expect(editor().getText()).toBe(`${A}\n\n${B}`);
  expect(state().isRateLimitRetryPending).toBe(false);
});
it("会話の往復で打ち足しとともに元の鍵だけで読む", async () => {
  const send = setup();
  await wait(send);
  type("打ち足し");
  for (let i = 0; i < 2; i++) {
    move("s2");
    expect(saved()).toBe(`${A}\n\n打ち足し`);
    expect(editor().isEmpty).toBe(true);
    expect(saved("s2")).toBeUndefined();
    move("s1");
    expect(editor().getText()).toBe(saved());
  }
  await advance();
  expect(send).toHaveBeenCalledOnce();
});
it("鍵の往復後に編集して保存上限を超えた戻り文を元の会話に残す", async () => {
  const send = setup();
  await wait(send);
  await stop();
  move("s2");
  move("s1");
  expect(editor().getText()).toBe(A);
  type(long);
  const expected = editor().getText();
  move("s2");
  expect(editor().isEmpty).toBe(true);
  move("s1");
  expect(editor().getText() === expected).toBe(true);
});
it.each(["会話", "作品", "編集後", "破棄"])(
  "保存上限を超える本文を元の鍵で扱う（%s）",
  async (mode) => {
    const send = setup();
    await wait(send, long);
    await stop();
    expect(editor().getText() === long).toBe(true);
    if (mode === "編集後") type(B);
    const expected = editor().getText();
    if (mode === "破棄") {
      cleanup();
      render(<ChatPanel />);
    } else {
      const id = mode === "作品" ? "q" : "p";
      move("s2", id);
      expect(editor().isEmpty).toBe(true);
      expect(saved("s2", id)).toBeUndefined();
      move("s1");
    }
    expect(editor().getText() === expected).toBe(true);
  },
);
it("合成が上限を超えるときは空欄で受け取る", async () => {
  const send = setup();
  await wait(send, long);
  type(B);
  await advance(1000);
  await stop();
  expect(editor().getText()).toBe(B);
  expect(saved()).toBe(B);
  move("s2");
  expect(editor().isEmpty).toBe(true);
  move("s1");
  act(() => {
    editor().commands.clearContent();
  });
  expect(editor().getText() === long).toBe(true);
});
it.each(["待ち中", "取り込み後"])(
  "会話の選択で履歴を読む間の欄は移り先に属する（%s）",
  async (timing) => {
    const send = setup();
    await wait(send);
    if (timing === "取り込み後") await stop();
    const loading = gate();
    vi.mocked(chatApi.getSessionForProject).mockResolvedValueOnce({
      ...session,
      id: "s2",
    });
    const list = vi
      .spyOn(chatApi, "listMessages")
      .mockReturnValueOnce(loading.promise.then(() => []));
    let selection: Promise<void>;
    await act(async () => {
      selection = state().selectSession("s2");
    });
    try {
      expect(list).toHaveBeenCalledWith("s2");
      expect(state()).toMatchObject({
        activeSessionId: "s2",
        isLoadingMessages: true,
      });
      expect(editor().getText()).toBe("");
      expect(saved("s2")).toBeUndefined();
    } finally {
      await act(async () => {
        loading.release();
        await selection;
      });
    }
    expect(saved()).toBe(A);
    move("s1");
    expect(editor().getText()).toBe(A);
  },
);

async function clearHistory() {
  vi.spyOn(chatApi, "clearProjectChatHistory").mockResolvedValue(undefined);
  await act(async () => state().clearProjectChatHistory("p"));
  expect(state().activeSessionId).toBeNull();
}

it.each(["desktop", "phone"])(
  "%s の履歴全消去で欄の文と追記を新しいチャットに残す",
  async (surface) => {
    if (surface === "phone") await phoneWait();
    else await wait(setup());
    await stop();
    if (surface === "phone") phoneType(A + B);
    else type(B);
    await clearHistory();
    if (surface === "phone")
      expect(screen.getByRole("textbox")).toHaveValue(A + B);
    else expect(editor().getText()).toBe(A + B);
    await advance(1000);
    expect(saved(null)).toBe(A + B);
    expect(saved()).toBeUndefined();
    move("s3");
    if (surface === "phone")
      expect(screen.getByRole("textbox")).toHaveValue("");
    else expect(editor().isEmpty).toBe(true);
  },
);

it.each(["全消去", "単独削除"])(
  "%s で別の会話の置き場と下書きを消す",
  async (method) => {
    await wait(setup(), long);
    type(B);
    await advance(1000);
    move("s2");
    expect(saved()).toBe(B);
    if (method === "全消去") await clearHistory();
    else {
      vi.spyOn(chatApi, "deleteSession").mockResolvedValue(undefined);
      await act(async () => state().deleteSession("s1"));
    }
    for (const id of ["s2", "s3", "s1"]) {
      move(id);
      expect(editor().isEmpty).toBe(true);
      expect(saved(id)).toBeUndefined();
    }
    expect(saved(null)).toBeUndefined();
  },
);

it("会話の削除を予約と下書きに反映する", async () => {
  const send = setup();
  await wait(send);
  purgeChatInputDrafts("/ws", "p", "s1");
  move("s2");
  move("s1");
  await advance();
  expect(send).toHaveBeenCalledOnce();
  expect(editor().isEmpty).toBe(true);
  expect(saved()).toBeUndefined();
});
it("再生成の待ちを停止して履歴を保つ", async () => {
  const send = setup().mockRejectedValue(new Error("429"));
  render(<ChatPanel />);
  vi.useFakeTimers();
  await act(async () => state().regenerate("1"));
  expect(send).toHaveBeenCalledOnce();
  await stop();
  await advance();
  expect(send).toHaveBeenCalledOnce();
  expect(editor().isEmpty).toBe(true);
  expect(state().messages).toEqual(history);
});

function Phone() {
  const id = useChatStore((s) => s.activeSessionId);
  const isStreaming = useChatStore((s) => s.isStreaming);
  return (
    <PhoneChatSurface
      messages={[]}
      disabled={isStreaming}
      activeSessionId={id}
      onSend={(text, _onAccepted, _onCliNoResponse) =>
        state().sendMessage(text, undefined, { _onAccepted, _onCliNoResponse })
      }
    />
  );
}
const phoneType = (value: string) =>
  fireEvent.change(screen.getByRole("textbox"), { target: { value } });
const phoneSend = () =>
  act(async () => {
    fireEvent.submit(screen.getByRole("textbox").closest("form")!);
  });
async function phoneWait(text = A) {
  const send = setup("cli").mockResolvedValue(() => {});
  render(<Phone />);
  phoneType(text);
  await phoneSend();
  vi.useFakeTimers();
  await rateLimit(send);
  return send;
}

const phoneStop = () =>
  document.querySelector<HTMLButtonElement>("[data-phone-chat-stop]");

it("A6 モバイルは再送待ちのときだけ送信の前に停止が一つある", async () => {
  const send = setup("cli").mockResolvedValue(() => {});
  render(<Phone />);
  expect(phoneStop()).toBeNull();
  phoneType(A);
  await phoneSend();
  expect(state().isStreaming).toBe(true);
  expect(state().isRateLimitRetryPending).toBe(false);
  expect(phoneStop()).toBeNull();
  vi.useFakeTimers();
  await rateLimit(send);
  expect(document.querySelectorAll("[data-phone-chat-stop]")).toHaveLength(1);
  const submit = document.querySelector(
    '[data-phone-chat-composer] button[type="submit"]',
  )!;
  expect(phoneStop()!.compareDocumentPosition(submit)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});

it("A7 モバイルの再送時刻後に入力が無効でも停止できる", async () => {
  const send = await phoneWait();
  const pending = holdRetryAcceptance();
  const spy = vi.spyOn(getActiveTurnStopper()!, "stop");
  try {
    await advance();
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(phoneStop()).toBeEnabled();
    fireEvent.click(phoneStop()!);
    expect(spy).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
    await act(async () => pending.release());
  }
  expect(send).toHaveBeenCalledOnce();
  expect(screen.getByRole("textbox")).toHaveValue(A);
});

it("A8 モバイルで下書きがあっても停止ボタンは送信しない", async () => {
  const send = await phoneWait();
  phoneType(B);
  const button = phoneStop()!;
  fireEvent.click(button);
  await advance();
  expect(send).toHaveBeenCalledOnce();
  expect(screen.getByRole("textbox")).toHaveValue(`${A}\n\n${B}`);
  expect(button).toHaveAttribute("type", "button");
});

it.each(["デスクトップ", "モバイル"])(
  "A9 %s の停止は既存の文言を使う",
  async (surface) => {
    if (surface === "モバイル") await phoneWait();
    else await wait(setup());
    const button =
      surface === "モバイル" ? phoneStop() : screen.getByTestId("chat-stop");
    expect(button).toHaveAttribute(
      "aria-label",
      i18next.t("chat.stopAriaLabel"),
    );
    expect(button).toHaveAttribute("title", i18next.t("chat.stopTitle"));
  },
);

it("モバイルの再送時刻後の受付待ちに Escape で停止する", async () => {
  const send = await phoneWait();
  const pending = gate();
  vi.mocked(getProject).mockReturnValueOnce(
    pending.promise.then(() => project),
  );
  await advance();
  expect(screen.getByRole("textbox")).toBeDisabled();
  fireEvent.keyDown(document.body, { key: "Escape" });
  await act(async () => pending.release());
  expect(send).toHaveBeenCalledOnce();
  expect(screen.getByRole("textbox")).toHaveValue(A);
});

it("モバイルの受付待ちで IME の変換取り消しの Escape では再送を止めない", async () => {
  await phoneWait();
  expect(state().isRateLimitRetryPending).toBe(true);
  // 変換の取り消しに使う Escape（isComposing か keyCode 229）は、停止に使わない。
  await act(async () => {
    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
  });
  expect(state().isRateLimitRetryPending).toBe(true);
  await act(async () => {
    fireEvent.keyDown(document.body, { key: "Escape", keyCode: 229 });
  });
  expect(state().isRateLimitRetryPending).toBe(true);
  // 変換中でない Escape は、従来どおり再送待ちを止める。
  await act(async () => {
    fireEvent.keyDown(document.body, { key: "Escape" });
  });
  expect(state().isRateLimitRetryPending).toBe(false);
});

it.each([false, true])(
  "モバイルで保存済みの下書きと戻す文を保持する（合成が上限超過: %s）",
  async (large) => {
    const target = {
      workspacePath: "/ws",
      projectId: "p",
      sessionId: "s1",
      scopeSlot: "",
    };
    const key = chatInputDraftKey(target);
    const draft = large ? "D".repeat(65_200) : "下書きD";
    expect(writeChatInputDraft(key, target, 0, textDraft(draft))).toBe("saved");
    const text = large ? A.repeat(100) : A;
    await phoneWait(text);
    await stop();
    if (large) {
      expect(saved() === draft).toBe(true);
      expect(screen.getByRole("textbox")).toHaveValue("");
      removeChatInputDraft(key);
      move("s2");
      move("s1");
      expect(screen.getByRole("textbox")).toHaveValue(text);
    } else {
      expect(saved()).toBe(`${A}\n\n${draft}`);
      expect(screen.getByRole("textbox")).toHaveValue(saved());
      move("s2");
      move("s1");
      expect(saved()).toBe(`${A}\n\n${draft}`);
    }
  },
);

it("空のモバイル欄で B を戻すときに保存済みの A も残す", async () => {
  await wait(setup());
  await stop();
  cleanup();
  resetChatInputReturnsForTests();
  await phoneWait(B);
  await stop();
  expect(saved()).toBe(`${B}\n\n${A}`);
});

it("モバイルの受付待ちの pagehide と受付後に前の文を一度だけ扱う", async () => {
  await phoneWait();
  const pending = gate();
  vi.mocked(getProject).mockReturnValueOnce(
    pending.promise.then(() => project),
  );
  phoneType(B);
  await phoneSend();
  fireEvent(window, new Event("pagehide"));
  expect(saved()).toBe(`${A}\n\n${B}`);
  await act(async () => pending.release());
  expect(screen.getByRole("textbox")).toHaveValue(A);
  expect(saved()).toBe(A);
});

it("モバイルの Escape と広い画面の下書き", async () => {
  const send = await phoneWait();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  await advance();
  expect(send).toHaveBeenCalledOnce();
  expect(screen.getByRole("textbox")).toHaveValue(A);
  expect(saved()).toBe(A);
});
it("モバイルの会話の移動で未取り込みと取り込み後の編集を分ける", async () => {
  await phoneWait();
  phoneType(B);
  move("s2");
  expect(screen.getByRole("textbox")).toHaveValue(B);
  move("s1");
  expect(screen.getByRole("textbox")).toHaveValue(`${A}\n\n${B}`);
  phoneType(`${A}\n\n${B}!`);
  move("s2");
  expect(screen.getByRole("textbox")).toHaveValue("");
  move("s1");
  expect(screen.getByRole("textbox")).toHaveValue(`${A}\n\n${B}!`);
});
it("モバイルの会話の往復後に戻した本文を送ると保存も終える", async () => {
  await phoneWait();
  await stop();
  move("s2");
  expect(screen.getByRole("textbox")).toHaveValue("");
  move("s1");
  expect(screen.getByRole("textbox")).toHaveValue(A);
  await phoneSend();
  expect(saved()).toBeUndefined();
});
it("モバイルの戻り文の編集を広い画面から一度読む", async () => {
  await phoneWait();
  await stop();
  phoneType(`${A}!`);
  expect(saved()).toBe(`${A}!`);
  cleanup();
  render(<ChatPanel />);
  expect(editor().getText()).toBe(`${A}!`);
});
it("モバイルの新しい CLI の応答なしで両方の本文を一つずつ戻す", async () => {
  const send = await phoneWait();
  phoneType(B);
  await phoneSend();
  await act(async () => {
    send.mock.lastCall![2].onError("ENOENT");
  });
  expect(state().messages).toEqual(history);
  expect(saved()?.split("\n\n").sort()).toEqual([A, B]);
  expect(screen.getByRole("textbox")).toHaveValue(saved());
});
it("モバイルで新しい文の受付と再送の受付を通して前の本文を一度保持する", async () => {
  const send = await phoneWait();
  phoneType(B);
  await phoneSend();
  expect(send.mock.lastCall![0].prompt).not.toContain(A);
  expect(screen.getByRole("textbox")).toHaveValue(A);
  expect(saved()).toBe(A);
  const createRetryRun = vi.spyOn(
    await import("@/application/chat/chatRateLimitRetryRun"),
    "createRetryRun",
  );
  await rateLimit(send);
  // 再送処理の読み込みが済む前に時計を進めると、予約は期限切れになる。
  await vi.waitFor(() => expect(createRetryRun).toHaveBeenCalledOnce());
  expect(send).toHaveBeenCalledTimes(2);
  await advance();
  await act(async () => {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  });
  expect(send.mock.lastCall![0].prompt).toContain(B);
  expect(send.mock.lastCall![0].prompt).not.toContain(A);
  expect(saved()).toBe(A);
});
