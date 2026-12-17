// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { GroupIndex } from "../tabStore";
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

function renderPane({
  nodeId = sceneId,
  editor = createEditor(),
  groupIndex = 0,
  isDatabaseScene = true,
}: {
  nodeId?: string;
  editor?: Editor;
  groupIndex?: GroupIndex;
  isDatabaseScene?: boolean;
} = {}) {
  const props: Parameters<typeof useEditorPaneInlineAi>[0] = {
    editor,
    dbNativeEditor: isDatabaseScene ? editor : null,
    nodeId,
    groupIndex,
    inlineAiProjection: {
      keyRef: { current: nodeId },
      readyRef: { current: true },
    },
    splitSceneKey: null,
    isDatabaseScene,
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

it("同じ場面と同じ編集器で投影の準備を切り替えて読み直しても監視を保持し、編集器の破棄で解除する", () => {
  const { editor, props, rerender } = renderPane();
  const watch = arm(editor);
  props.inlineAiProjection.readyRef.current = false;
  for (let i = 0; i < 3; i++) {
    rerender({ ...props, dbNativeEditor: null });
  }
  props.inlineAiProjection.readyRef.current = true;
  rerender(props);
  expect(proseRevertWatch.get(sceneId)).toBe(watch);
  editor.destroy();
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
});

it("ファイル保存の場面では編集器の破棄を購読しない", () => {
  const editor = createEditor();
  const on = vi.spyOn(editor, "on");
  renderPane({ editor, isDatabaseScene: false });
  expect(on.mock.calls.map(([event]) => event)).not.toContain("destroy");
});

it("データベースの場面からそれ以外に切り替えると監視を解除する", () => {
  const { editor, props, rerender } = renderPane();
  arm(editor);
  rerender({ ...props, isDatabaseScene: false });
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
});

it("同じ場面で編集器を差し替えると旧監視を解除し、旧編集器を破棄しても新しい監視を保持する", () => {
  const { editor, props, rerender } = renderPane();
  arm(editor);
  const next = createEditor();
  rerender({ ...props, editor: next, dbNativeEditor: next });
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
  const watch = arm(next);
  editor.destroy();
  expect(proseRevertWatch.get(sceneId)).toBe(watch);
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

it("編集画面をアンマウントすると監視を解除する", () => {
  const { editor, unmount } = renderPane();
  arm(editor);
  unmount();
  expect(proseRevertWatch.get(sceneId)).toBeUndefined();
});

it("別のペインの場面切替とアンマウントではこのペインの監視を保持する", () => {
  const { editor } = renderPane();
  const other = renderPane({ groupIndex: 1 });
  const watch = arm(editor);
  other.rerender({ ...other.props, nodeId: "scene-2" });
  expect(proseRevertWatch.get(sceneId)).toBe(watch);
  other.rerender(other.props);
  other.unmount();
  expect(proseRevertWatch.get(sceneId)).toBe(watch);
});

it.each([sceneId, "scene-2"])(
  "別の編集器を %s で破棄しても scene-1 の監視を保持する",
  (nodeId) => {
    const watch = arm(createEditor());
    const { editor } = renderPane({ nodeId });
    editor.destroy();
    expect(proseRevertWatch.get(sceneId)).toBe(watch);
  },
);
