// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { AppToaster } from "@/components/AppToaster";
import { flushUnboundChatInputReturns } from "@/lib/activeTurnStopRegistry";
import { prepareDiscard } from "@/lib/closePreparation";
import i18next from "@/lib/i18n";
import "@/features/chat/cliFailureTranslations";
import { registerChatContextPreparation } from "@/application/chat/chatContextPreparation";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { useProjectStore } from "@/features/project/projectStore";
import { aiFailureText } from "@/features/profile-egress/profileEgressAiStop";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { ConnectedMobileWorkspaceSurface } from "@/features/layout/adaptive/MobileWorkspaceSurfaces";
import { useTreeStore } from "@/features/tree/treeStore";
import { ChatPanel } from "./ChatPanel";
import * as chatApi from "./chatApi";
import { useChatStore } from "./chatStore";
import { resetChatInputReturnsForTests, textDraft } from "./chatInputReturns";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "./store";
import { cliApi, codexAppApi } from "./lazyRuntimeApi";
import { createTurnCoordinator } from "./turn/turnCoordinator";
import {
  purgeChatInputDrafts,
  resetChatInputDraftPurgesForTests,
} from "./chatInputDraftPurge";
import {
  CHAT_INPUT_DRAFT_MAX_BYTES,
  chatInputDraftKey,
  fitsChatInputDraft,
  readChatInputDraft,
  writeChatInputDraft,
} from "./chatInputDraftStorage";

vi.mock("./useChatSessionLifecycle", () => ({
  useChatSessionLifecycle: vi.fn(),
}));
vi.mock("./turn/turnCoordinator", async (original) => {
  const actual = await original<typeof import("./turn/turnCoordinator")>();
  return {
    ...actual,
    createTurnCoordinator: vi.fn(actual.createTurnCoordinator),
  };
});
vi.mock("./contextBuilder", async (original) => ({
  ...(await original<typeof import("./contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "p", title: "作品", language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("@/features/editor/CodexPopover", () => ({ CodexPopover: () => null }));

const coordinator = vi.mocked(createTurnCoordinator).mock.results[0]
  .value as ReturnType<typeof createTurnCoordinator>;
const target = {
  workspacePath: "/ws",
  projectId: "p",
  sessionId: "s1",
  scopeSlot: "project:::",
};
const key = chatInputDraftKey(target);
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
const settings = {
  ...DEFAULT_AI_SETTINGS,
  provider: "cli" as const,
  cli: { kind: "codex" as const, model: "gpt-5", binaryPath: "/bin/codex" },
};
const state = useChatStore.getState;
registerChatContextPreparation(chatContextPreparationComposition);

beforeEach(() => {
  resetChatInputDraftPurgesForTests();
  setCurrentWorkspaceIdentity({ path: target.workspacePath, openRevision: 1 });
  useProjectStore.setState({
    currentProjectId: "p",
    projects: [{ id: "p", aiPolicy: null }] as never,
  });
  useTreeStore.setState({ projectId: "p" });
  useAiSettingsStore.setState({ settings, hasApiKey: true });
  useChatStore.setState({
    activeProjectId: "p",
    activeSessionId: "s1",
    sessions: [session, { ...session, id: "s2" }],
    chatScope: "project",
    messages: history,
    agentMode: false,
    ragEnabled: false,
    error: null,
    isLoadingSessions: false,
    isLoadingMessages: false,
    isStreaming: false,
    streamingDraft: null,
    refreshContextLayers: vi.fn(async () => null),
  });
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
  vi.spyOn(chatApi, "addMessage").mockResolvedValue(history[0]);
  vi.spyOn(chatApi, "deleteMessage").mockResolvedValue(undefined);
  vi.spyOn(toast, "error").mockReturnValue(1);
  vi.spyOn(toast, "warning").mockReturnValue(1);
  vi.spyOn(cliApi, "sendCliChatStream").mockResolvedValue(() => {});
});

afterEach(() => {
  cleanup();
  resetChatInputReturnsForTests();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setCurrentWorkspaceIdentity(null);
});

async function submit(draftKey = key) {
  render(<ChatPanel />);
  const input = screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const editor = input.editor;
  await act(async () => {
    editor.commands.insertContent("/");
  });
  fireEvent.click(screen.getByText("/brainstorm"));
  act(() => {
    editor.commands.insertContent([
      {
        type: "mention",
        attrs: { id: "scene-a", label: "場面", kind: "scene" },
      },
      { type: "text", text: "質問A" },
    ]);
    fireEvent.blur(input);
  });
  const draft = { doc: editor.getJSON(), commandId: "brainstorm" };
  expect(readChatInputDraft(draftKey)).toEqual(draft);
  expect(screen.getByTestId("chat-send")).toBeEnabled();
  await act(async () => {
    fireEvent.click(screen.getByTestId("chat-send"));
  });
  return { input, editor, draft };
}

// 送信の結果（失敗の通知・画面の文・送信の回数）は非同期に届く。確かめる式は変えず、上限つきで待つ。
// 既定の 1 秒は CI で足りないことがあるため、上限を明示する。
function expectSettled(check: () => void) {
  return vi.waitFor(check, { timeout: 10_000 });
}

it.each([
  "D2A_EGRESS_DENIED: profile-activation-stopped",
  "ENOENT",
  "Failed to spawn CLI",
  "CLI stream timed out after 290000ms",
])("CLI で返答が無い回の後の状態と次の送信（%s）", async (message) => {
  vi.mocked(cliApi.sendCliChatStream).mockImplementationOnce(
    async (_, __, callbacks) => {
      callbacks.onError(message);
      throw new Error(message);
    },
  );
  const { input, editor, draft } = await submit();
  await expectSettled(() => {
    expect(state().error).toBe(message);
    expect(
      screen.getByText(aiFailureText(message) ?? message),
    ).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledOnce();
    expect(chatApi.addMessage).not.toHaveBeenCalled();
    expect(state().messages).toEqual(history);
    expect(state().streamingDraft).toBeNull();
    expect(editor.getJSON()).toEqual(draft.doc);
  });
  fireEvent.blur(input);
  expect(readChatInputDraft(key)).toEqual(draft);
  expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce();
  act(() => {
    editor.commands.setContent("質問B");
  });
  await act(async () => {
    editor.commands.keyboardShortcut("Enter");
  });
  const prompt = vi.mocked(cliApi.sendCliChatStream).mock.calls[1][0].prompt;
  expect(prompt).toContain("質問B");
  expect(prompt).not.toContain("質問A");
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[1][2].onError("ENOENT");
  });
  expect(editor.getText()).toBe("質問B");
});

async function sendFirst(cancelRetry = false) {
  render(<ChatPanel />);
  const input = screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const { editor } = input;
  const calls = vi.mocked(cliApi.sendCliChatStream).mock.calls;
  const send = async (text: string) => {
    act(() => {
      editor.commands.insertContent(text);
    });
    await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
    expect(editor.isEmpty).toBe(true);
  };
  if (cancelRetry) {
    await send("続き");
    await act(async () => calls[0][2].onError("429"));
    expect(state().isRateLimitRetryPending).toBe(true);
    act(() => {
      editor.commands.insertContent("最初");
    });
    await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
    expect(state().isRateLimitRetryPending).toBe(false);
    expect(editor.getText()).toBe("続き");
  } else {
    await send("最初");
  }
  return { input, editor, calls, send };
}

async function startQueue(cancelRetry = false) {
  const first = await sendFirst(cancelRetry);
  if (cancelRetry)
    await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
  else await first.send("続き");
  return first;
}

it.each([
  { draft: "", expected: "最初\n\n続き" },
  { draft: "書きかけ", expected: "最初\n\n続き\n\n書きかけ" },
  { draft: "最初", expected: "最初\n\n続き\n\n最初" },
])(
  "一件目の CLI が無応答なら、順番待ちの文と送信順に戻す（入力: $draft）",
  async ({ draft, expected }) => {
    const { input, editor, calls } = await startQueue();
    expect(state().queuedMessages.map((m) => m.content)).toEqual(["続き"]);
    if (draft) {
      act(() => {
        editor.commands.insertContent(draft);
      });
      fireEvent.blur(input);
    }
    const stored = textDraft(draft ? `最初\n\n${draft}` : "最初");
    await act(async () => calls[0][2].onError("ENOENT"));
    await expectSettled(() => expect(state().error).toBe("ENOENT"));
    expect(editor.getText()).toBe(expected);
    expect(state().messages).toEqual(history);
    expect(state().queuedMessages).toEqual([]);
    expect(calls).toHaveLength(1);
    fireEvent.blur(input);
    expect(readChatInputDraft(key)).toEqual(stored);
    expect((await prepareDiscard(new AbortController().signal))()).toBe(true);
  },
);

it.each(["isLoadingSessions", "isLoadingMessages"] as const)(
  "一件目の CLI が無応答で %s の間は待ち、読込後に一度だけ戻して追記も保存する",
  async (loading) => {
    const { input, editor, calls } = await startQueue();
    act(() => {
      editor.commands.insertContent("書きかけ");
    });
    fireEvent.blur(input);
    act(() => useChatStore.setState({ [loading]: true }));
    await act(async () => calls[0][2].onError("ENOENT"));
    await expectSettled(() => expect(state().error).toBe("ENOENT"));
    flushUnboundChatInputReturns?.();
    expect(editor.getText()).toBe("書きかけ");
    expect(readChatInputDraft(key)).toEqual(textDraft("書きかけ"));
    act(() => useChatStore.setState({ [loading]: false }));
    expect(editor.getText()).toBe("最初\n\n続き\n\n書きかけ");
    expect(readChatInputDraft(key)).toEqual(textDraft("最初\n\n書きかけ"));
    act(() => {
      editor.commands.insertContent("に追記");
    });
    fireEvent.blur(input);
    expect(readChatInputDraft(key)).toEqual(
      textDraft("最初\n\n続き\n\n書きかけに追記"),
    );
    expect(calls).toHaveLength(1);
  },
);

it.each(["表示中", "読込中", "欄を閉じた後"])(
  "一件目と書きかけが 64 KiB を超えたら行と全文を残し、保存できるまで終了を断る（%s）",
  async (when) => {
    const { input, editor, calls } = await startQueue();
    const draft = "a".repeat(CHAT_INPUT_DRAFT_MAX_BYTES - 220);
    expect(fitsChatInputDraft(key, textDraft(draft))).toBe(true);
    expect(fitsChatInputDraft(key, textDraft(`最初\n\n${draft}`))).toBe(false);
    act(() => {
      editor.commands.setContent(textDraft(draft).doc);
    });
    fireEvent.blur(input);
    if (when === "読込中")
      act(() => useChatStore.setState({ isLoadingMessages: true }));
    if (when === "欄を閉じた後") cleanup();
    await act(async () => calls[0][2].onError("ENOENT"));
    await expectSettled(() => expect(state().error).toBe("ENOENT"));
    expect(state().messages.map((row) => row.content)).toContain("最初");
    const canClose = async () =>
      (await prepareDiscard(new AbortController().signal))();
    if (when === "読込中") {
      expect(editor.getText() === draft).toBe(true);
      act(() => useChatStore.setState({ isLoadingMessages: false }));
    }
    if (when === "欄を閉じた後") {
      expect(await canClose()).toBe(false);
      render(<ChatPanel />);
    }
    const field = (
      screen.getByRole("textbox") as HTMLElement & { editor: Editor }
    ).editor;
    expect(field.getText() === `最初\n\n続き\n\n${draft}`).toBe(true);
    expect(await canClose()).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("closeSaveFailure.chatDraftNotSaved"),
    );
    expect(readChatInputDraft(key)).toEqual(textDraft(draft));
    act(() => useChatStore.setState({ activeSessionId: "s2" }));
    expect(await canClose()).toBe(false);
    act(() => useChatStore.setState({ activeSessionId: "s1" }));
    expect(field.getText() === `最初\n\n続き\n\n${draft}`).toBe(true);
    act(() => {
      field.commands.setContent(textDraft("最初\n\n続き\n\n短縮").doc);
    });
    expect(await canClose()).toBe(true);
    expect(readChatInputDraft(key)).toEqual(textDraft("最初\n\n続き\n\n短縮"));
    expect(calls).toHaveLength(1);
  },
);

it.each(["後続あり", "後続なし", "再送を取り消した次の送信"])(
  "429 の返却で書きかけと合わせて 64 KiB を超えた一件目を欄に戻し、終了を断る（%s）",
  async (when) => {
    const cancelled = when === "再送を取り消した次の送信";
    const { input, editor, calls } =
      when === "後続あり" ? await startQueue() : await sendFirst(cancelled);
    const draft = "a".repeat(CHAT_INPUT_DRAFT_MAX_BYTES - 220);
    act(() => {
      editor.commands.setContent(textDraft(draft).doc);
    });
    fireEvent.blur(input);
    await act(async () =>
      calls.at(-1)![2].onError(cancelled ? "ENOENT" : "429"),
    );
    if (!cancelled) {
      expect(state().isRateLimitRetryPending).toBe(true);
      act(() => {
        expect(state().cancelRateLimitRetry()).toBe(true);
      });
    }
    const first = when === "後続あり" ? "最初\n\n続き" : "最初";
    const canClose = async () =>
      (await prepareDiscard(new AbortController().signal))();
    expect.soft(editor.getText() === `${first}\n\n${draft}`).toBe(true);
    expect.soft(await canClose()).toBe(false);
    expect(readChatInputDraft(key)).toEqual(textDraft(draft));
    act(() => useChatStore.setState({ activeSessionId: "s2" }));
    expect(await canClose()).toBe(false);
    act(() => useChatStore.setState({ activeSessionId: "s1" }));
    expect(editor.getText() === `${first}\n\n${draft}`).toBe(true);
    act(() => {
      editor.commands.setContent(textDraft(`${first}\n\n短縮`).doc);
    });
    expect(await canClose()).toBe(true);
    expect(readChatInputDraft(key)).toEqual(textDraft(`${first}\n\n短縮`));
  },
);

async function returnOverflow(cancelRetry = false) {
  const { input, editor, calls } = await startQueue(cancelRetry);
  const draft = "a".repeat(CHAT_INPUT_DRAFT_MAX_BYTES - 220);
  act(() => {
    editor.commands.setContent(textDraft(draft).doc);
  });
  fireEvent.blur(input);
  await act(async () => calls.at(-1)![2].onError("ENOENT"));
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  expect(editor.getText() === `最初\n\n続き\n\n${draft}`).toBe(true);
  expect(chatApi.addMessage).not.toHaveBeenCalled();
  const first = state().messages.find((row) => row.content === "最初");
  expect(JSON.parse(first!.metadata!)).toMatchObject({
    runtime_error: "cli_input_returned",
  });
  return { editor, calls, draft };
}

it.each(["会話切替", "欄を閉じる"])(
  "上限超過のまま編集しても一件目と保存済みの稿を守る（%s）",
  async (action) => {
    const { editor, draft } = await returnOverflow();
    act(() => {
      editor.commands.insertContent("字");
    });
    if (action === "会話切替")
      act(() => useChatStore.setState({ activeSessionId: "s2" }));
    else cleanup();
    flushUnboundChatInputReturns?.();
    expect((await prepareDiscard(new AbortController().signal))()).toBe(false);
    expect(readChatInputDraft(key)).toEqual(textDraft(draft));
    if (action === "会話切替")
      act(() => useChatStore.setState({ activeSessionId: "s1" }));
    else render(<ChatPanel />);
    const field = (
      screen.getByRole("textbox") as HTMLElement & { editor: Editor }
    ).editor;
    expect(field.getText() === `最初\n\n続き\n\n${draft}字`).toBe(true);
    act(() => useChatStore.setState({ activeSessionId: "s2" }));
    expect((await prepareDiscard(new AbortController().signal))()).toBe(false);
    act(() => useChatStore.setState({ activeSessionId: "s1" }));
    expect(field.getText() === `最初\n\n続き\n\n${draft}字`).toBe(true);
    act(() => {
      field.commands.setContent(textDraft("最初\n\n続き\n\n短縮").doc);
    });
    cleanup();
    expect((await prepareDiscard(new AbortController().signal))()).toBe(true);
    expect(readChatInputDraft(key)).toEqual(textDraft("最初\n\n続き\n\n短縮"));
  },
);

it("上限超過後の A/B 比較・コピーでは一件目を欄から一度だけ入れる", async () => {
  await returnOverflow();
  const draft = "最初\n\n続き\n\n短縮";
  const prompt = await state().buildPromptForCopy(draft);
  expect(prompt).toContain(draft);
  expect(prompt.match(/最初/g)).toHaveLength(1);
  const context = vi.mocked(state().refreshContextLayers).mock.lastCall?.[0];
  expect(context?.conversationMessages?.map((row) => row.content)).toEqual([
    ...history.map((row) => row.content),
    draft,
  ]);
  expect(state().messages.map((row) => row.content)).toContain("最初");
});

it("上限超過後に欄から送り直すと一件目の行を残して要求には一度だけ入れる", async () => {
  const { editor, calls } = await returnOverflow();
  act(() => {
    editor.commands.setContent(textDraft("最初\n\n続き\n\n短縮").doc);
  });
  await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
  const prompt = calls[1][0].prompt;
  await act(async () => calls[1][2].onError("ENOENT"));
  expect(prompt).toContain("最初\n\n続き\n\n短縮");
  expect(prompt.match(/最初/g)).toHaveLength(1);
  expect(state().messages.map((row) => row.content)).toContain("最初");
});

it("上限超過で 429 の再送待ちを取り消した一件目を二度返さない", async () => {
  const { editor, calls } = await returnOverflow(true);
  act(() => {
    editor.commands.setContent(textDraft("最初\n\n続き\n\n短縮").doc);
  });
  await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
  const afterSend = editor.getText();
  await act(async () => calls[2][2].onError("ENOENT"));
  expect(afterSend).toBe("");
});

it.each(["通知前", "通知前の打ち直し", "通知後"])(
  "一件目の保存不能時に会話を往復しても編集した文を重ねない（%s）",
  async (when) => {
    const { editor, calls } = await startQueue();
    vi.useFakeTimers();
    act(() => {
      editor.commands.insertContent("書きかけ");
      vi.advanceTimersByTime(1000);
    });
    expect(readChatInputDraft(key)).toEqual(textDraft("書きかけ"));
    const edit = () =>
      act(() => {
        editor.commands.insertContent("に追記");
      });
    if (when === "通知前の打ち直し") {
      act(() => {
        editor.commands.clearContent();
        editor.commands.insertContent("書きかけ");
      });
    }
    if (when !== "通知後") edit();
    vi.spyOn(
      await import("./chatInputDraftStorage"),
      "writeChatInputDraft",
    ).mockReturnValue("unavailable");
    await act(async () => calls[0][2].onError("ENOENT"));
    expect(state().error).toBe("ENOENT");
    if (when === "通知後") edit();
    expect(editor.getText()).toBe("最初\n\n続き\n\n書きかけに追記");
    for (let i = 0; i < 2; i++) {
      act(() => useChatStore.setState({ activeSessionId: "s2" }));
      expect(editor.isEmpty).toBe(true);
      act(() => useChatStore.setState({ activeSessionId: "s1" }));
      expect(editor.getText()).toBe("最初\n\n続き\n\n書きかけに追記");
    }
  },
);

it("一件目を退避した後に別窓で保存された稿は重複扱いせず残す", async () => {
  const { input, editor, calls } = await startQueue();
  act(() => {
    editor.commands.insertContent("書きかけ");
  });
  fireEvent.blur(input);
  const save = vi
    .spyOn(await import("./chatInputDraftStorage"), "writeChatInputDraft")
    .mockReturnValue("unavailable");
  await act(async () => calls[0][2].onError("ENOENT"));
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  act(() => useChatStore.setState({ activeSessionId: "s2" }));
  save.mockRestore();
  const other = textDraft("別窓の稿");
  expect(writeChatInputDraft(key, target, 0, other)).toBe("saved");
  act(() => useChatStore.setState({ activeSessionId: "s1" }));
  expect(editor.getText()).toBe("最初\n\n続き\n\n書きかけ\n\n別窓の稿");
});

it("一件目の保存失敗中に会話を往復しても書きかけが重ならず、編集後に保存できる", async () => {
  const { input, editor, calls } = await startQueue();
  act(() => {
    editor.commands.insertContent("書きかけ");
  });
  fireEvent.blur(input);
  const save = vi
    .spyOn(await import("./chatInputDraftStorage"), "writeChatInputDraft")
    .mockReturnValue("unavailable");
  await act(async () => calls[0][2].onError("ENOENT"));
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  expect(editor.getText()).toBe("最初\n\n続き\n\n書きかけ");
  expect((await prepareDiscard(new AbortController().signal))()).toBe(false);
  act(() => useChatStore.setState({ activeSessionId: "s2" }));
  expect(editor.isEmpty).toBe(true);
  act(() => useChatStore.setState({ activeSessionId: "s1" }));
  expect(editor.getText()).toBe("最初\n\n続き\n\n書きかけ");
  save.mockRestore();
  act(() => {
    editor.commands.insertContent("に追記");
  });
  fireEvent.blur(input);
  expect(readChatInputDraft(key)).toEqual(
    textDraft("最初\n\n続き\n\n書きかけに追記"),
  );
  expect((await prepareDiscard(new AbortController().signal))()).toBe(true);
});

it("一件目の CLI が無応答でも、後続二件はどちらも下書きに保存しない", async () => {
  const { input, editor, calls, send } = await startQueue();
  await send("最後");
  act(() => {
    editor.commands.insertContent("書きかけ");
  });
  await act(async () => calls[0][2].onError("ENOENT"));
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  expect(editor.getText()).toBe("最初\n\n続き\n\n最後\n\n書きかけ");
  fireEvent.blur(input);
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  cleanup();
  expect(readChatInputDraft(key)).toEqual(textDraft("最初\n\n書きかけ"));
  expect(calls).toHaveLength(1);
});

it.each([
  { closeAt: "通知前", draft: "書きかけ" },
  { closeAt: "通知後", draft: "書きかけ" },
  { closeAt: "通知後", draft: "" },
])(
  "一件目の CLI が無応答で$closeAtに閉じても、再起動後は一件目だけを一度戻し、自動送信しない（入力: $draft）",
  async ({ closeAt, draft }) => {
    const { editor, calls } = await startQueue();
    if (draft) {
      act(() => {
        editor.commands.insertContent(draft);
      });
    }
    if (closeAt === "通知前") cleanup();
    await act(async () => calls[0][2].onError("ENOENT"));
    await expectSettled(() => expect(state().error).toBe("ENOENT"));
    if (closeAt === "通知後") {
      expect(editor.getText()).toBe(
        draft ? "最初\n\n続き\n\n書きかけ" : "最初\n\n続き",
      );
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
      cleanup();
    }
    // 端末の下書きだけを残し、メモリ上の返却稿と順番待ちを捨てる。
    resetChatInputReturnsForTests();
    render(<ChatPanel />);
    const input = screen.getByRole("textbox") as HTMLElement & {
      editor: Editor;
    };
    expect(input.editor.getText()).toBe(draft ? "最初\n\n書きかけ" : "最初");
    expect(state().queuedMessages).toEqual([]);
    expect(calls).toHaveLength(1);
  },
);

it("一件目の CLI が無応答で下書きに残せなければ、破棄終了を許可しない", async () => {
  const { editor, calls } = await startQueue();
  vi.spyOn(
    await import("./chatInputDraftStorage"),
    "writeChatInputDraft",
  ).mockReturnValue("unavailable");
  await act(async () => calls[0][2].onError("ENOENT"));
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  expect(editor.getText()).toBe("最初\n\n続き");
  expect((await prepareDiscard(new AbortController().signal))()).toBe(false);
});

it("一件目の CLI が無応答なら、開き直した入力欄にも送信順に戻す", async () => {
  const { calls } = await startQueue();
  cleanup();
  render(<ChatPanel />);
  const { editor } = screen.getByRole("textbox") as HTMLElement & {
    editor: Editor;
  };
  await act(async () => calls[0][2].onError("ENOENT"));
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  expect(editor.getText()).toBe("最初\n\n続き");
});

it("一件目の CLI が無応答で開き直した入力欄が変換中なら、確定後に書きかけの前に戻す", async () => {
  const { calls } = await startQueue();
  cleanup();
  render(<ChatPanel />);
  const input = screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const { editor } = input;
  act(() => {
    editor.commands.insertContent("書きかけ");
  });
  const composing = vi
    .spyOn(editor.view, "composing", "get")
    .mockReturnValue(true);
  await act(async () => calls[0][2].onError("ENOENT"));
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  expect(editor.getText()).toBe("書きかけ");
  composing.mockRestore();
  await act(async () => fireEvent.compositionEnd(input));
  expect(editor.getText()).toBe("最初\n\n続き\n\n書きかけ");
  fireEvent.blur(input);
  expect(readChatInputDraft(key)).toEqual(textDraft("最初\n\n書きかけ"));
  expect(calls).toHaveLength(1);
});

it("一件目の CLI が無応答なら、メンションとコマンドを保って書きかけの前に戻す", async () => {
  const { editor, input, draft } = await submit();
  act(() => {
    editor.commands.insertContent("続き");
  });
  await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
  expect(state().queuedMessages.map((m) => m.content)).toEqual(["続き"]);
  act(() => {
    editor.commands.insertContent("書きかけ");
  });
  const stored = {
    doc: {
      type: "doc",
      content: [...draft.doc.content!, ...editor.getJSON().content!],
    },
    commandId: draft.commandId,
  };
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[0][2].onError("ENOENT");
  });
  await expectSettled(() => expect(state().error).toBe("ENOENT"));
  expect(editor.getJSON().content?.[0]).toEqual(draft.doc.content?.[0]);
  expect(editor.getText()).toBe("@場面質問A\n\n続き\n\n書きかけ");
  fireEvent.blur(input);
  expect(readChatInputDraft(key)).toEqual(stored);
  act(() => useChatStore.setState({ activeSessionId: "s2" }));
  expect(editor.isEmpty).toBe(true);
  act(() => useChatStore.setState({ activeSessionId: "s1" }));
  expect(editor.getText()).toBe("@場面質問A\n\n続き\n\n書きかけ");
  expect(editor.getJSON().content?.[0]).toEqual(draft.doc.content?.[0]);
  act(() => {
    editor.commands.insertContent("の文");
  });
  fireEvent.blur(input);
  expect(readChatInputDraft(key)).toEqual({
    doc: editor.getJSON(),
    commandId: draft.commandId,
  });
});

it.each([
  { later: "なし", draft: "", expected: "続き" },
  { later: "なし", draft: "書きかけ", expected: "続き\n\n書きかけ" },
  { later: "受理前", draft: "", expected: "続き\n\n最後" },
  { later: "受理後", draft: "書きかけ", expected: "続き\n\n最後\n\n書きかけ" },
])(
  "順番待ちの二件目の CLI が無応答なら、仮行を消して送信順に戻す（後続: $later、入力: $draft）",
  async ({ later, draft, expected }) => {
    const { input, editor, calls, send } = await startQueue();
    if (later === "受理前") await send("最後");
    await act(async () => {
      calls[0][2].onTextDelta("返答");
      calls[0][2].onDone({ stopReason: "end_turn" });
    });
    await expectSettled(() => expect(calls).toHaveLength(2));
    if (later === "受理後") await send("最後");
    if (draft) {
      act(() => {
        editor.commands.insertContent(draft);
      });
      if (later === "なし") fireEvent.blur(input);
    }
    const stored = draft ? { doc: editor.getJSON(), commandId: null } : null;
    await act(async () => calls[1][2].onError("ENOENT"));
    await expectSettled(() => expect(state().error).toBe("ENOENT"));
    expect(editor.getText()).toBe(expected);
    expect(state().messages.map((m) => m.content)).not.toContain("続き");
    expect(state().queuedMessages).toEqual([]);
    expect(calls).toHaveLength(2);
    fireEvent.blur(input);
    expect(readChatInputDraft(key)).toEqual(stored);
  },
);

it("順番待ちは Enter とボタンの両方から受け、停止で書きかけの前に戻す", async () => {
  render(<ChatPanel />);
  const { editor } = screen.getByRole("textbox") as HTMLElement & {
    editor: Editor;
  };
  const submitText = async (text: string, enter = false) => {
    act(() => {
      editor.commands.insertContent(text);
    });
    await act(async () => {
      if (enter) editor.commands.keyboardShortcut("Enter");
      else fireEvent.click(screen.getByTestId("chat-send"));
    });
    expect(editor.isEmpty).toBe(true);
  };
  const calls = vi.mocked(cliApi.sendCliChatStream).mock.calls;
  try {
    await submitText("最初");
    await submitText("続き", true);
    await submitText("最後");
    expect(calls).toHaveLength(1);
    expect(state().queuedMessages.map((m) => m.content)).toEqual([
      "続き",
      "最後",
    ]);
    await act(async () => {
      calls[0][2].onTextDelta("返答");
      calls[0][2].onDone({ stopReason: "end_turn" });
    });
    await expectSettled(() => expect(calls).toHaveLength(2));
    expect(calls[1][0].prompt).toContain("続き");
    expect(calls[1][0].prompt).not.toContain("最後");
    act(() => {
      editor.commands.insertContent("未送信");
    });
    await act(async () => {
      calls[1][2].onTextDelta("途中");
      fireEvent.click(screen.getByTestId("chat-stop"));
    });
    expect(editor.getText()).toBe("最後\n\n未送信");
    expect(JSON.stringify(readChatInputDraft(key))).not.toContain("最後");
    expect(calls).toHaveLength(2);
  } finally {
    if (state().isStreaming) await act(async () => state().stopGeneration());
    act(() => {
      editor.commands.clearContent();
    });
  }
});

const opencodeUnsupportedText =
  "この版では、OpenCode での送信に対応していません。";

function selectOpenCode() {
  useAiSettingsStore.setState({
    settings: {
      ...settings,
      cli: {
        kind: "opencode",
        model: "openai/gpt-5",
        binaryPath: "/bin/opencode",
      },
    },
  });
}

function submitUnsupportedOpenCode() {
  selectOpenCode();
  vi.mocked(cliApi.sendCliChatStream).mockImplementationOnce(
    async (_, __, callbacks) => {
      callbacks.onError("CLI_OPENCODE_UNSUPPORTED");
      throw new Error("CLI_OPENCODE_UNSUPPORTED");
    },
  );
  return submit();
}

it("OpenCode の送信が未対応の識別子で失敗した回は、文を出す", async () => {
  await submitUnsupportedOpenCode();
  await expectSettled(() => {
    expect(state().error).toBe(opencodeUnsupportedText);
    expect(screen.getByText(opencodeUnsupportedText)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      opencodeUnsupportedText,
    );
  });
});

it("OpenCode の送信が未対応の識別子で失敗した回は、入力欄と下書きを戻す", async () => {
  const { input, editor, draft } = await submitUnsupportedOpenCode();
  await expectSettled(() => {
    expect(state().error).toBe(opencodeUnsupportedText);
    expect(editor.getJSON()).toEqual(draft.doc);
  });
  // 否定の確かめは、失敗の処理が済んだ後（上の待ちの後）に置く。
  expect(chatApi.addMessage).not.toHaveBeenCalled();
  expect(state().messages).toEqual(history);
  expect(state().streamingDraft).toBeNull();
  fireEvent.blur(input);
  expect(readChatInputDraft(key)).toEqual(draft);
});

it("OpenCode の送信が未対応の識別子で失敗した後は、分類の表示も 10 秒後の再送もない", async () => {
  selectOpenCode();
  vi.useFakeTimers();
  vi.mocked(cliApi.sendCliChatStream).mockRejectedValue(
    new Error("CLI_OPENCODE_UNSUPPORTED"),
  );
  await state().sendMessage("質問A", undefined, {
    _onCliNoResponse: vi.fn(() => true),
    _onAccepted: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce();
  expect(state().error).toBe(opencodeUnsupportedText);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(opencodeUnsupportedText);
  expect(toast.warning).not.toHaveBeenCalled();
  expect(state().messages).toEqual(history);
});

it("新しい会話の送信でセッションを作成した後の CLI の通知", async () => {
  useChatStore.setState({ sessions: [], activeSessionId: null, messages: [] });
  vi.spyOn(chatApi, "createSession").mockResolvedValue(session);
  const { editor, draft, input } = await submit(
    chatInputDraftKey({ ...target, sessionId: null }),
  );
  await expectSettled(() => {
    expect(state().activeSessionId).toBe("s1");
    expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce();
  });
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[0][2].onError("ENOENT");
  });
  expect(state().messages).toEqual([]);
  expect(editor.getJSON()).toEqual(draft.doc);
  fireEvent.blur(input);
  expect(readChatInputDraft(key)).toEqual(draft);
  expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "会話を替えてから CLI の通知（turn 解放済み: %s）",
  async (released) => {
    const { editor, draft } = await submit();
    await expectSettled(() => {
      expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce();
      expect(editor.isEmpty).toBe(true);
      expect(readChatInputDraft(key)).toBeNull();
    });
    act(() =>
      useChatStore.setState({
        activeSessionId: "s2",
        messages: [],
        isStreaming: false,
      }),
    );
    act(() => {
      editor.commands.setContent("質問B");
    });
    if (released)
      expect(coordinator.release(coordinator.current("s1")!)).toBe(true);
    await act(async () => {
      vi.mocked(cliApi.sendCliChatStream).mock.calls[0][2].onError("ENOENT");
    });
    expect(editor.getText()).toBe("質問B");
    expect(readChatInputDraft(key)).toEqual(draft);
    act(() => useChatStore.setState({ activeSessionId: "s1" }));
    expect(editor.getJSON()).toEqual(draft.doc);
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1);
  },
);

it("CLI の通知の前に入力欄を閉じた回の状態", async () => {
  const { draft } = await submit();
  await expectSettled(() =>
    expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce(),
  );
  cleanup();
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[0][2].onError("ENOENT");
  });
  expect(readChatInputDraft(key)).toEqual(draft);
  expect(state().messages).toEqual(history);
  expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1);
});

it.each(["追記", "別の稿", "削除", "全消去", "本文", "thinking", "停止"])(
  "受付から CLI の通知までに %s",
  async (event) => {
    const { editor } = await submit();
    await expectSettled(() =>
      expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce(),
    );
    const callbacks = vi.mocked(cliApi.sendCliChatStream).mock.calls[0][2];
    const other = {
      doc: { type: "doc", content: [{ type: "paragraph" }] },
      commandId: null,
    };
    await act(async () => {
      if (event === "追記") editor.commands.insertContent("質問B");
      if (event === "別の稿") writeChatInputDraft(key, target, 0, other);
      if (event === "削除") purgeChatInputDrafts("/ws", "p", "s1");
      if (event === "全消去") purgeChatInputDrafts("/ws", "p");
      if (event === "本文") callbacks.onTextDelta("応答");
      if (event === "thinking") callbacks.onThinkingDelta("思考");
      if (event === "停止") state().stopGeneration();
      callbacks.onError("ENOENT");
    });
    expect(editor.getText()).toBe(event === "追記" ? "質問B" : "");
    expect(state().messages).toHaveLength(4);
    if (event === "本文") expect(state().messages.at(-1)?.content).toBe("応答");
    if (event === "別の稿") {
      cleanup();
      expect(readChatInputDraft(key)).toEqual(other);
    }
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1);
  },
);

it("従来経路の A の読み込み中は busy の理由と B の本文を表示し、A だけを一度送信して元の会話に回答を残す", async () => {
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS, provider: "anthropic", model: "test" },
  });
  vi.mocked(toast.error).mockRestore();
  let releaseA!: () => void;
  const readingA = new Promise<typeof session>((resolve) => {
    releaseA = () => resolve(session);
  });
  vi.mocked(chatApi.getSessionForProject)
    .mockReturnValueOnce(readingA)
    .mockResolvedValueOnce({ ...session, id: "s2" });
  vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
  vi.spyOn(chatApi, "saveMessagePrompt").mockResolvedValue(undefined);
  const send = vi
    .spyOn(chatApi, "sendChatMessageStream")
    .mockImplementation(async (_, __, callbacks) => {
      callbacks.onTextDelta("回答 A");
      callbacks.onDone({ stopReason: "end_turn" });
      return () => {};
    });
  render(
    <>
      <ChatPanel />
      <AppToaster />
    </>,
  );
  const input = screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const sendText = async (text: string) => {
    act(() => {
      input.editor.commands.insertContent(text);
    });
    await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
  };
  const expectDraftB = () => {
    expect(input).toBeVisible();
    expect(input).toHaveTextContent(/^質問 B$/);
    expect(input.editor.getText()).toBe("質問 B");
    expect(input.editor.isEditable).toBe(true);
  };
  try {
    await sendText("質問 A");
    await expectSettled(() =>
      expect(chatApi.getSessionForProject).toHaveBeenCalledWith("s1", "p"),
    );
    await act(async () => state().selectSession("s2"));
    expect(state().activeSessionId).toBe("s2");
    await sendText("質問 B");
    const reason = i18next.t("chat.sendFailed", {
      message: i18next.t("chat.replying"),
    });
    await expectSettled(() => expect(screen.getByText(reason)).toBeVisible());
    expectDraftB();
    expect(send).not.toHaveBeenCalled();
  } finally {
    await act(async () => releaseA());
  }
  await expectSettled(() => expect(state().streamingSessionIds.size).toBe(0));
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0].at(-1)?.content).toBe("質問 A");
  expect(
    vi.mocked(chatApi.addMessage).mock.calls.map((args) => args.slice(0, 3)),
  ).toEqual([
    ["s1", "user", "質問 A"],
    ["s1", "assistant", "回答 A"],
  ]);
  expect(state().messages).toEqual([]);
  expectDraftB();
});

it.each(["auto", "app-server", "http"] as const)(
  "返答が無い回の経路: %s",
  async (transport) => {
    useAiSettingsStore.setState({
      settings:
        transport === "http"
          ? { ...DEFAULT_AI_SETTINGS, provider: "anthropic", model: "test" }
          : {
              ...settings,
              cli: { ...settings.cli, codexTransport: transport },
            },
    });
    vi.spyOn(codexAppApi, "sendCodexAppTurn").mockImplementation(
      async (_, callbacks) => {
        if (transport === "auto") callbacks.onFallback?.();
        callbacks.onError("ENOENT");
        return () => {};
      },
    );
    vi.spyOn(chatApi, "sendChatMessageStream").mockRejectedValue(
      new Error("ENOENT"),
    );
    const { editor, draft } = await submit();
    await expectSettled(() => {
      expect(state().error).toBe("ENOENT");
      if (transport === "auto") {
        expect(editor.getJSON()).toEqual(draft.doc);
        expect(state().messages).toEqual(history);
      } else {
        expect(editor.isEmpty).toBe(true);
        expect(state().messages).toHaveLength(4);
      }
    });
    // 送信は 1 回だけ。その経路の送信の口が 1 回呼ばれ、ほかの口は呼ばれていないことを確かめる。
    if (transport === "http") {
      expect(chatApi.sendChatMessageStream).toHaveBeenCalledOnce();
      expect(codexAppApi.sendCodexAppTurn).not.toHaveBeenCalled();
    } else {
      expect(codexAppApi.sendCodexAppTurn).toHaveBeenCalledOnce();
      expect(chatApi.sendChatMessageStream).not.toHaveBeenCalled();
    }
    expect(cliApi.sendCliChatStream).not.toHaveBeenCalled();
  },
);

it.each(["上限", "会話の変更"])(
  "CLI の 429 で再送を予約した後の %s",
  async (end) => {
    vi.useFakeTimers();
    const notify = vi.fn(() => true);
    vi.mocked(cliApi.sendCliChatStream).mockRejectedValue(new Error("429"));
    const options = { _onCliNoResponse: notify, _onAccepted: vi.fn() };
    await state().sendMessage("質問A", undefined, options);
    if (end === "会話の変更") useChatStore.setState({ activeSessionId: "s2" });
    const count = end === "上限" ? 3 : 0;
    for (let attempt = 0; attempt < count; ++attempt) {
      expect(notify).not.toHaveBeenCalled();
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(notify).toHaveBeenCalledExactlyOnceWith("s1", { text: "質問A" });
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(
      end === "上限" ? 4 : 1,
    );
    expect(state().messages).toEqual(history);
  },
);

it("CLI の 429 の上限で終わり、入力欄への戻しが断られた時の行と次の送信", async () => {
  vi.useFakeTimers();
  const notify = vi.fn(() => false);
  vi.mocked(cliApi.sendCliChatStream).mockRejectedValue(new Error("429"));
  await state().sendMessage("質問A", undefined, {
    _onCliNoResponse: notify,
    _onAccepted: vi.fn(),
  });
  for (let attempt = 0; attempt < 3; ++attempt) {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(10_000);
  }
  expect(notify).toHaveBeenCalledExactlyOnceWith("s1", { text: "質問A" });
  expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(4);
  expect(state().messages).toEqual(history);
  vi.useRealTimers();
  vi.mocked(cliApi.sendCliChatStream).mockResolvedValue(() => {});
  void state().sendMessage("質問B", undefined, { _onAccepted: vi.fn() });
  await expectSettled(() =>
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(5),
  );
  const prompt = vi.mocked(cliApi.sendCliChatStream).mock.calls[4][0].prompt;
  expect(prompt).toContain("質問B");
  expect(prompt).not.toContain("質問A");
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[4][2].onError("ENOENT");
  });
});

it("CLI の失敗の後に会話が替わって中断し、入力欄への戻しが断られた時の行", async () => {
  const notify = vi.fn(() => false);
  vi.mocked(cliApi.sendCliChatStream).mockImplementationOnce(async () => {
    useChatStore.setState({ activeSessionId: "s2" });
    throw new Error("ENOENT");
  });
  await state().sendMessage("質問A", undefined, {
    _onCliNoResponse: notify,
    _onAccepted: vi.fn(),
  });
  expect(notify).toHaveBeenCalledExactlyOnceWith("s1");
  expect(state().messages).toEqual(history);
  act(() => useChatStore.setState({ activeSessionId: "s1" }));
  void state().sendMessage("質問B", undefined, { _onAccepted: vi.fn() });
  await expectSettled(() =>
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(2),
  );
  const prompt = vi.mocked(cliApi.sendCliChatStream).mock.calls[1][0].prompt;
  expect(prompt).toContain("質問B");
  expect(prompt).not.toContain("質問A");
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[1][2].onError("ENOENT");
  });
});

it.each(["再生成", "続行"])("CLI で %s した回の後の状態", async (operation) => {
  vi.mocked(cliApi.sendCliChatStream).mockRejectedValue(new Error("ENOENT"));
  if (operation === "再生成") await state().regenerate(history[1].id);
  else {
    useChatStore.setState({
      agentContinuation: { sessionId: "s1", reason: "limit" },
    });
    await state().continueAgentRun();
  }
  expect(state().error).toBe("ENOENT");
  expect(state().messages.slice(0, 2)).toEqual(history);
  // 再生成は元の依頼文を使うので、増えるのは返答の行だけ。
  expect(state().messages).toHaveLength(operation === "再生成" ? 3 : 4);
  expect(chatApi.deleteMessage).not.toHaveBeenCalled();
});

it.each(["同じ会話", "会話の変更", "追記"])(
  "モバイルの入力欄から CLI で送った回の後の状態（%s）",
  async (event) => {
    render(
      <ConnectedMobileWorkspaceSurface
        surface="ai"
        onOpenSettings={() => {}}
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: " 質問A " } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    await expectSettled(() => {
      expect(input).toHaveValue("");
      expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce();
    });
    if (event === "追記")
      fireEvent.change(input, { target: { value: "質問B" } });
    if (event === "会話の変更")
      act(() => useChatStore.setState({ activeSessionId: "s2" }));
    await act(async () => {
      vi.mocked(cliApi.sendCliChatStream).mock.calls[0][2].onError("ENOENT");
    });
    if (event === "会話の変更") {
      expect(input).toHaveValue("");
      expect(readChatInputDraft(key)?.doc.content?.[0].content?.[0].text).toBe(
        " 質問A ",
      );
      act(() => useChatStore.setState({ activeSessionId: "s1" }));
    }
    expect(input).toHaveValue(event === "追記" ? "質問B" : " 質問A ");
    expect(state().messages).toHaveLength(event === "追記" ? 4 : 2);
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1);
  },
);

it.each(["変更", "送信"])(
  "狭い画面で別の会話から戻った後の入力欄と保存先（%s）",
  async (event) => {
    render(
      <ConnectedMobileWorkspaceSurface
        surface="ai"
        onOpenSettings={() => {}}
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: " 質問A " } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    await expectSettled(() =>
      expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce(),
    );
    act(() => useChatStore.setState({ activeSessionId: "s2" }));
    await act(async () => {
      vi.mocked(cliApi.sendCliChatStream).mock.calls[0][2].onError("ENOENT");
    });
    // 2 回目の送信は「送信」の分岐の中だけ。ここまでで 1 回であることを確かめる。
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1);
    act(() => useChatStore.setState({ activeSessionId: "s1" }));
    expect(input).toHaveValue(" 質問A ");
    expect(readChatInputDraft(key)?.doc.content?.[0].content?.[0].text).toBe(
      " 質問A ",
    );
    if (event === "変更") {
      fireEvent.change(input, { target: { value: "質問B" } });
    } else {
      await act(async () => {
        fireEvent.submit(input.closest("form")!);
      });
      const prompt = vi.mocked(cliApi.sendCliChatStream).mock.calls[1][0]
        .prompt;
      expect(prompt.split("質問A")).toHaveLength(2);
      await act(async () => {
        vi.mocked(cliApi.sendCliChatStream).mock.calls[1][2].onError("ENOENT");
      });
    }
    expect(readChatInputDraft(key)).toBeNull();
  },
);

it("CLI の失敗の通知が受付より先に届き、保存値が欄の文と違う回", async () => {
  vi.mocked(cliApi.sendCliChatStream).mockImplementationOnce(
    async (_, __, callbacks) => {
      callbacks.onError("ENOENT");
      throw new Error("ENOENT");
    },
  );
  render(<ChatPanel />);
  const input = screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const editor = input.editor;
  act(() => {
    editor.commands.insertContent("質問");
  });
  fireEvent.blur(input);
  act(() => {
    editor.commands.insertContent("A");
  });
  expect(readChatInputDraft(key)?.doc).not.toEqual(editor.getJSON());
  await act(async () => {
    fireEvent.click(screen.getByTestId("chat-send"));
  });
  await expectSettled(() => {
    expect(state().error).toBe("ENOENT");
    expect(editor.getText()).toBe("質問A");
  });
  // 否定の確かめは、失敗の処理が済んだ後（上の待ちの後）に置く。
  expect(state().messages).toEqual(history);
  await act(async () => {
    editor.commands.keyboardShortcut("Enter");
  });
  const prompt = vi.mocked(cliApi.sendCliChatStream).mock.calls[1][0].prompt;
  expect(prompt.split("質問A")).toHaveLength(2);
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[1][2].onError("ENOENT");
  });
});

it("CLI の 429 の上限で終わる回で、待つ間に入力欄へ新しい文を打った時", async () => {
  let rejectFirst!: (error: Error) => void;
  vi.mocked(cliApi.sendCliChatStream)
    .mockImplementationOnce(
      () =>
        new Promise<() => void>((_, reject) => {
          rejectFirst = reject;
        }),
    )
    .mockRejectedValue(new Error("429"));
  const { editor } = await submit();
  await expectSettled(() =>
    expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1),
  );
  vi.useFakeTimers();
  await act(async () => {
    rejectFirst(new Error("429"));
  });
  expect(editor.isEmpty).toBe(true);
  expect(state().messages).toEqual(history);
  act(() => {
    editor.commands.insertContent("質問B");
  });
  for (let attempt = 0; attempt < 3; ++attempt) {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(10_000);
  }
  expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(4);
  expect(state().messages).toEqual(history);
  expect(editor.getText()).toBe("@場面質問A\n\n質問B");
  expect(editor.getJSON().content?.[0].content?.[0].type).toBe("mention");
  vi.useRealTimers();
  vi.mocked(cliApi.sendCliChatStream).mockResolvedValue(() => {});
  await act(async () => {
    editor.commands.keyboardShortcut("Enter");
  });
  const prompt = vi.mocked(cliApi.sendCliChatStream).mock.calls[4][0].prompt;
  expect(prompt).toContain("質問A\n\n質問B");
  await act(async () => {
    vi.mocked(cliApi.sendCliChatStream).mock.calls[4][2].onError("ENOENT");
  });
});

it("CLI の失敗の後に会話が替わり、元の会話に下書きがあって中断する回", async () => {
  let rejectTransport!: (error: Error) => void;
  vi.mocked(cliApi.sendCliChatStream).mockImplementationOnce(
    () =>
      new Promise<() => void>((_, reject) => {
        rejectTransport = reject;
      }),
  );
  const { input, editor } = await submit();
  await expectSettled(() =>
    expect(cliApi.sendCliChatStream).toHaveBeenCalledOnce(),
  );
  const storedText = () =>
    readChatInputDraft(key)?.doc.content?.[0].content?.[0].text;
  act(() => {
    editor.commands.setContent("質問B");
  });
  fireEvent.blur(input);
  expect(storedText()).toBe("質問B");
  act(() => useChatStore.setState({ activeSessionId: "s2" }));
  act(() => {
    editor.commands.setContent("質問C");
  });
  expect(state().messages).toHaveLength(4);
  await act(async () => {
    rejectTransport(new Error("ENOENT"));
  });
  expect(state().messages).toEqual(history);
  expect(editor.getText()).toBe("質問C");
  expect(storedText()).toBe("質問B");
  expect(cliApi.sendCliChatStream).toHaveBeenCalledTimes(1);
});
