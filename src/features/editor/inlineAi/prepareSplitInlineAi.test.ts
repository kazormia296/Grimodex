// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireReproposalPriority } from "@/features/agent-writes/reproposalPriority";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { ForeshadowSetupMark } from "@/features/foreshadow/marks/ForeshadowSetupMark";
import {
  hasPendingOrFailedAutoSaveForDocument,
  useAutoSave,
} from "@/hooks/useAutoSave";
import { useTreeStore } from "@/features/tree/treeStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { toast } from "sonner";
import {
  createEditorInstanceId,
  encodeDocumentKey,
  type DocumentKey,
} from "../document/documentKey";
import {
  registerSaveHandler,
  unregisterSaveHandler,
} from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { useTabStore } from "../tabStore";
import * as documents from "./editorDocumentRegistry";
import { registerEditorDocument } from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";
import { generateInlineAi } from "./inlineAiApi";
import {
  prepareSplitInlineAi,
  splitInlineAiStartFailure,
} from "./prepareSplitInlineAi";
import {
  proseStagingRecipient,
  useAgentProseStaging,
} from "./useAgentProseStaging";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock("@/features/agent-writes/prose", () => ({
  loadLatestProposedProse: async () => null,
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("./inlineAiApi", () => ({
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));

const key: DocumentKey = { kind: "tree", id: "scene", storage: "database" };
const tab = { nodeId: key.id, isPreview: false, contentType: "scene" } as const;
const clean = {
  sameDocument: true,
  idle: true,
  composing: false,
  dirty: false,
  pendingOrFailedAutoSave: false,
};
const cleanup: Array<() => void> = [];

function openPane(save = vi.fn(async () => {})) {
  const editor = new Editor({
    extensions: [StarterKit, ForeshadowSetupMark],
    content: "<p>本文</p>",
  });
  const unregister = registerEditorDocument(
    editor,
    () => encodeDocumentKey(key),
    () => true,
  );
  const instance = createEditorInstanceId();
  registerSaveHandler(key, instance, save);
  cleanup.push(() => {
    unregister();
    unregisterSaveHandler(key, instance, save);
    editor.destroy();
  });
  return { editor, save };
}

function setupMark(text: string, version: number, setupId = "setup-1") {
  return `<span data-foreshadow-setup data-fs-id="f-1" data-fs-setup-id="${setupId}" data-fs-base-version="${version}">${text}</span>`;
}

beforeEach(() => {
  seedWritableProject();
  useInlineAiStore.getState().reset();
});

afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  useEditorSessionStore.getState().resetForProject();
  useTabStore.setState(useTabStore.getInitialState());
  vi.restoreAllMocks();
});

describe("split inline-AI start", () => {
  it.each([
    [{}, null],
    [{ sameDocument: false }, "changed"],
    [{ idle: false }, "busy"],
    [{ composing: true }, "composition"],
    [{ dirty: true }, "save"],
    [{ pendingOrFailedAutoSave: true }, "save"],
  ] as const)("checks the live conditions %j", (changes, reason) => {
    expect(splitInlineAiStartFailure({ ...clean, ...changes })).toBe(reason);
  });

  it("shows a provided diff synchronously without saving when only one pane is open", () => {
    const { editor, save } = openPane();
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    expect(
      hook.result.current.showProvidedText("追加", { mode: "insert" }),
    ).toBe(true);
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(save).not.toHaveBeenCalled();
  });

  it("starts streaming generation synchronously in one pane", async () => {
    const { editor, save } = openPane();
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    const generation = hook.result.current.generate(
      {
        id: "continue",
        label: "Continue",
        description: "",
        mode: "insert",
        needsSelection: false,
      },
      {
        projectTitle: "Project",
        sceneTitle: "Scene",
        sceneText: "本文",
        codexSummaries: "",
      },
    );
    expect(useInlineAiStore.getState().status).toBe("generating");
    expect(save).not.toHaveBeenCalled();
    await generation;
  });

  it("分割で、今の選択が控えた範囲と違えば送らない", async () => {
    const { editor } = openPane();
    openPane();
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    editor.commands.setTextSelection({ from: 1, to: 2 });
    const context = {
      projectTitle: "",
      sceneTitle: "",
      sceneText: "本文",
      selectedText: "本",
      codexSummaries: "",
    };
    const build = vi.fn(async () => ({ ...context, selectedText: "文" }));
    await hook.result.current.generate(
      {
        id: "rewrite",
        label: "Rewrite",
        description: "",
        mode: "replace",
        needsSelection: true,
      },
      context,
      undefined,
      { projectId: useTreeStore.getState().projectId, build },
    );
    const { sessionId, setError } = useInlineAiStore.getState();
    setError("確認", "ai-visibility-unconfirmed");
    editor.commands.setTextSelection({ from: 2, to: 3 });
    vi.useFakeTimers();
    try {
      await hook.result.current.retry();
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      vi.useRealTimers();
    }
    expect(build).toHaveBeenCalledTimes(1);
    expect(sessionId).not.toBeNull();
    expect(useInlineAiStore.getState()).toMatchObject({
      status: "error",
      sessionId,
    });
  });

  describe("置換の再試行", () => {
    const range = { from: 1, to: 2 };
    const send = vi.mocked(generateInlineAi);

    afterEach(() => {
      send.mockReset();
      vi.useRealTimers();
    });

    async function start(split: boolean, failure = false) {
      const { editor } = openPane();
      if (split) openPane();
      const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
      cleanup.push(hook.unmount);
      editor.commands.setTextSelection(range);
      const context = {
        projectTitle: "",
        sceneTitle: "",
        sceneText: "本文",
        selectedText: "本",
        codexSummaries: "",
      };
      send.mockImplementation(async (_, __, onChunk) => {
        onChunk("生成");
        return {
          model: "test",
          text: "生成",
          stopReason: "end_turn",
          promptText: "",
        };
      });
      if (failure) send.mockRejectedValueOnce(new Error("提供元"));
      await hook.result.current.generate(
        {
          id: "rewrite",
          label: "Rewrite",
          description: "",
          mode: "replace",
          needsSelection: true,
        },
        context,
        undefined,
        {
          projectId: useTreeStore.getState().projectId,
          build: async () => context,
        },
      );
      expect(useInlineAiStore.getState().status).toBe(
        failure ? "error" : "diffShown",
      );
      if (!split) openPane();
      const from = failure ? 2 : 4;
      editor.commands.setTextSelection({ from, to: from + 1 });
      vi.useFakeTimers();
      const retry = async () => {
        await hook.result.current.retry();
        await vi.advanceTimersByTimeAsync(50);
      };
      return { editor, retry, accept: hook.result.current.accept };
    }

    it.each([
      [
        "単一の画面で生成した後に分割を開いて再試行すると、控えた範囲を置換する",
        false,
      ],
      ["分割の置換の再試行は、別の文を選んでいても控えた範囲に入る", true],
    ] as const)("%s", async (_, split) => {
      const { editor, retry } = await start(split);
      await retry();
      expect(useInlineAiStore.getState()).toMatchObject({
        status: "diffShown",
        originalRange: range,
        generatedRange: { from: 2, to: 4 },
      });
      expect(editor.getText()).toBe("本生成文");
    });

    it("分割へ移った後の組み直しは、控えた範囲だけを置換する", async () => {
      const { editor, retry, accept } = await start(false, true);
      send.mockRejectedValueOnce(
        Object.assign(new Error("照合"), { aiVisibilityUnconfirmed: true }),
      );
      await retry();
      expect(useInlineAiStore.getState().errorKind).toBe(
        "ai-visibility-unconfirmed",
      );
      editor.commands.setTextSelection(2);
      await retry();
      expect(send).toHaveBeenCalledTimes(2);
      editor.commands.setTextSelection(range);
      await retry();
      expect(send).toHaveBeenCalledTimes(3);
      expect(useInlineAiStore.getState().originalRange).toEqual(range);
      expect(editor.getText()).toBe("本生成文");
      accept();
      expect(editor.getText()).toBe("生成文");
    });
  });

  it("generates and retries across foreshadow version refreshes", async () => {
    const { editor } = openPane();
    editor.commands.setContent(`<p>${setupMark("本文", 0)}</p>`);
    let version = 0;
    const refreshVersion = () => {
      const { tr, schema } = editor.state;
      const mark = schema.marks.foreshadowSetup.create({
        setupId: "setup-1",
        foreshadowId: "f-1",
        baseVersion: ++version,
      });
      editor.view.dispatch(tr.addMark(1, 3, mark));
    };
    const { save } = openPane(vi.fn(async () => refreshVersion()));
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    await act(async () => {
      await hook.result.current.generate(
        {
          id: "continue",
          label: "Continue",
          description: "",
          mode: "insert",
          needsSelection: false,
        },
        {
          projectTitle: "Project",
          sceneTitle: "Scene",
          sceneText: "本文",
          codexSummaries: "",
        },
      );
    });
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    const firstSession = useInlineAiStore.getState().sessionId;

    await act(async () => {
      await hook.result.current.retry();
      refreshVersion();
    });
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(2);
      expect(useInlineAiStore.getState().status).toBe("diffShown");
      expect(useInlineAiStore.getState().sessionId).not.toBe(firstSession);
    });
  });

  it("waits for peer composition and both saves before starting", async () => {
    const primary = openPane();
    const secondary = openPane();
    let composing = true;
    vi.spyOn(secondary.editor.view, "composing", "get").mockImplementation(
      () => composing,
    );
    const start = vi.fn(() => {
      expect(primary.save).toHaveBeenCalledOnce();
      expect(secondary.save).toHaveBeenCalledOnce();
      return true;
    });
    const prepared = prepareSplitInlineAi(
      primary.editor,
      key,
      () => true,
      () => true,
      start,
    );
    expect(primary.save).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    composing = false;
    await expect(prepared).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
  });

  it("drains a scheduled autosave for the document before starting", async () => {
    const { editor } = openPane();
    openPane();
    const save = vi.fn(async () => {});
    const autosave = renderHook(() =>
      useAutoSave(save, 60_000, { documentKey: () => key }),
    );
    cleanup.push(autosave.unmount);
    const flush = (canSave?: () => boolean) =>
      autosave.result.current.flush({
        editorStaysOpen: true,
        canSaveBeforeInlineAi: canSave,
      });
    registerSaveHandler(key, flush);
    cleanup.push(() => unregisterSaveHandler(key, flush));
    expect(autosave.result.current.schedule()).toBe(true);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
    const start = vi.fn(() => {
      expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
      expect(save).toHaveBeenCalledOnce();
      return true;
    });
    await expect(
      prepareSplitInlineAi(
        editor,
        key,
        () => true,
        () => true,
        start,
      ),
    ).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
  });

  it("stops after three retries while the document remains dirty", async () => {
    const primary = openPane();
    openPane();
    const session = useEditorSessionStore.getState();
    session.setDocumentDirty(key, true);
    cleanup.push(() => session.setDocumentDirty(key, false));
    const start = vi.fn(() => true);
    await expect(
      prepareSplitInlineAi(
        primary.editor,
        key,
        () => true,
        () => true,
        start,
      ),
    ).resolves.toBe("save");
    expect(primary.save).toHaveBeenCalledTimes(4);
    expect(start).not.toHaveBeenCalled();
  });

  it("rechecks the selection after saving and refuses a stale insert", async () => {
    const { editor } = openPane();
    openPane(
      vi.fn(async () => {
        editor.commands.setTextSelection(2);
      }),
    );
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    vi.spyOn(toast, "error").mockImplementation(() => "");
    await expect(
      hook.result.current.showProvidedText("追加", { mode: "insert" }),
    ).resolves.toBe(false);
    expect(editor.getText()).toBe("本文");
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it.each([
    ["only foreshadow versions change", setupMark("本文", 2), true],
    ["one character changes", setupMark("本字", 2), false],
    ["another mark changes", `<strong>${setupMark("本文", 2)}</strong>`, false],
    ["a foreshadow range changes", `本${setupMark("文", 2)}`, false],
    ["a foreshadow mark is removed", "本文", false],
    [
      "another foreshadow attribute changes",
      setupMark("本文", 2, "other"),
      false,
    ],
  ] as const)(
    "checks staged replacements after saving when %s",
    async (_change, saved, starts) => {
      const { editor } = openPane();
      editor.commands.setContent(
        `<p>${setupMark("本", 0)}${setupMark("文", 1)}</p>`,
      );
      const { save } = openPane(
        vi.fn(async () => {
          editor.commands.setContent(`<p>${saved}</p>`);
        }),
      );
      const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
      cleanup.push(hook.unmount);
      await act(async () => {
        await expect(
          hook.result.current.showProvidedText("置換", {
            mode: "replace",
            originalRange: { from: 1, to: 3 },
            stagingId: "proposal",
          }),
        ).resolves.toBe(starts);
      });
      expect(save).toHaveBeenCalledOnce();
      expect(useInlineAiStore.getState().status).toBe(
        starts ? "diffShown" : "idle",
      );
    },
  );

  it.each([
    [
      { mode: "insert", appendAtEnd: true },
      "<p>本文が伸びた</p>",
      true,
      "本文が伸びた\n\n追加",
    ],
    [{ mode: "insert" }, "<p>本文が伸びた</p>", true, "本文追加が伸びた"],
    [
      { mode: "replace", originalRange: { from: 1, to: 3 } },
      "<p>本文が伸びた</p>",
      // 置換は座標で当てるので、保存の間に本文が変わったら始めない。
      false,
      "本文が伸びた",
    ],
    [
      { mode: "replace", originalRange: { from: 1, to: 3 } },
      "<p>別文が伸びた</p>",
      false,
      "別文が伸びた",
    ],
  ] as const)(
    "anchors staging to the saved document %j",
    async (options, saved, expected, text) => {
      const { editor } = openPane();
      openPane(
        vi.fn(async () => {
          editor.commands.setContent(saved);
          editor.commands.setTextSelection(3);
        }),
      );
      const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
      cleanup.push(hook.unmount);
      await expect(
        hook.result.current.showProvidedText("追加", {
          ...options,
          stagingId: "proposal",
        }),
      ).resolves.toBe(expected);
      expect(editor.getText()).toBe(text);
    },
  );

  it("clears a single-pane proposal before attempting to show it", async () => {
    const { editor, save } = openPane();
    const showProvidedText = vi.fn(() => {
      expect(useProseStagingStore.getState().pending).toBeNull();
      return false;
    });
    const diff = {
      showProvidedText,
      accept: vi.fn(),
      rejectOrAbort: vi.fn(),
      getActiveStagingId: () => null,
    };
    const hook = renderHook(() =>
      useAgentProseStaging(editor, key.id, diff, 0),
    );
    cleanup.push(hook.unmount);
    await act(async () =>
      useProseStagingStore.getState().enqueue({
        stagingId: "single",
        sceneId: key.id,
        text: "追加",
        mode: "append",
      }),
    );
    expect(showProvidedText).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "分割で表示後に決着しても同じ提案を再表示しない（保持=%s）",
    async (priority) => {
      const { editor } = openPane();
      openPane();
      useTabStore.setState({
        tabs: [tab],
        secondaryTabs: [tab],
        activeTabId: key.id,
        secondaryActiveTabId: key.id,
        secondaryGroupOpen: true,
        activeGroupIndex: 0,
      });
      // tabStore は重複タブを正規化するため、同じ場面が両面に見える条件を固定する。
      vi.spyOn(documents, "isSceneDisplayedInBothGroups").mockReturnValue(true);
      let finish!: (shown: boolean) => void;
      const showProvidedText = vi.fn(() => {
        useInlineAiStore.setState({
          status: "diffShown",
          stagingId: "split",
          activeEditor: editor,
        });
        return new Promise<boolean>((resolve) => {
          finish = resolve;
        });
      });
      const diff = {
        showProvidedText,
        accept: vi.fn(),
        rejectOrAbort: vi.fn(),
        getActiveStagingId: () => null,
      };
      const hook = renderHook(() =>
        useAgentProseStaging(editor, key.id, diff, 0),
      );
      cleanup.push(hook.unmount);
      const state = useProseStagingStore.getState;
      const scope = {
        sceneId: key.id,
        documentKey: encodeDocumentKey(key),
        projectionKey: null,
        groupIndex: 0 as const,
      };
      const proposal = {
        sceneId: key.id,
        stagingId: "split",
        mode: "append",
        text: "追加",
      } as const;
      await act(async () => {
        if (priority) {
          const hold = acquireReproposalPriority(scope, "split")!;
          hold.handOff(proposal, scope, state().resurfaceNonce);
        } else state().enqueue(proposal);
      });
      await act(async () => {});
      expect(showProvidedText).toHaveBeenCalledOnce();
      if (!priority) expect(state().pending).toBe(proposal);
      await act(async () => finish(true));
      expect(state().pending).toBeNull();
      expect(state().reproposalHold).toBeNull();
      await act(async () => useInlineAiStore.getState().reset());
      expect(showProvidedText).toHaveBeenCalledOnce();
    },
  );

  it("StrictMode で同じペインが再取得した保持を初回の cleanup で解かない", () => {
    const { editor } = openPane();
    const state = useProseStagingStore.getState;
    const acquire = () =>
      acquireReproposalPriority(
        {
          sceneId: key.id,
          documentKey: encodeDocumentKey(key),
          projectionKey: null,
          groupIndex: 0,
        },
        "single",
      )!;
    const first = acquire();
    const leave = vi.spyOn(first, "leave");
    const hook = renderHook(
      () => {
        const diff = useInlineAiDiff(editor, 0, undefined, key);
        useAgentProseStaging(editor, key.id, diff, 0);
        useLayoutEffect(() => {
          if (!state().reproposalHold) acquire();
        }, []);
      },
      { reactStrictMode: true },
    );
    const second = state().reproposalHold!;
    expect(second.token).not.toBe(first.token);
    const [owner] = leave.mock.calls[0];
    expect(owner.awaiting).toBe(second);
    first.leave(owner);
    expect(state().reproposalHold).toBe(second);
    hook.unmount();
    expect(state().reproposalHold).toBeNull();
    expect(state().lastReleaseReason).toBe("left-scene");
  });

  it.each([true, false])(
    "単画面の表示の決着で解き、別ペインの cleanup では解かない（成功=%s）",
    async (started) => {
      const { editor } = openPane();
      const other = openPane();
      const scope = {
        sceneId: key.id,
        documentKey: encodeDocumentKey(key),
        projectionKey: null,
        groupIndex: 0 as const,
      };
      const diff = {
        showProvidedText: vi.fn(async () => started),
        accept: vi.fn(),
        rejectOrAbort: vi.fn(),
        getActiveStagingId: () => null,
      };
      const state = useProseStagingStore.getState;
      const hook = renderHook(() =>
        useAgentProseStaging(editor, key.id, diff, 0),
      );
      cleanup.push(hook.unmount);
      const sibling = renderHook(() =>
        useAgentProseStaging(other.editor, key.id, diff, 1),
      );
      await act(async () => {
        acquireReproposalPriority(scope, "single");
      });
      sibling.unmount();
      expect(state().reproposalHold).not.toBeNull();
      await act(async () =>
        state().enqueue({
          stagingId: "single",
          sceneId: key.id,
          mode: "append",
          text: "追加",
        }),
      );
      expect(diff.showProvidedText).toHaveBeenCalledOnce();
      expect(state().lastReleaseReason).toBe(started ? "shown" : "show-failed");
      expect(state().reproposalHold).toBeNull();
    },
  );

  it("drops a replace proposal that could not start, so it cannot reappear", async () => {
    const primary = openPane();
    const secondary = openPane(
      vi.fn(async () => {}).mockRejectedValueOnce(new Error("save failed")),
    );
    useTabStore.setState({
      tabs: [tab],
      secondaryTabs: [tab],
      activeTabId: key.id,
      secondaryActiveTabId: key.id,
      secondaryGroupOpen: true,
      activeGroupIndex: 1,
    });
    const primaryHook = renderHook(() => {
      const diff = useInlineAiDiff(primary.editor, 0, undefined, key);
      return useAgentProseStaging(primary.editor, key.id, diff, 0);
    });
    cleanup.push(primaryHook.unmount);
    const recipient = renderHook(() => {
      const diff = useInlineAiDiff(secondary.editor, 1, undefined, key);
      return useAgentProseStaging(secondary.editor, key.id, diff, 1);
    });
    cleanup.push(recipient.unmount);
    const proposal = {
      stagingId: "replace-proposal",
      sceneId: key.id,
      text: "置換",
      mode: "replace",
      replaceFrom: 1,
      replaceTo: 3,
    } as const;
    vi.spyOn(toast, "error").mockImplementation(() => "");
    await act(async () => useProseStagingStore.getState().enqueue(proposal));
    expect(secondary.save).toHaveBeenCalledOnce();

    await act(async () => {
      secondary.editor.commands.setContent("<p>本文も本文</p>");
    });
    expect(secondary.save).toHaveBeenCalledOnce();
    expect(useInlineAiStore.getState().status).toBe("idle");
    // 手放すので、画面の切替や分割の終わりでも出し直されない。
    expect(useProseStagingStore.getState().pending).toBeNull();
    await act(async () => {
      useTabStore.setState({ activeGroupIndex: 0 });
    });
    await act(async () => {
      useTabStore.setState({ secondaryGroupOpen: false });
    });
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(primary.editor.getText()).toBe("本文");
    expect(secondary.editor.getText()).toBe("本文も本文");
  });
});

it("routes staging to the active group only when that group displays the scene", () => {
  const tabs = {
    tabs: [tab],
    secondaryTabs: [tab],
    activeTabId: key.id,
    secondaryActiveTabId: key.id,
    secondaryGroupOpen: true,
    activeGroupIndex: 1 as const,
  };
  expect(proseStagingRecipient(key.id, tabs)).toBe(1);
  expect(proseStagingRecipient(key.id, { ...tabs, activeGroupIndex: 0 })).toBe(
    0,
  );
  expect(
    proseStagingRecipient(key.id, { ...tabs, secondaryActiveTabId: null }),
  ).toBe(0);
  expect(
    proseStagingRecipient(key.id, {
      ...tabs,
      activeGroupIndex: 0,
      activeTabId: null,
    }),
  ).toBe(1);
  expect(proseStagingRecipient("unopened", tabs)).toBeNull();
});
