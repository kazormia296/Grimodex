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
  useAutoSave,
  type AutoSave,
} from "@/hooks/useAutoSave";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import i18next from "@/lib/i18n";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  _resetGridBeatMutationQueueForTests,
  gridBeatMutationTail,
  runGridBeatMutation,
} from "../beat/gridBeatMutationQueue";
import { documentKeyForEditor } from "../document/documentKey";
import { useInlineAiStore } from "./inlineAiStore";
import { useEditorPaneInlineAi } from "./useEditorPaneInlineAi";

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
const start = vi.fn(useInlineAiStore.getInitialState().startGeneration);
let editor: Editor;
let id: string;
let sequence = 0;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function pane() {
  const key = documentKeyForEditor("scene", id);
  const { result } = renderHook(useEditorPaneInlineAi, {
    initialProps: {
      editor,
      dbNativeEditor: editor,
      nodeId: id,
      groupIndex: 0 as const,
      inlineAiProjection: {
        documentKeyRef: { current: key },
        keyRef: { current: id },
        readyRef: { current: true },
        writableRef: { current: true },
      },
      splitSceneKey: null,
      isDatabaseScene: true,
      prepareSave: prepare,
      captureSave: vi.fn(),
      persistStagedProse: vi.fn(),
      reloadStagedProse: vi.fn(),
      cancel: vi.fn(),
      isDirtyRef: { current: false },
      schedule: vi.fn(),
    },
  });
  const generate = () => {
    let run!: Promise<void>;
    act(() => {
      run = result.current.generate(command, context);
    });
    return run;
  };
  return { generate, key };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  _resetEditorAnalysisSchedulerForTests();
  await i18next.changeLanguage("ja");
  seedWritableProject();
  id = `waiting-${++sequence}`;
  useTreeStore.setState({ activeSceneId: id, nodes: [makeNodeData({ id })] });
  useInlineAiStore.setState({ startGeneration: start });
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
  _resetEditorAnalysisSchedulerForTests();
  await vi.advanceTimersByTimeAsync(0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("先に走っていた保存の後に延期が返れば、次の再確認で最新稿を一度だけ保存してから開始する", async () => {
  const first = gate();
  const second = gate();
  let latest = "甲";
  let dirty = true;
  const issued: string[] = [];
  const { result } = renderHook(() =>
    useAutoSave(async () => {
      const text = latest;
      issued.push(text);
      await (text === "甲" ? first : second).promise;
      if (text === latest) dirty = false;
    }, 2000),
  );
  const save = result.current;
  prepare.mockImplementation((canSave) => save.prepare(() => dirty, canSave));
  expect(save.schedule()).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(issued).toEqual(["甲"]);
  expect(save.status()).toBe("saving");

  latest = "乙";
  expect(save.schedule()).toBe(true);
  const run = pane().generate();
  expect(prepare).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(issued).toEqual(["甲"]);
  expect(start).not.toHaveBeenCalled();

  first.release();
  await vi.advanceTimersByTimeAsync(0);
  await expect(prepare.mock.results[0].value).resolves.toBe("deferred");
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(issued).toEqual(["甲"]);
  expect(start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(50);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(issued).toEqual(["甲", "乙"]);
  expect(start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(issued).toEqual(["甲", "乙"]);
  expect(start).not.toHaveBeenCalled();

  await act(async () => {
    second.release();
    await run;
  });
  expect(start).toHaveBeenCalledTimes(1);
  expect(save.status()).toBe("clean");
  await vi.advanceTimersByTimeAsync(4000);
  expect(issued).toEqual(["甲", "乙"]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(toast.error).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(
  ["保存中", "延期中"].flatMap((phase) =>
    ["lease", "変換", "帯", "Grid"].map((reason) => [phase, reason] as const),
  ),
)(
  "%s の途中で%s なら待ちを降り、解けた後も旧要求を始めない",
  async (phase, reason) => {
    const saving = phase === "保存中";
    const writing = gate();
    let dirty = true;
    const persist = vi.fn(async () => {
      await writing.promise;
      dirty = false;
    });
    const { result } = renderHook(() => useAutoSave(persist, 20_000));
    const save = result.current;
    prepare.mockImplementation((canSave) => save.prepare(() => dirty, canSave));
    const { generate, key } = pane();
    const attention = useInlineAiStore.getState().attentionNonce;
    expect(save.schedule(saving ? undefined : "keep")).toBe(true);
    const run = generate();
    if (saving) await vi.advanceTimersByTimeAsync(0);
    else expect(prepare).toHaveReturnedWith("deferred");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(saving ? 1 : 0);
    expect(start).not.toHaveBeenCalled();
    const remaining = saving ? 0 : 1;
    expect(vi.getTimerCount()).toBe(remaining + 1);

    if (reason === "lease") {
      const lease = acquireQuiescenceLease("data-delete");
      expect(vi.getTimerCount()).toBe(remaining);
      lease.release();
    } else {
      const grid = gate();
      const composing = vi.spyOn(editor.view, "composing", "get");
      if (reason === "変換") composing.mockReturnValue(true);
      if (reason === "帯")
        useExternalWriteStore.getState().pushConflict({
          documentKey: key,
          sceneId: id,
          domain: "editor",
          opType: "scene.update",
          entityId: id,
        });
      if (reason === "Grid") void runGridBeatMutation(id, () => grid.promise);
      await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(remaining);
      if (reason === "変換") composing.mockReturnValue(false);
      if (reason === "帯") useExternalWriteStore.getState().shiftConflict(key);
      if (reason === "Grid") {
        grid.release();
        await gridBeatMutationTail(id);
      }
    }
    await run;
    if (saving) writing.release();
    await vi.advanceTimersByTimeAsync(500);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(useInlineAiStore.getState().attentionNonce).toBe(attention);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledTimes(saving ? 1 : 0);
    expect(save.status()).toBe(saving ? "clean" : "unsaved");
    expect(dirty).toBe(!saving);
    if (saving) {
      await act(() => generate());
      expect(start).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
    }
  },
);
