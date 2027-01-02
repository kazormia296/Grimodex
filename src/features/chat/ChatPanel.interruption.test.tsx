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
import type { Editor } from "@tiptap/core";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { AgentRunSendOptions } from "@/application/chat/agentRunInterruptionEntry";
import {
  parseAgentRunResumeRequest,
  type AgentRunInterruptedStatus,
} from "@/../electron/shared/agentRunResumeWire";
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
  loadPreservation: vi.fn(),
  loadResume: vi.fn(),
  beforeLoadResume: vi.fn(),
  resume:
    vi.fn<
      typeof import("@/application/chat/chatAgentResumeStoreActions").resumeAgentRun
    >(),
  saveDocuments: vi.fn(),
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
vi.mock("@/features/editor/editorSaveRegistry", async (original) => ({
  ...(await original<typeof import("@/features/editor/editorSaveRegistry")>()),
  saveDocumentsForKind: mocks.saveDocuments,
}));
vi.mock("./useChatSessionLifecycle", () => ({
  useChatSessionLifecycle: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", { spy: true });
vi.mock("@/features/timelapse/captureChat", async (original) => {
  const actual =
    await original<typeof import("@/features/timelapse/captureChat")>();
  return {
    ...actual,
    recordChatMessageAdd: vi.fn(actual.recordChatMessageAdd),
  };
});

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
  resumeKind: "before_response",
  contentAvailable: true,
  savedPendingDiscard: false,
  userMessageComplete: true,
  waitingFor: null,
  reason: null,
};
const statusCommand = "agent_run_interrupted_status";
const contentCommand = "agent_run_interrupted_content";
const closeCommand = "agent_run_close_after_preserve";
const resumeCommand = "agent_run_resume";
const statusCalls = () =>
  mocks.invoke.mock.calls.filter(([command]) => command === statusCommand);
const contentCalls = () =>
  mocks.invoke.mock.calls.filter(([command]) => command === contentCommand);
const otherIpcResponse = (command: string) =>
  command === "db_execute"
    ? { rows: [] }
    : command === contentCommand
      ? requestContent
      : null;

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
  ["@/application/chat/agentRunPreservation", mocks.loadPreservation],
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
  mocks.resume.mockReset();
  mocks.beforeLoadResume.mockReset();
  vi.doMock("@/application/chat/chatAgentResumeStoreActions", async () => {
    mocks.loadResume();
    await mocks.beforeLoadResume();
    return { resumeAgentRun: mocks.resume };
  });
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
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.doUnmock("@/application/chat/chatAgentResumeStoreActions");
  for (const [module] of lazyModules) vi.doUnmock(module);
});

declare module "vitest" {
  interface TaskMeta {
    notify?: boolean;
  }
}

// 試験ごとに module を読み直すので、混んだ機械では 1 件が数十秒かかる。
const TEST_TIMEOUT_MS = 60_000;
// 帯や確認の表示は遅延読込と IPC の応答を待つので、Testing Library の既定では足りない。
const UI_WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: TEST_TIMEOUT_MS });
const notifyOn = { meta: { notify: true }, timeout: TEST_TIMEOUT_MS };
const notifyOff = { meta: { notify: false }, timeout: TEST_TIMEOUT_MS };

// 混雑時は初回の変換だけで 15 秒を超える。監視モックと旗を設定してから、試験の計時と分けて読む。
// この hook の上限は、固まった時にだけ切れる長さにする。
beforeEach(async ({ task }) => {
  if (!("notify" in task.meta)) return;
  mocks.enabled = task.meta.notify === true;
  await import("./ChatPanel");
}, 180_000);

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
  const select = (sessionId: string | null) =>
    act(async () => {
      await useChatStore.getState().selectSession(sessionId);
    });
  return { ChatPanel, useChatStore, open, select };
}

async function region() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return screen.findByRole("region", { name: title }, UI_WAIT);
}

it(
  "旗が閉じていると追加の IPC と遅延読込がなく、空会話の表示を保つ",
  notifyOff,
  async () => {
    const { ChatPanel, open, select, useChatStore } = await setup();
    open(1);
    await select("chat-a");
    const { InterruptedRunEmptySlot, InterruptedRunSlot } =
      await import("./components/InterruptedRunSlot");
    const slot = render(
      <>
        <InterruptedRunEmptySlot>空の案内</InterruptedRunEmptySlot>
        <InterruptedRunSlot />
      </>,
    );
    await vi.dynamicImportSettled();
    expect(mocks.invoke).not.toHaveBeenCalled();
    slot.unmount();
    render(<ChatPanel />);
    await act(async () => {
      await useChatStore.getState().sendMessage("");
    });
    await vi.dynamicImportSettled();
    const { default: i18next } = await import("@/lib/i18n");
    expect(screen.getByText(i18next.t("chat.noMessages"))).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: title })).toBeNull();
    expect(statusCalls()).toHaveLength(0);
    expect(contentCalls()).toHaveLength(0);
    // 帯の IPC は発生せず、チャットと入力欄の既存の DB 呼び出しだけが残る。
    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      "db_execute",
      "db_execute",
      "db_execute",
      "db_execute",
    ]);
    expect(mocks.loadStore).not.toHaveBeenCalled();
    expect(mocks.loadBar).not.toHaveBeenCalled();
    expect(mocks.loadPreview).not.toHaveBeenCalled();
    expect(mocks.loadTranslations).not.toHaveBeenCalled();
    expect(mocks.loadPreservation).not.toHaveBeenCalled();
    expect(mocks.loadResume).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
    const { ensureAgentRunInterruptTranslations } =
      await import("@/application/chat/agentRunInterruptTranslations");
    ensureAgentRunInterruptTranslations();
    expect(
      screen.queryByText(i18next.t("agentRunInterrupt.rewriteUnavailable")),
    ).toBeNull();
  },
);

async function enableChatSending() {
  const { useProjectStore } = await import("@/features/project/projectStore");
  const { DEFAULT_AI_SETTINGS, useAiSettingsStore } = await import("./store");
  useProjectStore.setState({
    currentProjectId: "project-a",
    projects: [{ id: "project-a", aiPolicy: null }] as never,
  });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "anthropic",
      model: "test-model",
    },
    hasApiKey: true,
  });
}

it(
  "旗が閉じた送信は同期で通り、通常の送信 IPC だけを呼ぶ",
  notifyOff,
  async () => {
    const { ChatPanel, open, select, useChatStore } = await setup();
    const { registerChatContextPreparation } =
      await import("@/application/chat/chatContextPreparation");
    const { chatContextPreparationComposition } =
      await import("@/application/composition/chatContextPreparationComposition");
    registerChatContextPreparation(chatContextPreparationComposition);
    await enableChatSending();
    open(1);
    await select("chat-a");
    render(<ChatPanel />);
    await vi.dynamicImportSettled();
    mocks.invoke.mockClear();
    const { isChatNavigationBlocked } =
      await import("@/lib/chatNavigationGuard");
    const tokenizerStarted = deferred<void>();
    const tokenizer = deferred<Error>();
    mocks.ensureTokenizer.mockImplementationOnce(async () => {
      tokenizerStarted.resolve();
      throw await tokenizer.promise;
    });
    expect(isChatNavigationBlocked()).toBe(false);
    const completion = useChatStore.getState().sendMessage("依頼");
    expect(isChatNavigationBlocked()).toBe(true);
    await tokenizerStarted.promise;
    const commands = mocks.invoke.mock.calls.map(([command]) => command);
    expect(commands).toEqual([]);
    expect(
      commands.filter((command) => command.startsWith("agent_run_")),
    ).toHaveLength(0);
    expect(mocks.loadStore).not.toHaveBeenCalled();
    tokenizer.resolve(new Error("トークナイザーの初期化に失敗"));
    await completion;
  },
);

it(
  "旗が開いた送信を続けて呼んでも利用者の発言は一件だけ",
  notifyOn,
  async () => {
    const { ChatPanel, open, select, useChatStore } = await setup();
    const { registerChatContextPreparation } =
      await import("@/application/chat/chatContextPreparation");
    const { chatContextPreparationComposition } =
      await import("@/application/composition/chatContextPreparationComposition");
    registerChatContextPreparation(chatContextPreparationComposition);
    await enableChatSending();
    open(1);
    await select("chat-a");
    const { useAgentRunInterruptionStore } =
      await import("@/application/chat/agentRunInterruptionStore");
    await waitFor(() => {
      const store = useAgentRunInterruptionStore.getState();
      expect(store.byConversation.get(store.selection!.key)).toBe("none");
    });
    const callsBefore = statusCalls().length;
    render(<ChatPanel />);
    const tokenizerStarted = deferred<void>();
    const tokenizer = deferred<Error>();
    mocks.ensureTokenizer.mockImplementationOnce(async () => {
      tokenizerStarted.resolve();
      throw await tokenizer.promise;
    });
    const first = useChatStore.getState().sendMessage("依頼");
    const second = useChatStore.getState().sendMessage("依頼");
    await tokenizerStarted.promise;
    await second;
    expect(
      useChatStore
        .getState()
        .messages.filter(
          (message) => message.role === "user" && message.content === "依頼",
        ),
    ).toHaveLength(1);
    expect(statusCalls()).toHaveLength(callsBefore + 1);
    tokenizer.resolve(new Error("トークナイザーの初期化に失敗"));
    await first;
  },
);

it(
  "デスクトップの送信を断ると原稿の保存も送信の受理もせず、下書きを残す",
  notifyOn,
  async () => {
    mocks.invoke.mockImplementation(async (command) =>
      command === statusCommand ? found : otherIpcResponse(command),
    );
    const { ChatPanel, open, select } = await setup();
    const { AgentRunDiscardConfirmHost } =
      await import("./components/AgentRunDiscardConfirmHost");
    const { isChatNavigationBlocked } =
      await import("@/lib/chatNavigationGuard");
    await enableChatSending();
    open(1);
    await select("chat-a");
    render(
      <>
        <ChatPanel />
        <AgentRunDiscardConfirmHost />
      </>,
    );
    await region();
    const input = screen.getByRole("textbox");
    const { editor } = input as HTMLElement & { editor: Editor };
    act(() => {
      editor.commands.insertContent("送信前の下書き");
      fireEvent.blur(input);
    });
    const { chatInputDraftKey, readChatInputDraft } =
      await import("./chatInputDraftStorage");
    const key = chatInputDraftKey({
      workspacePath: "/workspace-a",
      projectId: "project-a",
      sessionId: "chat-a",
      scopeSlot: "project:::",
    });
    const savedDraft = readChatInputDraft(key);
    expect(savedDraft).toBeTruthy();
    const submit = screen.getByTestId("chat-send");
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    const cancel = await screen.findByTestId(
      "agent-run-discard-cancel",
      undefined,
      UI_WAIT,
    );
    expect(isChatNavigationBlocked()).toBe(false);
    expect(mocks.saveDocuments).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(cancel));
    expect(editor.getText()).toBe("送信前の下書き");
    expect(readChatInputDraft(key)).toEqual(savedDraft);
    expect(mocks.saveDocuments).not.toHaveBeenCalled();
    expect(contentCalls()).toHaveLength(1);
  },
);

it(
  "モバイルの確認を断ると送信が受理されず、入力欄に下書きを残す",
  notifyOn,
  async () => {
    mocks.invoke.mockImplementation(async (command) =>
      command === statusCommand ? found : otherIpcResponse(command),
    );
    const { open, select, useChatStore } = await setup();
    const { AgentRunDiscardConfirmHost } =
      await import("./components/AgentRunDiscardConfirmHost");
    const { ConnectedMobileWorkspaceSurface } =
      await import("@/features/layout/adaptive/MobileWorkspaceSurfaces");
    const { default: i18next } = await import("@/lib/i18n");
    await enableChatSending();
    open(1);
    await select("chat-a");
    const send = vi.spyOn(useChatStore.getState(), "sendMessage");
    render(
      <>
        <ConnectedMobileWorkspaceSurface
          surface="ai"
          onOpenSettings={() => {}}
        />
        <AgentRunDiscardConfirmHost />
      </>,
    );
    const input = screen.getByRole("textbox", {
      name: i18next.t("mobileWorkspace.surfaces.ai.message"),
    });
    const submit = screen.getByRole("button", {
      name: i18next.t("mobileWorkspace.surfaces.ai.send"),
    });
    fireEvent.change(input, { target: { value: "送信前の下書き" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    const cancel = await screen.findByTestId("agent-run-discard-cancel");
    expect(send).toHaveBeenCalledExactlyOnceWith("送信前の下書き", undefined, {
      _onAccepted: expect.any(Function),
      _onCliNoResponse: expect.any(Function),
    });
    expect(input).toHaveValue("送信前の下書き");
    await act(async () => fireEvent.click(cancel));
    expect(input).toHaveValue("送信前の下書き");
    expect(contentCalls()).toHaveLength(1);
    send.mockRestore();
  },
);

const mastraRun: AgentRunInterruptedStatus = {
  ...found,
  phase: "not_resumable",
  reason: { kind: "not_resumable", code: "route_unsupported" },
  resumable: false,
  resumeKind: null,
  contentAvailable: false,
};
const savedRun = (
  code: "app_shutdown" | "renderer_lost",
): AgentRunInterruptedStatus => ({
  ...mastraRun,
  phase: "saved_pending_discard",
  reason: { kind: "interrupt", code },
  savedPendingDiscard: true,
});

async function showMastraRun(run: AgentRunInterruptedStatus) {
  let discarded = false;
  mocks.invoke.mockImplementation(async (command) => {
    if (command === statusCommand) return discarded ? { status: "none" } : run;
    if (command === contentCommand)
      return { ...requestContent, scope: "none", userMessage: null };
    if (command === closeCommand) {
      discarded = true;
      return { status: "discarded" };
    }
    return otherIpcResponse(command);
  });
  if (run.savedPendingDiscard) {
    mocks.listMessages.mockResolvedValue([
      { ...requestContent.userMessage, sessionId: "chat-a", role: "user" },
      {
        id: "assistant-a",
        sessionId: "chat-a",
        role: "assistant",
        content: "保存した返答",
        createdAt: "2026-12-04T00:00:01.000Z",
      },
    ]);
  }
  const { ChatPanel, open, select, useChatStore } = await setup();
  const { AgentRunDiscardConfirmHost } =
    await import("./components/AgentRunDiscardConfirmHost");
  const { default: i18next } = await import("@/lib/i18n");
  open(1);
  await select("chat-a");
  render(
    <>
      <ChatPanel />
      <AgentRunDiscardConfirmHost />
    </>,
  );
  return { band: await region(), useChatStore, i18next };
}

it.each(["route_unsupported", "restored_from_copy"] as const)(
  "Mastra の帯 (%s) は理由に応じて書き換えの案内を添え、破棄だけを表示する",
  notifyOn,
  async (code) => {
    const { band, i18next } = await showMastraRun({
      ...mastraRun,
      reason: { kind: "not_resumable", code },
    });
    const key = "agentRunInterrupt.rewriteUnavailable";
    for (const language of ["en", "ja"]) {
      await act(async () => {
        await i18next.changeLanguage(language);
      });
      expect(i18next.getResource(language, "translation", key)).toBeTruthy();
      const reason = within(band).getByText(
        i18next.t(`agentRunInterrupt.reason.${code}`),
      );
      const guidance = within(band).queryAllByText(i18next.t(key));
      expect(guidance).toHaveLength(code === "route_unsupported" ? 1 : 0);
      if (guidance.length) expect(reason.nextElementSibling).toBe(guidance[0]);
      expect(within(band).getAllByRole("button")).toEqual([
        within(band).getByRole("button", {
          name: i18next.t("agentRunInterrupt.discard"),
        }),
      ]);
    }
  },
);

it(
  "Mastra の帯は依頼文が未保存なら先に破棄するよう案内する",
  notifyOn,
  async () => {
    const { band, i18next } = await showMastraRun({
      ...mastraRun,
      originRoute: "mastra",
      userMessageComplete: false,
    });
    await act(async () => {
      await i18next.changeLanguage("ja");
    });
    expect(within(band).getByRole("button", { name: "破棄" })).toBeEnabled();
    expect(band).toHaveTextContent(/先に[^。]*破棄/);
    expect(band).not.toHaveTextContent("破棄するか新しい依頼");
  },
);

it.each([
  [{ originRoute: "mastra", userMessageComplete: true }, "rewriteUnavailable"],
  [
    { originRoute: "mastra", userMessageComplete: false },
    "discardUnsavedRequest",
  ],
  [{ userMessageComplete: false }, "rewriteUnavailable"],
] as const)(
  "中断の帯は %o のとき日英で %s を表示する",
  notifyOn,
  async (status, guidance) => {
    const { band, i18next } = await showMastraRun({ ...mastraRun, ...status });
    const key = `agentRunInterrupt.${guidance}`;
    for (const language of ["en", "ja"]) {
      await act(async () => {
        await i18next.changeLanguage(language);
      });
      expect(i18next.getResource(language, "translation", key)).toBeTruthy();
      expect(band).toHaveTextContent(i18next.t(key));
    }
  },
);

it(
  "Mastra の起点を確認できず unavailable なら帯も案内も表示しない",
  notifyOn,
  async () => {
    mocks.invoke.mockImplementation(async (command) =>
      command === statusCommand
        ? { status: "unavailable" }
        : otherIpcResponse(command),
    );
    const { ChatPanel, open, select } = await setup();
    const { default: i18next } = await import("@/lib/i18n");
    open(1);
    await select("chat-a");
    render(<ChatPanel />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(statusCalls()).toHaveLength(1);
    expect(screen.queryByRole("region", { name: title })).toBeNull();
    expect(
      screen.queryByText(i18next.t("agentRunInterrupt.rewriteUnavailable")),
    ).toBeNull();
  },
);

it.each([mastraRun, savedRun("app_shutdown"), savedRun("renderer_lost")])(
  "Mastra の帯 ($reason.code) の破棄は会話の発言を保つ",
  notifyOn,
  async (run) => {
    const { band, useChatStore, i18next } = await showMastraRun(run);
    const entry = await import("@/application/chat/agentRunInterruptionEntry");
    const check = vi.spyOn(entry, "checkAgentRunEntry");
    const send = vi.spyOn(useChatStore.getState(), "sendMessage");
    onTestFinished(() => {
      check.mockRestore();
      send.mockRestore();
    });
    expect(
      within(band).queryByRole("button", {
        name: i18next.t("agentRunInterrupt.resume"),
      }),
    ).toBeNull();
    const before = structuredClone(useChatStore.getState().messages);
    if (run.savedPendingDiscard) {
      expect(before).toHaveLength(2);
      expect(screen.getByText("保存した返答")).toBeVisible();
      expect(
        screen.queryByRole("button", { name: i18next.t("chat.agentContinue") }),
      ).toBeNull();
      expect(band).toHaveTextContent(
        i18next.t("agentRunInterrupt.saved_pending_discard"),
      );
      expect(
        within(band).queryByText(
          i18next.t("agentRunInterrupt.rewriteUnavailable"),
        ),
      ).toBeNull();
    }
    fireEvent.click(
      within(band).getByRole("button", {
        name: i18next.t("agentRunInterrupt.discard"),
      }),
    );
    expect(check).toHaveBeenCalledExactlyOnceWith(
      "discard",
      useChatStore.getState,
      expect.any(Function),
    );
    const accept = await screen.findByTestId("agent-run-discard-accept");
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAccessibleName(
      i18next.t("agentRunInterrupt.discardTitle"),
    );
    expect(dialog).toHaveTextContent(
      i18next.t("agentRunInterrupt.discardNotice"),
    );
    // もともと再開できない回には、再開の説明も、残る内容の説明も出さない。
    for (const key of [
      "confirmDiscard.discard",
      "keepsRequest",
      "keepsReply",
    ]) {
      expect(dialog).not.toHaveTextContent(
        i18next.t(`agentRunInterrupt.${key}`),
      );
    }
    // 確認の前は、残る内容を知るための読みだけで、閉じない。
    expect(contentCalls()).toHaveLength(1);
    expect(
      mocks.invoke.mock.calls.filter(([cmd]) => cmd === closeCommand),
    ).toEqual([]);
    fireEvent.click(accept);
    await waitFor(() => expect(band).not.toBeInTheDocument());
    expect(contentCalls()).toHaveLength(2);
    expect(
      mocks.invoke.mock.calls.filter(([cmd]) => cmd === closeCommand),
    ).toEqual([
      [
        closeCommand,
        {
          ...statusCalls()[0][1],
          runId: run.runId,
          expectedVersion: run.version,
          operationId: expect.any(String),
        },
      ],
    ]);
    expect(useChatStore.getState().messages).toEqual(before);
    if (run.savedPendingDiscard) {
      expect(screen.getByText("保存した返答")).toBeVisible();
    }
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(["send", "app_shutdown", "renderer_lost"] as const)(
  "Mastra の中断を閉じてから次の依頼を開始する (%s)",
  notifyOn,
  async (source) => {
    await enableChatSending();
    const { useTreeStore } = await import("@/features/tree/treeStore");
    useTreeStore.setState({ projectId: "project-a" });
    const { registerChatContextPreparation } =
      await import("@/application/chat/chatContextPreparation");
    const { chatContextPreparationComposition } =
      await import("@/application/composition/chatContextPreparationComposition");
    onTestFinished(
      registerChatContextPreparation(chatContextPreparationComposition),
    );
    const engine = await import("@/application/chat/chatTurnMastraEngine");
    const attempt = vi
      .spyOn(engine, "createMastraTurnAttempt")
      .mockReturnValue({
        preflight: Promise.resolve(true),
        skip: vi.fn(),
        run: vi.fn(),
        release: vi.fn(),
      });
    onTestFinished(() => attempt.mockRestore());
    const { useChatStore, i18next } = await showMastraRun(
      source === "send" ? mastraRun : savedRun(source),
    );
    let send: Promise<unknown> | undefined;
    if (source === "send") {
      act(() => {
        send = useChatStore
          .getState()
          .sendMessage("次の依頼", undefined, { overrideAgentMode: true });
      });
    } else {
      act(() =>
        useChatStore.setState({
          agentContinuation: { sessionId: "chat-a", reason: "output" },
        }),
      );
      const continuation = vi.spyOn(useChatStore.getState(), "sendMessage");
      onTestFinished(() => continuation.mockRestore());
      fireEvent.click(
        screen.getByRole("button", { name: i18next.t("chat.agentContinue") }),
      );
      await waitFor(() => expect(continuation).toHaveBeenCalledOnce());
      send = continuation.mock.results[0].value;
    }
    const accept = await screen.findByTestId("agent-run-discard-accept");
    const entry = source === "send" ? "send" : "continue";
    expect(
      screen.getByText(i18next.t(`agentRunInterrupt.confirmDiscard.${entry}`)),
    ).toBeVisible();
    expect(attempt).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(accept);
      await send;
    });
    const closing = mocks.invoke.mock.calls.findIndex(
      ([cmd]) => cmd === closeCommand,
    );
    expect(closing).toBeGreaterThanOrEqual(0);
    expect(attempt).toHaveBeenCalledOnce();
    expect(mocks.invoke.mock.invocationCallOrder[closing]).toBeLessThan(
      attempt.mock.invocationCallOrder[0],
    );
    expect(attempt.mock.calls[0][0].turnId).not.toBe(
      mocks.invoke.mock.calls[closing][1].operationId,
    );
  },
);

it("帯の破棄を断ると帯が残り確認用の保存計画だけ読む", async () => {
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand ? found : otherIpcResponse(command),
  );
  const { ChatPanel, open, select } = await setup();
  const { AgentRunDiscardConfirmHost } =
    await import("./components/AgentRunDiscardConfirmHost");
  open(1);
  await select("chat-a");
  render(
    <>
      <ChatPanel />
      <AgentRunDiscardConfirmHost />
    </>,
  );
  const band = await region();
  fireEvent.click(within(band).getByRole("button", { name: "破棄" }));
  fireEvent.click(await screen.findByTestId("agent-run-discard-cancel"));
  expect(band).toBeInTheDocument();
  expect(contentCalls()).toHaveLength(1);
});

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
            resumeKind: phase === "resumable" ? "before_response" : null,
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
    const input = screen.getByRole("textbox");
    input.focus();
    const band = await region();
    expect(band).toHaveTextContent(label);
    const resume = within(band).queryByRole("button", {
      name: "続きから再開",
    });
    if (phase === "resumable") expect(resume).toBeEnabled();
    else expect(resume).toBeNull();
    expect(mocks.loadResume).not.toHaveBeenCalled();
    const discard = within(band).queryByRole("button", { name: "破棄" });
    if (phase === "waiting_for_save_replay") expect(discard).toBeNull();
    else expect(discard).toBeEnabled();
    const retry = within(band).queryByRole("button", {
      name: "保存をやり直す",
    });
    if (phase === "waiting_for_save_replay") expect(retry).toBeEnabled();
    else expect(retry).toBeNull();
    expect(mocks.loadPreservation).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(
      screen.getByTestId("chat-scroll-container").compareDocumentPosition(band),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const { default: i18next } = await import("@/lib/i18n");
    expect(screen.queryByText(i18next.t("chat.noMessages"))).toBeNull();
  },
);

// 道具を呼んだ回（batch_resume）も、main の判定が通した時だけ「続ける」を出す。
it.each([
  ["通った回", true],
  ["判定が拒んだ回", false],
] as const)("道具を呼んだ中断の%sの「続ける」", async (_label, allowed) => {
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand
      ? {
          ...found,
          phase: allowed ? "resumable" : "not_resumable",
          runStatus: "interrupted",
          contentAvailable: allowed,
          resumable: allowed,
          resumeKind: allowed ? "batch_resume" : null,
          savedPendingDiscard: false,
          reason: null,
        }
      : otherIpcResponse(command),
  );
  const { ChatPanel, open, select } = await setup();
  open(1);
  await select("chat-a");
  render(<ChatPanel />);
  const band = await region();
  const resume = within(band).queryByRole("button", { name: "続きから再開" });
  if (allowed) expect(resume).toBeEnabled();
  else expect(resume).toBeNull();
  expect(within(band).getByRole("button", { name: "破棄" })).toBeEnabled();
});

it(
  "二度押ししても同じ会話・回・版を一度だけ再開し、送信と破棄を止めて終了後に読み直す",
  notifyOn,
  async () => {
    const finish = deferred<undefined>();
    const reread = deferred<AgentRunInterruptedStatus>();
    mocks.resume.mockImplementation(async ({ set }) => {
      set({ isStreaming: true });
      await finish.promise;
      set({ isStreaming: false });
    });
    mocks.invoke.mockImplementation(async (command) =>
      command === statusCommand
        ? statusCalls().length === 1
          ? found
          : reread.promise
        : otherIpcResponse(command),
    );
    const { ChatPanel, open, select, useChatStore } = await setup();
    const { AgentRunDiscardConfirmHost } =
      await import("./components/AgentRunDiscardConfirmHost");
    await enableChatSending();
    open(1);
    await select("chat-a");
    render(
      <>
        <ChatPanel />
        <AgentRunDiscardConfirmHost />
      </>,
    );
    const band = await region();
    const resume = within(band).getByRole("button", { name: "続きから再開" });
    const discard = within(band).getByRole("button", { name: "破棄" });
    act(() => {
      fireEvent.click(resume);
      fireEvent.click(resume);
      fireEvent.click(discard);
    });
    expect(band).toHaveAttribute("aria-busy", "true");
    expect(resume).toBeDisabled();
    expect(discard).toBeDisabled();
    const onAccepted = vi.fn();
    let sending: Promise<unknown> | undefined;
    await act(async () => {
      sending = useChatStore
        .getState()
        .sendMessage("通常の依頼", undefined, { _onAccepted: onAccepted });
      await vi.dynamicImportSettled();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await sending;
    expect(onAccepted).not.toHaveBeenCalled();
    expect(mocks.saveDocuments).not.toHaveBeenCalled();
    expect(mocks.loadPreservation).not.toHaveBeenCalled();
    expect(mocks.loadResume).toHaveBeenCalledOnce();
    expect(mocks.resume).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        request: {
          projectId: "project-a",
          chatSessionId: "chat-a",
          expectedWorkspacePath: "/workspace-a",
        },
      }),
      expect.objectContaining({ runId: "run-a", version: 2 }),
      expect.any(Function),
      expect.any(Function),
    );
    expect(useChatStore.getState().isStreaming).toBe(true);
    expect(band).toBeInTheDocument();
    expect(band).toHaveTextContent("再開しています…");
    expect(resume).toBeDisabled();
    expect(discard).toBeDisabled();
    expect(statusCalls()).toHaveLength(1);

    await act(async () => finish.resolve(undefined));
    expect(statusCalls()).toHaveLength(2);
    expect(statusCalls()[1]).toEqual(statusCalls()[0]);
    expect(band).toHaveAttribute("aria-busy", "true");
    await act(async () =>
      reread.resolve({
        ...found,
        version: 3,
        phase: "interrupted_during_save",
        resumable: false,
        resumeKind: null,
      }),
    );
    expect(band).toHaveAttribute("aria-busy", "false");
    expect(band).toHaveTextContent("返答の保存中に止まりました。");
    expect(resume).not.toBeInTheDocument();
    expect(discard).toBeEnabled();
  },
);

async function useActualResume() {
  const { resumeAgentRun } = await vi.importActual<
    typeof import("@/application/chat/chatAgentResumeStoreActions")
  >("@/application/chat/chatAgentResumeStoreActions");
  mocks.resume.mockImplementation(resumeAgentRun);
}

it.each(["not_resumable", "unavailable", "error", "conflict", "blocked"])(
  "再開の claim が %s のとき、再開不可が確定した場合だけ通知する",
  notifyOn,
  async (status) => {
    await useActualResume();
    await enableChatSending();
    const { toast } = await import("sonner");
    const failure = vi.spyOn(toast, "error");
    onTestFinished(() => failure.mockRestore());
    mocks.invoke.mockImplementation(async (command) => {
      if (command === statusCommand) return found;
      if (command === "agent_run_notify") return { status: "recorded" };
      if (command !== resumeCommand) return otherIpcResponse(command);
      if (status === "error") throw new Error("応答喪失");
      if (status === "blocked") return { status, reason: "ai_policy" };
      return { status };
    });
    const { ChatPanel, open, select } = await setup();
    open(1);
    await select("chat-a");
    render(<ChatPanel />);
    const band = await region();
    const resume = within(band).getByRole("button", { name: "続きから再開" });
    fireEvent.click(resume);
    await waitFor(() => expect(statusCalls()).toHaveLength(2));
    expect(resume).toBeEnabled();
    expect(mocks.invoke).toHaveBeenCalledWith(resumeCommand, expect.anything());
    if (status === "not_resumable") {
      expect(failure).toHaveBeenCalledExactlyOnceWith(
        "中断した実行を再開できませんでした。",
      );
    } else {
      expect(failure).not.toHaveBeenCalled();
    }
  },
);

it.each(["再開", "破棄"])(
  "再開チャンクの読み込みに失敗しても次の%sを受け付ける",
  async (next) => {
    const { toast } = await import("sonner");
    const failure = vi.spyOn(toast, "error");
    mocks.beforeLoadResume.mockRejectedValueOnce(new Error("読み込みに失敗"));
    mocks.invoke.mockImplementation(async (command) =>
      command === statusCommand ? found : otherIpcResponse(command),
    );
    const { ChatPanel, open, select } = await setup();
    const { AgentRunDiscardConfirmHost } =
      await import("./components/AgentRunDiscardConfirmHost");
    open(1);
    await select("chat-a");
    render(
      <>
        <ChatPanel />
        <AgentRunDiscardConfirmHost />
      </>,
    );
    const band = await region();
    const resume = within(band).getByRole("button", { name: "続きから再開" });
    const discard = within(band).getByRole("button", { name: "破棄" });
    fireEvent.click(resume);
    await waitFor(() =>
      expect(failure).toHaveBeenCalledWith(
        "中断した実行を再開できませんでした。",
      ),
    );
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(resume).toBeEnabled();
    expect(discard).toBeEnabled();

    if (next === "再開") {
      // 次の読み込みが成功する環境を再現する。
      vi.doMock("@/application/chat/chatAgentResumeStoreActions", () => ({
        resumeAgentRun: mocks.resume.mockResolvedValue(undefined),
      }));
      fireEvent.click(resume);
      await waitFor(() => expect(mocks.resume).toHaveBeenCalledOnce());
    } else {
      fireEvent.click(discard);
      const cancel = await screen.findByTestId("agent-run-discard-cancel");
      await act(async () => fireEvent.click(cancel));
    }
    failure.mockRestore();
  },
);

it.each(["会話", "作業領域"])(
  "再開の再照会中に%sを切り替えると元の帯を閉じ、移動先の送信を受け付ける",
  async (scope) => {
    await useActualResume();
    await enableChatSending();
    const { registerChatContextPreparation } =
      await import("@/application/chat/chatContextPreparation");
    const { chatContextPreparationComposition } =
      await import("@/application/composition/chatContextPreparationComposition");
    registerChatContextPreparation(chatContextPreparationComposition);
    const claim = deferred<{ status: "unavailable" }>();
    const reread = deferred<AgentRunInterruptedStatus>();
    const resumeCalls = () =>
      mocks.invoke.mock.calls.filter(([command]) => command === resumeCommand);
    mocks.invoke.mockImplementation(async (command, { chatSessionId } = {}) => {
      if (command === resumeCommand) return claim.promise;
      if (command !== statusCommand) return otherIpcResponse(command);
      if (chatSessionId !== "chat-a") return { status: "none" };
      if (statusCalls().length === 1) return found;
      return statusCalls().length === 3 ? reread.promise : { status: "none" };
    });
    const { ChatPanel, open, select, useChatStore } = await setup();
    open(1);
    await select("chat-a");
    render(<ChatPanel />);
    const band = await region();
    fireEvent.click(within(band).getByRole("button", { name: "続きから再開" }));
    await waitFor(() => expect(resumeCalls()).toHaveLength(1));
    expect(useChatStore.getState().isStreaming).toBe(true);
    await select("chat-b");
    expect(useChatStore.getState().activeSessionId).toBe("chat-b");
    expect(band).not.toBeInTheDocument();
    await useChatStore.getState().sendMessage("再開の受付中");
    expect(useChatStore.getState().streamingSessionIds).toEqual(
      new Set(["chat-a"]),
    );
    await select("chat-a");
    const pendingBand = await region();
    expect(statusCalls()).toHaveLength(2);

    await act(async () => claim.resolve({ status: "unavailable" }));
    await waitFor(() => expect(statusCalls()).toHaveLength(3));
    expect(useChatStore.getState().isStreaming).toBe(false);
    expect(pendingBand).toHaveAttribute("aria-busy", "true");

    if (scope === "会話") await select("chat-b");
    else open(2);
    expect(useChatStore.getState().activeSessionId).toBe(
      scope === "会話" ? "chat-b" : "chat-a",
    );
    expect(pendingBand).not.toBeInTheDocument();
    await waitFor(() => expect(statusCalls()).toHaveLength(4));

    const tokenizerStarted = deferred<void>();
    const stop = deferred<void>();
    mocks.ensureTokenizer.mockImplementationOnce(async () => {
      tokenizerStarted.resolve();
      await stop.promise;
      throw new Error("送信前に試験を終了");
    });
    try {
      await act(async () => {
        const completion = useChatStore.getState().sendMessage("移動先の依頼");
        try {
          await Promise.race([completion, tokenizerStarted.promise]);
          expect(useChatStore.getState().isStreaming).toBe(true);
        } finally {
          stop.resolve();
          await completion;
        }
      });
      if (scope === "会話") {
        await select("chat-a");
        const originalBand = await region();
        expect(originalBand).toHaveAttribute("aria-busy", "true");
        expect(
          within(originalBand).getByRole("button", { name: "破棄" }),
        ).toBeDisabled();
        const beforeAdmittedSend = vi.fn(async () => false);
        const options: AgentRunSendOptions = { beforeAdmittedSend };
        await useChatStore
          .getState()
          .sendMessage("元の会話への依頼", undefined, options);
        expect(beforeAdmittedSend).not.toHaveBeenCalled();
        await select("chat-b");
      }
    } finally {
      vi.useFakeTimers();
      try {
        await act(async () => {
          reread.resolve(found);
          await vi.advanceTimersByTimeAsync(15_001);
        });
      } finally {
        vi.useRealTimers();
      }
    }
    expect(screen.queryByRole("region", { name: title })).toBeNull();
    expect(resumeCalls()).toHaveLength(1);
  },
);

it("再開に対応していない経路では再開を呼び出さず、帯に理由を表示する", async () => {
  await useActualResume();
  await enableChatSending();
  const { DEFAULT_AI_SETTINGS, useAiSettingsStore } = await import("./store");
  const { resolveCurrentPreflightRoute } =
    await import("@/application/chat/chatTurnRouting");
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand ? found : otherIpcResponse(command),
  );
  const { ChatPanel, open, select } = await setup();
  open(1);
  await select("chat-a");
  render(<ChatPanel />);
  const band = await region();
  act(() =>
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "cli",
        cli: { kind: "codex", model: "gpt-5" },
      },
    }),
  );
  expect(resolveCurrentPreflightRoute("agent")?.transport).toBe("cli-exec");
  const resume = within(band).getByRole("button", { name: "続きから再開" });
  fireEvent.click(resume);
  expect(
    await within(band).findByText(
      "現在の AI 接続方法では、この返答を再開できません。",
    ),
  ).toBeInTheDocument();
  expect(mocks.resume).toHaveBeenCalledOnce();
  expect(
    mocks.invoke.mock.calls.some(([command]) => command === resumeCommand),
  ).toBe(false);
  expect(resume).toBeEnabled();
});

it("ライセンスが制限されると再開を押せない理由を出し、読込も invoke もしない", async () => {
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand ? found : otherIpcResponse(command),
  );
  const { ChatPanel, open, select } = await setup();
  const { useLicenseStore } = await import("@/features/license/store");
  open(1);
  await select("chat-a");
  render(<ChatPanel />);
  const band = await region();
  const resume = within(band).getByRole("button", { name: "続きから再開" });
  expect(resume).toBeEnabled();
  act(() =>
    useLicenseStore.setState({ licensingEnabled: true, status: "revoked" }),
  );
  expect(resume).toBeDisabled();
  expect(resume).toHaveAccessibleDescription(
    "現在のライセンスでは再開できません。",
  );
  fireEvent.click(resume);
  await vi.dynamicImportSettled();
  expect(mocks.loadResume).not.toHaveBeenCalled();
  expect(mocks.resume).not.toHaveBeenCalled();
  expect(
    mocks.invoke.mock.calls.some(([command]) => command === resumeCommand),
  ).toBe(false);
});

it("下限前の回収待ちは前の回の案内だけを表示する", async () => {
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand
      ? {
          ...found,
          phase: "waiting_for_recovery",
          runStatus: "running",
          resumable: false,
          resumeKind: null,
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
  const band = screen.getByRole("region", {
    name: "前の回の状態を、まだ確かめられていません。",
  });
  expect(band).toHaveTextContent(
    "前の回は、別の画面や別のパソコンで、まだ動いているかもしれません。30 分を過ぎると、続けられるかを確かめられます。",
  );
  expect(within(band).queryByRole("button")).toBeNull();
  expect(screen.queryByRole("region", { name: title })).toBeNull();
});

it("会話と作業領域の準備を待ち、ターンの失敗が確定してから読み直す", async () => {
  const { ChatPanel, open, useChatStore } = await setup();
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
  const { useAgentRunInterruptionStore } =
    await import("@/application/chat/agentRunInterruptionStore");
  await waitFor(() => {
    const store = useAgentRunInterruptionStore.getState();
    expect(store.byConversation.get(store.selection!.key)).toBe("none");
  });
  render(<ChatPanel />);
  const tokenizerStarted = deferred<void>();
  const tokenizer = deferred<Error>();
  mocks.ensureTokenizer.mockImplementationOnce(async () => {
    tokenizerStarted.resolve();
    throw await tokenizer.promise;
  });
  const completion = useChatStore.getState().sendMessage("依頼");
  await tokenizerStarted.promise;
  expect(
    useChatStore.getState().isStreaming,
    useChatStore.getState().error ?? "ターンが開始されていません",
  ).toBe(true);
  const callsBeforeFailure = statusCalls().length;
  mocks.invoke.mockImplementation(async (command) =>
    command === statusCommand ? found : otherIpcResponse(command),
  );
  expect(screen.queryByRole("region", { name: title })).toBeNull();
  expect(statusCalls()).toHaveLength(callsBeforeFailure);
  tokenizer.resolve(new Error("トークナイザーの初期化に失敗"));
  await completion;
  expect(useChatStore.getState().isStreaming).toBe(false);
  expect(useChatStore.getState().error).toContain(
    "トークナイザーの初期化に失敗",
  );
  await region();
  expect(statusCalls().length).toBeGreaterThan(callsBeforeFailure);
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
        resumeKind: null,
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
  ).toEqual(["続きから再開", "破棄", "依頼文を閉じる"]);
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
              resumeKind: null,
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

const replayRun: AgentRunInterruptedStatus = {
  ...found,
  phase: "waiting_for_save_replay",
  runStatus: "finalizing",
  contentAvailable: true,
  userMessageComplete: false,
  resumable: false,
  resumeKind: null,
};
const replayUser = {
  ...requestContent.userMessage,
  mentionedSceneIds: ["scene-b", "scene-a"],
};
const stoppedAssistant = {
  id: "assistant-a",
  createdAt: "2026-12-04T00:00:01.000Z",
};
const replayPlan = {
  ...requestContent,
  userMessage: replayUser,
  next: "finish_replay",
  stoppedAssistant,
};
const replayRequest = {
  projectId: "project-a",
  chatSessionId: "chat-a",
  expectedWorkspacePath: "/workspace-a",
};
const replayIdentity = {
  ...replayRequest,
  runId: replayRun.runId,
  expectedVersion: replayRun.version,
};
const messageWrites = () =>
  mocks.invoke.mock.calls.filter(
    ([command, args]) =>
      command === "db_execute" &&
      /^insert into "chat_messages"/i.test(args.sql),
  );
const closeCalls = () =>
  mocks.invoke.mock.calls.filter(([command]) => command === closeCommand);

const startReplay = async () => {
  const { default: InterruptedRunBar } =
    await import("./components/InterruptedRunBar");
  render(<InterruptedRunBar />);
  return screen.findByRole("button", { name: "保存をやり直す" });
};

describe("中断した回の保存", () => {
  let browser: import("@/lib/browser-mock").PersistentBrowserMock;
  let readStatus: () => unknown;
  let readPlan: () => unknown;
  let closeRun: () => unknown;
  let beforeSql: (sql: string, params: unknown[]) => void | Promise<void>;
  const sql = (statement: string, params: unknown[] = []) =>
    browser.invoke("db_execute", { sql: statement, params, method: "run" });

  beforeEach(async () => {
    const { createBrowserMock } = await import("@/lib/browser-mock");
    browser = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    await sql(
      "INSERT INTO projects (id, title, language, created_at, updated_at) VALUES ('project-a', '試験', 'ja', ?, ?)",
      [replayUser.createdAt, replayUser.createdAt],
    );
    await sql(
      "INSERT INTO chat_sessions (id, project_id) VALUES ('chat-a', 'project-a')",
    );
    readStatus = () => replayRun;
    readPlan = () => replayPlan;
    closeRun = () => {
      readStatus = () => ({ status: "none" });
      return { status: "finished" };
    };
    beforeSql = () => {};
    const realChatApi =
      await vi.importActual<typeof import("./chatApi")>("./chatApi");
    mocks.listMessages.mockImplementation(realChatApi.listMessages);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === statusCommand) return readStatus();
      if (command === contentCommand) return readPlan();
      if (command === closeCommand) {
        if (!parseAgentRunResumeRequest(closeCommand, args))
          return { status: "refused" };
        return closeRun();
      }
      if (command === "db_execute") {
        await beforeSql(args.sql, args.params);
        return browser.invoke(command, args);
      }
      return otherIpcResponse(command);
    });
    // module の読み直しと DB の作成を含む。混むと hook の既定 10 秒を超える。
  }, 180_000);

  afterEach(() => {
    browser?.close();
    vi.restoreAllMocks();
  });

  it.each([
    ["通常", false],
    ["通常", true],
    ["場面移動中", false],
    ["場面移動中", true],
    ["応答だけ unavailable", false],
    ["応答だけ unavailable", true],
    ["直後は回あり", false],
    ["直後は照会失敗", false],
  ] as const)(
    "依頼文だけの破棄（%s）では直後の返答が保存済みなら残し、画面にしかなければ送信履歴からも除く（保存済み: %s）",
    async (mode, stored) => {
      const { ChatPanel, open, select, useChatStore } = await setup();
      const { AgentRunDiscardConfirmHost } =
        await import("./components/AgentRunDiscardConfirmHost");
      const { sendableHistory } =
        await import("@/application/chat/chatAssistantRowReservation");
      const { tryAcquireTreeNavigationLease } =
        await import("@/lib/chatNavigationGuard");
      const { checkAgentRunEntry } =
        await import("@/application/chat/agentRunInterruptionEntry");
      const { useAgentRunInterruptionStore } =
        await import("@/application/chat/agentRunInterruptionStore");
      let navigation: ReturnType<typeof tryAcquireTreeNavigationLease> = null;
      const delayed = mode === "直後は回あり" || mode === "直後は照会失敗";
      readStatus = () => ({ ...found, userMessageComplete: false });
      readPlan = () => requestContent;
      closeRun = () => {
        if (mode === "場面移動中") navigation = tryAcquireTreeNavigationLease();
        if (delayed) {
          readStatus = () =>
            mode === "直後は回あり" ? found : { status: "unavailable" };
          return { status: "unavailable" };
        }
        readStatus = () => ({ status: "none" });
        return {
          status: mode === "応答だけ unavailable" ? "unavailable" : "discarded",
        };
      };
      const reply = {
        ...stoppedAssistant,
        role: "assistant" as const,
        sessionId: "chat-a",
        content: "返答",
      };
      if (stored)
        await sql(
          "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES (?, 'chat-a', 'assistant', ?, ?)",
          [reply.id, reply.content, reply.createdAt],
        );
      open(1);
      await select("chat-a");
      useChatStore.setState({
        messages: [
          { ...requestContent.userMessage, role: "user", sessionId: "chat-a" },
          reply,
        ],
      });
      render(
        <>
          <ChatPanel />
          <AgentRunDiscardConfirmHost />
        </>,
      );
      const band = await region();
      fireEvent.click(within(band).getByRole("button", { name: "破棄" }));
      fireEvent.click(
        await screen.findByTestId(
          "agent-run-discard-accept",
          undefined,
          UI_WAIT,
        ),
      );
      if (delayed) {
        await waitFor(() => {
          expect(closeCalls()).toHaveLength(1);
          expect(useAgentRunInterruptionStore.getState().saving).toBe(false);
        }, UI_WAIT);
        expect(useChatStore.getState().messages).toContain(reply);
        readStatus = () => ({ status: "none" });
        await act(async () => {
          await useAgentRunInterruptionStore.getState().refresh();
        });
      }
      await waitFor(() => expect(band).not.toBeInTheDocument(), UI_WAIT);
      if (mode === "場面移動中") {
        expect(navigation).not.toBeNull();
        navigation!.release();
      }
      expect(checkAgentRunEntry("send", useChatStore.getState)).toBe(true);
      const ids = stored ? ["user-a", reply.id] : ["user-a"];
      expect(useChatStore.getState().messages.map((row) => row.id)).toEqual(
        ids,
      );
      expect(
        sendableHistory(useChatStore.getState().messages).map((row) => row.id),
      ).toEqual(ids);
      expect(contentCalls()).toHaveLength(2);
      expect(closeCalls()).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  async function openReplay() {
    const context = await setup();
    context.open(1);
    await context.select("chat-a");
    const button = await startReplay();
    expect(mocks.loadPreservation).not.toHaveBeenCalled();
    return { ...context, button };
  }

  async function watchChronicle() {
    const capture = await import("@/features/timelapse/captureChat");
    const reserve = capture.reserveChatMessageAdds;
    const committed = vi.fn();
    vi.spyOn(capture, "reserveChatMessageAdds").mockImplementation((events) => {
      const reservation = reserve(events);
      return {
        commit() {
          committed(events.map(({ messageId }) => messageId));
          reservation.commit();
        },
        discard: reservation.discard,
      };
    });
    return committed;
  }

  it.each([true, false])(
    "予約行の有無が %s でも元の ID と時刻で保存し DB 順で反映する",
    async (reserved) => {
      const { toast } = await import("sonner");
      const failure = vi.spyOn(toast, "error");
      if (reserved) {
        await sql(
          "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES (?, 'chat-a', 'assistant', '', ?)",
          [stoppedAssistant.id, stoppedAssistant.createdAt],
        );
      }
      await sql(
        "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES ('later', 'chat-a', 'user', '後の依頼', '2026-12-04T00:00:02.000Z')",
      );
      const committed = await watchChronicle();
      const { scheduleChatIndex } =
        await import("@/features/semantic-search/scheduler");
      const { useChatStore, button } = await openReplay();
      fireEvent.click(button);
      await waitFor(() =>
        expect(screen.queryByRole("region", { name: title })).toBeNull(),
      );

      const writes = messageWrites();
      expect(writes).toHaveLength(2);
      expect(writes[0]?.[1].params).toEqual([
        replayUser.id,
        "chat-a",
        "user",
        replayUser.content,
        null,
        null,
        null,
        null,
        JSON.stringify({ mentioned_scene_ids: replayUser.mentionedSceneIds }),
        0,
        0,
        replayUser.createdAt,
      ]);
      expect(writes[1]?.[1].params.slice(0, 12)).toEqual([
        stoppedAssistant.id,
        "chat-a",
        "assistant",
        "",
        null,
        null,
        null,
        null,
        '{"stopped":true}',
        0,
        0,
        stoppedAssistant.createdAt,
      ]);
      expect(writes[1]?.[1].sql).toMatch(/on conflict .* do update/i);
      expect(
        mocks.invoke.mock.calls
          .filter(
            ([command, args]) =>
              [statusCommand, contentCommand, closeCommand].includes(command) ||
              (command === "db_execute" &&
                /^insert into "chat_messages"/i.test(args.sql)),
          )
          .map(([command]) => command),
      ).toEqual([
        statusCommand,
        statusCommand,
        contentCommand,
        "db_execute",
        "db_execute",
        closeCommand,
        statusCommand,
      ]);
      expect(contentCalls()).toEqual([[contentCommand, replayIdentity]]);
      expect(closeCalls()).toEqual([
        [closeCommand, { ...replayIdentity, operationId: expect.any(String) }],
      ]);
      expect(committed.mock.calls).toEqual([[[replayUser.id]]]);
      const { recordChatMessageAdd } =
        await import("@/features/timelapse/captureChat");
      expect(recordChatMessageAdd).not.toHaveBeenCalled();
      expect(vi.mocked(scheduleChatIndex).mock.calls).toEqual([
        [replayUser.id],
      ]);
      const messages = useChatStore.getState().messages;
      expect(messages.map(({ id }) => id)).toEqual([
        replayUser.id,
        stoppedAssistant.id,
        "later",
      ]);
      expect(messages[1]).toMatchObject({
        content: "",
        metadata: '{"stopped":true}',
      });
      const { visibleChatRows } = await import("./chatMessageRows");
      const { sendableHistory } =
        await import("@/application/chat/chatAssistantRowReservation");
      expect(visibleChatRows(messages, false).map(({ id }) => id)).toEqual([
        replayUser.id,
        "later",
      ]);
      expect(sendableHistory(messages).map(({ id }) => id)).toEqual([
        replayUser.id,
        "later",
      ]);
      expect(failure).not.toHaveBeenCalled();
    },
  );

  it("読み直しで未保存の発言を残し、同じ ID の発言は DB の内容で時刻順に表示する", async () => {
    const { useChatStore, button } = await openReplay();
    const unsaved = {
      id: "unsaved",
      sessionId: "chat-a",
      role: "assistant",
      content: "メモリにだけ残った返答",
      createdAt: "2026-12-04T00:00:00.500Z",
    } as const;
    act(() => {
      useChatStore.setState({
        messages: [
          unsaved,
          {
            id: replayUser.id,
            sessionId: "chat-a",
            role: "user",
            content: "古い表示",
            createdAt: replayUser.createdAt,
          },
        ],
      });
    });

    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: title })).toBeNull(),
    );
    expect(
      useChatStore.getState().messages.map(({ id, content }) => [id, content]),
    ).toEqual([
      [replayUser.id, replayUser.content],
      [unsaved.id, unsaved.content],
      [stoppedAssistant.id, ""],
    ]);
  });

  it("制限プロファイルで保存を拒否されたら理由を表示し、回を残す", async () => {
    const { toast } = await import("sonner");
    const failure = vi.spyOn(toast, "error");
    const bridge = window.grimodex;
    if (!bridge) throw new Error("IPC の試験用ブリッジがない");
    const invoke = bridge.invoke;
    vi.spyOn(bridge, "invoke").mockImplementation(async (command, args) => {
      if (
        command === "db_execute" &&
        /^insert into "chat_messages"/i.test(String(args?.sql))
      ) {
        return {
          ok: false,
          error:
            "D2A_EGRESS_DENIED: plaintext-publication: route db_execute is unavailable in profile local-only mode",
        };
      }
      return invoke(command, args);
    });
    const { button, useChatStore } = await openReplay();
    fireEvent.click(button);
    const region = screen.getByRole("region", { name: title });
    // 制限は解けるまで続くので、消えるトーストではなく帯の中に理由を残す。
    expect(
      await within(region).findByText(
        "現在のプロファイルでは会話に保存できないため、この回はこのまま残ります。",
      ),
    ).toBeInTheDocument();
    expect(button).toBeEnabled();
    expect(closeCalls()).toHaveLength(0);
    expect(useChatStore.getState().messages).toEqual([]);
    expect(failure).not.toHaveBeenCalled();
  });

  it.each([
    ["依頼文", replayUser.id],
    ["停止行", stoppedAssistant.id],
    ["セッションの更新", null],
    ["回収待ちに変わるセッションの更新", null],
    ["版が変わるセッションの更新", null],
  ] as const)(
    "%s の保存が失敗したら close せず保存済みの会話を反映する",
    async (stage, messageId) => {
      const { toast } = await import("sonner");
      const failure = vi.spyOn(toast, "error");
      const committed = await watchChronicle();
      closeRun = () => ({ status: "needs_preserve" });
      beforeSql = (statement, params) => {
        if (
          messageId !== null &&
          /^insert/i.test(statement) &&
          params[0] === messageId
        ) {
          throw new Error("保存失敗");
        }
        if (messageId === null && /^update "chat_sessions"/i.test(statement)) {
          readStatus = () => ({
            ...replayRun,
            userMessageComplete: true,
            contentAvailable: false,
            ...(stage === "回収待ちに変わるセッションの更新"
              ? {
                  phase: "waiting_for_recovery",
                  reason: { kind: "fixed", code: "waiting_for_recovery" },
                }
              : {}),
            ...(stage === "版が変わるセッションの更新"
              ? { version: replayRun.version + 1 }
              : {}),
          });
          throw new Error("保存失敗");
        }
      };
      const { button, useChatStore } = await openReplay();
      fireEvent.click(button);
      await waitFor(() =>
        expect(failure).toHaveBeenCalledExactlyOnceWith(
          "停止した回の保存を確認できませんでした。",
        ),
      );
      expect(statusCalls()).toHaveLength(3);
      expect(closeCalls()).toHaveLength(0);
      expect(messageWrites()).toHaveLength(stage === "停止行" ? 2 : 1);
      expect(committed.mock.calls).toEqual(
        stage === "依頼文" || stage === "版が変わるセッションの更新"
          ? []
          : [[[replayUser.id]]],
      );
      expect(contentCalls()).toHaveLength(1);
      expect(useChatStore.getState().messages.map(({ id }) => id)).toEqual(
        stage === "依頼文" ? [] : [replayUser.id],
      );
    },
  );

  it.each(["needs_preserve", "conflict", "終端後の時間切れ"] as const)(
    "%s の close を成功扱いせず、保存済みの会話を反映する",
    async (result) => {
      const { toast } = await import("sonner");
      const failure = vi.spyOn(toast, "error");
      closeRun = () => {
        if (result === "終端後の時間切れ") {
          readStatus = () => ({ status: "none" });
          throw new Error("IPC が時間切れになった");
        }
        return { status: result };
      };
      const { button, useChatStore } = await openReplay();
      fireEvent.click(button);
      await waitFor(() => expect(statusCalls()).toHaveLength(3));
      await waitFor(() =>
        expect(failure).toHaveBeenCalledWith(
          "停止した回の保存を確認できませんでした。",
        ),
      );
      if (result === "終端後の時間切れ") {
        expect(screen.queryByRole("region", { name: title })).toBeNull();
      } else {
        expect(button).toBeEnabled();
      }
      expect(closeCalls()).toHaveLength(1);
      expect(contentCalls()).toHaveLength(1);
      const messages = useChatStore.getState().messages;
      expect(messages.map(({ id }) => id)).toEqual([
        replayUser.id,
        stoppedAssistant.id,
      ]);
      const { sendableHistory } =
        await import("@/application/chat/chatAssistantRowReservation");
      expect(sendableHistory(messages).map(({ id }) => id)).toEqual([
        replayUser.id,
      ]);
    },
  );

  it("会話の読み直しに失敗しても close の成功を返す", async () => {
    const { button } = await openReplay();
    mocks.listMessages.mockRejectedValueOnce(new Error("読込みに失敗した"));
    const { useAgentRunInterruptionStore } =
      await import("@/application/chat/agentRunInterruptionStore");
    const { selection, retrySave } = useAgentRunInterruptionStore.getState();
    if (!selection) throw new Error("会話が選ばれていない");
    await act(async () => {
      await expect(retrySave(selection, replayRun)).resolves.toBe(true);
    });
    expect(button).not.toBeInTheDocument();
  });

  it("手動でやり直しても保存済みの依頼文を記録し直さない", async () => {
    const committed = await watchChronicle();
    closeRun = () => ({ status: "needs_preserve" });
    const { button, useChatStore } = await openReplay();
    fireEvent.click(button);
    await waitFor(() => expect(closeCalls()).toHaveLength(1));
    await waitFor(() => expect(button).toBeEnabled());
    readStatus = () => ({
      ...replayRun,
      contentAvailable: false,
      userMessageComplete: true,
    });
    readPlan = () => ({ ...replayPlan, scope: "none", userMessage: null });
    closeRun = () => {
      readStatus = () => ({ status: "none" });
      return { status: "finished" };
    };
    fireEvent.click(button);
    await waitFor(() => expect(closeCalls()).toHaveLength(2));
    expect(useChatStore.getState().messages).toHaveLength(2);
    expect(messageWrites().map(([, args]) => args.params[0])).toEqual([
      replayUser.id,
      stoppedAssistant.id,
      stoppedAssistant.id,
    ]);
    expect(committed.mock.calls).toEqual([[[replayUser.id]]]);
  });

  it("流し直し以外の計画では保存しない", async () => {
    readPlan = () => requestContent;
    const { button } = await openReplay();
    fireEvent.click(button);
    await waitFor(() => expect(statusCalls()).toHaveLength(3));
    expect(messageWrites()).toHaveLength(0);
    expect(closeCalls()).toHaveLength(0);
  });

  it("帯の版が古い場合は依頼文を取得せず、新しい状態を表示する", async () => {
    const { button } = await openReplay();
    readStatus = () => ({
      ...replayRun,
      version: replayRun.version + 1,
      phase: "interrupted_during_save",
      runStatus: "interrupted",
    });
    fireEvent.click(button);
    expect(
      await screen.findByText("返答の保存中に止まりました。"),
    ).toBeInTheDocument();
    expect(contentCalls()).toHaveLength(0);
    expect(messageWrites()).toHaveLength(0);
    expect(closeCalls()).toHaveLength(0);
  });

  it("異なる確定行とは衝突し、上書きも close もしない", async () => {
    await sql(
      "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES (?, 'chat-a', 'assistant', '確定済みの返答', ?)",
      [stoppedAssistant.id, stoppedAssistant.createdAt],
    );
    const { button } = await openReplay();
    fireEvent.click(button);
    await waitFor(() => expect(statusCalls()).toHaveLength(3));
    expect(closeCalls()).toHaveLength(0);
    const { listMessages } =
      await vi.importActual<typeof import("./chatApi")>("./chatApi");
    expect(
      (await listMessages("chat-a")).map(({ content }) => content),
    ).toEqual([replayUser.content, "確定済みの返答"]);
  });

  it("同じ ID に別の依頼文が保存された競合では Chronicle に記録しない", async () => {
    const committed = await watchChronicle();
    readPlan = async () => {
      await sql(
        "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES (?, 'chat-a', 'user', '別の依頼文', ?)",
        [replayUser.id, replayUser.createdAt],
      );
      readStatus = () => ({ ...replayRun, userMessageComplete: true });
      return replayPlan;
    };
    const { button } = await openReplay();
    fireEvent.click(button);
    await waitFor(() => expect(statusCalls()).toHaveLength(3));
    await waitFor(() => expect(button).toBeEnabled());
    expect(committed).not.toHaveBeenCalled();
    expect(closeCalls()).toHaveLength(0);
  });

  it.each([
    "会話",
    "プロジェクト",
    "作業領域",
    "生成開始",
    "停止開始",
  ] as const)("計画を待つ途中の %s の変化で書き込まない", async (change) => {
    const plan = deferred<unknown>();
    readPlan = () => plan.promise;
    const { open, select, useChatStore, button } = await openReplay();
    const { publishCurrentProjectId } =
      await import("@/application/project/currentProjectAuthority");
    const { acquireQuiescenceLease } =
      await import("@/application/lifecycle/quiescenceLease");
    const { flushQuiescenceProviderStage } =
      await import("@/lib/quiescenceProviders");
    fireEvent.click(button);
    await waitFor(() => expect(contentCalls()).toHaveLength(1));
    let release: (() => void) | undefined;
    if (change === "会話") await select(null);
    if (change === "プロジェクト") publishCurrentProjectId("project-b");
    if (change === "作業領域") open(2);
    if (change === "生成開始")
      act(() => useChatStore.setState({ isStreaming: true }));
    if (change === "停止開始")
      release = acquireQuiescenceLease("window-close").release;
    try {
      await act(async () => {
        plan.resolve(replayPlan);
        await flushQuiescenceProviderStage("scoped-mutations");
      });
      expect(messageWrites()).toHaveLength(0);
      expect(closeCalls()).toHaveLength(0);
    } finally {
      await act(async () => release?.());
    }
  });

  it.each(["生成中", "停止中"] as const)(
    "%s に押しても新しい保存を始めない",
    async (state) => {
      const { button, useChatStore } = await openReplay();
      const { acquireQuiescenceLease } =
        await import("@/application/lifecycle/quiescenceLease");
      let release: (() => void) | undefined;
      // ボタンが消える前に操作が届いても開始しない。
      await act(async () => {
        if (state === "生成中") useChatStore.setState({ isStreaming: true });
        else release = acquireQuiescenceLease("window-close").release;
        fireEvent.click(button);
        await vi.dynamicImportSettled();
      });
      expect(contentCalls()).toHaveLength(0);
      expect(messageWrites()).toHaveLength(0);
      expect(closeCalls()).toHaveLength(0);
      await act(async () => release?.());
    },
  );

  it("停止の drain が進行中の保存を待ち、後続の停止行と close は実行しない", async () => {
    const committed = await watchChronicle();
    const inserted = deferred<void>();
    beforeSql = (statement, params) =>
      /^insert/i.test(statement) && params[0] === replayUser.id
        ? inserted.promise
        : undefined;
    const { button } = await openReplay();
    const { acquireQuiescenceLease } =
      await import("@/application/lifecycle/quiescenceLease");
    const { flushQuiescenceProviderStage } =
      await import("@/lib/quiescenceProviders");
    fireEvent.click(button);
    await waitFor(() => expect(messageWrites()).toHaveLength(1));
    const lease = acquireQuiescenceLease("window-close");
    try {
      const drained = vi.fn();
      const flush =
        flushQuiescenceProviderStage("scoped-mutations").then(drained);
      await act(async () => {});
      expect(drained).not.toHaveBeenCalled();
      await act(async () => {
        inserted.resolve();
        await flush;
      });
      expect(drained).toHaveBeenCalledOnce();
      expect(messageWrites()).toHaveLength(1);
      expect(closeCalls()).toHaveLength(0);
      expect(committed.mock.calls).toEqual([[[replayUser.id]]]);
    } finally {
      inserted.resolve();
      await act(async () => lease.release());
    }
  });

  it("二度押ししても一度だけ保存し、処理中のボタンを無効にする", async () => {
    const plan = deferred<unknown>();
    readPlan = () => plan.promise;
    const { button } = await openReplay();
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await waitFor(() => expect(contentCalls()).toHaveLength(1));
    expect(button).toBeDisabled();
    expect(await region()).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("停止した回を保存しています…")).toBeInTheDocument();
    await act(async () => plan.resolve(replayPlan));
    await waitFor(() => expect(closeCalls()).toHaveLength(1));
    expect(contentCalls()).toHaveLength(1);
    expect(messageWrites()).toHaveLength(2);
  });
});
