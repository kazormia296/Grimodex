// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentRunInterruptedStatus } from "@/../electron/shared/agentRunResumeWire";
import type { ChatSession } from "./chatTypes";

const mocks = vi.hoisted(() => ({
  enabled: false,
  invoke: vi.fn(),
  listMessages: vi.fn(),
  ensureTokenizer: vi.fn(),
  loadStore: vi.fn(),
  loadBar: vi.fn(),
  loadPreview: vi.fn(),
  loadTranslations: vi.fn(),
}));
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return mocks.enabled;
  },
}));
vi.mock("./chatApi", async (original) => ({
  ...(await original<typeof import("./chatApi")>()),
  getSessionForProject: async (id: string, projectId: string) =>
    ({
      id,
      projectId,
      nodeId: null,
      codexAnchorId: null,
      snippetAnchorId: null,
      title: id,
      titleManual: 1,
      model: "test-model",
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
    }) satisfies ChatSession,
  listMessages: mocks.listMessages,
  listSummaries: async () => [],
}));
vi.mock("./contextBuilder", async (original) => ({
  ...(await original<typeof import("./contextBuilder")>()),
  ensureTokenizer: mocks.ensureTokenizer,
}));
vi.mock("./components/ChatInput", () => ({
  ChatInput: () => <textarea aria-label="チャット入力" />,
  restoreSceneMentionChips: vi.fn(),
}));
vi.mock("./useChatSessionLifecycle", () => ({
  useChatSessionLifecycle: vi.fn(),
}));

const title = "この返答は途中で止まりました";
const request = "一時表示する依頼文";
const requestContent = {
  status: "found",
  scope: "user_only",
  userMessage: {
    content: request,
    id: "user-a",
    createdAt: "2026-12-04T00:00:00.000Z",
    mentionedSceneIds: [],
  },
  assistantMessage: null,
  next: "discard",
};
const found: AgentRunInterruptedStatus = {
  status: "found",
  runId: "run-a",
  version: 2,
  runStatus: "interrupted",
  phase: "resumable",
  resumable: true,
  contentAvailable: true,
  savedPendingDiscard: false,
  userMessageComplete: true,
  waitingFor: null,
  reason: null,
};
const statusCommand = "agent_run_interrupted_status";
const contentCommand = "agent_run_interrupted_content";
const statusCalls = () =>
  mocks.invoke.mock.calls.filter(([command]) => command === statusCommand);
const contentCalls = () =>
  mocks.invoke.mock.calls.filter(([command]) => command === contentCommand);
const otherIpcResponse = (command: string) =>
  command === "db_execute" ? { rows: [] } : null;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const lazyModules = [
  ["@/application/chat/agentRunInterruptionStore", mocks.loadStore],
  ["./components/InterruptedRunBar", mocks.loadBar],
  ["./components/InterruptedRunPreview", mocks.loadPreview],
  ["@/application/chat/agentRunInterruptTranslations", mocks.loadTranslations],
] as const;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  for (const [module, track] of lazyModules) {
    vi.doMock(module, async () => {
      track();
      return vi.importActual(module);
    });
  }
  mocks.enabled = true;
  mocks.listMessages.mockReset().mockResolvedValue([]);
  mocks.ensureTokenizer.mockReset().mockResolvedValue(undefined);
  mocks.invoke
    .mockReset()
    .mockImplementation(async (command) =>
      command === statusCommand
        ? { status: "none" }
        : otherIpcResponse(command),
    );
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (command: string, args?: Record<string, unknown>) => ({
      ok: true,
      value: await mocks.invoke(command, args),
    }),
    listen: () => () => {},
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const [module] of lazyModules) vi.doUnmock(module);
});

async function setup() {
  const { ChatPanel } = await import("./ChatPanel");
  const { useChatStore } = await import("./chatStore");
  const { useWorkspaceStore } = await import("@/features/workspace/store");
  const { publishCurrentProjectId } =
    await import("@/application/project/currentProjectAuthority");
  const { setCurrentWorkspaceIdentity } =
    await import("@/runtime/workspaceIdentity");
  publishCurrentProjectId("project-a");
  useChatStore.getState().setChatScope("project");
  const open = (openRevision: number, workspaceHydrated = true) => {
    act(() => {
      setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/workspace-a",
        workspaceOpenRevision: openRevision,
        workspaceHydrated,
      });
    });
  };
  const select = (sessionId: string) =>
    act(async () => {
      await useChatStore.getState().selectSession(sessionId);
    });
  return { ChatPanel, useChatStore, open, select };
}

async function region() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return screen.findByRole("region", { name: title });
}

it("旗が閉じていると追加の IPC と遅延読込がなく、空会話の表示を保つ", async () => {
  mocks.enabled = false;
  const { ChatPanel, open, select, useChatStore } = await setup();
  open(1);
  await select("chat-a");
  render(<ChatPanel />);
  await act(async () => {
    await useChatStore.getState().sendMessage("");
  });
  await vi.dynamicImportSettled();
  const { default: i18next } = await import("@/lib/i18n");
  expect(screen.getByText(i18next.t("chat.noMessages"))).toBeInTheDocument();
  expect(
    screen.getByRole("textbox", { name: "チャット入力" }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: title })).toBeNull();
  expect(statusCalls()).toHaveLength(0);
  expect(contentCalls()).toHaveLength(0);
  expect(mocks.loadStore).not.toHaveBeenCalled();
  expect(mocks.loadBar).not.toHaveBeenCalled();
  expect(mocks.loadPreview).not.toHaveBeenCalled();
  expect(mocks.loadTranslations).not.toHaveBeenCalled();
}, 15_000);

it.each([
  ["resumable", "途中まで出ていた返答は生成し直します。"],
  ["interrupted_during_save", "返答の保存中に止まりました。"],
  ["saved_pending_discard", "内容は会話に残っています。"],
  ["blocked", "現在の AI 利用設定では再開できません。"],
  ["not_resumable", "再開に必要な記録を確認できませんでした。"],
  ["waiting_for_save_replay", "停止した回は会話への保存を待っています。"],
] as const)(
  "空の会話で %s の帯を会話の表示の後に置く",
  async (phase, label) => {
    mocks.invoke.mockImplementation(async (command) =>
      command === statusCommand
        ? {
            ...found,
            phase,
            runStatus:
              phase === "waiting_for_save_replay"
                ? "finalizing"
                : "interrupted",
            contentAvailable: phase === "resumable",
            resumable: phase === "resumable",
            savedPendingDiscard: phase === "saved_pending_discard",
            reason:
              phase === "blocked"
                ? { kind: "blocked", code: "ai_policy" }
                : null,
          }
        : otherIpcResponse(command),
    );
    const { ChatPanel, open, select } = await setup();
    open(1);
    await select("chat-a");
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: "チャット入力" });
    input.focus();
    const band = await region();
    expect(band).toHaveTextContent(label);
    expect(
      within(band).queryByRole("button", { name: /破棄|再開|保存をやり直す/ }),
    ).toBeNull();
    expect(input).toHaveFocus();
    expect(
      screen.getByTestId("chat-scroll-container").compareDocumentPosition(band),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const { default: i18next } = await import("@/lib/i18n");
    expect(screen.queryByText(i18next.t("chat.noMessages"))).toBeNull();
  },
);

it("再開中は処理中の帯を表示する", async () => {
  const { open, select } = await setup();
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand ? found : otherIpcResponse(command),
  );
  open(1);
  await select("chat-a");
  const { default: InterruptedRunBar } =
    await import("./components/InterruptedRunBar");
  render(<InterruptedRunBar isResuming />);
  const band = await region();
  expect(band).toHaveAttribute("aria-busy", "true");
  expect(band).toHaveTextContent("再開しています…");
});

it("回収待ちは状態を受け取っても帯を表示しない", async () => {
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand
      ? {
          ...found,
          phase: "waiting_for_recovery",
          runStatus: "running",
          resumable: false,
          contentAvailable: false,
          reason: { kind: "fixed", code: "waiting_for_recovery" },
        }
      : otherIpcResponse(command),
  );
  const { ChatPanel, open, select } = await setup();
  open(1);
  await select("chat-a");
  render(<ChatPanel />);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(statusCalls()).toHaveLength(1);
  expect(screen.queryByRole("region", { name: title })).toBeNull();
});

it("会話と作業領域の準備を待ち、ターンの失敗が確定してから読み直す", async () => {
  const { open, useChatStore } = await setup();
  const { DEFAULT_AI_SETTINGS, useAiSettingsStore } = await import("./store");
  const { registerChatContextPreparation } =
    await import("@/application/chat/chatContextPreparation");
  const { chatContextPreparationComposition } =
    await import("@/application/composition/chatContextPreparationComposition");
  registerChatContextPreparation(chatContextPreparationComposition);
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "anthropic",
      model: "test-model",
    },
  });
  await vi.dynamicImportSettled();
  const messages = deferred<[]>();
  mocks.listMessages.mockReturnValueOnce(messages.promise);
  open(1, false);
  const selection = useChatStore.getState().selectSession("chat-a");
  await waitFor(() => expect(mocks.listMessages).toHaveBeenCalledOnce());
  open(1);
  expect(statusCalls()).toHaveLength(0);
  messages.resolve([]);
  await selection;
  await waitFor(() => expect(statusCalls()).toHaveLength(1));
  open(2, false);
  expect(statusCalls()).toHaveLength(1);
  open(2);
  await waitFor(() => expect(statusCalls()).toHaveLength(2));
  const tokenizerStarted = deferred<void>();
  const tokenizer = deferred<Error>();
  mocks.ensureTokenizer.mockImplementationOnce(async () => {
    tokenizerStarted.resolve();
    throw await tokenizer.promise;
  });
  const completion = useChatStore.getState().sendMessage("依頼");
  await Promise.race([completion, tokenizerStarted.promise]);
  expect(
    useChatStore.getState().isStreaming,
    useChatStore.getState().error ?? "ターンが開始されていません",
  ).toBe(true);
  expect(statusCalls()).toHaveLength(2);
  tokenizer.resolve(new Error("トークナイザーの初期化に失敗"));
  await completion;
  expect(useChatStore.getState().isStreaming).toBe(false);
  expect(useChatStore.getState().error).toContain(
    "トークナイザーの初期化に失敗",
  );
  await waitFor(() => expect(statusCalls()).toHaveLength(3));
});

it.each(["会話", "workspace の再オープン"] as const)(
  "%s の切替前の応答を反映しない",
  async (change) => {
    const old = deferred<unknown>();
    const current = deferred<unknown>();
    mocks.invoke.mockImplementation((command) =>
      command === statusCommand
        ? statusCalls().length === 1
          ? old.promise
          : current.promise
        : Promise.resolve(otherIpcResponse(command)),
    );
    const { ChatPanel, open, select } = await setup();
    open(1);
    await select("chat-a");
    render(<ChatPanel />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(statusCalls()).toHaveLength(1);
    if (change === "会話") await select("chat-b");
    else open(2);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(statusCalls()).toHaveLength(2);
    await act(async () => {
      old.resolve(found);
    });
    expect(screen.queryByRole("region", { name: title })).toBeNull();
    const { useAgentRunInterruptionStore } =
      await import("@/application/chat/agentRunInterruptionStore");
    expect([
      ...useAgentRunInterruptionStore.getState().byConversation.values(),
    ]).not.toContainEqual(found);
    await act(async () => {
      current.resolve({
        ...found,
        phase: "interrupted_during_save",
        resumable: false,
      });
    });
    expect(await region()).toHaveTextContent("返答の保存中に止まりました。");
  },
);

it("同じ会話の読取を共有し、依頼文は開いた間だけ表示する", async () => {
  const status = deferred<unknown>();
  mocks.invoke.mockImplementation((command) =>
    command === statusCommand
      ? status.promise
      : Promise.resolve(
          command === contentCommand
            ? requestContent
            : otherIpcResponse(command),
        ),
  );
  const { ChatPanel, open, select, useChatStore } = await setup();
  open(1);
  await select("chat-a");
  render(<ChatPanel />);
  await act(async () => {
    await vi.dynamicImportSettled();
    await useChatStore.getState().sendMessage("");
  });
  expect(statusCalls()).toHaveLength(1);
  await act(async () => {
    status.resolve(found);
  });
  const band = await region();
  expect(contentCalls()).toHaveLength(0);
  expect(mocks.loadPreview).not.toHaveBeenCalled();
  const toggle = within(band).getByRole("button", { name: "依頼文を表示" });
  fireEvent.click(toggle);
  expect(await within(band).findByText(request)).toBeInTheDocument();
  expect(
    within(band)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["依頼文を閉じる"]);
  expect(contentCalls()).toEqual([
    [
      contentCommand,
      {
        projectId: "project-a",
        chatSessionId: "chat-a",
        expectedWorkspacePath: "/workspace-a",
        runId: "run-a",
        expectedVersion: 2,
      },
    ],
  ]);
  expect(useChatStore.getState().messages).toEqual([]);
  fireEvent.click(toggle);
  expect(within(band).queryByText(request)).toBeNull();
  fireEvent.click(toggle);
  expect(await within(band).findByText(request)).toBeInTheDocument();
  expect(contentCalls()).toHaveLength(2);
});

it("状態を確かめられない読み直しで帯と依頼文を閉じる", async () => {
  mocks.invoke.mockImplementation(async (command) => {
    if (command === statusCommand)
      return statusCalls().length === 2 ? { status: "unavailable" } : found;
    return command === contentCommand
      ? requestContent
      : otherIpcResponse(command);
  });
  const { ChatPanel, open, select, useChatStore } = await setup();
  open(1);
  await select("chat-a");
  render(<ChatPanel />);
  const band = await region();
  fireEvent.click(within(band).getByRole("button", { name: "依頼文を表示" }));
  expect(await within(band).findByText(request)).toBeInTheDocument();

  // 空の送信で会話を変えずに終端の読み直しだけを起こす。
  await act(async () => {
    await useChatStore.getState().sendMessage("");
  });
  await waitFor(() => expect(statusCalls()).toHaveLength(2));
  await waitFor(() => expect(band).not.toBeInTheDocument());
  expect(screen.queryByText(request)).toBeNull();

  await act(async () => {
    await useChatStore.getState().sendMessage("");
  });
  expect(
    within(await region()).getByRole("button", { name: "依頼文を表示" }),
  ).toHaveAttribute("aria-expanded", "false");
  expect(contentCalls()).toHaveLength(1);
});

it.each([
  ["読みを取り消した停止", true, "resume"],
  ["停止中に古い応答が届いた場合", false, "resume"],
  ["renderer 終了", true, "renderer-teardown"],
] as const)(
  "%s では古い応答を捨て、通常の解放時だけ同じ会話を読み直す",
  async (_, cancelRead, disposition) => {
    const old = deferred<unknown>();
    mocks.invoke.mockImplementation((command) =>
      command === statusCommand
        ? statusCalls().length === 1
          ? old.promise
          : Promise.resolve({
              ...found,
              phase: "interrupted_during_save",
              resumable: false,
            })
        : Promise.resolve(otherIpcResponse(command)),
    );
    const { ChatPanel, open, select, useChatStore } = await setup();
    const { acquireQuiescenceLease } =
      await import("@/application/lifecycle/quiescenceLease");
    const { useAgentRunInterruptionStore } =
      await import("@/application/chat/agentRunInterruptionStore");
    open(1);
    await select("chat-a");
    render(<ChatPanel />);
    await waitFor(() => expect(statusCalls()).toHaveLength(1));

    const lease = acquireQuiescenceLease("window-close");
    try {
      if (cancelRead) lease.sealReadsForAuthorityCommit();
      await act(async () => {
        old.resolve(found);
        await vi.dynamicImportSettled();
      });
      expect([
        ...useAgentRunInterruptionStore.getState().byConversation.values(),
      ]).toEqual(["unknown"]);
      expect(screen.queryByRole("region", { name: title })).toBeNull();
      expect(statusCalls()).toHaveLength(1);
    } finally {
      await act(async () => {
        lease.release({ disposition });
      });
    }

    expect(useChatStore.getState().activeSessionId).toBe("chat-a");
    if (disposition === "renderer-teardown") {
      expect(statusCalls()).toHaveLength(1);
    } else {
      expect(await region()).toHaveTextContent("返答の保存中に止まりました。");
      expect(statusCalls()).toHaveLength(2);
      expect(statusCalls()[1]).toEqual(statusCalls()[0]);
    }
  },
);

it("閉じた preview の応答を開き直した preview に反映しない", async () => {
  const old = deferred<unknown>();
  const current = deferred<unknown>();
  mocks.invoke.mockImplementation((command) => {
    if (command === contentCommand)
      return contentCalls().length === 1 ? old.promise : current.promise;
    return Promise.resolve(
      command === statusCommand ? found : otherIpcResponse(command),
    );
  });
  const { ChatPanel, open, select } = await setup();
  open(1);
  await select("chat-a");
  render(
    <StrictMode>
      <ChatPanel />
    </StrictMode>,
  );
  const band = await region();
  const toggle = within(band).getByRole("button", { name: "依頼文を表示" });
  fireEvent.click(toggle);
  await waitFor(() => expect(contentCalls()).toHaveLength(1));
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  await waitFor(() => expect(contentCalls()).toHaveLength(2));
  await act(async () => {
    old.resolve(requestContent);
  });
  expect(within(band).queryByText(request)).toBeNull();
  await act(async () => {
    current.resolve(requestContent);
  });
  expect(within(band).getByText(request)).toBeInTheDocument();
});
