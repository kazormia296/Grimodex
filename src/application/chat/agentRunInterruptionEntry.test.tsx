// @vitest-environment happy-dom
import {
  configure,
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { AgentRunInterruptedStatus } from "@/../electron/shared/agentRunResumeWire";
import type { ChatState } from "./chatStoreTypes";

// 負荷の高い実行でも、画面の要素が現れるまで待つ。
configure({ asyncUtilTimeout: 30_000 });

const mocks = vi.hoisted(() => ({
  enabled: true,
  invoke: vi.fn(),
  addMessage: vi.fn(),
  listMessages: vi.fn(),
  listSessions: vi.fn(),
  gateLoaded: vi.fn(),
  dialogLoaded: vi.fn(),
  dialogFails: false,
  notify: vi.fn(),
  restricted: false,
}));

vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return mocks.enabled;
  },
}));
vi.mock("@/features/chat/chatApi", () => ({
  addMessage: mocks.addMessage,
  listMessages: mocks.listMessages,
  listSessions: mocks.listSessions,
}));
vi.mock("sonner", () => ({ toast: { error: mocks.notify } }));
vi.mock("@/features/license/gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/license/gate")>()),
  isWriteRestrictedByLicense: () => mocks.restricted,
  useLicenseWriteRestricted: () => mocks.restricted,
}));

const entries = [
  ["送信", "send"],
  ["再生成・Agent の再試行", "regenerate"],
  ["続行", "continue"],
  ["assistant の返答の削除", "deleteReply"],
  ["A/B の採用", "adopt"],
  ["帯の破棄", "discard"],
] as const;

const request = {
  projectId: "project-a",
  chatSessionId: "chat-a",
  expectedWorkspacePath: "/workspace-a",
};
const run: AgentRunInterruptedStatus = {
  status: "found",
  runId: "run-a",
  version: 3,
  runStatus: "interrupted",
  phase: "resumable",
  waitingFor: null,
  resumable: true,
  resumeKind: "before_response",
  contentAvailable: true,
  savedPendingDiscard: false,
  userMessageComplete: false,
  reason: null,
};
const target = { ...request, runId: run.runId, expectedVersion: run.version };
const userMessage = {
  id: "user-a",
  createdAt: "2026-12-04T00:00:00.000Z",
  content: "保存する依頼文",
  mentionedSceneIds: ["scene-a"],
};
const stoppedAssistant = {
  id: "assistant-a",
  createdAt: userMessage.createdAt,
};
const partialReply = { ...stoppedAssistant, content: "途中の文\n\n続き" };
const both = {
  status: "found",
  next: "discard",
  scope: "user_and_assistant",
  userMessage,
  assistantMessage: partialReply,
};
const userOnly = { ...both, scope: "user_only", assistantMessage: null };
const status = "agent_run_interrupted_status";
const content = "agent_run_interrupted_content";
const close = "agent_run_close_after_preserve";

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.dialogFails = false;
  mocks.restricted = false;
  vi.doMock("./agentRunInterruptionGate", async (original) => {
    mocks.gateLoaded();
    return original();
  });
  vi.doMock(
    "@/features/chat/components/AgentRunDiscardConfirmDialog",
    async (original) => {
      mocks.dialogLoaded();
      if (mocks.dialogFails) throw new Error("確認画面の読込失敗");
      return original();
    },
  );
  mocks.addMessage
    .mockReset()
    .mockImplementation(async (sessionId, role, content, extra) => ({
      ...extra,
      sessionId,
      role,
      content,
    }));
  mocks.listMessages.mockReset().mockResolvedValue([]);
  mocks.listSessions.mockReset().mockResolvedValue([]);
  respond();
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (command: string, args: unknown) => ({
      ok: true,
      value: await mocks.invoke(command, args),
    }),
  });
});

it("不明な状態は Mastra 限定で送信し、none のキャッシュも送信前に再確認する", async () => {
  mocks.invoke.mockResolvedValue({ status: "unavailable" });
  const { chat, captureAgentRunEntryAuthority } = await setup();
  const { checkSelectedRun } = await import("./agentRunInterruptionGate");
  const requireMastra = vi.fn();
  const authority = captureAgentRunEntryAuthority(chat.getState);

  await expect(
    checkSelectedRun("send", authority, () => true, undefined, requireMastra),
  ).resolves.toBe(true);
  expect(requireMastra).toHaveBeenCalledOnce();
  mocks.invoke.mockResolvedValue({ status: "none" });
  await expect(
    checkSelectedRun("send", authority, () => true, undefined, requireMastra),
  ).resolves.toBe(true);
  await expect(
    checkSelectedRun("send", authority, () => true, undefined, requireMastra),
  ).resolves.toBe(true);
  mocks.invoke.mockResolvedValue({ status: "mastra_active" });
  await expect(
    checkSelectedRun("send", authority, () => true, undefined, requireMastra),
  ).resolves.toBe(true);
  expect(requireMastra).toHaveBeenCalledTimes(2);
  expect(
    mocks.invoke.mock.calls.filter(([command]) => command === status).length,
  ).toBeGreaterThanOrEqual(4);
});

it("不明な状態の再生成は旧経路へ進めない", async () => {
  mocks.invoke.mockResolvedValue({ status: "unavailable" });
  const { chat, captureAgentRunEntryAuthority } = await setup();
  const { checkSelectedRun } = await import("./agentRunInterruptionGate");
  const requireMastra = vi.fn();
  const authority = captureAgentRunEntryAuthority(chat.getState);
  await expect(
    checkSelectedRun(
      "regenerate",
      authority,
      () => true,
      undefined,
      requireMastra,
    ),
  ).resolves.toBe(true);
  expect(requireMastra).toHaveBeenCalledOnce();
  mocks.invoke.mockResolvedValue({ status: "mastra_active" });
  await expect(
    checkSelectedRun(
      "regenerate",
      authority,
      () => true,
      undefined,
      requireMastra,
    ),
  ).resolves.toBe(true);
  expect(requireMastra).toHaveBeenCalledTimes(2);
});

it.each(["send", "continue", "regenerate"] as const)(
  "旧経路の回収待ちを含む控えは %s を同期で通す",
  async (entry) => {
    const recovery: AgentRunInterruptedStatus = {
      ...run,
      phase: "waiting_for_recovery",
      runStatus: "running",
      resumable: false,
      resumeKind: null,
      contentAvailable: false,
      reason: { kind: "fixed", code: "waiting_for_recovery" },
    };
    respond(recovery);
    const { chat, checkAgentRunEntry } = await setup();
    const requireMastra = vi.fn();
    await expect(
      Promise.resolve(
        checkAgentRunEntry(entry, chat.getState, () => true, requireMastra),
      ),
    ).resolves.toBe(true);
    expect(requireMastra).not.toHaveBeenCalled();
    expect(screen.queryByRole("region")).toBeNull();
    expect(mocks.addMessage).not.toHaveBeenCalled();
  },
);

it("Mastra の回収待ちは Mastra 専用で送る", async () => {
  const recovery: AgentRunInterruptedStatus = {
    ...run,
    originRoute: "mastra",
    phase: "waiting_for_recovery",
    runStatus: "running",
    resumable: false,
    resumeKind: null,
    contentAvailable: false,
    reason: { kind: "fixed", code: "waiting_for_recovery" },
  };
  respond(recovery);
  const { chat, checkAgentRunEntry } = await setup();
  const requireMastra = vi.fn();
  await expect(
    Promise.resolve(
      checkAgentRunEntry("send", chat.getState, () => true, requireMastra),
    ),
  ).resolves.toBe(true);
  expect(requireMastra).toHaveBeenCalledOnce();
});

it("中断がないと確認済みの会話は追加の IPC なしで同期で通る", async () => {
  mocks.invoke.mockResolvedValue({ status: "none" });
  const { start, operation, loadAgentRunInterruptionGate } = await setup();
  await loadAgentRunInterruptionGate();
  await vi.dynamicImportSettled();
  mocks.invoke.mockClear();
  expect(start("send")).toBe(true);
  expect(operation).toHaveBeenCalledOnce();
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.dialogLoaded).not.toHaveBeenCalled();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.doUnmock("./agentRunInterruptionGate");
  vi.doUnmock("@/features/chat/chatStore");
  vi.doUnmock("@/features/chat/components/AgentRunDiscardConfirmDialog");
});

function respond(
  current:
    | AgentRunInterruptedStatus
    | {
        status: "none" | "unavailable" | "mastra_active";
        runId?: string;
        version?: number;
      } = run,
  closeResult = "phase" in current &&
  current.phase === "waiting_for_save_replay"
    ? "finished"
    : "discarded",
  plan?: object,
) {
  let discarded = false;
  mocks.invoke.mockReset().mockImplementation(async (command) => {
    if (command === status) return discarded ? { status: "none" } : current;
    if (command === close) {
      discarded =
        closeResult === "discarded" || closeResult === "discarded_unreadable";
      return { status: closeResult };
    }
    if (command === content) {
      if (plan) return plan;
      return {
        status: "found",
        scope:
          "contentAvailable" in current && current.contentAvailable
            ? "user_only"
            : "none",
        userMessage:
          "contentAvailable" in current && current.contentAvailable
            ? userMessage
            : null,
        assistantMessage: null,
        ...("phase" in current && current.phase === "waiting_for_save_replay"
          ? { next: "finish_replay", stoppedAssistant }
          : { next: "discard" }),
      };
    }
    throw new Error(command);
  });
}

async function setup() {
  const entry = await import("./agentRunInterruptionEntry");
  const chat = createStore<ChatState>(
    () =>
      ({
        activeSessionId: request.chatSessionId,
        activeProjectId: request.projectId,
        pendingUserQuestionBySession: new Map(),
        chatScope: "project",
        messages: [],
      }) as unknown as ChatState,
  );
  const operation = vi.fn();
  const trackTurn = vi.fn(<T,>(task: Promise<T>) => task);
  if (mocks.enabled) {
    const { default: i18next } = await import("@/lib/i18n");
    await i18next.changeLanguage("ja");
    const { publishCurrentProjectId } =
      await import("@/application/project/currentProjectAuthority");
    const { setCurrentWorkspaceIdentity } =
      await import("@/runtime/workspaceIdentity");
    const { useWorkspaceStore } = await import("@/features/workspace/store");
    const { observeInterruptedRuns } =
      await import("./agentRunInterruptionStore");
    const { AgentRunDiscardConfirmHost } =
      await import("@/features/chat/components/AgentRunDiscardConfirmHost");
    publishCurrentProjectId(request.projectId);
    setCurrentWorkspaceIdentity({
      path: request.expectedWorkspacePath,
      openRevision: 1,
    });
    useWorkspaceStore.setState({
      activeWorkspacePath: request.expectedWorkspacePath,
      workspaceOpenRevision: 1,
      workspaceHydrated: true,
    });
    observeInterruptedRuns({
      get: chat.getState,
      set: chat.setState,
      subscribe: chat.subscribe,
      turnRuntime: {
        coordinator: { any: () => null },
        hasPendingCompletedTurnPersistence: () => false,
        hasPendingTurns: () => false,
        trackTurn,
      } as unknown as Parameters<
        typeof observeInterruptedRuns
      >[0]["turnRuntime"],
    });
    render(<AgentRunDiscardConfirmHost />);
  }
  function start(kind: (typeof entries)[number][1]) {
    const decision = entry.checkAgentRunEntry(kind, chat.getState);
    if (decision === true) {
      operation();
      return true;
    }
    return decision.then((ok) => {
      if (ok) operation();
      return ok;
    });
  }
  return { ...entry, chat, operation, start, trackTurn };
}

it.each(entries)(
  "%s は旗が閉じていると同期で通り、機能の読込も IPC もない",
  async (_, kind) => {
    mocks.enabled = false;
    const { start, operation } = await setup();
    expect(start(kind)).toBe(true);
    expect(operation).toHaveBeenCalledOnce();
    await vi.dynamicImportSettled();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.gateLoaded).not.toHaveBeenCalled();
    expect(mocks.dialogLoaded).not.toHaveBeenCalled();
  },
);

it.each([
  ["resumable", true],
  ["blocked", true],
  ["not_resumable", false],
  ["interrupted_during_save", false],
  ["saved_pending_discard", false],
] as const)(
  "帯の破棄の確認は %s に合わせて再開の説明を出す",
  async (phase, warns) => {
    respond({
      ...run,
      phase,
      resumable: phase === "resumable",
      resumeKind: phase === "resumable" ? "before_response" : null,
      savedPendingDiscard: phase === "saved_pending_discard",
    });
    const { start } = await setup();
    const decision = start("discard");
    // 確認画面は遅延読込で、並列実行の初回は既定の 1 秒を超える。
    const dialog = await screen.findByRole("dialog", {}, { timeout: 10_000 });
    expect(dialog).toHaveAccessibleName("途中で止まった返答を破棄しますか？");
    expect(dialog.textContent?.includes("続きから再開できなくなります。")).toBe(
      warns,
    );
    expect(dialog).toHaveTextContent(
      "すでに行った書き換えは取り消されません。",
    );
    expect(screen.getByTestId("agent-run-discard-accept")).toHaveTextContent(
      "破棄する",
    );
    fireEvent.click(screen.getByRole("button", { name: "やめる" }));
    await expect(decision).resolves.toBe(false);
  },
);

it.each(entries)("%s は否決すると操作も保存もしない", async (_, kind) => {
  const { start, operation, trackTurn } = await setup();
  const decision = start(kind);
  const cancel = await screen.findByTestId("agent-run-discard-cancel");
  expect(operation).not.toHaveBeenCalled();
  expect(trackTurn).not.toHaveBeenCalled();
  expect(mocks.dialogLoaded).toHaveBeenCalledOnce();
  fireEvent.click(cancel);
  await expect(decision).resolves.toBe(false);
  expect(operation).not.toHaveBeenCalled();
  expect(mocks.addMessage).not.toHaveBeenCalled();
  expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
    status,
    content,
  ]);
});

it.each(entries)("%s の確認で会話に残る内容を区別する", async (_, kind) => {
  const { start } = await setup();
  const { useAgentRunInterruptionStore } =
    await import("./agentRunInterruptionStore");
  const batch = { ...run, resumeKind: "batch_resume" } as const;
  const stopped = { ...run, resumable: false, resumeKind: null };
  const keepsBoth = "依頼文と途中までの返答は会話に残ります。";
  for (const [state, plan, expected] of [
    [batch, both, keepsBoth],
    [batch, { ...userOnly, assistantMessage: stoppedAssistant }, keepsBoth],
    [
      { ...stopped, phase: "saved_pending_discard", savedPendingDiscard: true },
      userOnly,
      keepsBoth,
    ],
    [run, userOnly, "依頼文は会話に残します。"],
    [
      { ...stopped, phase: "not_resumable" },
      userOnly,
      "依頼文は会話に残します。",
    ],
    [
      { ...stopped, phase: "not_resumable", contentAvailable: false },
      { ...userOnly, scope: "none", userMessage: null },
      null,
    ],
  ] as const) {
    respond(state, "discarded", plan);
    await useAgentRunInterruptionStore.getState().refresh();
    const decision = start(kind);
    const dialog = await screen.findByRole("dialog");
    if (expected) expect(dialog).toHaveTextContent(expected);
    else expect(dialog).not.toHaveTextContent("依頼文");
    if (kind !== "discard") {
      expect(dialog).toHaveAccessibleName("中断した実行の確認");
      expect(dialog).not.toHaveTextContent("すでに行った書き換え");
    }
    fireEvent.click(screen.getByTestId("agent-run-discard-cancel"));
    await expect(decision).resolves.toBe(false);
  }
});

it("依頼文を読めなければ確認を開かない", async () => {
  respond(run, "discarded", { status: "unavailable" });
  const { start } = await setup();
  await expect(start("send")).resolves.toBe(false);
  expect(mocks.dialogLoaded).not.toHaveBeenCalled();
  expect(mocks.notify).toHaveBeenCalledWith("依頼文を読み込めませんでした。");
});

it.each(["非公開", "版", "権限"])(
  "確認中に%sが変わると保存も破棄もしない",
  async (change) => {
    respond(run, "discarded", both);
    const { start } = await setup();
    const decision = start("send");
    const accept = await screen.findByTestId("agent-run-discard-accept");
    respond(
      change === "版" ? { ...run, version: 4 } : run,
      "discarded",
      change === "権限" ? { status: "refused" } : userOnly,
    );
    fireEvent.click(accept);
    await expect(decision).resolves.toBe(false);
    expect(mocks.addMessage).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === close)).toBe(false);
  },
);

it.each(entries)(
  "%s は元の ID で保存し、破棄の成功後に操作する",
  async (_, kind) => {
    const { start, operation } = await setup();
    const decision = start(kind);
    fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
    await expect(decision).resolves.toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith(content, target);
    expect(mocks.addMessage).toHaveBeenCalledExactlyOnceWith(
      "chat-a",
      "user",
      userMessage.content,
      {
        id: userMessage.id,
        createdAt: userMessage.createdAt,
        metadata: JSON.stringify({ mentioned_scene_ids: ["scene-a"] }),
        recordTimelapse: false,
      },
    );
    const closing = mocks.invoke.mock.calls.findIndex(
      ([command]) => command === close,
    );
    expect(mocks.invoke.mock.calls[closing]).toEqual([
      close,
      { ...target, operationId: expect.any(String) },
    ]);
    expect(mocks.addMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.invoke.mock.invocationCallOrder[closing],
    );
    expect(mocks.invoke.mock.invocationCallOrder[closing]).toBeLessThan(
      operation.mock.invocationCallOrder[0],
    );
  },
);

it.each(["新規", "空の予約行", "同じ", "続き", "別"])(
  "返答が%sのとき保存した行だけを執筆記録に加える",
  async (mode) => {
    respond(run, "discarded", both);
    const old = {
      ...stoppedAssistant,
      sessionId: "chat-a",
      role: "assistant",
      content:
        mode === "同じ"
          ? partialReply.content
          : mode === "続き"
            ? "途中の文"
            : mode === "別"
              ? "別の文"
              : "",
      metadata:
        mode === "空の予約行"
          ? null
          : JSON.stringify({
              resuming: true,
              stop_reason: "approval_timeout",
              tool_calls: ["前の道具"],
            }),
      model: "元のモデル",
      tokensIn: 7,
      tokensOut: 3,
    };
    mocks.listMessages.mockResolvedValue(mode === "新規" ? [] : [old]);
    const capture = await import("@/features/timelapse/captureChat");
    const committed: string[] = [];
    const reserve = vi
      .spyOn(capture, "reserveChatMessageAdds")
      .mockImplementation(([event]) => ({
        commit: () => {
          committed.push(event.messageId);
        },
        discard: vi.fn(),
      }));
    try {
      const { start } = await setup();
      const decision = start("discard");
      fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
      await expect(decision).resolves.toBe(true);
      const write = mode !== "同じ" && mode !== "別";
      expect(committed).toEqual(
        write ? [userMessage.id, stoppedAssistant.id] : [userMessage.id],
      );
      expect(reserve).toHaveBeenCalledTimes(committed.length);
      expect(mocks.addMessage).toHaveBeenCalledTimes(committed.length);
      if (write) {
        expect(mocks.addMessage).toHaveBeenNthCalledWith(
          2,
          "chat-a",
          "assistant",
          partialReply.content,
          {
            ...stoppedAssistant,
            replaceReservedAssistant: true,
            recordTimelapse: false,
            ...(mode === "続き"
              ? {
                  replacePartialAssistant: true,
                  model: old.model,
                  tokensIn: 7,
                  tokensOut: 3,
                  metadata: JSON.stringify({
                    tool_calls: ["前の道具"],
                    stopped: true,
                  }),
                }
              : { metadata: '{"stopped":true}' }),
          },
        );
        expect(reserve.mock.invocationCallOrder[1]).toBeLessThan(
          mocks.addMessage.mock.invocationCallOrder[1],
        );
        const closing = mocks.invoke.mock.calls.findIndex(
          ([cmd]) => cmd === close,
        );
        expect(mocks.addMessage.mock.invocationCallOrder[1]).toBeLessThan(
          mocks.invoke.mock.invocationCallOrder[closing],
        );
      }
    } finally {
      reserve.mockRestore();
    }
  },
);

it.each(["返答の書込み", "セッション更新", "破棄"])(
  "%sで失敗しても同じ行を使い、再試行で執筆記録を二重に加えない",
  async (failure) => {
    const capture = await import("@/features/timelapse/captureChat");
    const committed: string[] = [];
    const reserve = vi
      .spyOn(capture, "reserveChatMessageAdds")
      .mockImplementation(([event]) => ({
        commit: () => {
          committed.push(event.messageId);
        },
        discard: vi.fn(),
      }));
    const rows = new Map();
    const savedRun: AgentRunInterruptedStatus = {
      ...run,
      phase: "saved_pending_discard",
      resumable: false,
      resumeKind: null,
      savedPendingDiscard: true,
      userMessageComplete: true,
    };
    const retry = () =>
      rows.has(partialReply.id)
        ? respond(savedRun, "discarded", userOnly)
        : respond({ ...run, userMessageComplete: true }, "discarded", both);
    let first = true;
    mocks.listMessages.mockImplementation(async () => [...rows.values()]);
    mocks.addMessage.mockImplementation(
      async (sessionId, role, content, extra) => {
        const row = { ...extra, sessionId, role, content };
        if (role === "assistant" && first && failure === "返答の書込み")
          throw new Error(failure);
        rows.set(row.id, row);
        if (role === "assistant" && first && failure === "セッション更新")
          throw new Error(failure);
        return row;
      },
    );
    respond(run, "conflict", both);
    try {
      const { start } = await setup();
      const discard = async () => {
        const decision = start("discard");
        fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
        return decision;
      };
      await expect(discard()).resolves.toBe(false);
      expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === close)).toBe(
        failure === "破棄",
      );
      expect(committed).toEqual(
        failure === "返答の書込み"
          ? [userMessage.id]
          : [userMessage.id, partialReply.id],
      );
      first = false;
      retry();
      const { useAgentRunInterruptionStore } =
        await import("./agentRunInterruptionStore");
      await useAgentRunInterruptionStore.getState().refresh();
      await expect(discard()).resolves.toBe(true);
      expect([...rows.keys()]).toEqual([userMessage.id, partialReply.id]);
      expect(committed).toEqual([userMessage.id, partialReply.id]);
    } finally {
      reserve.mockRestore();
    }
  },
);

const discardable: AgentRunInterruptedStatus = {
  ...run,
  version: 9,
  phase: "not_resumable",
  resumable: false,
  resumeKind: null,
  contentAvailable: false,
  userMessageComplete: true,
  canDiscardUnreadable: true,
  reason: { kind: "fixed", code: "checkpoint_invalid" },
};

it.each([
  discardable,
  { status: "unavailable", runId: run.runId, version: 9 },
] as const)(
  "読めない回では履歴を切り直さず、確認できない旨を知らせる (%#)",
  async (state) => {
    respond(state);
    const { chat, captureAgentRunEntryAuthority, runAgentRunHistoryCut } =
      await setup();
    const user = {
      ...userMessage,
      sessionId: request.chatSessionId,
      role: "user",
    } as const;
    chat.setState({ messages: [user] });
    const proceed = vi.fn(async () => chat.setState({ messages: [] }));
    await runAgentRunHistoryCut(captureAgentRunEntryAuthority(chat.getState), {
      messageId: user.id,
      isCurrent: () => true,
      onReplayMessages: vi.fn(),
      proceed,
    });
    expect(proceed).not.toHaveBeenCalled();
    expect(chat.getState().messages).toEqual([user]);
    const { default: i18next } = await import("@/lib/i18n");
    expect(mocks.notify).toHaveBeenCalledWith(
      i18next.t("agentRunInterrupt.historyCutUnverified"),
    );
  },
);

it.each(["send", "continue", "regenerate"] as const)(
  "破棄できる読めない回では %s を Mastra 限定にする",
  async (entry) => {
    respond(discardable);
    const { chat, checkAgentRunEntry } = await setup();
    const requireMastra = vi.fn();
    expect(
      await checkAgentRunEntry(entry, chat.getState, () => true, requireMastra),
    ).toBe(true);
    expect(requireMastra).toHaveBeenCalledOnce();
    expect(await checkAgentRunEntry(entry, chat.getState)).toBe(false);
  },
);

it.each(["deleteReply", "adopt"] as const)(
  "破棄できる読めない回では %s を開始しない",
  async (entry) => {
    respond(discardable);
    const { start, operation } = await setup();
    expect(await start(entry)).toBe(false);
    expect(operation).not.toHaveBeenCalled();
  },
);

it.each(["discarded", "discarded_unreadable"])(
  "読めない回の破棄が %s なら状態と会話の行を再読込する",
  async (result) => {
    respond(discardable, result);
    const { chat, start } = await setup();
    const sessionId = request.chatSessionId;
    const user = { ...userMessage, sessionId, role: "user" } as const;
    const reply = { ...partialReply, sessionId, role: "assistant" } as const;
    chat.setState({ messages: [user, reply] });
    mocks.listMessages.mockResolvedValue([user]);
    const decision = start("discard");
    fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
    await expect(decision).resolves.toBe(true);
    expect(mocks.invoke).toHaveBeenLastCalledWith(status, request);
    expect(mocks.listMessages).toHaveBeenCalledWith(sessionId);
    expect(chat.getState().messages).toEqual([user]);
  },
);

it("読めない回の破棄後に読み直した行を別の会話に反映しない", async () => {
  respond(discardable, "discarded_unreadable");
  const { chat, start } = await setup();
  const other = { ...userMessage, sessionId: "chat-b", role: "user" } as const;
  mocks.listMessages.mockImplementationOnce(async () => {
    chat.setState({ activeSessionId: other.sessionId, messages: [other] });
    return [];
  });
  const decision = start("discard");
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await expect(decision).resolves.toBe(false);
  expect(chat.getState().messages).toEqual([other]);
});

it("参照付きの読めない回は帯から破棄でき、返された参照で閉じる", async () => {
  const runId = crypto.randomUUID();
  respond({ ...discardable, runId });
  const { chat } = await setup();
  const { useAgentRunInterruptionStore } =
    await import("./agentRunInterruptionStore");
  await waitFor(() =>
    expect([
      ...useAgentRunInterruptionStore.getState().byConversation.values(),
    ]).toContainEqual({
      status: "unavailable",
      runId,
      version: 9,
      canDiscardUnreadable: true,
    }),
  );
  vi.doMock("@/features/chat/chatStore", () => ({ useChatStore: chat }));
  const { default: InterruptedRunBar } =
    await import("@/features/chat/components/InterruptedRunBar");
  render(<InterruptedRunBar />);
  fireEvent.click(await screen.findByRole("button", { name: "破棄" }));
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith(close, {
      ...request,
      runId,
      expectedVersion: 9,
      operationId: expect.any(String),
    }),
  );
});

it.each([
  [
    "ja",
    {
      previousRunUnverified: "前の回の状態を、まだ確かめられていません。",
      checkAgainHint: "少し時間をおいてから、もう一度確かめてください。",
      checkAgain: "もう一度確かめる",
      rewriteRefused: "今回は、AI が書き換えることはできません。",
    },
  ],
  [
    "en",
    {
      previousRunUnverified:
        "The state of the previous reply has not been confirmed yet.",
      recoveryHint:
        "The previous reply may still be running in another window or on another computer. After 30 minutes, you can check whether it can be continued.",
      discardUnfinishedTitle: "Discard the previous reply?",
      discardUnfinishedNotice:
        "If it is still running on another computer, its edits or reply may still arrive later. Edits already made are not undone.",
      checkAgainHint: "Please wait a little, then check again.",
      checkAgain: "Check again",
      rewriteRefused: "The AI can't rewrite anything this time.",
    },
  ],
] as const)("再確認と書き換えの断りの文言 (%s)", async (language, expected) => {
  const { ensureAgentRunInterruptTranslations } =
    await import("./agentRunInterruptTranslations");
  const { default: i18next } = await import("@/lib/i18n");
  ensureAgentRunInterruptTranslations();
  expect(
    i18next.getResource(language, "translation", "agentRunInterrupt"),
  ).toMatchObject(expected);
});

it("控えが不正で依頼文を確認できない帯は、破棄を出さずに再確認できる", async () => {
  respond({ status: "unavailable", runId: run.runId, version: 9 });
  const { chat, start, checkAgentRunEntry } = await setup();
  vi.doMock("@/features/chat/chatStore", () => ({ useChatStore: chat }));
  const { default: InterruptedRunBar } =
    await import("@/features/chat/components/InterruptedRunBar");
  render(<InterruptedRunBar />);
  expect(
    screen.getByRole("heading", {
      name: "前の回の状態を、まだ確かめられていません。",
    }),
  ).toBeTruthy();
  expect(
    screen.getByText("少し時間をおいてから、もう一度確かめてください。"),
  ).toBeTruthy();
  expect(
    screen.getByText("再開に必要な記録を確認できませんでした。"),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "破棄" })).toBeNull();
  await expect(start("discard")).resolves.toBe(false);
  expect(mocks.invoke).not.toHaveBeenCalledWith(close, expect.anything());
  const requireMastra = vi.fn();
  await expect(
    checkAgentRunEntry("send", chat.getState, () => true, requireMastra),
  ).resolves.toBe(true);
  expect(requireMastra).toHaveBeenCalledOnce();
  const sessionId = request.chatSessionId;
  const saved = [
    { ...userMessage, sessionId, role: "user" },
    {
      ...stoppedAssistant,
      sessionId,
      role: "assistant",
      content: "完成した返答",
    },
  ];
  mocks.listMessages.mockResolvedValue(saved);
  respond(discardable, "discarded_unreadable");
  fireEvent.click(screen.getByRole("button", { name: "もう一度確かめる" }));
  const discard = await screen.findByRole("button", { name: "破棄" });
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith(status, request);
  expect(
    screen.queryByText("少し時間をおいてから、もう一度確かめてください。"),
  ).toBeNull();
  fireEvent.click(discard);
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await waitFor(() => expect(chat.getState().messages).toEqual(saved));
});

it("読めない回の破棄確認は依頼文を残し、専用応答後に閉じる", async () => {
  respond(discardable, "discarded_unreadable");
  const { chat } = await setup();
  vi.doMock("@/features/chat/chatStore", () => ({ useChatStore: chat }));
  const { default: InterruptedRunBar } =
    await import("@/features/chat/components/InterruptedRunBar");
  render(<InterruptedRunBar />);
  expect(
    screen.getByText("前の回の状態を確認できません。破棄することはできます。"),
  ).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: "破棄" }));
  const accept = await screen.findByTestId("agent-run-discard-accept");
  expect(accept.closest('[role="dialog"]')?.textContent).toMatch(
    /依頼文は会話に残します|Your request will remain/,
  );
  fireEvent.click(accept);
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith(close, {
      ...request,
      runId: run.runId,
      expectedVersion: 9,
      operationId: expect.any(String),
    }),
  );
});

it.each([
  ["参照なし", { status: "unavailable" }],
  ["記録の読取失敗", { status: "unavailable", runId: run.runId, version: 9 }],
  ["駆動中", { status: "mastra_active", runId: "run-active", version: 4 }],
] as const)("%sの読めない状態は破棄操作を表示しない", async (_label, state) => {
  respond(state);
  const { start } = await setup();
  const { useAgentRunInterruptionStore } =
    await import("./agentRunInterruptionStore");
  await waitFor(() =>
    expect(useAgentRunInterruptionStore.getState().byConversation.size).toBe(1),
  );
  const { default: InterruptedRunBar } =
    await import("@/features/chat/components/InterruptedRunBar");
  render(<InterruptedRunBar />);
  expect(screen.queryByRole("button", { name: "破棄" })).toBeNull();
  await expect(start("discard")).resolves.toBe(false);
  expect(mocks.invoke).not.toHaveBeenCalledWith(close, expect.anything());
});

it("非公開の項目の照合で止まった回を帯から破棄すると、同じ会話で次の依頼を送れる", async () => {
  respond({
    ...run,
    phase: "not_resumable",
    resumable: false,
    resumeKind: null,
    reason: { kind: "not_resumable", code: "hidden_source_read" },
  });
  const { chat, start, operation } = await setup();
  vi.doMock("@/features/chat/chatStore", () => ({ useChatStore: chat }));
  const { default: InterruptedRunBar } =
    await import("@/features/chat/components/InterruptedRunBar");
  render(<InterruptedRunBar />);

  const reason = await screen.findByText(/後から非公開にした項目/);
  fireEvent.click(screen.getByRole("button", { name: "破棄" }));
  const accept = await screen.findByTestId("agent-run-discard-accept");
  expect(mocks.invoke.mock.calls.some(([command]) => command === close)).toBe(
    false,
  );
  fireEvent.click(accept);
  await waitFor(() => expect(reason).not.toBeInTheDocument());
  expect(mocks.invoke).toHaveBeenCalledWith(close, {
    ...target,
    operationId: expect.any(String),
  });
  expect(chat.getState().activeSessionId).toBe(request.chatSessionId);
  expect(start("send")).toBe(true);
  expect(operation).toHaveBeenCalledOnce();
});

const mastraRun: AgentRunInterruptedStatus = {
  ...run,
  originRoute: "mastra",
  phase: "not_resumable",
  reason: { kind: "not_resumable", code: "route_unsupported" },
  resumable: false,
  resumeKind: null,
  contentAvailable: false,
  userMessageComplete: true,
};

const approvalRecovery: AgentRunInterruptedStatus = {
  ...run,
  version: run.version - 1,
  resumable: false,
  resumeKind: null,
  contentAvailable: false,
  userMessageComplete: true,
  phase: "waiting_for_recovery",
  runStatus: "waiting_approval",
  waitingFor: "approval",
  reason: { kind: "fixed", code: "waiting_for_recovery" },
};

const mastraApprovalRecovery: AgentRunInterruptedStatus = {
  ...approvalRecovery,
  originRoute: "mastra",
};

const unfinished: AgentRunInterruptedStatus = {
  ...approvalRecovery,
  canDiscardUnfinished: true,
};
const recoveryHint =
  "前の回は、別の画面や別のパソコンで、まだ動いているかもしれません。30 分を過ぎると、続けられるかを確かめられます。";

async function showBar(state: AgentRunInterruptedStatus) {
  respond(state);
  const { chat } = await setup();
  const { useAgentRunInterruptionStore: store } =
    await import("./agentRunInterruptionStore");
  vi.doMock("@/features/chat/chatStore", () => ({ useChatStore: chat }));
  const { default: InterruptedRunBar } =
    await import("@/features/chat/components/InterruptedRunBar");
  render(<InterruptedRunBar />);
  mocks.invoke.mockClear();
  return store;
}

async function confirmUnfinished() {
  fireEvent.click(screen.getByRole("button", { name: "破棄" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveAccessibleName("前の回を破棄しますか？");
  expect(dialog).toHaveAccessibleDescription(
    "別のパソコンでまだ動いている場合、その回の書き換えや返事が後から入ることがあります。すでに行われた書き換えは取り消されません。",
  );
  fireEvent.click(screen.getByTestId("agent-run-discard-accept"));
}

it("他の窓が鍵を保持して破棄が断られたら、回収待ちの帯を読み直し、破棄できなかったと知らせる", async () => {
  await showBar(unfinished);
  expect(screen.getByText(recoveryHint)).toBeInTheDocument();
  mocks.invoke.mockImplementation(async (command) =>
    command === close
      ? { status: "conflict", reason: "waiting_for_recovery" }
      : unfinished,
  );
  await confirmUnfinished();
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenLastCalledWith(status, request),
  );
  expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
    close,
    status,
  ]);
  expect(screen.getByText(recoveryHint)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "破棄" })).toBeEnabled();
  expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(
    "中断した実行の破棄を確認できませんでした。",
  );
});

it("鍵が空いて回収されたら回収待ちから中断の帯に切り替わる", async () => {
  const store = await showBar(unfinished);
  expect(screen.getByText(recoveryHint)).toBeInTheDocument();
  respond(run);
  await act(async () => {
    await store.getState().refresh();
  });
  expect(screen.queryByText(recoveryHint)).toBeNull();
  expect(screen.getByRole("button", { name: "続きから再開" })).toBeEnabled();
});

it("中断済みの回は従来の確認で破棄を取り消せる", async () => {
  await showBar(run);
  fireEvent.click(screen.getByRole("button", { name: "破棄" }));
  expect(await screen.findByRole("dialog")).toHaveAccessibleName(
    "途中で止まった返答を破棄しますか？",
  );
  fireEvent.click(screen.getByTestId("agent-run-discard-cancel"));
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith(content, target);
});

it("未保存の回収待ちは依頼文の案内だけで破棄できない", async () => {
  await showBar({ ...approvalRecovery, userMessageComplete: false });
  expect(
    screen.getByText(
      "この依頼は保存されていません。先に破棄してから、新しい依頼をしてください。",
    ),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});

it("Mastra の質問回収待ちを帯から破棄し、本文を読まずに閉じる", async () => {
  await showBar({
    ...unfinished,
    originRoute: "mastra",
    runStatus: "waiting_user",
    waitingFor: "user_question",
  });
  expect(screen.getByText(recoveryHint)).toBeInTheDocument();
  await confirmUnfinished();
  await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
  expect(mocks.invoke).toHaveBeenCalledWith(close, {
    ...request,
    runId: unfinished.runId,
    expectedVersion: unfinished.version,
    operationId: expect.any(String),
  });
  expect(mocks.invoke).not.toHaveBeenCalledWith(content, expect.anything());
  expect(mocks.addMessage).not.toHaveBeenCalled();
});

it("保存中の回収待ちは前の回の案内だけで破棄できない", async () => {
  await showBar({
    ...approvalRecovery,
    runStatus: "finalizing",
    waitingFor: null,
  });
  expect(screen.getByText(recoveryHint)).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});

it("停止保存の再試行では保存のやり直しだけを表示する", async () => {
  await showBar({
    ...approvalRecovery,
    runStatus: "finalizing",
    waitingFor: null,
    phase: "waiting_for_save_replay",
    reason: null,
  });
  expect(screen.getAllByRole("button")).toEqual([
    screen.getByRole("button", { name: "保存をやり直す" }),
  ]);
});

it("確認中に同じ版の破棄可が消えたら未完了の破棄を開始しない", async () => {
  const store = await showBar(unfinished);
  fireEvent.click(screen.getByRole("button", { name: "破棄" }));
  const accept = await screen.findByTestId("agent-run-discard-accept");
  respond(approvalRecovery);
  await act(async () => {
    await store.getState().refresh();
  });
  await act(async () => {
    fireEvent.click(accept);
  });
  expect(mocks.invoke).not.toHaveBeenCalledWith(close, expect.anything());
  expect(screen.queryByRole("button", { name: "破棄" })).toBeNull();
});

it("未完了の破棄が版違いなら新しい中断の帯を表示する", async () => {
  await showBar(unfinished);
  mocks.invoke.mockImplementation(async (command) =>
    command === close ? { status: "conflict" } : run,
  );
  await confirmUnfinished();
  expect(
    await screen.findByRole("button", { name: "続きから再開" }),
  ).toBeEnabled();
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("未完了の破棄が版違いでも、同じ回が回収待ちのまま残れば破棄の失敗を知らせる", async () => {
  await showBar(unfinished);
  mocks.invoke.mockImplementation(async (command) =>
    command === close ? { status: "conflict" } : { ...unfinished, version: 4 },
  );
  await confirmUnfinished();
  await waitFor(() =>
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(
      "中断した実行の破棄を確認できませんでした。",
    ),
  );
});

// 遅延 import（確認・ゲート）と、その後の判定・画面の反映を待つ。
// 判定が確認を開くなら、ここまでに開いている。
async function flushAsync() {
  await vi.dynamicImportSettled();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

it("制限中は回収待ちの破棄の確認を開かず、閉じる要求も送らない", async () => {
  await showBar(unfinished);
  mocks.restricted = true;
  fireEvent.click(screen.getByRole("button", { name: "破棄" }));
  await flushAsync();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.invoke).not.toHaveBeenCalledWith(close, expect.anything());
});

it("確認の間に制限されたら、承諾しても閉じる要求を送らない", async () => {
  await showBar(unfinished);
  fireEvent.click(screen.getByRole("button", { name: "破棄" }));
  await screen.findByRole("dialog");
  mocks.restricted = true;
  fireEvent.click(screen.getByTestId("agent-run-discard-accept"));
  await flushAsync();
  expect(mocks.invoke).not.toHaveBeenCalledWith(close, expect.anything());
});

it("未完了の破棄を断られ、再読込も失敗した時に破棄の失敗を知らせる", async () => {
  await showBar(unfinished);
  mocks.invoke.mockResolvedValue({ status: "unavailable" });
  await confirmUnfinished();
  await waitFor(() =>
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(
      "中断した実行の破棄を確認できませんでした。",
    ),
  );
});

async function setupApprovalRecovery(recovery: AgentRunInterruptedStatus) {
  respond(recovery);
  const entry = await setup();
  await entry.loadAgentRunInterruptionGate();
  const { useAgentRunInterruptionStore } =
    await import("./agentRunInterruptionStore");
  await waitFor(() => {
    const { selection, byConversation } =
      useAgentRunInterruptionStore.getState();
    expect(selection && byConversation.get(selection.key)).toEqual(recovery);
  });
  mocks.invoke.mockClear();
  return entry;
}

it.each([
  ["成功", true, false, ["送信"]],
  ["失敗", false, false, ["知らせ", "送信"]],
  ["編集して送り直す時の失敗", false, true, ["知らせ"]],
] as const)(
  "依頼の削除（%s）を待っていた送信は、履歴の確認が閉じてから決める",
  async (_, succeeds, edits, expected) => {
    respond({ status: "none" });
    const { chat, checkAgentRunEntry, loadAgentRunInterruptionGate } =
      await setup();
    await loadAgentRunInterruptionGate();
    const { createChatPersistenceStoreActions } =
      await import("./chatPersistenceStoreActions");
    const { afterEditDeletion } = await import("./chatPendingEditDeletion");
    let settle!: () => void;
    const deleteMessages = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          settle = succeeds
            ? resolve
            : () => reject(new Error("delete failed"));
        }),
    );
    const order: string[] = [];
    const { deleteMessage } = createChatPersistenceStoreActions({
      get: chat.getState,
      set: chat.setState,
      repository: {
        addMessage: mocks.addMessage,
        saveMessagePrompt: vi.fn(),
        deleteMessages,
        listSummaries: vi.fn(async () => []),
        listMessages: vi.fn(async () => []),
      },
      runtime: {
        hasPendingCompletedTurnPersistence: () => false,
        hasPendingCompletedTurnPersistenceForMessage: () => false,
        notifyPendingCompletedTurnPersistence: vi.fn(),
        notifySaveFailure: vi.fn(),
        notifyDeleteFailure: () => order.push("知らせ"),
        reportError: vi.fn(),
        reportWarning: vi.fn(),
        parseMentionedSceneIds: vi.fn(),
      },
    });
    const row = {
      ...userMessage,
      role: "user" as const,
      sessionId: request.chatSessionId,
    };
    chat.setState({ messages: [{ ...row, id: "earlier" }, row] });
    const deletion = deleteMessage(
      row.id,
      edits
        ? {
            isCurrent: () => true,
            canEdit: async () => true,
            stageDraft: () => ({ apply: vi.fn(), rollback: vi.fn() }),
          }
        : undefined,
    );
    await waitFor(() => expect(deleteMessages).toHaveBeenCalled());
    const sending = afterEditDeletion(chat.getState, async () => {
      if (await checkAgentRunEntry("send", chat.getState)) order.push("送信");
    });
    settle();
    await Promise.all([deletion, sending]);
    expect(order).toEqual(expected);
  },
);

it("依頼の削除に失敗し、入力欄も元の内容にできない時でも、次の送信を始める", async () => {
  respond({ status: "none" });
  const { chat, loadAgentRunInterruptionGate } = await setup();
  await loadAgentRunInterruptionGate();
  const { createChatPersistenceStoreActions } =
    await import("./chatPersistenceStoreActions");
  const { afterEditDeletion } = await import("./chatPendingEditDeletion");
  const { deleteMessage } = createChatPersistenceStoreActions({
    get: chat.getState,
    set: chat.setState,
    repository: {
      addMessage: mocks.addMessage,
      saveMessagePrompt: vi.fn(),
      deleteMessages: vi.fn().mockRejectedValue(new Error("delete failed")),
      listSummaries: vi.fn(async () => []),
      listMessages: vi.fn(async () => []),
    },
    runtime: {
      hasPendingCompletedTurnPersistence: () => false,
      hasPendingCompletedTurnPersistenceForMessage: () => false,
      notifyPendingCompletedTurnPersistence: vi.fn(),
      notifySaveFailure: vi.fn(),
      notifyDeleteFailure: vi.fn(),
      reportError: vi.fn(),
      reportWarning: vi.fn(),
      parseMentionedSceneIds: vi.fn(),
    },
  });
  const row = {
    ...userMessage,
    role: "user" as const,
    sessionId: request.chatSessionId,
  };
  chat.setState({ messages: [row] });
  await expect(
    deleteMessage(row.id, {
      isCurrent: () => true,
      canEdit: async () => true,
      stageDraft: () => ({
        apply: vi.fn(),
        rollback: () => {
          throw new Error("rollback failed");
        },
      }),
    }),
  ).rejects.toThrow("rollback failed");
  const send = vi.fn(async () => {});
  await afterEditDeletion(chat.getState, send);
  expect(send).toHaveBeenCalledOnce();
});

it("Mastra の承認回収待ちが続いていれば読み直し後に返答の削除を通す", async () => {
  const { start, operation } = await setupApprovalRecovery(
    mastraApprovalRecovery,
  );
  await expect(start("deleteReply")).resolves.toBe(true);
  expect(mocks.invoke).toHaveBeenCalledWith(status, request);
  expect(mocks.dialogLoaded).not.toHaveBeenCalled();
  expect(operation).toHaveBeenCalledOnce();
});

it("旧経路の承認回収待ちなら読み直さず同期で返答の削除を通す", async () => {
  const { start, operation } = await setupApprovalRecovery(approvalRecovery);
  expect(start("deleteReply")).toBe(true);
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(operation).toHaveBeenCalledOnce();
});

it.each(["deleteReply", "adopt"] as const)(
  "%s は Mastra の承認回収待ちを読み直し、中断に変わっていれば破棄を確認する",
  async (kind) => {
    const { start, operation } = await setupApprovalRecovery(
      mastraApprovalRecovery,
    );
    respond(mastraRun);
    const decision = start(kind);
    expect(operation).not.toHaveBeenCalled();
    const cancel = await screen.findByTestId("agent-run-discard-cancel");
    expect(mocks.invoke).toHaveBeenCalledWith(status, request);
    expect(operation).not.toHaveBeenCalled();
    fireEvent.click(cancel);
    await expect(decision).resolves.toBe(false);
    expect(operation).not.toHaveBeenCalled();
  },
);

async function confirmOnce(key: "historyCut", accept: boolean) {
  const { default: i18next } = await import("@/lib/i18n");
  const button = await screen.findByTestId(
    `agent-run-discard-${accept ? "accept" : "cancel"}`,
  );
  expect(screen.getByText(i18next.t(`agentRunInterrupt.${key}`))).toBeVisible();
  expect(mocks.invoke.mock.calls.every(([cmd]) => cmd === status)).toBe(true);
  fireEvent.click(button);
}

async function setupMastra(result = "discarded") {
  respond(mastraRun, result);
  const confirmation = await import("./agentRunDiscardConfirm");
  const confirm = vi.spyOn(confirmation, "confirmAgentRunDiscard");
  onTestFinished(() => confirm.mockRestore());
  return { ...(await setup()), confirm };
}

it.each(["send", "continue"] as const)(
  "Mastra の中断中も %s は確認や破棄をせず、読み直した帯に同じ回が残る",
  async (entry) => {
    const { chat, checkAgentRunEntry, confirm } = await setupMastra();
    const { useAgentRunInterruptionStore } =
      await import("./agentRunInterruptionStore");
    const { getState } = useAgentRunInterruptionStore;
    const requireMastra = vi.fn();
    await expect(
      Promise.resolve(
        checkAgentRunEntry(entry, chat.getState, () => true, requireMastra),
      ),
    ).resolves.toBe(true);
    expect(requireMastra).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    await getState().refresh();
    expect(getState().byConversation.get(getState().selection!.key)).toEqual(
      mastraRun,
    );
    expect(mocks.invoke.mock.calls.every(([cmd]) => cmd === status)).toBe(true);
    expect(mocks.addMessage).not.toHaveBeenCalled();
  },
);

it.each([
  ["取消", false, "discarded", 0],
  ["競合", true, "conflict", 0],
  ["破棄", true, "discarded", 1],
] as const)(
  "Mastra の中断の帯からの破棄を確認する (%s)",
  async (_, accept, result, sent) => {
    const { start, operation, confirm } = await setupMastra(result);
    const decision = start("discard");
    const button = await screen.findByTestId(
      `agent-run-discard-${accept ? "accept" : "cancel"}`,
    );
    const { default: i18next } = await import("@/lib/i18n");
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
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd !== status)).toEqual([
      [content, target],
    ]);
    fireEvent.click(button);
    await expect(decision).resolves.toBe(Boolean(sent));
    expect(confirm).toHaveBeenCalledOnce();
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd !== status)).toEqual(
      accept
        ? [
            [content, target],
            [content, target],
            [close, { ...target, operationId: expect.any(String) }],
          ]
        : [[content, target]],
    );
    expect(mocks.addMessage).not.toHaveBeenCalled();
    expect(operation).toHaveBeenCalledTimes(sent);
    if (sent) {
      const closing = mocks.invoke.mock.calls.findIndex(
        ([cmd]) => cmd === close,
      );
      expect(mocks.invoke.mock.invocationCallOrder[closing]).toBeLessThan(
        operation.mock.invocationCallOrder[0],
      );
    }
  },
);

it.each([false, true])(
  "Mastra の中断確認後に指定した発言から履歴を切断する (承諾: %s)",
  async (accept) => {
    const { chat, confirm } = await setupMastra();
    const { createChatPersistenceStoreActions } =
      await import("./chatPersistenceStoreActions");
    const deleteMessages = vi.fn();
    const { deleteMessage } = createChatPersistenceStoreActions({
      get: chat.getState,
      set: chat.setState,
      repository: {
        addMessage: mocks.addMessage,
        saveMessagePrompt: vi.fn(),
        deleteMessages,
        listSummaries: vi.fn(async () => []),
        listMessages: vi.fn(async () => []),
      },
      runtime: {
        hasPendingCompletedTurnPersistence: () => false,
        hasPendingCompletedTurnPersistenceForMessage: () => false,
        notifyPendingCompletedTurnPersistence: vi.fn(),
        notifySaveFailure: vi.fn(),
        notifyDeleteFailure: vi.fn(),
        reportError: vi.fn(),
        reportWarning: vi.fn(),
        parseMentionedSceneIds: vi.fn(),
      },
    });
    const user = {
      ...userMessage,
      role: "user",
      sessionId: request.chatSessionId,
    } as const;
    const messages = [
      { ...user, id: "earlier" },
      user,
      {
        ...user,
        role: "assistant" as const,
        id: stoppedAssistant.id,
        content: "保存した返答",
      },
    ];
    chat.setState({ messages });
    const cut = deleteMessage(user.id);
    await confirmOnce("historyCut", accept);
    await cut;
    expect(confirm).toHaveBeenCalledOnce();
    const closes = mocks.invoke.mock.calls.filter(([cmd]) => cmd === close);
    expect(closes).toHaveLength(Number(accept));
    expect(deleteMessages).toHaveBeenCalledTimes(Number(accept));
    expect(chat.getState().messages).toEqual(
      accept ? messages.slice(0, 1) : messages,
    );
    if (accept) {
      expect(closes[0][1]).toEqual({
        ...target,
        operationId: expect.any(String),
        historyCutMessageId: user.id,
      });
      const closing = mocks.invoke.mock.calls.findIndex(
        ([cmd]) => cmd === close,
      );
      expect(mocks.invoke.mock.invocationCallOrder[closing]).toBeLessThan(
        deleteMessages.mock.invocationCallOrder[0],
      );
      expect(deleteMessages.mock.calls[0][0]).toEqual([
        user.id,
        stoppedAssistant.id,
      ]);
    }
  },
);

it("入口の保存後に DB の発言を優先し、画面にだけある発言も時刻順に残す", async () => {
  const { chat, start } = await setup();
  const stored = {
    id: userMessage.id,
    sessionId: "chat-a",
    role: "user",
    content: userMessage.content,
    createdAt: userMessage.createdAt,
  } as const;
  const unsaved = {
    ...stored,
    id: "表示だけの返答",
    role: "assistant",
    createdAt: "2026-12-04T00:00:01.000Z",
  } as const;
  chat.setState({ messages: [unsaved, { ...stored, content: "古い表示" }] });
  mocks.listMessages.mockResolvedValue([stored]);

  const decision = start("send");
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await expect(decision).resolves.toBe(true);
  expect(chat.getState().messages).toEqual([stored, unsaved]);
});

async function pendingDiscard() {
  respond(run, "unavailable");
  const { chat, start } = await setup();
  const { useAgentRunInterruptionStore } =
    await import("./agentRunInterruptionStore");
  const user = { ...userMessage, sessionId: "chat-a", role: "user" } as const;
  const reply = {
    ...partialReply,
    sessionId: "chat-a",
    role: "assistant",
  } as const;
  chat.setState({ messages: [user, reply] });
  mocks.listMessages.mockResolvedValue([user]);
  const decision = start("discard");
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await expect(decision).resolves.toBe(false);
  expect(chat.getState().messages).toEqual([user, reply]);
  return {
    chat,
    start,
    user,
    reply,
    refresh: useAgentRunInterruptionStore.getState().refresh,
  };
}

it("破棄直後に回が残っても送信前に照会し、消えていれば返答を外して通す", async () => {
  const { chat, start, user } = await pendingDiscard();
  mocks.invoke.mockClear().mockResolvedValue({ status: "none" });
  await expect(start("send")).resolves.toBe(true);
  expect(mocks.invoke.mock.calls).toEqual([[status, request]]);
  expect(chat.getState().messages).toEqual([user]);
  expect(start("send")).toBe(true);
}, 15_000);

it("照会に失敗しても送信は止めず、外す予定を次の照会まで残す", async () => {
  const { chat, start, user, reply, refresh } = await pendingDiscard();
  mocks.invoke.mockResolvedValue({ status: "unavailable" });
  await expect(start("send")).resolves.toBe(true);
  expect(chat.getState().messages).toEqual([user, reply]);
  mocks.invoke.mockResolvedValue({ status: "none" });
  await refresh();
  expect(chat.getState().messages).toEqual([user]);
}, 15_000);

it("別の回が見えたら破棄対象の返答だけを一度外す", async () => {
  const { chat, user, reply, refresh } = await pendingDiscard();
  const other = { ...reply, id: "assistant-b" };
  chat.setState({ messages: [user, reply, other] });
  respond({ ...run, runId: "run-b" });
  await refresh();
  expect(chat.getState().messages).toEqual([user, other]);
  mocks.invoke.mockResolvedValue({ status: "none" });
  const messages = chat.getState().messages;
  await refresh();
  expect(chat.getState().messages).toBe(messages);
}, 15_000);

it("別の会話の照会では同じ ID の返答も外さない", async () => {
  const { chat, user, reply, refresh } = await pendingDiscard();
  const messages = [user, reply].map((row) => ({
    ...row,
    sessionId: "chat-b",
  }));
  mocks.invoke.mockResolvedValue({ status: "none" });
  chat.setState({ activeSessionId: "chat-b", messages });
  await refresh();
  expect(chat.getState().messages).toEqual(messages);
}, 15_000);

it("後の照会までに保存された返答は外さない", async () => {
  const { chat, user, reply, refresh } = await pendingDiscard();
  const stored = { ...reply, content: "保存済みの文" };
  mocks.listMessages.mockResolvedValue([user, stored]);
  mocks.invoke.mockResolvedValue({ status: "none" });
  await refresh();
  expect(chat.getState().messages).toEqual([user, stored]);
}, 15_000);

it.each(entries)("%s は保存に失敗すると破棄も操作もしない", async (_, kind) => {
  mocks.addMessage.mockRejectedValue(new Error("保存失敗"));
  const { start, operation } = await setup();
  const decision = start(kind);
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await expect(decision).resolves.toBe(false);
  expect(mocks.addMessage).toHaveBeenCalledOnce();
  expect(mocks.invoke.mock.calls.some(([command]) => command === close)).toBe(
    false,
  );
  expect(operation).not.toHaveBeenCalled();
});

it.each(["needs_preserve", "conflict"])(
  "終端が %s なら元の操作に進まない",
  async (result) => {
    respond(run, result);
    const { start, operation } = await setup();
    const decision = start("send");
    fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
    await expect(decision).resolves.toBe(false);
    expect(operation).not.toHaveBeenCalled();
  },
);

it("保存済みの依頼文を照合しても Chronicle に追加し直さない", async () => {
  respond({ ...run, userMessageComplete: true });
  const capture = await import("@/features/timelapse/captureChat");
  const reservation = vi.spyOn(capture, "reserveChatMessageAdds");
  try {
    const { start } = await setup();
    const decision = start("discard");
    fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
    await expect(decision).resolves.toBe(true);
    expect(mocks.addMessage).toHaveBeenCalledOnce();
    expect(reservation).not.toHaveBeenCalled();
  } finally {
    reservation.mockRestore();
  }
});

it("採用の対象を閉じても、同じ回に保存された依頼文は Chronicle に記録する", async () => {
  const capture = await import("@/features/timelapse/captureChat");
  const commit = vi.fn();
  const reservation = vi.spyOn(capture, "reserveChatMessageAdds");
  reservation.mockReturnValue({ commit, discard: vi.fn() });
  try {
    const { checkAgentRunEntry, chat } = await setup();
    let targetIsCurrent = true;
    mocks.addMessage.mockImplementationOnce(async () => {
      targetIsCurrent = false;
      respond({
        ...run,
        phase: "saved_pending_discard",
        resumable: false,
        resumeKind: null,
        savedPendingDiscard: true,
        contentAvailable: false,
        userMessageComplete: true,
      });
      throw new Error("依頼文の保存後にセッション更新が失敗");
    });
    mocks.listMessages.mockResolvedValue([
      {
        ...userMessage,
        role: "user",
        metadata: JSON.stringify({ mentioned_scene_ids: ["scene-a"] }),
      },
    ]);
    const decision = checkAgentRunEntry(
      "adopt",
      chat.getState,
      () => targetIsCurrent,
    );
    fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
    await expect(decision).resolves.toBe(false);
    expect(commit).toHaveBeenCalledOnce();
    expect(mocks.invoke.mock.calls.some(([command]) => command === close)).toBe(
      false,
    );
  } finally {
    reservation.mockRestore();
  }
});

it.each(entries)(
  "%s は停止した回の保存を確認し、停止行と finished を待つ",
  async (_, kind) => {
    respond({
      ...run,
      phase: "waiting_for_save_replay",
      runStatus: "finalizing",
      resumable: false,
      resumeKind: null,
    });
    const { start, operation } = await setup();
    const decision = start(kind);
    expect(
      await screen.findByText(/停止した回を会話に保存/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("agent-run-discard-accept"));
    await expect(decision).resolves.toBe(true);
    expect(mocks.addMessage).toHaveBeenNthCalledWith(
      2,
      "chat-a",
      "assistant",
      "",
      {
        ...stoppedAssistant,
        metadata: JSON.stringify({ stopped: true }),
        recordTimelapse: false,
        replaceReservedAssistant: true,
      },
    );
    expect(operation).toHaveBeenCalledOnce();
  },
);

it("回収待ちは確認も保存もせず通る", async () => {
  respond({
    ...run,
    phase: "waiting_for_recovery",
    runStatus: "running",
    resumable: false,
    resumeKind: null,
    contentAvailable: false,
  });
  const { start, operation } = await setup();
  await expect(Promise.resolve(start("send"))).resolves.toBe(true);
  expect(operation).toHaveBeenCalledOnce();
  expect(mocks.dialogLoaded).not.toHaveBeenCalled();
  expect(mocks.addMessage).not.toHaveBeenCalled();
});

it("確認中に会話を切り替えると保存も操作もしない", async () => {
  const { start, operation, chat } = await setup();
  const decision = start("send");
  await screen.findByTestId("agent-run-discard-accept");
  act(() => chat.setState({ activeSessionId: "chat-b" }));
  await expect(decision).resolves.toBe(false);
  expect(mocks.addMessage).not.toHaveBeenCalled();
  expect(operation).not.toHaveBeenCalled();
});

it("二度押しの確認を使い回さず一度だけ保存して操作する", async () => {
  const { start, operation } = await setup();
  const first = start("send");
  const second = start("send");
  const accept = await screen.findByTestId("agent-run-discard-accept");
  fireEvent.click(accept);
  await expect(Promise.all([first, second])).resolves.toEqual([true, false]);
  expect(mocks.addMessage).toHaveBeenCalledOnce();
  expect(operation).toHaveBeenCalledOnce();
});

it("保存中に静止が始まると進行中の書込みを追跡し、終端や操作には進まない", async () => {
  let finishWrite!: () => void;
  mocks.addMessage.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finishWrite = resolve;
      }),
  );
  const { start, operation, trackTurn } = await setup();
  const { acquireQuiescenceLease } =
    await import("@/application/lifecycle/quiescenceLease");
  const decision = start("send");
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await waitFor(() => expect(mocks.addMessage).toHaveBeenCalledOnce());
  expect(trackTurn).toHaveBeenCalledOnce();
  const lease = acquireQuiescenceLease("project-load");
  try {
    finishWrite();
    await expect(decision).resolves.toBe(false);
    expect(mocks.invoke.mock.calls.some(([command]) => command === close)).toBe(
      false,
    );
    expect(operation).not.toHaveBeenCalled();
  } finally {
    lease.release();
  }
});

it.each(["Esc", "確認画面の読込失敗"])(
  "%s で保存も操作もしない",
  async (action) => {
    mocks.dialogFails = action !== "Esc";
    const { start, operation } = await setup();
    const decision = start("send");
    if (action === "Esc") {
      const dialog = await screen.findByRole("dialog");
      fireEvent.keyDown(dialog, { key: "Escape" });
    }
    await expect(decision).resolves.toBe(false);
    expect(mocks.addMessage).not.toHaveBeenCalled();
    expect(operation).not.toHaveBeenCalled();
  },
);

it("制限プロファイルで保存を拒否された理由を表示する", async () => {
  mocks.addMessage.mockRejectedValue(new Error("D2A_EGRESS_DENIED: test"));
  const { start, operation } = await setup();
  const decision = start("send");
  fireEvent.click(await screen.findByTestId("agent-run-discard-accept"));
  await expect(decision).resolves.toBe(false);
  expect(mocks.notify).toHaveBeenCalledWith(
    expect.stringContaining("現在のプロファイル"),
  );
  expect(operation).not.toHaveBeenCalled();
});

it.each(["会話", "プロジェクトの全チャット履歴"])(
  "%s の削除は確認文だけに中断の注記を足す",
  async (scope) => {
    const { chat, captureAgentRunEntryAuthority, checkAgentRunDeletion } =
      await setup();
    mocks.listSessions.mockResolvedValue([{ id: "chat-a" }]);
    const note = await checkAgentRunDeletion(
      captureAgentRunEntryAuthority(chat.getState),
      request.projectId,
      scope === "会話" ? "chat-a" : undefined,
    );
    expect(note).toContain("中断した実行は残しません");
    expect(mocks.invoke).toHaveBeenCalledWith(status, request);
    expect(
      mocks.invoke.mock.calls.every(([command]) => command === status),
    ).toBe(true);
    expect(mocks.addMessage).not.toHaveBeenCalled();
  },
);

it.each(["会話", "全履歴"])(
  "Mastra の承認回収待ちなら%sの削除確認に未確認の注記を足す",
  async (scope) => {
    respond(mastraApprovalRecovery);
    const { chat, captureAgentRunEntryAuthority, checkAgentRunDeletion } =
      await setup();
    mocks.listSessions.mockResolvedValue([{ id: request.chatSessionId }]);
    const note = await checkAgentRunDeletion(
      captureAgentRunEntryAuthority(chat.getState),
      request.projectId,
      scope === "会話" ? request.chatSessionId : undefined,
    );
    expect(note).toBe("中断した実行がある場合は、それも残しません。");
  },
);

it("全履歴の注記は選択していない会話でも付き、回収待ちには付かない", async () => {
  const recovery = {
    ...run,
    phase: "waiting_for_recovery",
    runStatus: "running",
    resumable: false,
    resumeKind: null,
    contentAvailable: false,
  };
  mocks.invoke.mockImplementation(async (_, args) =>
    args.chatSessionId === "chat-b" ? run : recovery,
  );
  const { chat, captureAgentRunEntryAuthority, checkAgentRunDeletion } =
    await setup();
  const authority = captureAgentRunEntryAuthority(chat.getState);
  mocks.listSessions.mockResolvedValue([{ id: "chat-a" }, { id: "chat-b" }]);
  await expect(
    checkAgentRunDeletion(authority, request.projectId, "chat-a"),
  ).resolves.toBe("");
  await expect(
    checkAgentRunDeletion(authority, request.projectId),
  ).resolves.toContain("中断した実行は残しません");
  expect(mocks.invoke).toHaveBeenCalledWith(status, {
    ...request,
    chatSessionId: "chat-b",
  });
  expect(mocks.invoke.mock.calls.every(([command]) => command === status)).toBe(
    true,
  );
  expect(mocks.addMessage).not.toHaveBeenCalled();
});
