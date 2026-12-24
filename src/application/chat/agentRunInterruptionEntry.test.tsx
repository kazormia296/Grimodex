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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
const status = "agent_run_interrupted_status";
const content = "agent_run_interrupted_content";
const close = "agent_run_close_after_preserve";

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.dialogFails = false;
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
  current = run,
  closeResult = current.phase === "waiting_for_save_replay"
    ? "finished"
    : "discarded",
) {
  let discarded = false;
  mocks.invoke.mockReset().mockImplementation(async (command) => {
    if (command === status) return discarded ? { status: "none" } : current;
    if (command === close) {
      discarded = closeResult === "discarded";
      return { status: closeResult };
    }
    if (command === content) {
      return {
        status: "found",
        scope: "user_only",
        userMessage,
        assistantMessage: null,
        ...(current.phase === "waiting_for_save_replay"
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
        coordinator: { current: () => null },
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
  expect(mocks.invoke.mock.calls.every(([command]) => command === status)).toBe(
    true,
  );
});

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
