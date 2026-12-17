// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { proseRevertWatch } from "./proseRevertWatch";
import { useEditorPaneInlineAi } from "./useEditorPaneInlineAi";

vi.mock("./useInlineAiDiff", () => ({ useInlineAiDiff: () => ({}) }));
vi.mock("./useAgentProseStaging", () => ({ useAgentProseStaging: () => ({}) }));

const sceneId = "scene-1";

afterEach(() => proseRevertWatch.clearAll());

function createEditor() {
  const editor = new Editor({ extensions: [StarterKit] });
  onTestFinished(() => editor.destroy());
  return editor;
}

function renderPane(nodeId = sceneId) {
  const editor = createEditor();
  const props: Parameters<typeof useEditorPaneInlineAi>[0] = {
    editor,
    dbNativeEditor: editor,
    nodeId,
    groupIndex: 0,
    inlineAiProjection: {
      keyRef: { current: nodeId },
      readyRef: { current: true },
    },
    splitSceneKey: null,
    isDatabaseScene: true,
    captureSave: vi.fn(),
    persistStagedProse: vi.fn(),
    reloadStagedProse: vi.fn(),
    cancel: vi.fn(),
    isDirtyRef: { current: false },
    schedule: vi.fn(),
  };
  const { rerender, unmount } = renderHook(useEditorPaneInlineAi, {
    initialProps: props,
  });
  return { editor, props, rerender, unmount };
}

function arm(editor: Editor) {
  const watch = {
    sceneId,
    stagingId: "stg-1",
    preContentJson: JSON.stringify(editor.getJSON()),
    editor,
  };
  proseRevertWatch.arm(watch);
  return watch;
}

it("編集不可の間も書込可になった後も反映の取消の監視を保持する", () => {
  const { editor, props, rerender } = renderPane();
  const watch = arm(editor);
  rerender({ ...props, dbNativeEditor: null });
  expect(proseRevertWatch.get(sceneId)).toBe(watch);
  rerender(props);
  expect(proseRevertWatch.get(sceneId)).toBe(watch);
});

it("編集不可と書込可を繰り返しても同じ監視を保持する", () => {
  const { editor, props, rerender } = renderPane();
  const watch = arm(editor);
  for (const dbNativeEditor of [null, editor, null, editor]) {
    rerender({ ...props, dbNativeEditor });
    expect(proseRevertWatch.get(sceneId)).toBe(watch);
  }
});

it("書込可の編集器の破棄で反映の取消の監視を解除する", () => {
  const { editor } = renderPane();
  arm(editor);
  editor.destroy();
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
});

it("編集不可の間も編集器の破棄で反映の取消の監視を解除する", () => {
  const { editor, props, rerender } = renderPane();
  const watch = arm(editor);
  rerender({ ...props, dbNativeEditor: null });
  expect(proseRevertWatch.get(sceneId)).toBe(watch);
  editor.destroy();
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
});

it("同じ編集器で場面を切り替えると離れた場面の監視を解除する", () => {
  const { editor, props, rerender } = renderPane();
  arm(editor);
  rerender({ ...props, nodeId: "scene-2" });
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
});

it("作品の交替で編集画面をアンマウントすると監視を解除する", () => {
  const { editor, unmount } = renderPane();
  arm(editor);
  unmount();
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
});

it.each([sceneId, "scene-2"])(
  "別の編集器を %s で破棄しても scene-1 の監視を保持する",
  (nodeId) => {
    const watch = arm(createEditor());
    const { editor } = renderPane(nodeId);
    editor.destroy();
    expect(proseRevertWatch.get(sceneId)).toBe(watch);
  },
);
