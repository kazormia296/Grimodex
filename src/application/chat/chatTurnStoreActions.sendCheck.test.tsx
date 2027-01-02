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
import { db } from "@/db/client";
import { chatMessagePrompts } from "@/db/schema";
import { _pendingAiAuditExecutionCountForTests } from "@/features/ai-audit/executionRegistry";
import type { AiAuditEventInput } from "@/features/ai-audit/types";
import { ChatPanel } from "@/features/chat/ChatPanel";
import * as chatApi from "@/features/chat/chatApi";
import { useChatStore } from "@/features/chat/chatStore";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { AGENT_TOOLS } from "@/features/chat/agent/toolDefinitions";
import {
  draftScopeSlot,
  resetChatInputReturnsForTests,
} from "@/features/chat/chatInputReturns";
import {
  chatInputDraftKey,
  readChatInputDraft,
  writeChatInputDraft,
} from "@/features/chat/chatInputDraftStorage";
import {
  purgeChatInputDrafts,
  resetChatInputDraftPurgesForTests,
} from "@/features/chat/chatInputDraftPurge";
import { useProjectStore } from "@/features/project/projectStore";
import * as tree from "@/features/tree/api";
import { beginNoteExclusion } from "@/features/tree/noteAiVisibility";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import i18next from "@/lib/i18n";
import { prepareDiscard } from "@/lib/closePreparation";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { chatContextPreparationComposition } from "../composition/chatContextPreparationComposition";
import { flushStrictQuiescence } from "../lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLease } from "../lifecycle/quiescenceLease";
import * as engine from "./chatTurnMastraEngine";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  progress: vi.fn(async (_id: string, _receive: (payload: unknown) => void) =>
    vi.fn(),
  ),
  invoke: vi.fn(),
  listen: vi.fn(),
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: mocks.invoke,
  listen: mocks.listen,
}));
vi.mock("@/lib/mastraAgentTurn", () => ({
  startMastraAgentTurn: mocks.start,
  cancelMastraAgentTurn: async () => ({ kind: "ok", found: true }),
  updateMastraTurnVisibility: async () => ({ kind: "ok", found: true }),
}));
vi.mock("./mastraAgentTurnResponder", () => ({
  registerMastraAgentTurnResponder: async () => vi.fn(),
  listenMastraAgentTurnProgress: mocks.progress,
}));
vi.mock("@/features/chat/useChatSessionLifecycle", () => ({
  useChatSessionLifecycle: vi.fn(),
}));
vi.mock("@/features/chat/contextBuilder", async (original) => ({
  ...(await original<typeof import("@/features/chat/contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "p", title: "作品", language: "ja" }),
}));

const session = {
  id: "s",
  projectId: "p",
  nodeId: "scene",
  codexAnchorId: null,
  snippetAnchorId: null,
  title: "会話",
  titleManual: 1,
  model: "gpt-4o",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};
const user = {
  id: "user",
  role: "user" as const,
  sessionId: session.id,
  content: "元の質問",
  createdAt: session.createdAt,
};
const reply = {
  ...user,
  id: "reply",
  role: "assistant" as const,
  content: "元の返事",
};
const notes = ["a", "b"].map((id) => ({
  id,
  nodeType: "note",
  projectId: "p",
})) as Awaited<ReturnType<typeof tree.listNodes>>;
const state = useChatStore.getState;
const stop = () => state().stopGeneration("author_stop", "author_button");
const routes = ["直接", "従来の Agent", "Mastra"] as const;
const commands = [
  "send_chat_message_stream",
  "send_agent_message",
  "mastra_agent_turn_start",
];
type Request = {
  streamId: string;
  messages: { role: string; content: string }[];
};
const sent = vi.fn<(_command: string, _request: Request) => void>();
const accepted = vi.fn();
const checking = vi.fn();
const send = () =>
  state().sendMessage("質問", undefined, {
    _onAccepted: accepted,
    _onSendCheck: checking,
  });
const upsert = vi.fn();
const events: AiAuditEventInput[] = [];
const listeners = new Map<string, (payload: unknown) => void>();
const beforeGuard = vi.fn();
const beforeFailureAudit = vi.fn();
const aborts = () =>
  mocks.invoke.mock.calls.filter(([name]) => name === "abort_chat_stream");
let current = true;
let partial = false;
const without = vi.fn(() => ({ prompt: "除外後" }));

beforeEach(() => {
  vi.clearAllMocks();
  beforeGuard.mockReset();
  beforeFailureAudit.mockReset();
  current = true;
  partial = false;
  events.length = 0;
  listeners.clear();
  setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
  useWorkspaceStore.setState({ activeWorkspacePath: "/ws" });
  useTreeStore.setState({ projectId: "p", nodes: [] });
  useProjectStore.setState({
    currentProjectId: "p",
    projects: [{ id: "p", aiPolicy: null }] as never,
  });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai",
      model: session.model,
    },
    hasApiKey: true,
  });
  useChatStore.setState({
    ...useChatStore.getInitialState(),
    activeSceneId: session.nodeId,
    activeProjectId: session.projectId,
    activeSessionId: session.id,
    sessions: [session],
    messages: [],
    ragEnabled: false,
    agentMode: false,
    sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
      ({ name }) => name === "run_app_command",
    ),
    refreshContextLayers: async () => ({
      prompt: "除外前",
      totalTokens: 1,
      layers: [],
      contextPlan: {} as never,
      fullyInjectedIds: [],
      contextWindowUsage: null,
      sendSources: {
        projectId: "p",
        codexIds: [],
        current: () => current,
        notes: {
          ids: ["a", "b"],
          effectiveSceneId: "scene",
          inputPinnedEntryIds: [],
          mentionedSceneIds: [],
          mentionedCodexIds: [],
        },
        without,
        announce: vi.fn(),
      },
    }),
  });
  vi.spyOn(tree, "listNodes").mockResolvedValue(notes);
  vi.spyOn(toast, "error").mockReturnValue(1);
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
  vi.spyOn(chatApi, "deleteMessage").mockResolvedValue(undefined);
  vi.spyOn(chatApi, "addMessage").mockImplementation(
    async (sessionId, role, content, extra) => ({
      sessionId,
      role,
      content,
      id: extra?.id ?? "",
      metadata: extra?.metadata,
      createdAt: extra?.createdAt ?? session.createdAt,
    }),
  );
  // saveMessagePrompt は実物。元の利用者の行の上書きも Drizzle の境界で数える。
  vi.spyOn(db, "insert").mockImplementation(
    (table) =>
      ({
        values: (row: { messageId: string }) => ({
          onConflictDoUpdate: ({ set }: { set: { systemPrompt: string } }) => {
            if (table === chatMessagePrompts)
              upsert(row.messageId, set.systemPrompt);
          },
        }),
      }) as never,
  );
  mocks.listen.mockImplementation(async (key, listener) => {
    listeners.set(key, listener);
    return () => listeners.delete(key);
  });
  // 送信の先だけを置き換える。invoke の待ち行列を抜ける時に同期で guard を通す。
  mocks.invoke.mockImplementation(async (command, args, guard) => {
    if (command === "db_execute") return { rows: [] };
    if (command === "ai_audit_append_batch") {
      events.push(...args.events);
      if (
        args.events.some(
          (e: AiAuditEventInput) => e.eventType === "execution.failed",
        )
      )
        await beforeFailureAudit();
    }
    if (command === "abort_chat_stream") {
      listeners.get("chat:stream-done")?.({ ...args, stop_reason: "stopped" });
      return {
        abortCommandAcknowledged: true,
        transportTerminationObserved: true,
      };
    }
    if (!commands.includes(command)) return;
    await beforeGuard();
    if (guard && !guard.allow()) return guard.cancelledValue;
    sent(command, args);
    if (command === "send_agent_message") {
      const text = { type: "text", content: partial ? "途中" : "返事" };
      if (partial) {
        if (sent.mock.calls.length === 2) {
          stop();
          throw new Error("AI_REQUEST_STOPPED_BY_USER");
        }
        return {
          blocks: [
            text,
            { type: "tool_use", id: "tool", name: "unavailable", input: {} },
          ],
          stopReason: "tool_use",
        };
      }
      return { blocks: [text], stopReason: "end_turn" };
    }
    const { streamId } = args;
    listeners.get("chat:stream-chunk")?.({
      streamId,
      block_type: "text",
      delta: partial ? "途中" : "返事",
    });
    if (!partial)
      listeners.get("chat:stream-done")?.({
        streamId,
        stop_reason: "end_turn",
      });
  });
  mocks.start.mockImplementation(async (request, dispatch) => {
    await beforeGuard();
    if (!dispatch()) return { kind: "cancelled-before-dispatch" };
    sent("mastra_agent_turn_start", request);
    const receive = mocks.progress.mock.lastCall![1];
    receive({
      event: { kind: "send-accepted", sendIndex: 1, usage: { inputTokens: 1 } },
    });
    if (partial) {
      receive({ event: { kind: "response-text", text: "途中" } });
      stop();
      throw new Error("stopped");
    }
    return {
      kind: "completed",
      response: { blocks: [] },
      loopResult: {
        finalText: "返事",
        toolCallRecords: [],
        finalThinkingBlocks: [],
        citations: [],
        stoppedReason: "completed",
        usage: { totalTokens: 1 },
      },
    };
  });
  return registerChatContextPreparation(chatContextPreparationComposition);
});

afterEach(() => {
  if (state().isStreaming) stop();
  cleanup();
  resetChatInputReturnsForTests();
  resetChatInputDraftPurgesForTests();
  localStorage.clear();
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
});

// 停止した回は先に終わる。裏の要求が監査と購読を閉じるまで待つ。
const requestClosed = () =>
  vi.waitFor(() => {
    expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
    expect(listeners.size).toBe(0);
  });

function expectUnsent(failed: boolean) {
  expect.soft(accepted).not.toHaveBeenCalled();
  expect.soft(sent).not.toHaveBeenCalled();
  expect.soft(chatApi.addMessage).not.toHaveBeenCalled();
  expect.soft(chatApi.deleteMessage).not.toHaveBeenCalled();
  expect.soft(upsert).not.toHaveBeenCalled();
  expect.soft(toast.error).toHaveBeenCalledTimes(Number(failed));
  expect.soft(_pendingAiAuditExecutionCountForTests()).toBe(0);
  expect.soft(listeners.size).toBe(0);
  expect.soft(aborts()).toEqual([]);
  const started = events.filter((e) => e.eventType === "execution.started");
  expect
    .soft(events.filter((e) => e.eventType === "execution.cancelled"))
    .toMatchObject(
      started.map(({ executionId }) => ({
        executionId,
        payload: {
          metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
        },
      })),
    );
}

function composer() {
  const { unmount } = render(<ChatPanel />);
  const { editor } = screen.getByRole("textbox") as HTMLElement & {
    editor: Editor;
  };
  async function submit(text?: string) {
    if (text)
      act(() => {
        editor.commands.setContent(text);
      });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-send"));
      await vi.dynamicImportSettled();
    });
  }
  return { editor, submit, unmount };
}

const target = {
  workspacePath: "/ws",
  projectId: session.projectId,
  sessionId: session.id,
  scopeSlot: "",
};
const key = chatInputDraftKey(target);
const question = {
  type: "paragraph",
  content: [
    { type: "mention", attrs: { id: "scene", label: "場面", kind: "scene" } },
    { type: "text", text: "の質問" },
  ],
};
const followUp = {
  type: "paragraph",
  content: [{ type: "text", text: "追記" }],
};

async function waitToSend(
  check = false,
  failSlot = false,
  { text, before }: { text?: string; before?: () => void } = {},
) {
  const { activeSessionId, chatScope, activeSceneId, scopeAnchorId } = state();
  const origin = {
    ...target,
    sessionId: activeSessionId,
    scopeSlot: draftScopeSlot(chatScope, activeSceneId, scopeAnchorId),
  };
  if (!text)
    writeChatInputDraft(chatInputDraftKey(origin), origin, 0, {
      doc: { type: "doc", content: [question] },
      commandId: "brainstorm",
    });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = vi.fn(() => pending);
  if (check)
    vi.mocked(tree.listNodes).mockImplementationOnce(async () => {
      await waiting();
      return notes;
    });
  else
    beforeGuard.mockImplementationOnce(async () => {
      await waiting();
      if (failSlot) throw new Error("IPC の受付の失敗");
    });
  const input = composer();
  before?.();
  const original = input.editor.getJSON().content![0];
  await input.submit(text);
  await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
  const combined = [original, followUp];
  const type = () => {
    act(() => {
      input.editor.commands.insertContent("追記");
    });
  };
  async function finish() {
    await act(async () => {
      release();
      await vi.dynamicImportSettled();
      await vi.waitFor(() => {
        expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
        expect(
          [...listeners.keys()].some((name) => name.startsWith("chat:stream-")),
        ).toBe(false);
        expect(state().isStreaming).toBe(false);
      });
    });
  }
  return { ...input, type, finish, original, combined };
}

function expectReturned(editor: Editor, content: unknown[]) {
  expect(editor.getJSON().content).toEqual(content);
  expect(readChatInputDraft(key)).toMatchObject({
    doc: { content },
    commandId: "brainstorm",
  });
  expect(sent).not.toHaveBeenCalled();
  expect(chatApi.addMessage).not.toHaveBeenCalled();
  expect(upsert).not.toHaveBeenCalled();
}

describe.each(["直接", "従来の Agent"])("%s の受付待ちの入力欄", (route) => {
  beforeEach(() => {
    if (route === "従来の Agent") {
      useChatStore.setState({ agentMode: true });
      vi.spyOn(engine, "createMastraTurnAttempt").mockReturnValue(null);
    }
  });

  it.each(["照合", "枠"])(
    "%s 待ちも編集でき、二重送信せず受付後に追記だけ残す",
    async (phase) => {
      const { editor, type, finish } = await waitToSend(phase === "照合");
      expect.soft(editor.isEditable).toBe(true);
      expect.soft(editor.isEmpty).toBe(true);
      type();
      act(() => {
        editor.commands.keyboardShortcut("Enter");
        const button = screen.queryByTestId("chat-send");
        if (button) fireEvent.click(button);
      });
      expect.soft(state().queuedMessages).toEqual([]);
      await finish();
      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0][1].messages.at(-1)?.content).not.toContain(
        "追記",
      );
      expect(editor.getJSON().content).toEqual([followUp]);
      expect(readChatInputDraft(key)).toMatchObject({
        doc: { content: [followUp] },
        commandId: null,
      });
    },
  );

  it("追記なしで受け付けたら待機稿を消す", async () => {
    const { editor, finish } = await waitToSend();
    await finish();
    expect(sent).toHaveBeenCalledOnce();
    expect(editor.isEmpty).toBe(true);
    expect(readChatInputDraft(key)).toBeNull();
  });

  it("待機中に開き直しても追記だけを編集でき、停止なら一度だけ戻す", async () => {
    const { type, finish, unmount, combined } = await waitToSend();
    type();
    const confirm = await prepareDiscard(new AbortController().signal);
    expect.soft(confirm()).toBe(true);
    unmount();
    const { editor } = composer();
    expect.soft(editor.getText()).toBe("追記");
    act(() => {
      editor.commands.keyboardShortcut("Enter");
    });
    expect.soft(state().queuedMessages).toEqual([]);
    act(() => stop());
    await finish();
    expectReturned(editor, combined);
  });

  it.each([
    "照合失敗",
    "allow が偽",
    "枠待ちの失敗",
    "停止",
    "追記なし",
    "追記を削除",
  ])("%s で元の言及とコマンドを追記の前に一度だけ戻す", async (mode) => {
    const { editor, type, finish, original, combined } = await waitToSend(
      mode === "照合失敗",
      mode === "枠待ちの失敗",
    );
    if (mode !== "追記なし") type();
    if (mode === "追記を削除")
      act(() => {
        editor.commands.clearContent();
      });
    if (mode === "停止") fireEvent.click(screen.getByTestId("chat-stop"));
    else if (mode !== "枠待ちの失敗") current = false;
    await finish();
    expectReturned(editor, mode.startsWith("追記") ? [original] : combined);
  });

  it.each([true, false])(
    "別の会話に移っても元の会話だけを更新する（受付 %s）",
    async (accept) => {
      const { editor, type, finish, combined } = await waitToSend();
      type();
      const other = { ...user, sessionId: "other", content: "別の行" };
      const destination = {
        activeSessionId: "other",
        messages: [other],
        contextTokenCount: 77,
        contextModel: "別のモデル",
      };
      act(() =>
        useChatStore.setState({
          ...destination,
          isStreaming: false,
          streamingDraft: null,
        }),
      );
      act(() => {
        editor.commands.insertContent("移動先");
      });
      current = accept;
      await finish();
      expect(state()).toMatchObject(destination);
      expect(editor.getText()).toBe("移動先");
      act(() =>
        useChatStore.setState({ activeSessionId: session.id, messages: [] }),
      );
      if (!accept) return expectReturned(editor, combined);
      expect(editor.getText()).toBe("追記");
      expect(
        vi
          .mocked(chatApi.addMessage)
          .mock.calls.map(([id, role]) => [id, role]),
      ).toEqual([
        [session.id, "user"],
        [session.id, "assistant"],
      ]);
    },
  );

  it.each(["pagehide", "unmount", "作品", "作業場", "閉じた後に受付"])(
    "%s でも待機稿を保ち、再表示時に一度だけ復元する",
    async (mode) => {
      const { type, finish, combined, unmount } = await waitToSend();
      type();
      if (mode === "pagehide") window.dispatchEvent(new Event("pagehide"));
      else if (mode === "作品")
        act(() =>
          useChatStore.setState({
            activeProjectId: "other",
            isStreaming: false,
          }),
        );
      else if (mode === "作業場")
        act(() => {
          setCurrentWorkspaceIdentity({ path: "/other", openRevision: 2 });
          useChatStore.setState({ isStreaming: false });
        });
      else unmount();
      expect
        .soft(readChatInputDraft(key))
        .toMatchObject({ doc: { content: combined }, commandId: "brainstorm" });
      if (mode !== "閉じた後に受付") act(() => stop());
      await finish();
      cleanup();
      setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 3 });
      useChatStore.setState({
        activeProjectId: "p",
        activeSessionId: session.id,
      });
      const { editor } = composer();
      if (mode === "閉じた後に受付") {
        expect(sent).toHaveBeenCalledOnce();
        expect(editor.getText()).toBe("追記");
        expect(readChatInputDraft(key)?.commandId).toBeNull();
      } else expectReturned(editor, combined);
    },
  );

  it("変換中の返却を閉じる前に保存しても再表示で二重にしない", async () => {
    const { editor, type, finish, combined, unmount } = await waitToSend();
    type();
    vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
    current = false;
    await finish();
    window.dispatchEvent(new Event("pagehide"));
    unmount();
    expectReturned(composer().editor, combined);
  });

  it.each(["受付前", "受付後", "拒否後"])(
    "合算のみ上限超過でも%sの移動で別会話に持ち越さず、追記を一度だけ残す",
    async (when) => {
      const { editor, finish } = await waitToSend();
      const tail = "x".repeat(65_200);
      act(() => {
        editor.commands.setContent(tail);
      });
      current = when !== "拒否後";
      if (when !== "受付前") await finish();
      act(() =>
        useChatStore.setState({ activeSessionId: "other", isStreaming: false }),
      );
      expect.soft(editor.isEmpty).toBe(true);
      if (when === "受付前") await finish();
      act(() => useChatStore.setState({ activeSessionId: session.id }));
      const expected = when === "拒否後" ? `@場面の質問\n\n${tail}` : tail;
      expect(editor.getText() === expected).toBe(true);
    },
  );

  it("新しいチャットで断られたときは作成した会話に戻す", async () => {
    useChatStore.setState({ sessions: [], activeSessionId: null });
    vi.spyOn(chatApi, "createSession").mockResolvedValue(session);
    const { editor, type, finish, combined } = await waitToSend();
    type();
    act(() => {
      editor.commands.keyboardShortcut("Enter");
    });
    current = false;
    await finish();
    expect(state().activeSessionId).toBe(session.id);
    expect(state().queuedMessages).toEqual([]);
    expectReturned(editor, combined);
  });

  it("新しいチャットの準備中は編集も二重送信もできず、断られた文を一度だけ戻す", async () => {
    let prepared!: () => void;
    const preparing = vi.fn(
      () => new Promise<void>((resolve) => (prepared = resolve)),
    );
    const { refreshContextLayers } = state();
    useChatStore.setState({
      sessions: [],
      activeSessionId: null,
      refreshContextLayers: async (...args) => {
        await preparing();
        return refreshContextLayers(...args);
      },
    });
    vi.spyOn(chatApi, "createSession").mockResolvedValue(session);
    const waiting = waitToSend();
    await vi.waitFor(() => expect(preparing).toHaveBeenCalledOnce());
    expect(state().activeSessionId).toBe(session.id);
    const { editor } = screen.getByRole("textbox") as HTMLElement & {
      editor: Editor;
    };
    expect(editor.isEditable).toBe(false);
    act(() => {
      editor.commands.keyboardShortcut("Enter");
    });
    expect(state().queuedMessages).toEqual([]);
    expect(preparing).toHaveBeenCalledOnce();
    prepared();
    const { type, finish, combined } = await waiting;
    expect(editor.isEditable).toBe(true);
    type();
    current = false;
    await finish();
    expectReturned(editor, combined);
  });

  it("送った文だけで保存の上限を超えるとき、断られた後の編集を保存して送れる", async () => {
    const long = "長".repeat(30_000);
    const { editor, type, finish, submit } = await waitToSend(false, false, {
      text: long,
    });
    type();
    current = false;
    await finish();
    act(() => {
      editor.commands.insertContent("と編集");
    });
    act(() =>
      useChatStore.setState({ activeSessionId: "other", isStreaming: false }),
    );
    expect(editor.isEmpty).toBe(true);
    act(() => useChatStore.setState({ activeSessionId: session.id }));
    expect(editor.getText()).toBe("追記と編集");
    current = true;
    await submit();
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
    expect(sent.mock.calls[0][1].messages.at(-1)?.content).toBe("追記と編集");
    await vi.waitFor(() => expect(editor.getText() === long).toBe(true));
  });

  it("長い文と 2 通目を続けて返すとき、会話を移って戻っても 1 度ずつ並ぶ", async () => {
    const long = "長".repeat(30_000);
    const { editor, type, finish, submit } = await waitToSend(false, false, {
      text: long,
    });
    type();
    current = false;
    await finish();
    await submit();
    await act(() =>
      vi.waitFor(() => {
        expect(toast.error).toHaveBeenCalledTimes(2);
        expect(state().isStreaming).toBe(false);
        expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
      }),
    );
    const count = (text: string) => editor.getText().split(text).length - 1;
    expect([count(long), count("追記")]).toEqual([1, 1]);
    act(() => useChatStore.setState({ activeSessionId: "other" }));
    expect(editor.isEmpty).toBe(true);
    act(() => useChatStore.setState({ activeSessionId: session.id }));
    expect([count(long), count("追記")]).toEqual([1, 1]);
    expect(sent).not.toHaveBeenCalled();
  });

  it("返す長い文が欄を待つ間に書き足して会話を移っても、追記は元の会話に残る", async () => {
    const long = "長".repeat(30_000);
    const { editor, type, finish } = await waitToSend(false, false, {
      text: long,
    });
    type();
    const composing = vi
      .spyOn(editor.view, "composing", "get")
      .mockReturnValue(true);
    current = false;
    await finish();
    act(() => {
      editor.commands.insertContent("と編集");
    });
    act(() =>
      useChatStore.setState({ activeSessionId: "other", isStreaming: false }),
    );
    composing.mockReturnValue(false);
    expect(editor.isEmpty).toBe(true);
    act(() => useChatStore.setState({ activeSessionId: session.id }));
    expect(editor.getText()).toBe("追記と編集");
    act(() => {
      editor.commands.clearContent();
    });
    await vi.waitFor(() => expect(editor.getText() === long).toBe(true));
  });

  it("追記だけでも上限を超えるとき、保存済みの文を 1 度ずつ戻す", async () => {
    const { editor, type, finish, combined } = await waitToSend();
    type();
    const composing = vi
      .spyOn(editor.view, "composing", "get")
      .mockReturnValue(true);
    current = false;
    await finish();
    window.dispatchEvent(new Event("pagehide"));
    act(() => {
      editor.commands.insertContent("長".repeat(30_000));
    });
    act(() =>
      useChatStore.setState({ activeSessionId: "other", isStreaming: false }),
    );
    composing.mockReturnValue(false);
    act(() => useChatStore.setState({ activeSessionId: session.id }));
    expectReturned(editor, combined);
  });

  it("変換中に長い文を返すとき、確定後の追記は元の会話に残る", async () => {
    const long = "長".repeat(30_000);
    const { editor, type, finish } = await waitToSend(false, false, {
      text: long,
    });
    type();
    const composing = vi
      .spyOn(editor.view, "composing", "get")
      .mockReturnValue(true);
    current = false;
    await finish();
    act(() => {
      editor.commands.insertContent("と編集");
    });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    composing.mockReturnValue(false);
    await act(async () => {
      editor.view.dom.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    act(() =>
      useChatStore.setState({ activeSessionId: "other", isStreaming: false }),
    );
    expect(editor.isEmpty).toBe(true);
    act(() => useChatStore.setState({ activeSessionId: session.id }));
    expect(editor.getText()).toBe("追記と編集");
  });

  it("履歴の全消去の直後に新しいチャットから送って断られたら、文を戻す", async () => {
    useChatStore.setState({ sessions: [], activeSessionId: null });
    vi.spyOn(chatApi, "createSession").mockResolvedValue(session);
    const { editor, type, finish } = await waitToSend(false, false, {
      text: "消去の後の質問",
      before: () => purgeChatInputDrafts("/ws", session.projectId),
    });
    type();
    current = false;
    await finish();
    expect(editor.getText()).toBe("消去の後の質問\n\n追記");
    expect(sent).not.toHaveBeenCalled();
  });
});

it("照合失敗では入力欄の文を残し、再送で一度だけ送る", async () => {
  const { editor, submit } = composer();
  current = false;
  await submit("質問");
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(editor.getText()).toBe("質問");
  expect(sent).not.toHaveBeenCalled();
  current = true;
  await submit();
  await vi.waitFor(() => expect(editor.isEmpty).toBe(true));
  expect(sent).toHaveBeenCalledOnce();
  expect(sent.mock.calls[0][1].messages.at(-1)?.content).toBe("質問");
});

it("順番待ちの照合失敗では未送信の文を順に一度だけ返し、自動で送らない", async () => {
  const { editor, submit } = composer();
  partial = true;
  await submit("先頭");
  await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
  await submit("二件目");
  await submit("三件目");
  expect(state().queuedMessages.map((row) => row.content)).toEqual([
    "二件目",
    "三件目",
  ]);
  current = false;
  partial = false;
  await act(async () => {
    listeners.get("chat:stream-done")!({
      streamId: sent.mock.calls[0][1].streamId,
      stop_reason: "end_turn",
    });
  });
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(state().hasQueuedSend).toBe(false);
  expect(sent).toHaveBeenCalledOnce();
  expect(editor.getText()).toBe("二件目\n\n三件目");
  current = true;
  await submit();
  await vi.waitFor(() => expect(editor.isEmpty).toBe(true));
  expect(
    sent.mock.calls.map(([, request]) => request.messages.at(-1)?.content),
  ).toEqual(["先頭", "二件目\n\n三件目"]);
});

it("送信文の控えが無い行では未記録の通知を出す", async () => {
  useChatStore.setState({ messages: [user, reply] });
  vi.spyOn(chatApi, "getMessagePrompt").mockResolvedValue(null);
  const info = vi.spyOn(toast, "info").mockReturnValue(1);
  render(<ChatPanel />);
  await act(async () => {
    fireEvent.click(screen.getByTestId("message-actions-user"));
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId("view-prompt-user"));
  });
  expect(info).toHaveBeenCalledWith(
    i18next.t("chat.context.promptSnapshotMissing"),
  );
  expect(toast.error).not.toHaveBeenCalled();
});

describe.each(routes)("%s の送信直前の照合", (route) => {
  const mastra = route === "Mastra";
  const command = commands[routes.indexOf(route)];
  beforeEach(() => {
    useChatStore.setState({ agentMode: route !== "直接" });
    if (route === "従来の Agent")
      vi.spyOn(engine, "createMastraTurnAttempt").mockReturnValue(null);
  });

  function duringCheck(action: () => void) {
    // Mastra は Main への受付前に一度、他は監査開始後の confirm でも読む。
    if (!mastra) vi.mocked(tree.listNodes).mockResolvedValueOnce(notes);
    vi.mocked(tree.listNodes).mockImplementationOnce(async () => {
      action();
      return notes;
    });
  }

  it.each([
    "照合失敗",
    "再照合失敗",
    "組み直し後に再変更",
    "allow が偽",
    "停止",
  ])("%s では受け付けず、次を送れる", async (mode) => {
    let restore: (() => void) | undefined;
    const invalidate = () => {
      current = false;
    };
    const read = vi.mocked(tree.listNodes);
    if (mode === "照合失敗") invalidate();
    if (mode === "再照合失敗" || mode === "組み直し後に再変更") {
      if (mastra)
        beforeGuard.mockImplementationOnce(() => {
          restore = beginNoteExclusion("a");
        });
      if (mode === "再照合失敗") {
        if (mastra) read.mockResolvedValueOnce(notes);
        duringCheck(invalidate);
      } else if (mastra) {
        beforeGuard.mockImplementationOnce(invalidate);
      } else {
        read
          .mockResolvedValueOnce(notes)
          .mockResolvedValueOnce(notes.slice(1))
          .mockResolvedValueOnce(notes.slice(1))
          .mockResolvedValueOnce([]);
      }
    }
    if (mode === "allow が偽") beforeGuard.mockImplementationOnce(invalidate);
    if (mode === "停止") duringCheck(stop);
    try {
      await send();
    } finally {
      restore?.();
    }
    if (mode === "停止") await requestClosed();
    if (!mastra && mode !== "照合失敗") {
      expect(
        events.filter((e) => e.eventType === "execution.started"),
      ).toHaveLength(mode === "組み直し後に再変更" ? 2 : 1);
    }
    if (mode === "組み直し後に再変更") expect(without).toHaveBeenCalledOnce();
    if (mode === "allow が偽") expect(beforeGuard).toHaveBeenCalledOnce();
    expectUnsent(mode !== "停止");
    expect.soft(state().messages).toEqual([]);
    expect.soft(state().isStreaming).toBe(false);
    expect.soft(state().streamingDraft).toBeNull();
    current = true;
    await state().sendMessage("次");
    expect(sent).toHaveBeenCalledExactlyOnceWith(
      command,
      expect.objectContaining({
        messages: [
          { role: "system", content: "除外前" },
          { role: "user", content: "次" },
        ],
      }),
    );
  });

  it("照合後の IPC 待ちで停止しても未送信で監査を閉じる", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    beforeGuard.mockReturnValueOnce(pending);
    const run = send();
    try {
      await vi.waitFor(() => expect(beforeGuard).toHaveBeenCalledOnce());
      stop();
      if (!mastra) {
        // 枠が空くのを待たずに回を終える。
        await run;
        expect(state().isStreaming).toBe(false);
        expect(state().messages).toEqual([]);
        expect(sent).not.toHaveBeenCalled();
      }
    } finally {
      release();
    }
    await run;
    await requestClosed();
    expectUnsent(false);
    expect(state().messages).toEqual([]);
  });

  it.each([
    ["作品の切り替え", "project-load"],
    ["アプリの終了", "window-close"],
  ] as const)(
    "停止の直後の%sは裏の要求の監査が閉じるまで待つ",
    async (_name, reason) => {
      let release!: () => void;
      beforeGuard.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const run = send();
      await vi.waitFor(() => expect(beforeGuard).toHaveBeenCalledOnce());
      stop();
      if (!mastra) await run;
      const lease = acquireQuiescenceLease(reason);
      let flushed = false;
      const flushing = flushStrictQuiescence().then(() => {
        flushed = true;
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(flushed).toBe(false);
        expect(_pendingAiAuditExecutionCountForTests()).toBe(1);
      } finally {
        release();
      }
      await flushing;
      await run;
      lease.release();
      expectUnsent(false);
    },
  );

  it.each(["停止", "失敗"])(
    "作り直しの照合中の%sで元の行と控えを保つ",
    async (mode) => {
      useChatStore.setState({ messages: [user, reply] });
      duringCheck(
        mode === "停止"
          ? stop
          : () => {
              current = false;
            },
      );
      await state().regenerate(reply.id);
      expect(tree.listNodes).toHaveBeenCalled();
      if (mode === "停止") await requestClosed();
      expectUnsent(mode === "失敗");
      expect(state().messages).toEqual([user, reply]);
    },
  );

  it.each(["会話", "作品"])(
    "照合中に%sを切り替えても移動先に触れない",
    async (mode) => {
      const other = { ...user, sessionId: "other", content: "別の行" };
      // 移った先の文脈の表示。送信元の回が上書きしないことを見る。
      const context = {
        contextTokenCount: 77,
        contextWindowSize: 777,
        contextModel: "移動先のモデル",
        contextLayers: [],
      };
      duringCheck(() =>
        useChatStore.setState({
          ...context,
          activeSessionId: other.sessionId,
          messages: [other],
          isStreaming: false,
          streamingDraft: null,
          ...(mode === "作品" && { activeProjectId: "other-project" }),
        }),
      );
      await send();
      if (mode === "作品") expectUnsent(false);
      else {
        // 会話の切替では続け、質問と返事を送信元の会話に保存する。
        expect(sent).toHaveBeenCalledExactlyOnceWith(
          command,
          expect.anything(),
        );
        expect(accepted).toHaveBeenCalledOnce();
        expect(
          vi
            .mocked(chatApi.addMessage)
            .mock.calls.map(([id, role, text]) => [id, role, text]),
        ).toEqual([
          [session.id, "user", "質問"],
          [session.id, "assistant", "返事"],
        ]);
      }
      expect(state().activeSessionId).toBe(other.sessionId);
      expect(state().messages).toEqual([other]);
      expect(state()).toMatchObject(context);
      expect(state().contextLayers).toBe(context.contextLayers);
      expect(state().isStreaming).toBe(false);
      expect(state().streamingDraft).toBeNull();
    },
  );

  it.each(["除外前", "除外後"])(
    "%s の文を送り、一度だけ受け付けて同じ文を控える",
    async (prompt) => {
      if (prompt === "除外後") vi.mocked(tree.listNodes).mockResolvedValue([]);
      await send();
      expect(sent).toHaveBeenCalledExactlyOnceWith(command, expect.anything());
      expect(accepted).toHaveBeenCalledOnce();
      if (mastra) expect(checking).not.toHaveBeenCalled();
      else {
        expect(checking).toHaveBeenCalledExactlyOnceWith(session.id);
        expect(checking).toHaveBeenCalledBefore(tree.listNodes);
        expect(checking).toHaveBeenCalledBefore(accepted);
      }
      // Mastra の受理は Main へ渡した後の send-accepted。
      if (mastra) expect(accepted).toHaveBeenCalledAfter(sent);
      else expect(accepted).toHaveBeenCalledBefore(sent);
      expect(sent.mock.calls[0][1].messages[0]).toEqual({
        role: "system",
        content: prompt,
      });
      expect(upsert).toHaveBeenCalledExactlyOnceWith(
        state().messages[0].id,
        prompt,
      );
      expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
    },
  );

  it("送信後に停止すれば途中の返事と送った文の控えを保存する", async () => {
    partial = true;
    vi.mocked(tree.listNodes).mockResolvedValue([]);
    const run = send();
    if (route === "直接") {
      await vi.waitFor(() =>
        expect(state().streamingDraft?.content).toBe("途中"),
      );
      stop();
    }
    await run;
    expect(accepted).toHaveBeenCalledOnce();
    expect(sent.mock.calls[0][0]).toBe(command);
    expect(
      vi
        .mocked(chatApi.addMessage)
        .mock.calls.map(([, role, text]) => [role, text]),
    ).toEqual([
      ["user", "質問"],
      ["assistant", "途中"],
    ]);
    expect(upsert).toHaveBeenCalledExactlyOnceWith(
      state().messages[0].id,
      "除外後",
    );
    await vi.waitFor(() =>
      expect(_pendingAiAuditExecutionCountForTests()).toBe(0),
    );
    // Mastra の取消しは別の口。ほかは送った後の停止を一度だけ届ける。
    expect(aborts()).toHaveLength(mastra ? 0 : 1);
  });
});

it("送る前の失敗を監査に書く間に停止しても送信を終える", async () => {
  let release!: () => void;
  beforeGuard.mockRejectedValueOnce(new Error("IPC の受付の失敗"));
  beforeFailureAudit.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  let finished = false;
  const run = send().finally(() => {
    finished = true;
  });
  try {
    await vi.waitFor(() => expect(beforeFailureAudit).toHaveBeenCalledOnce());
    stop();
  } finally {
    release();
  }
  await vi.waitFor(() => expect(finished).toBe(true));
  await run;
  expect(sent).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
  expect(state().isStreaming).toBe(false);
  expect(listeners.size).toBe(0);
  expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
});
