// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  discardAllAutoSaves,
  hasPendingOrFailedAutoSaveForDocument,
  hasRetiringSave,
  useAutoSave,
  type AutoSave,
} from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  _resetGridBeatMutationQueueForTests,
  gridBeatMutationTail,
  isGridBeatMutationRunning,
  isGridBeatPending,
  runGridBeatMutation,
  useGridBeatDraft,
} from "../beat/gridBeatMutationQueue";
import { documentKeyForEditor } from "../document/documentKey";
import { useInlineAiStore } from "./inlineAiStore";
import { useEditorPaneInlineAi } from "./useEditorPaneInlineAi";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock("./useAgentProseStaging", () => ({ useAgentProseStaging: () => ({}) }));
vi.mock("./inlineAiApi", () => ({
  generateInlineAi: async () => ({ model: "test", text: "" }),
}));
vi.mock("@/features/project/api", () => ({ getProject: async () => null }));
vi.mock("@/features/tree/api", () => ({ getNode: async () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

const command = {
  id: "continue",
  label: "",
  description: "",
  mode: "insert",
  needsSelection: false,
} as const;
const context = {
  projectTitle: "",
  sceneTitle: "",
  sceneText: "abc",
  codexSummaries: "",
  arg: "",
};
type Result = ReturnType<AutoSave["prepare"]>;
const prepare = vi.fn<(canSave: () => boolean) => Result>();
const cancel = vi.fn();
const start = vi.fn(useInlineAiStore.getInitialState().startGeneration);
let editor: Editor;
let id: string;
let sequence = 0;

function hold() {
  let release!: (result: Awaited<Result>) => void;
  const pending = new Promise<Awaited<Result>>((resolve) => {
    release = resolve;
  });
  prepare.mockReturnValueOnce(pending);
  return release;
}

function pane(kind: "scene" | "note" | "entry" = "scene") {
  const key = documentKeyForEditor(kind === "entry" ? "codex" : "scene", id);
  const projection = {
    documentKeyRef: { current: key },
    keyRef: { current: id },
    readyRef: { current: true },
    writableRef: { current: true },
  };
  const props: Parameters<typeof useEditorPaneInlineAi>[0] = {
    editor,
    dbNativeEditor: editor,
    nodeId: id,
    groupIndex: 0 as const,
    inlineAiProjection: projection,
    splitSceneKey: null,
    isDatabaseScene: kind === "scene",
    prepareSave: prepare,
    captureSave: vi.fn(),
    persistStagedProse: vi.fn(),
    reloadStagedProse: vi.fn(),
    cancel,
    isDirtyRef: { current: false },
    schedule: vi.fn(),
  };
  const view = renderHook(useEditorPaneInlineAi, { initialProps: props });
  const generate = () => {
    let run!: Promise<void>;
    act(() => {
      run = view.result.current.generate(command, context);
    });
    return run;
  };
  return { ...view, props, projection, generate, key };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  await i18next.changeLanguage("ja");
  seedWritableProject();
  id = `permit-${++sequence}`;
  useTreeStore.setState({ activeSceneId: id, nodes: [makeNodeData({ id })] });
  useInlineAiStore.setState({ startGeneration: start });
  prepare.mockReturnValue("done");
  editor = new Editor({ extensions: [StarterKit], content: "<p>abc</p>" });
  await vi.advanceTimersByTimeAsync(0);
});

afterEach(async () => {
  discardAllAutoSaves();
  cleanup();
  editor.destroy();
  useInlineAiStore.setState(useInlineAiStore.getInitialState());
  useExternalWriteStore.getState().clear();
  _resetGridBeatMutationQueueForTests();
  _resetQuiescenceLeasesForTests();
  await vi.advanceTimersByTimeAsync(0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([false, true])(
  "T1 延期後の確定で一度だけ開始する（Promise: %s）",
  async (asyncSave) => {
    const view = pane();
    prepare.mockReturnValueOnce("deferred");
    const run = view.generate();
    expect(start).not.toHaveBeenCalled();
    const latest = vi.fn(() =>
      asyncSave ? Promise.resolve("done" as const) : ("done" as const),
    );
    view.rerender({ ...view.props, prepareSave: latest });
    await act(() => vi.advanceTimersByTimeAsync(100));
    await run;
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(latest).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  [
    "ja",
    "本文の保存を確認できず、AI を開始しませんでした。保存を確認してから、もう一度お試しください。",
  ],
  [
    "en",
    "AI didn’t start because the text couldn’t be confirmed as saved. Check that it’s saved, then try again.",
  ],
])("T2 延期を10秒で打ち切っても保存予約を残す（%s）", async (lang, message) => {
  await i18next.changeLanguage(lang);
  const { result } = renderHook(() => useAutoSave(vi.fn(), 20_000));
  const save = result.current;
  const pause = vi.spyOn(save, "pause");
  save.schedule("keep");
  prepare.mockImplementation((canSave) => save.prepare(() => true, canSave));
  const timers = vi.getTimerCount();
  const run = pane().generate();
  await vi.advanceTimersByTimeAsync(9999);
  expect(toast.error).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
  await run;
  expect(start).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  expect(save.status()).toBe("unsaved");
  expect(vi.getTimerCount()).toBe(timers);
});

it("T2 保存中も10秒で終わり、遅れた確定を無視する", async () => {
  const release = hold();
  const run = pane().generate();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(toast.error).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await run;
  release("done");
  await Promise.resolve();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
});

it.each(["T3 変換中", "T4 lease", "T8 帯"])(
  "%s は保存も待ちも始めない",
  async (reason) => {
    const { generate, key } = pane();
    if (reason === "T3 変換中")
      vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
    if (reason === "T4 lease") acquireQuiescenceLease("data-delete");
    if (reason === "T8 帯")
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: id,
        domain: "editor",
        opType: "scene.update",
        entityId: id,
      });
    const timers = vi.getTimerCount();
    const run = generate();
    expect(prepare).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(timers);
    await run;
    if (reason === "T8 帯") {
      useExternalWriteStore.getState().clear();
      prepare.mockReturnValueOnce("failed");
      await generate();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      // 押した時点の同期の failed は、前の保存の失敗が残っている。通知を一度だけ出す。
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        i18next.t("inlineAi.saveNotConfirmed"),
      );
    }
  },
);

it("T8 待ちの途中で届いた Promise の failed は、保存側の通知だけにする", async () => {
  const release = hold();
  const run = pane().generate();
  release("failed");
  await run;
  expect(start).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("T8 待つ途中の同期の failed は、押した時の通知と重ねない", async () => {
  prepare.mockReturnValueOnce("deferred").mockReturnValueOnce("failed");
  const run = pane().generate();
  await vi.advanceTimersByTimeAsync(50);
  await run;
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(start).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("T8 本物の保存が失敗したあとの押下は、同期の failed を一度だけ通知する", async () => {
  const failing = renderHook(() =>
    useAutoSave(async () => {
      throw new Error("保存に失敗");
    }, 2000),
  );
  const save = failing.result.current;
  save.schedule();
  prepare.mockImplementation((canSave) => save.prepare(() => true, canSave));
  const notConfirmed = i18next.t("inlineAi.saveNotConfirmed");
  const { generate } = pane();
  await generate();
  expect(start).not.toHaveBeenCalled();
  // 最初の押下は保存の失敗（保存側の通知）だけで、開始しなかった理由は重ねない。
  expect(toast.error).toHaveBeenCalledTimes(1);
  expect(toast.error).not.toHaveBeenCalledWith(notConfirmed);
  await generate();
  expect(start).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledTimes(2);
  expect(toast.error).toHaveBeenLastCalledWith(notConfirmed);
});

it.each(["変換中", "未取消の失敗", "書込み末尾"])(
  "T5 Grid の%sを保存より先に拒否する",
  async (reason) => {
    const { generate } = pane();
    const draft = {
      identity: id,
      generation: 1,
      dirty: reason === "未取消の失敗",
    };
    const { result } = renderHook(() => useGridBeatDraft(id, draft, true));
    if (draft.dirty) {
      result.current.update();
      result.current.settled();
    } else if (reason === "変換中")
      result.current.composition.onCompositionStart();
    else {
      void runGridBeatMutation(id, async () => {});
      expect(isGridBeatMutationRunning(id)).toBe(true);
    }
    expect(isGridBeatPending(id)).toBe(true);
    await generate();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      i18next.t("inlineAi.gridBeatPending"),
    );
    expect(start).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    await gridBeatMutationTail(id);
    draft.dirty = false;
    result.current.update();
    result.current.composition.onCompositionEnd();
    expect(isGridBeatPending(id)).toBe(false);
    prepare.mockReturnValueOnce("failed");
    await generate();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  },
);

it("T5 保存中に Grid の書込みが始まれば確定時にも拒否する", async () => {
  const release = hold();
  const run = pane().generate();
  const writing = runGridBeatMutation(id, async () => {});
  release("done");
  await run;
  await writing;
  expect(start).not.toHaveBeenCalled();
  expect(toast.info).toHaveBeenCalledExactlyOnceWith(
    i18next.t("inlineAi.gridBeatPending"),
  );
});

it("T1 Promise の保留中は再発行せず、重複要求でも一度だけ開始する", async () => {
  const release = hold();
  const { generate } = pane();
  const run = generate();
  const duplicate = generate();
  await vi.advanceTimersByTimeAsync(500);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  await act(async () => {
    release("done");
    await Promise.all([run, duplicate]);
  });
  expect(start).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("T6 保存中に書込不可になったら決着を待たずに離脱する", async () => {
  const release = hold();
  const { generate, projection } = pane();
  const run = generate();
  expect(prepare).toHaveBeenCalledTimes(1);
  projection.writableRef.current = false;
  await vi.advanceTimersByTimeAsync(100);
  expect(vi.getTimerCount()).toBe(0);
  await run;
  projection.writableRef.current = true;
  release("done");
  await Promise.resolve();
  expect(start).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it.each(["投影を往復", "面を往復", "別面が先着", "unmount", "選択", "本文"])(
  "T6 保存中に%sなら旧要求は開始しない",
  async (change) => {
    const release = hold();
    const { generate, props, projection, rerender, unmount } = pane();
    const run = generate();
    expect(prepare).toHaveBeenCalledTimes(1);
    if (change === "投影を往復") {
      projection.keyRef.current = "other";
      rerender(props);
      projection.keyRef.current = id;
      rerender(props);
    } else if (change === "面を往復") {
      rerender({ ...props, dbNativeEditor: null });
      rerender(props);
    } else if (change === "別面が先着") {
      act(() => {
        useInlineAiStore.setState({ status: "generating", sessionId: "other" });
        useInlineAiStore.getState().reset();
      });
    } else if (change === "unmount") unmount();
    else if (change === "選択") {
      editor.commands.setTextSelection(2);
      expect(prepare.mock.calls[0][0]()).toBe(true);
    } else {
      // TipTap の更新通知のタイマーを作らず、選択を動かさずに本文だけを替える。
      editor.view.updateState(
        editor.state.apply(editor.state.tr.insertText("z", 2, 3)),
      );
      expect(editor.state.selection.from).toBe(1);
    }
    release("done");
    await run;
    expect(start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(toast.error).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "T10 同じ文書の退役失敗と現面の準備を区別する（現面が未確定: %s）",
  async (dirty) => {
    const { key, generate, unmount } = pane();
    const lifecycle = { documentKey: () => key };
    const old = renderHook(() =>
      useAutoSave(
        async () => {
          throw new Error("旧稿");
        },
        2000,
        lifecycle,
      ),
    );
    old.result.current.schedule();
    old.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(hasRetiringSave(key)).toBe(false);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
    const current = renderHook(() => useAutoSave(vi.fn(), 2000, lifecycle));
    prepare.mockImplementation((canSave) =>
      current.result.current.prepare(() => dirty, canSave),
    );
    const run = generate();
    expect(prepare).toHaveReturnedWith(dirty ? "deferred" : "done");
    if (dirty) unmount();
    await act(() => run);
    expect(start).toHaveBeenCalledTimes(dirty ? 0 : 1);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
  },
);

it("T12 押した後の打鍵で、保存の保留中の待ちを降りて注意だけ出し、開始も取り直しもしない", async () => {
  const release = hold();
  const { generate } = pane();
  const attention = useInlineAiStore.getState().attentionNonce;
  const run = generate();
  expect(prepare).toHaveBeenCalledTimes(1);
  editor.view.updateState(
    editor.state.apply(editor.state.tr.insertText("z", 2, 3)),
  );
  await vi.advanceTimersByTimeAsync(50);
  expect(vi.getTimerCount()).toBe(0);
  await run;
  expect(useInlineAiStore.getState().attentionNonce).toBe(attention + 1);
  release("done");
  await Promise.resolve();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("T12 押した後の打鍵があれば、延期の取り直しを続けず、開始もしない", async () => {
  prepare.mockReturnValue("deferred");
  const { generate } = pane();
  const attention = useInlineAiStore.getState().attentionNonce;
  const run = generate();
  editor.view.updateState(
    editor.state.apply(editor.state.tr.insertText("z", 2, 3)),
  );
  await vi.advanceTimersByTimeAsync(500);
  expect(prepare).toHaveBeenCalledTimes(1);
  await run;
  expect(start).not.toHaveBeenCalled();
  expect(useInlineAiStore.getState().attentionNonce).toBe(attention + 1);
});

it.each(["Linear", "note", "entry"] as const)(
  "T11 %s は中央の待ちを通らず同期で開始する",
  async (kind) => {
    prepare.mockReturnValue("failed");
    const control = pane();
    await control.generate();
    expect(start).not.toHaveBeenCalled();
    control.unmount();
    if (kind === "note")
      useTreeStore.setState({
        nodes: [makeNodeData({ id, nodeType: "note" })],
      });
    const view =
      kind === "Linear"
        ? renderHook(() => useInlineAiDiff(editor, null, control.projection))
        : pane(kind);
    await act(async () => {
      const run = view.result.current.generate(command, context);
      expect(start).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      await run;
    });
  },
);
