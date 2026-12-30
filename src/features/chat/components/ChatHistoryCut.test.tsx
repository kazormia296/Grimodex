// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  observeInterruptedRuns,
  useAgentRunInterruptionStore,
} from "@/application/chat/agentRunInterruptionStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import { useChatStore } from "../chatStore";
import { useChatMessageActions } from "../useChatMessageActions";
import { configureCloudRoute } from "../editCaptureRoute.testSupport";
import { resetNonSceneEditClosureForTest } from "../chatEgressClosure";
import {
  CHAT_INPUT_DRAFT_MAX_BYTES,
  chatInputDraftKey,
  readChatInputDraft,
} from "../chatInputDraftStorage";
import type { ChatMessage } from "../chatTypes";
import { AgentRunDiscardConfirmHost } from "./AgentRunDiscardConfirmHost";
import { ChatInput } from "./ChatInput";
import { ChatMessageActions } from "./ChatMessageActions";
import { ChatMessageContextMenu } from "./ChatMessageContextMenu";

const mocks = vi.hoisted(() => ({
  enabled: false,
  invoke: vi.fn(),
  deleteMessages: vi.fn(),
  addMessage: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return mocks.enabled;
  },
}));
vi.mock("../chatApi", async (original) => ({
  ...(await original<typeof import("../chatApi")>()),
  deleteMessages: mocks.deleteMessages,
  addMessage: mocks.addMessage,
  listMessages: vi.fn(async () => []),
}));
vi.mock("../useChatModelCatalog", () => ({
  useChatModelCatalog: () => ({ sections: [], loading: false }),
}));
vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.error, info: vi.fn() } }));

const workspace = { path: "/history-cut", openRevision: 1 };
const key = chatInputDraftKey({
  workspacePath: workspace.path,
  projectId: "p",
  sessionId: "s",
  scopeSlot: "",
});
const user: ChatMessage = {
  id: "u",
  sessionId: "s",
  role: "user",
  content: "元の本文 @場面",
  metadata: JSON.stringify({ mentioned_scene_ids: ["scene"] }),
  createdAt: "2026-12-04T00:00:00.000Z",
};
const reply: ChatMessage = {
  ...user,
  id: "a",
  role: "assistant",
  content: "返答",
  metadata: null,
};
const status = "agent_run_interrupted_status";
const close = "agent_run_close_after_preserve";
const deleteScope = {
  expectedWorkspacePath: workspace.path,
  projectId: "p",
  sessionId: "s",
};
const run = {
  status: "found" as const,
  runId: "r",
  version: 2,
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
const entries = [
  "行メニュー",
  "右クリック",
  "ArrowUp",
  "自分の発言の削除",
] as const;
type Entry = (typeof entries)[number];
const accept = "agent-run-discard-accept";
const cancel = "agent-run-discard-cancel";
const closeCalls = () =>
  mocks.invoke.mock.calls.filter(([cmd]) => cmd === close);
const noAction = () => {
  expect(closeCalls()).toHaveLength(0);
  expect(mocks.deleteMessages).not.toHaveBeenCalled();
};

function respond(phase = run.phase, complete = false) {
  let discarded = false;
  mocks.invoke.mockImplementation(async (cmd) => {
    if (cmd === "get_profile_egress_status") return { state: "unrestricted" };
    if (cmd === status)
      return discarded
        ? { status: "none" }
        : {
            ...run,
            phase,
            userMessageComplete: complete,
            runStatus:
              phase === "waiting_for_save_replay"
                ? "finalizing"
                : phase === "waiting_for_recovery"
                  ? "running"
                  : "interrupted",
            contentAvailable: phase === run.phase,
            resumable: phase === run.phase,
            resumeKind: phase === run.phase ? run.resumeKind : null,
          };
    if (
      cmd === "agent_run_interrupted_content" &&
      phase === "waiting_for_save_replay"
    ) {
      return {
        status: "found",
        scope: "none",
        next: "finish_replay",
        userMessage: null,
        assistantMessage: null,
        stoppedAssistant: { id: "a2", createdAt: "2026-12-04T00:00:01.000Z" },
      };
    }
    if (cmd === close) {
      discarded = true;
      return {
        status: phase === "waiting_for_save_replay" ? "finished" : "discarded",
      };
    }
    throw new Error(String(cmd));
  });
}

beforeAll(() => {
  observeInterruptedRuns({
    get: useChatStore.getState,
    set: useChatStore.setState,
    subscribe: useChatStore.subscribe,
    turnRuntime: {
      coordinator: { current: () => null },
      hasPendingTurns: () => false,
      hasPendingCompletedTurnPersistence: () => false,
      trackTurn: <T,>(promise: Promise<T>) => promise,
    } as Parameters<typeof observeInterruptedRuns>[0]["turnRuntime"],
  });
});

beforeEach(async () => {
  vi.resetAllMocks();
  localStorage.clear();
  await i18next.changeLanguage("ja");
  configureCloudRoute();
  resetNonSceneEditClosureForTest();
  respond();
  mocks.deleteMessages.mockResolvedValue(undefined);
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (cmd: string, args: unknown) => ({
      ok: true,
      value: await mocks.invoke(cmd, args),
    }),
    listen: vi.fn(() => () => undefined),
  });
  publishCurrentProjectId("p");
  useTreeStore.setState({ scenes: [{ id: "scene", title: "場面" }] as never });
  useChatStore.setState({
    activeProjectId: "p",
    activeSessionId: "s",
    chatScope: "project",
    isLoadingSessions: false,
    isLoadingMessages: false,
    isStreaming: false,
    messages: [user, reply],
  });
});

afterEach(() => {
  cleanup();
  mocks.enabled = false;
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
});

async function setup(entry: Entry, enabled = true, expectedStatus = "found") {
  mocks.enabled = enabled;
  setCurrentWorkspaceIdentity(workspace);
  useWorkspaceStore.setState({
    activeWorkspacePath: workspace.path,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
  });
  if (enabled) {
    await waitFor(() => {
      const { selection, byConversation } =
        useAgentRunInterruptionStore.getState();
      expect(selection && byConversation.get(selection.key)).toEqual(
        expect.objectContaining({ status: expectedStatus }),
      );
    });
  }
  const editor = { current: null as Editor | null };
  const noop = () => {};
  function Harness() {
    const actions = useChatMessageActions({
      aiSettings: null,
      chatEditorRef: editor,
      syncInsertedToEditorMetadata: noop,
    });
    return (
      <>
        <ChatInput onSend={async () => false} editorRef={editor} />
        {entry === "右クリック" ? (
          <ChatMessageContextMenu
            messageId={user.id}
            messageRole="user"
            messageContent={user.content}
            selectedText={null}
            x={0}
            y={0}
            onClose={noop}
            onInsert={noop}
            onExtractCodexQuick={noop}
            onExtractCodexDetailed={noop}
            onSaveSnippetQuick={noop}
            onSaveSnippetDetailed={noop}
            onCopy={noop}
            onRegenerate={noop}
            onEdit={actions.handleEditMessage}
            onDelete={actions.handleDeleteMessage}
          />
        ) : (
          <ChatMessageActions
            messageId={user.id}
            messageRole="user"
            onEdit={actions.handleEditMessage}
            onDelete={actions.handleDeleteMessage}
          />
        )}
        <AgentRunDiscardConfirmHost />
      </>
    );
  }
  const view = render(<Harness />);
  await waitFor(() => expect(editor.current?.view.dom.isConnected).toBe(true));

  function start() {
    if (entry === "ArrowUp") {
      fireEvent.keyDown(editor.current!.view.dom, { key: "ArrowUp" });
    } else if (entry === "右クリック") {
      fireEvent.click(screen.getByTestId("ctx-edit"));
    } else {
      fireEvent.click(screen.getByTestId("message-actions-u"));
      fireEvent.click(
        screen.getByTestId(
          entry === "行メニュー" ? "edit-message-u" : "delete-message-u",
        ),
      );
    }
  }
  return { start, editor, unmount: view.unmount };
}

describe.each(entries)("%s", (entry) => {
  it("旗が閉じていれば従来どおりに処理する", async () => {
    const { start } = await setup(entry, false);
    start();
    await waitFor(() =>
      expect(mocks.deleteMessages).toHaveBeenCalledWith(["u", "a"]),
    );
    expect(
      mocks.invoke.mock.calls.filter(
        ([cmd]) => cmd === close || cmd === status,
      ),
    ).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["否決", "Esc"])("%s なら破棄も削除もしない", async (decline) => {
    const { start } = await setup(entry);
    start();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "この発言以降の履歴を削除します。中断した依頼と返答も失われます",
    );
    noAction();
    if (decline === "Esc") fireEvent.keyDown(dialog, { key: "Escape" });
    else fireEvent.click(screen.getByTestId(cancel));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    noAction();
  });

  it("二度押しでも一度だけ確定し、破棄後に削除する", async () => {
    respond(run.phase, true);
    const { start } = await setup(entry);
    let draftAtDelete: ReturnType<typeof readChatInputDraft> = null;
    mocks.deleteMessages.mockImplementation(async () => {
      draftAtDelete = readChatInputDraft(key);
    });
    start();
    start();
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "この発言以降の履歴を削除します。中断した返答も失われます",
    );
    fireEvent.click(screen.getByTestId(accept));
    await waitFor(() =>
      expect(mocks.deleteMessages).toHaveBeenCalledWith(
        ["u", "a"],
        deleteScope,
      ),
    );
    expect(closeCalls()).toEqual([
      [
        close,
        expect.objectContaining({
          projectId: "p",
          chatSessionId: "s",
          runId: "r",
          expectedVersion: 2,
          historyCutMessageId: "u",
        }),
      ],
    ]);
    const closeIndex = mocks.invoke.mock.calls.findIndex(
      ([cmd]) => cmd === close,
    );
    expect(mocks.invoke.mock.invocationCallOrder[closeIndex]).toBeLessThan(
      mocks.deleteMessages.mock.invocationCallOrder[0],
    );
    expect(mocks.deleteMessages).toHaveBeenCalledOnce();
    expect(mocks.addMessage).not.toHaveBeenCalled();
    if (entry !== "自分の発言の削除") {
      expect(draftAtDelete).toEqual(
        expect.objectContaining({
          doc: expect.objectContaining({
            content: [
              expect.objectContaining({
                content: expect.arrayContaining([
                  expect.objectContaining({
                    type: "text",
                    text: expect.stringContaining("元の本文"),
                  }),
                  expect.objectContaining({
                    type: "mention",
                    attrs: expect.objectContaining({ id: "scene" }),
                  }),
                ]),
              }),
            ],
          }),
        }),
      );
    }
  });

  it.each(["conflict", "needs_preserve", "不明"])(
    "破棄の結果が %s なら履歴を残す",
    async (result) => {
      const { start } = await setup(entry);
      mocks.invoke.mockImplementation(async (cmd) => {
        if (cmd === status) return run;
        if (cmd === "get_profile_egress_status")
          return { state: "unrestricted" };
        if (result === "不明") throw new Error("応答なし");
        return { status: result };
      });
      start();
      fireEvent.click(await screen.findByTestId(accept));
      await waitFor(() => expect(closeCalls()).toHaveLength(1));
      await waitFor(() =>
        expect(useAgentRunInterruptionStore.getState().saving).toBe(false),
      );
      expect(mocks.deleteMessages).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toEqual([user, reply]);
      expect(readChatInputDraft(key)).toBeNull();
      expect(mocks.error).toHaveBeenCalled();
    },
  );

  it.each(["会話", "末尾", "本文"])(
    "確認中に%sが変わると破棄も削除もしない",
    async (changed) => {
      const { start } = await setup(entry);
      start();
      await screen.findByTestId(accept);
      if (changed === "会話")
        useChatStore.setState({ activeSessionId: "別の会話" });
      if (changed === "末尾")
        useChatStore.setState({
          messages: [user, reply, { ...reply, id: "a2" }],
        });
      if (changed === "本文")
        useChatStore.setState({
          messages: [{ ...user, content: "変更済み" }, reply],
        });
      const button = screen.queryByTestId(accept);
      if (button) fireEvent.click(button);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      noAction();
    },
  );

  it("破棄の応答が来るまでに対象が変わると削除しない", async () => {
    const { start } = await setup(entry);
    let finish!: (value: unknown) => void;
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === status) return run;
      if (cmd === "get_profile_egress_status") return { state: "unrestricted" };
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    start();
    fireEvent.click(await screen.findByTestId(accept));
    await waitFor(() => expect(closeCalls()).toHaveLength(1));
    await act(async () => {
      useChatStore.setState({
        messages: [{ ...user, content: "変更済み" }, reply],
      });
      finish({ status: "discarded" });
    });
    expect(mocks.deleteMessages).not.toHaveBeenCalled();
    expect(readChatInputDraft(key)).toBeNull();
  });

  it("回収待ちなら確認も破棄も挟まない", async () => {
    respond("waiting_for_recovery");
    const { start } = await setup(entry);
    start();
    await waitFor(() => expect(mocks.deleteMessages).toHaveBeenCalledOnce());
    expect(closeCalls()).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("キャッシュが回収待ちでも回収が済んでいれば確認と破棄を経て削除する", async () => {
    respond("waiting_for_recovery");
    const { start } = await setup(entry);
    respond();
    start();
    const button = await screen.findByTestId(accept);
    noAction();
    fireEvent.click(button);
    await waitFor(() => expect(mocks.deleteMessages).toHaveBeenCalledOnce());
    expect(closeCalls()).toHaveLength(1);
  });

  it("停止の保存を流し直し、finished の後に履歴を削除する", async () => {
    respond("waiting_for_save_replay", true);
    mocks.addMessage.mockImplementation(
      async (sessionId, role, content, extra) => ({
        ...extra,
        sessionId,
        role,
        content,
      }),
    );
    const { start } = await setup(entry);
    start();
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "停止した回を会話に保存してから、この発言以降の履歴を削除します。",
    );
    fireEvent.click(screen.getByTestId(accept));
    await waitFor(() =>
      expect(mocks.deleteMessages).toHaveBeenCalledWith(
        ["u", "a", "a2"],
        deleteScope,
      ),
    );
    const args = closeCalls()[0]?.[1];
    expect(args).toBeDefined();
    expect(args).not.toHaveProperty("historyCutMessageId");
    const index = mocks.invoke.mock.calls.findIndex(([cmd]) => cmd === close);
    expect(mocks.addMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.invoke.mock.invocationCallOrder[index],
    );
    expect(mocks.invoke.mock.invocationCallOrder[index]).toBeLessThan(
      mocks.deleteMessages.mock.invocationCallOrder[0],
    );
  });
});

it.each(["行メニュー", "右クリック", "ArrowUp"] as const)(
  "%s は確認中に入力が変わると新しい下書きを上書きしない",
  async (entry) => {
    const { start, editor } = await setup(entry);
    start();
    const button = await screen.findByTestId(accept);
    act(() => {
      editor.current!.commands.insertContent("確認中の入力");
    });
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(editor.current?.getText()).toBe("確認中の入力");
    noAction();
  },
);

function respondApprovalRecovery(route: { originRoute?: "mastra" } = {}) {
  const recovery = {
    ...run,
    ...route,
    runStatus: "waiting_approval",
    phase: "waiting_for_recovery",
    waitingFor: "approval",
    resumable: false,
    resumeKind: null,
    contentAvailable: false,
    reason: { kind: "fixed", code: "waiting_for_recovery" },
  } as const;
  mocks.invoke.mockImplementation(async (cmd) =>
    cmd === status ? recovery : { state: "unrestricted" },
  );
  return recovery;
}

it("旧経路の承認回収待ちなら確認も破棄も挟まず自分の発言を削除する", async () => {
  respondApprovalRecovery();
  const { start } = await setup("自分の発言の削除");
  start();
  await waitFor(() => expect(mocks.deleteMessages).toHaveBeenCalledOnce());
  expect(closeCalls()).toEqual([]);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.error).not.toHaveBeenCalledWith(
    i18next.t("agentRunInterrupt.historyCutUnverified"),
  );
});

it("Mastra の承認回収待ちなら自分の発言を削除せず、履歴を確認できない旨を知らせる", async () => {
  respondApprovalRecovery({ originRoute: "mastra" });
  const { start } = await setup("自分の発言の削除");
  start();
  await waitFor(() =>
    expect(mocks.error).toHaveBeenCalledWith(
      i18next.t("agentRunInterrupt.historyCutUnverified"),
    ),
  );
  noAction();
  expect(useChatStore.getState().messages).toEqual([user, reply]);
});

it("Mastra の質問回収待ちでも自分の発言の削除を拒む", async () => {
  const recovery = respondApprovalRecovery({ originRoute: "mastra" });
  const { start } = await setup("自分の発言の削除");
  // 現行の wire は承認以外の Mastra 回収待ちを通さないため、検証後の値を渡す。
  const api = await import("@/lib/agentRunResumeApi");
  const read = vi.spyOn(api, "invokeAgentRunInterruptedStatus");
  onTestFinished(() => read.mockRestore());
  read.mockResolvedValueOnce({
    ...recovery,
    runStatus: "waiting_user",
    waitingFor: "user_question",
  });
  start();
  await waitFor(() =>
    expect(mocks.error).toHaveBeenCalledWith(
      i18next.t("agentRunInterrupt.historyCutUnverified"),
    ),
  );
  expect(read).toHaveBeenCalledOnce();
  noAction();
});

function respondMastraActive() {
  mocks.invoke.mockImplementation(async (cmd) =>
    cmd === status
      ? { status: "mastra_active", runId: run.runId, version: run.version }
      : { state: "unrestricted" },
  );
}

it("Mastra が駆動中なら自分の発言を削除せず、履歴を確認できない旨を知らせる", async () => {
  respondMastraActive();
  const { start } = await setup("自分の発言の削除", true, "mastra_active");
  start();
  await waitFor(() =>
    expect(mocks.error).toHaveBeenCalledWith(
      i18next.t("agentRunInterrupt.historyCutUnverified"),
    ),
  );
  noAction();
  expect(useChatStore.getState().messages).toEqual([user, reply]);
});

it("Mastra の駆動終了後は状態を読み直して自分の発言を削除する", async () => {
  respondMastraActive();
  const { start } = await setup("自分の発言の削除", true, "mastra_active");
  start();
  await waitFor(() => expect(mocks.error).toHaveBeenCalledOnce());
  noAction();

  mocks.invoke.mockClear();
  mocks.invoke.mockImplementation(async (cmd) =>
    cmd === status ? { status: "none" } : { state: "unrestricted" },
  );
  start();
  await waitFor(() =>
    expect(mocks.deleteMessages).toHaveBeenCalledWith(["u", "a"], deleteScope),
  );
  expect(mocks.invoke).toHaveBeenCalledWith(status, expect.anything());
  expect(closeCalls()).toEqual([]);
  expect(mocks.error).toHaveBeenCalledOnce();
});

it.each(["行メニュー", "ArrowUp"] as const)(
  "Mastra が駆動中なら%sでの編集を拒み、一度だけ知らせる",
  async (entry) => {
    respondMastraActive();
    const { start, editor } = await setup(entry, true, "mastra_active");
    start();
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith(
        i18next.t("agentRunInterrupt.historyCutUnverified"),
      ),
    );
    expect(mocks.error).toHaveBeenCalledOnce();
    noAction();
    expect(useChatStore.getState().messages).toEqual([user, reply]);
    expect(editor.current?.isEmpty).toBe(true);
  },
);

it("確認の後に編集の許可を失った場合は破棄しない", async () => {
  const { start } = await setup("行メニュー");
  start();
  const button = await screen.findByTestId(accept);
  mocks.invoke.mockImplementation(async (cmd) =>
    cmd === status ? run : { state: "restricted" },
  );
  fireEvent.click(button);
  await waitFor(() => expect(mocks.error).toHaveBeenCalled());
  noAction();
});

it.each([
  ["容量超過", "元の発言が下書きの保存容量を超えています。"],
  ["メンションの改名", "元の発言のメンションを下書きに復元できませんでした。"],
  ["保存先なし", "元の発言を下書きに保存できませんでした。"],
])(
  "下書きを回収できない場合（%s）は破棄も削除もせず理由を表示する",
  async (reason, notice) => {
    const message =
      reason === "容量超過"
        ? {
            ...user,
            content: `${"長".repeat(CHAT_INPUT_DRAFT_MAX_BYTES)} @場面`,
          }
        : user;
    useChatStore.setState({ messages: [message, reply] });
    if (reason === "メンションの改名") {
      useTreeStore.setState({
        scenes: [{ id: "scene", title: "改名後" }] as never,
      });
    }
    const { start, editor } = await setup("ArrowUp");
    if (reason === "保存先なし") vi.stubGlobal("localStorage", undefined);

    start();
    fireEvent.click(await screen.findByTestId(accept));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(notice));
    noAction();
    expect(useChatStore.getState().messages).toEqual([message, reply]);
    expect(editor.current?.isEmpty).toBe(true);
  },
);

it("削除が失敗すると以前の下書きの本文とメンションが戻る", async () => {
  const { start, editor, unmount } = await setup("行メニュー");
  act(() => {
    editor.current!.commands.insertContent([
      { type: "text", text: "書きかけの下書き " },
      { type: "mention", attrs: { id: "draft-scene", label: "別の場面" } },
    ]);
  });
  const previous = editor.current!.getJSON();
  expect(previous.content?.[0].content?.[1].type).toBe("mention");
  mocks.deleteMessages.mockRejectedValue(new Error("書込み失敗"));
  start();
  fireEvent.click(await screen.findByTestId(accept));
  await waitFor(() => expect(mocks.error).toHaveBeenCalled());
  expect(closeCalls()).toHaveLength(1);
  expect(mocks.deleteMessages).toHaveBeenCalledOnce();
  expect(useChatStore.getState().messages).toEqual([user, reply]);
  expect(editor.current?.getJSON()).toEqual(previous);
  unmount();
  const reopened = await setup("行メニュー", false);
  expect(reopened.editor.current?.getJSON()).toEqual(previous);
});

it("close の直前の状態取得中に対象が変わると破棄も削除もしない", async () => {
  const { start } = await setup("自分の発言の削除");
  let read!: (value: typeof run) => void;
  mocks.invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        read = resolve;
      }),
  );
  start();
  fireEvent.click(await screen.findByTestId(accept));
  await waitFor(() => expect(read).toBeTypeOf("function"));
  await act(async () => {
    useChatStore.setState({
      messages: [user, reply, { ...reply, id: "別の末尾" }],
    });
    read(run);
  });
  await waitFor(() =>
    expect(useAgentRunInterruptionStore.getState().saving).toBe(false),
  );
  noAction();
});

it("履歴を削除した直後に入力欄を開き直しても本文とメンションを復元する", async () => {
  const { start, unmount } = await setup("ArrowUp");
  start();
  fireEvent.click(await screen.findByTestId(accept));
  await waitFor(() => expect(useChatStore.getState().messages).toEqual([]));
  unmount();
  const { editor } = await setup("ArrowUp", false);
  expect(editor.current?.getJSON()).toEqual(readChatInputDraft(key)?.doc);
  expect(editor.current?.getText()).toContain("元の本文");
  expect(editor.current?.getJSON().content?.[0].content).toContainEqual(
    expect.objectContaining({
      type: "mention",
      attrs: expect.objectContaining({ id: "scene" }),
    }),
  );
});
