// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { createRef } from "react";
import type { MutableRefObject } from "react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAiSettingsStore } from "../store";
import { DEFAULT_AI_SETTINGS } from "../types";
import * as api from "../api";
import i18next from "@/lib/i18n";
import { useChatStore } from "../chatStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { prepareDiscard } from "@/lib/closePreparation";
import type { CliInputRecoveryResult } from "@/application/chat/chatStoreTypes";
import { toast } from "sonner";
import {
  chatInputDraftKey,
  readChatInputDraft,
  writeChatInputDraft,
} from "../chatInputDraftStorage";
import { resetChatInputDraftPurgesForTests } from "../chatInputDraftPurge";
import { CHAT_INPUT_DRAFT_DEBOUNCE_MS } from "./useChatInputDraftPersistence";
import { useTreeStore } from "@/features/tree/treeStore";
import { ChatInput, restoreSceneMentionChips } from "./ChatInput";
import * as drafts from "../chatInputDraftStorage";
import {
  returnQueuedInput,
  putChatInputReturn,
  resetChatInputReturnsForTests,
} from "../chatInputReturns";

vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));

vi.mock("@/features/editor/CodexPopover", () => ({
  CodexPopover: () => null,
}));

vi.mock("../useChatModelCatalog", () => ({
  useChatModelCatalog: () => ({ sections: [], loading: false }),
}));

const TARGET = {
  workspacePath: "/ws/chat-input-draft",
  projectId: "p1",
  sessionId: "s1",
  scopeSlot: "project:::",
};
const KEY = chatInputDraftKey(TARGET);

function renderInput(onSend: React.ComponentProps<typeof ChatInput>["onSend"]) {
  const editorRef =
    createRef<Editor | null>() as MutableRefObject<Editor | null>;
  const input = (disabled: boolean) => (
    <ChatInput onSend={onSend} editorRef={editorRef} disabled={disabled} />
  );
  const { rerender } = render(input(false));
  const editor = () => {
    if (!editorRef.current) throw new Error("editor is not created");
    return editorRef.current;
  };
  return {
    editor,
    setDisabled: (disabled: boolean) => rerender(input(disabled)),
  };
}

describe("ChatInput の書きかけの保存", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetChatInputDraftPurgesForTests();
    setCurrentWorkspaceIdentity({
      path: "/ws/chat-input-draft",
      openRevision: 1,
    });
    useAiSettingsStore.setState({ settings: null, models: [] });
    useChatStore.setState({
      agentMode: false,
      messages: [],
      activeProjectId: "p1",
      activeSessionId: "s1",
      chatScope: "project",
      activeSceneId: "",
      scopeAnchorId: null,
      isLoadingSessions: false,
      isLoadingMessages: false,
      isStreaming: false,
    });
  });

  afterEach(() => {
    cleanup();
    resetChatInputReturnsForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    setCurrentWorkspaceIdentity(null);
  });

  it("順番待ちを一件ずつ取り消せて、戻った文を会話切替や終了で保存しない", async () => {
    const cancel = vi.fn();
    const previous = useChatStore.getState().cancelQueuedMessage;
    useChatStore.setState({
      isStreaming: true,
      queuedMessages: [{ id: "one", sessionId: "s1", content: "続き" }],
      cancelQueuedMessage: cancel,
    });
    const save = vi.spyOn(drafts, "writeChatInputDraft");
    try {
      const onSend = vi.fn(async () => true);
      const { editor, setDisabled } = renderInput(onSend);
      setDisabled(true);
      expect(editor().isEditable).toBe(true);
      expect(screen.getByText("続き")).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", {
          name: i18next.t("chat.cancelQueuedMessage"),
        }),
      );
      expect(cancel).toHaveBeenCalledWith("one");
      act(() => {
        editor().commands.insertContent("追記");
      });
      await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
      expect(onSend).toHaveBeenCalledOnce();
      expect(editor().isEmpty).toBe(true);
      act(() => {
        returnQueuedInput(TARGET, 0, "戻る文");
      });
      expect(editor().getText()).toBe("戻る文");
      act(() => useChatStore.setState({ activeSessionId: "s2" }));
      expect(editor().isEmpty).toBe(true);
      act(() => useChatStore.setState({ activeSessionId: "s1" }));
      expect(editor().getText()).toBe("戻る文");
      act(() => {
        vi.advanceTimersByTime(2000);
        window.dispatchEvent(new Event("pagehide"));
      });
      cleanup();
      expect(save).not.toHaveBeenCalled();
      expect(readChatInputDraft(KEY)).toBeNull();
    } finally {
      resetChatInputReturnsForTests();
      useChatStore.setState({
        queuedMessages: [],
        cancelQueuedMessage: previous,
      });
    }
  });

  it.each(["Enter", "ボタン"])(
    "%s で場面とノートを同じ ID 列に入れ、人物の seed と分ける",
    async (trigger) => {
      const onSend = vi.fn(async () => true);
      const { editor } = renderInput(onSend);
      act(() => {
        editor().commands.insertContent([
          {
            type: "mention",
            attrs: { id: "scene-a", label: "場面", kind: "scene" },
          },
          {
            type: "mention",
            attrs: { id: "note-a", label: "資料", kind: "scene" },
          },
          {
            type: "mention",
            attrs: { id: "person", label: "人物", kind: "codex" },
          },
          { type: "text", text: "を確認" },
        ]);
      });
      await act(async () => {
        if (trigger === "Enter") editor().commands.keyboardShortcut("Enter");
        else fireEvent.click(screen.getByTestId("chat-send"));
      });
      expect(onSend).toHaveBeenCalledWith(
        expect.stringContaining("を確認"),
        expect.objectContaining({
          mentionedSceneIds: ["scene-a", "note-a"],
          mentionedCodexIds: ["person"],
        }),
      );
    },
  );

  it("送った Markdown と ID を編集で戻すと、場面・ノートを再送できる", async () => {
    const onSend = vi.fn<React.ComponentProps<typeof ChatInput>["onSend"]>(
      async () => true,
    );
    const { editor } = renderInput(onSend);
    const { scenes, nodes } = useTreeStore.getState();
    useTreeStore.setState({
      scenes: [{ id: "scene-a", title: "場面", sortOrder: "a0" }],
      nodes: [
        {
          id: "note-a",
          title: "資料",
          nodeType: "note",
        } as (typeof nodes)[number],
      ],
    });
    try {
      act(() => {
        editor().commands.insertContent([
          {
            type: "mention",
            attrs: { id: "scene-a", label: "場面", kind: "scene" },
          },
          { type: "text", text: "と" },
          {
            type: "mention",
            attrs: { id: "note-a", label: "資料", kind: "scene" },
          },
          { type: "text", text: "を確認。特に" },
          {
            type: "mention",
            attrs: { id: "note-a", label: "資料", kind: "scene" },
          },
        ]);
      });
      await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
      const [markdown, options] = onSend.mock.calls[0];
      act(() => {
        editor().commands.setContent(markdown);
        restoreSceneMentionChips(editor(), options?.mentionedSceneIds ?? []);
      });
      await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
      expect(onSend.mock.calls[1]?.[1]?.mentionedSceneIds).toEqual([
        "scene-a",
        "note-a",
        "note-a",
      ]);
    } finally {
      useTreeStore.setState({ scenes, nodes });
    }
  });

  it("順番待ちに入れられないメンションは Enter とボタンの後も欄に残る", async () => {
    useChatStore.setState({ isStreaming: true });
    const onSend = vi.fn(async () => true);
    const { editor, setDisabled } = renderInput(onSend);
    setDisabled(true);
    act(() => {
      editor().commands.insertContent([
        {
          type: "mention",
          attrs: { id: "scene-a", label: "場面", kind: "scene" },
        },
        {
          type: "mention",
          attrs: { id: "note-a", label: "資料", kind: "scene" },
        },
        { type: "text", text: "の続き" },
      ]);
    });
    const doc = editor().getJSON();
    await act(async () => {
      editor().commands.keyboardShortcut("Enter");
    });
    await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
    expect(onSend).not.toHaveBeenCalled();
    expect(editor().getJSON()).toEqual(doc);
  });

  it("順番待ちの復元後は書きかけの末尾から入力を続けられる", () => {
    const { editor } = renderInput(async () => true);
    act(() => {
      editor().commands.insertContent("書きかけ");
      returnQueuedInput(TARGET, 0, "続き");
    });
    const { doc, selection } = editor().state;
    expect(selection.empty).toBe(true);
    expect(selection.from).toBe(doc.content.size - 1);
    act(() => {
      editor().commands.insertContent("の文");
    });
    expect(editor().getText()).toBe("続き\n\n書きかけの文");
  });

  it("順番待ちから戻した Markdown を再送しても記号をエスケープしない", async () => {
    const onSend = vi.fn(async () => true);
    const { editor } = renderInput(onSend);
    act(() => {
      editor().commands.insertContent("書きかけ");
      returnQueuedInput(TARGET, 0, "**強調**");
    });
    expect(editor().getHTML()).toContain("<strong>強調</strong>");
    await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
    expect(onSend).toHaveBeenCalledWith(
      "**強調**\n\n書きかけ",
      expect.anything(),
    );
  });

  it("順番待ちに通常の返却稿が届いても、通常の稿だけを保存する", () => {
    const { editor } = renderInput(async () => true);
    act(() => {
      returnQueuedInput(TARGET, 0, "未送信");
      putChatInputReturn({ target: TARGET, purgeIndex: 0, text: "通常稿" });
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(editor().getText()).toContain("未送信");
    expect(editor().getText()).toContain("通常稿");
    expect(JSON.stringify(readChatInputDraft(KEY))).toContain("通常稿");
    expect(JSON.stringify(readChatInputDraft(KEY))).not.toContain("未送信");
  });

  it("順番待ちが戻っても、保存できない書きかけの破棄は許可しない", async () => {
    const { editor } = renderInput(async () => true);
    vi.spyOn(drafts, "writeChatInputDraft").mockReturnValue("unavailable");
    vi.spyOn(toast, "error").mockReturnValue(1);
    act(() => {
      editor().commands.insertContent("書きかけ");
      returnQueuedInput(TARGET, 0, "未送信");
    });
    expect(editor().getText()).toBe("未送信\n\n書きかけ");
    expect((await prepareDiscard(new AbortController().signal))()).toBe(false);
    act(() => useChatStore.setState({ activeSessionId: "s2" }));
    expect(editor().getText()).toBe("書きかけ");
    act(() => useChatStore.setState({ activeSessionId: "s1" }));
    expect(editor().getText()).toBe("未送信\n\n書きかけ");
  });

  it("思考モードを保存し直しても入力中の文は残る", async () => {
    const notice = vi.spyOn(toast, "error").mockReturnValue(1);
    const save = vi
      .spyOn(api, "saveAiSettings")
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce(null);
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "anthropic",
        model: "claude-opus-4-5",
        thinkingEnabled: false,
      },
    });
    const { editor } = renderInput(async () => false);
    act(() => {
      editor().commands.insertContent("入力中");
    });
    const toggle = screen.getByRole("button", {
      name: i18next.t("chat.thinkingMode"),
    });
    await act(async () => fireEvent.click(toggle));
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      i18next.t("common.saveFailed"),
    );
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await act(async () => fireEvent.click(toggle));
    expect(save).toHaveBeenCalledTimes(2);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(editor().getText()).toBe("入力中");
    expect(notice).toHaveBeenCalledOnce();
  });

  async function typeAndSend(onSend: () => Promise<boolean>) {
    const { editor } = renderInput(onSend);
    act(() => {
      editor().commands.insertContent("送信する文");
    });
    act(() => {
      vi.advanceTimersByTime(CHAT_INPUT_DRAFT_DEBOUNCE_MS);
    });
    expect(localStorage.getItem(KEY)).not.toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-send"));
    });
    // debounce を待たずに判定する（空の update による削除と区別する）。
    return editor;
  }

  it.each(["待ち時間後に復旧して破棄", "待ち時間内に復旧"])(
    "持ち越し後の編集可否だけでは移り先を上書きしない（%s）",
    async (mode) => {
      const target = {
        workspacePath: "/ws/chat-input-draft",
        projectId: "p1",
        sessionId: "s2",
        scopeSlot: "project:::",
      };
      const key = chatInputDraftKey(target);
      const { editor, setDisabled } = renderInput(async () => false);
      expect(
        writeChatInputDraft(key, target, 0, {
          doc: {
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "移り先" }],
              },
            ],
          },
          commandId: null,
        }),
      ).toBe("saved");
      const stored = localStorage.getItem(key);
      const notify = vi.spyOn(toast, "error").mockReturnValue(1);
      vi.stubGlobal("localStorage", {
        length: localStorage.length,
        key: localStorage.key.bind(localStorage),
        getItem: localStorage.getItem.bind(localStorage),
        setItem() {
          throw new DOMException("quota", "QuotaExceededError");
        },
      });
      const settle = () =>
        act(() => {
          vi.advanceTimersByTime(CHAT_INPUT_DRAFT_DEBOUNCE_MS);
        });
      act(() => {
        editor().commands.insertContent("持ち越し");
      });
      settle();
      expect(localStorage.getItem(KEY)).toBeNull();
      act(() => {
        useChatStore.setState({ activeSessionId: "s2" });
      });
      setDisabled(true);
      expect(editor().isEditable).toBe(false);
      setDisabled(false);
      expect(editor().isEditable).toBe(true);
      if (mode === "待ち時間後に復旧して破棄") {
        settle();
        vi.unstubAllGlobals();
        const allowed = (await prepareDiscard(new AbortController().signal))();
        expect(localStorage.getItem(key)).toBe(stored);
        expect(allowed).toBe(false);
        expect(notify).toHaveBeenCalledOnce();
      } else {
        vi.unstubAllGlobals();
        settle();
        expect(notify).not.toHaveBeenCalled();
      }
      expect(editor().getText()).toBe("持ち越し");
      expect(localStorage.getItem(key)).toBe(stored);
      act(() => {
        editor().commands.insertContent("追記");
      });
      settle();
      expect(readChatInputDraft(key)?.doc).toEqual(editor().getJSON());
    },
  );

  it("slash command だけなら保存を消して破棄を通し、本文を足せば command も照合する", async () => {
    const notify = vi.spyOn(toast, "error").mockReturnValue(1);
    const { editor } = renderInput(async () => false);
    await act(async () => {
      editor().commands.insertContent("/");
    });
    act(() => {
      vi.advanceTimersByTime(CHAT_INPUT_DRAFT_DEBOUNCE_MS);
    });
    expect(readChatInputDraft(KEY)?.doc).toEqual(editor().getJSON());
    fireEvent.click(screen.getByText("/brainstorm"));
    expect(editor().getText()).toBe("");
    expect((await prepareDiscard(new AbortController().signal))()).toBe(true);
    expect(readChatInputDraft(KEY)).toBeNull();
    act(() => {
      editor().commands.insertContent("案を出して");
    });
    expect((await prepareDiscard(new AbortController().signal))()).toBe(true);
    expect(readChatInputDraft(KEY)).toEqual({
      doc: editor().getJSON(),
      commandId: "brainstorm",
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it("別会話の受付中も送信でき、先の受付が次の入力欄を解放しない", async () => {
    const accepted: Array<(accepted: boolean) => void> = [];
    const { editor } = renderInput(
      () => new Promise<boolean>((resolve) => accepted.push(resolve)),
    );
    const send = (text: string) => {
      act(() => {
        editor().commands.insertContent(text);
      });
      fireEvent.click(screen.getByTestId("chat-send"));
    };
    send("A");
    expect(editor().isEditable).toBe(false);
    act(() => useChatStore.setState({ activeSessionId: "s2" }));
    expect(editor().isEditable).toBe(true);
    send("B");
    expect(accepted).toHaveLength(2);
    await act(async () => accepted[0]!(true));
    expect(editor().getText()).toBe("B");
    expect(editor().isEditable).toBe(false);
    await act(async () => accepted[1]!(true));
    expect(editor().getText()).toBe("");
    expect(editor().isEditable).toBe(true);
  });

  it("従来経路の A の準備中に busy で断られた B の本文は、A の受付後も入力欄に残る", async () => {
    let acceptA!: (accepted: boolean) => void;
    const onSend = vi
      .fn(async () => false)
      .mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (acceptA = resolve)),
      );
    const { editor } = renderInput(onSend);
    act(() => {
      editor().commands.insertContent("質問 A");
    });
    fireEvent.click(screen.getByTestId("chat-send"));
    act(() => useChatStore.setState({ activeSessionId: "s2" }));
    act(() => {
      editor().commands.insertContent("質問 B");
    });
    await act(async () => fireEvent.click(screen.getByTestId("chat-send")));
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(editor().getText()).toBe("質問 B");
    expect(editor().isEditable).toBe(true);
    await act(async () => acceptA(true));
    expect(editor().getText()).toBe("質問 B");
  });

  it("CLI の通知が送信受付の処理より先のときの状態", async () => {
    const { editor } = renderInput(async (_, options) => {
      if (
        options &&
        "_onCliNoResponse" in options &&
        typeof options._onCliNoResponse === "function"
      )
        options._onCliNoResponse("s1");
      return true;
    });
    act(() => {
      editor().commands.insertContent("質問A");
      vi.advanceTimersByTime(CHAT_INPUT_DRAFT_DEBOUNCE_MS);
    });
    const draft = readChatInputDraft(KEY);
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-send"));
    });
    expect(editor().getText()).toBe("質問A");
    expect(readChatInputDraft(KEY)).toEqual(draft);
  });

  it("CLI の通知が送信受付の処理より先で、保存値が欄の文と違うときの戻し", async () => {
    const results: CliInputRecoveryResult[] = [];
    const { editor } = renderInput(async (_, options) => {
      if (
        options &&
        "_onCliNoResponse" in options &&
        typeof options._onCliNoResponse === "function"
      )
        results.push(options._onCliNoResponse("s1"));
      return true;
    });
    act(() => {
      editor().commands.insertContent("質問A");
      vi.advanceTimersByTime(CHAT_INPUT_DRAFT_DEBOUNCE_MS);
    });
    act(() => {
      writeChatInputDraft(KEY, TARGET, 0, {
        doc: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "質問A より前の稿" }],
            },
          ],
        },
        commandId: null,
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-send"));
    });
    expect(results).toEqual([true]);
    expect(editor().getText()).toBe("質問A");
  });

  it("送信が受け付けられたら保存を消す", async () => {
    const onSend = vi.fn(async () => true);
    const editor = await typeAndSend(onSend);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(editor().getText()).toBe("");
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("送信が受け付けられなければ保存を残す", async () => {
    const onSend = vi.fn(async () => false);
    const editor = await typeAndSend(onSend);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(editor().getText()).toBe("送信する文");
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });

  it.each([false, true])(
    "保存失敗後の送信受付で送った文だけ消す（引継ぎ先に別窓の稿: %s）",
    async (occupied) => {
      useChatStore.setState({ activeSessionId: null, sessions: [] });
      let accept!: (value: boolean) => void;
      const { editor } = renderInput(
        () => new Promise<boolean>((resolve) => (accept = resolve)),
      );
      const writes = vi
        .spyOn(localStorage, "setItem")
        .mockImplementation(() => {
          throw new DOMException("quota", "QuotaExceededError");
        });
      act(() => {
        editor().commands.insertContent("送信する文");
        vi.advanceTimersByTime(CHAT_INPUT_DRAFT_DEBOUNCE_MS);
      });
      expect(writes).toHaveBeenCalled();
      writes.mockRestore();
      await act(async () => {
        fireEvent.click(screen.getByTestId("chat-send"));
      });
      if (occupied) {
        const text = { type: "text", text: "別窓の稿" };
        expect(
          writeChatInputDraft(KEY, TARGET, 0, {
            doc: {
              type: "doc",
              content: [{ type: "paragraph", content: [text] }],
            },
            commandId: null,
          }),
        ).toBe("saved");
      }
      act(() => {
        useChatStore.setState({ activeSessionId: "s1" });
      });
      if (!occupied)
        expect(readChatInputDraft(KEY)?.doc).toEqual(editor().getJSON());
      await act(async () => {
        accept(true);
      });
      expect(editor().getText()).toBe("");
      if (!occupied) expect(localStorage.getItem(KEY)).toBeNull();
      cleanup();
      expect(
        renderInput(async () => false)
          .editor()
          .getText(),
      ).toBe(occupied ? "別窓の稿" : "");
    },
  );

  it("送信の準備中に既存の session へ移ったら、受付の後も移り先の下書きを消さない", async () => {
    const target = {
      workspacePath: "/ws/chat-input-draft",
      projectId: "p1",
      sessionId: "x",
      scopeSlot: "project:::",
    };
    const keyX = chatInputDraftKey(target);
    writeChatInputDraft(keyX, target, 0, {
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "x の下書き" }],
          },
        ],
      },
      commandId: null,
    });
    useChatStore.setState({
      activeSessionId: null,
      sessions: [{ id: "x" }] as never,
    });
    let accept!: (value: boolean) => void;
    const onSend = vi.fn(
      () => new Promise<boolean>((resolve) => (accept = resolve)),
    );
    const { editor } = renderInput(onSend);
    act(() => {
      editor().commands.insertContent("新しいチャットの文");
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-send"));
    });
    act(() => {
      useChatStore.setState({ activeSessionId: "x" });
    });
    expect(editor().getText()).toBe("x の下書き");
    await act(async () => {
      accept(true);
    });
    act(() => {
      vi.advanceTimersByTime(CHAT_INPUT_DRAFT_DEBOUNCE_MS);
    });
    expect(editor().getText()).toBe("x の下書き");
    expect(readChatInputDraft(keyX)).not.toBeNull();
  });
});
