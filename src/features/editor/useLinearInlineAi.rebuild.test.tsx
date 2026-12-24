// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCodexStore } from "@/features/codex/codexStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { useCodexHighlightStore } from "./codexHighlightStore";
import { documentKeyForEditor } from "./document/documentKey";
import { generateInlineAi } from "./inlineAi/inlineAiApi";
import { readInlineAiCodexSources } from "./inlineAi/inlineAiBodySources";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useLinearEditorStore } from "./linearEditorStore";
import { useLinearInlineAi } from "./useLinearInlineAi";

const rows = vi.hoisted(() =>
  [
    { id: "window", name: "窓", summary: "北向きの窓" },
    { id: "garden", name: "庭", summary: "バラの庭" },
  ].map((row) => ({ ...row, contextMode: "mentioned" })),
);
vi.mock("./inlineAi/inlineAiApi", () => ({
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: async () => rows }) }) },
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async () => [],
}));
vi.mock("@/features/tree/api", () => ({
  getNode: async () => ({ nodeType: "scene" }),
}));
vi.mock("@/features/project/api", () => ({ getProject: async () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

const id = "linear";
const OTHER = "linear-other";
const PROJECT = "project";
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
let editor: Editor;

beforeEach(() => {
  vi.useFakeTimers();
  seedWritableProject();
  useTreeStore.setState({
    projectId: PROJECT,
    activeSceneId: id,
    nodes: [makeNodeData({ id }), makeNodeData({ id: OTHER })],
  });
  useCodexStore.setState({ entries: rows as never });
  useCodexHighlightStore.setState({ matchedEntryIds: ["window"] });
  editor = new Editor({
    extensions: [StarterKit],
    content: "<p>窓が開いていた。</p>",
  });
});

afterEach(() => {
  cleanup();
  editor.destroy();
  useInlineAiStore.getState().reset();
  useLinearEditorStore.getState().setInlineAiOwner(null);
  useCodexStore.setState({ entries: [] });
  useCodexHighlightStore.setState({ matchedEntryIds: [] });
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("照合で止まった生成の再試行は、最初の送信で検出した項目で組み直す", async () => {
  vi.mocked(generateInlineAi).mockRejectedValueOnce(
    Object.assign(new Error("照合"), { aiVisibilityUnconfirmed: true }),
  );
  const projection = {
    keyRef: { current: id },
    readyRef: { current: true },
    writableRef: { current: true },
    documentKeyRef: {
      current: documentKeyForEditor("scene", id, { storage: "database" }),
    },
  };
  const view = renderHook(() =>
    useLinearInlineAi({
      sceneId: id,
      editor,
      inlineAiEditor: editor,
      projection,
      projectionKey: id,
      projectionReady: true,
      projectionWritable: true,
      prepareSave: () => "done",
    }),
  );
  act(() => {
    editor.view.dom.dispatchEvent(
      new CustomEvent("inlineai:slash-command", {
        detail: { command: { id: "continue", mode: "insert" } },
      }),
    );
  });
  await tick();
  expect(useInlineAiStore.getState().errorKind).toBe(
    "ai-visibility-unconfirmed",
  );

  // 別の画面を触った後の状態：検出一覧と現在の場面が最初の値と違う。
  act(() => {
    useCodexHighlightStore.setState({ matchedEntryIds: ["garden"] });
    useTreeStore.setState({ activeSceneId: OTHER });
  });
  await act(async () => {
    await view.result.current.onRetry();
    await vi.advanceTimersByTimeAsync(50);
  });

  expect(generateInlineAi).toHaveBeenCalledTimes(2);
  const [[, first], [, second]] = vi.mocked(generateInlineAi).mock.calls;
  expect(second).not.toBe(first);
  expect(second.codexSummaries).toContain("北向きの窓");
  expect(second.codexSummaries).not.toContain("バラの庭");
  expect(second).toEqual(first);
  expect(readInlineAiCodexSources(second)).toMatchObject({
    matchedCodexIds: ["window"],
    sceneId: id,
    projectId: PROJECT,
  });
});
