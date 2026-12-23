// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { documentKeyForEditor } from "./document/documentKey";
import { generateInlineAi } from "./inlineAi/inlineAiApi";
import { buildInlineAiContextForSend } from "./inlineAi/inlineAiContext";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import type { PrepareInlineAiSave } from "./inlineAi/useInlineAiDiff";
import { useLinearEditorStore } from "./linearEditorStore";
import { useLinearInlineAi } from "./useLinearInlineAi";

vi.mock("./inlineAi/inlineAiApi", () => ({
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));
vi.mock("./inlineAi/inlineAiContext", () => ({
  buildInlineAiContextForSend: vi.fn(),
}));
vi.mock("@/features/tree/api", () => ({ getNode: async () => null }));
vi.mock("@/features/project/api", () => ({ getProject: async () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const id = "linear";
const context = {
  projectTitle: "",
  sceneTitle: "",
  sceneText: "",
  codexSummaries: "",
  arg: "",
};
const prepareSave = vi.fn<PrepareInlineAiSave>();
const owner = () => useLinearEditorStore.getState().inlineAiOwnerSceneId;
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
let editor: Editor;

function mount(file = false) {
  const projection = {
    keyRef: { current: id },
    readyRef: { current: true },
    writableRef: { current: true },
    documentKeyRef: {
      current: documentKeyForEditor("scene", id, {
        storage: file ? "file" : "database",
      }),
    },
  };
  return renderHook(
    (key: string) => {
      projection.keyRef.current = key;
      return useLinearInlineAi({
        sceneId: id,
        editor,
        inlineAiEditor: file ? null : editor,
        projection,
        projectionKey: key,
        projectionReady: true,
        projectionWritable: true,
        prepareSave,
      });
    },
    { initialProps: id },
  );
}

function press() {
  act(() => {
    editor.view.dom.dispatchEvent(
      new CustomEvent("inlineai:slash-command", {
        detail: { command: { id: "continue", mode: "insert" } },
      }),
    );
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  seedWritableProject();
  useTreeStore.setState({ activeSceneId: id });
  prepareSave.mockReturnValue("deferred");
  vi.mocked(buildInlineAiContextForSend).mockResolvedValue(context);
  editor = new Editor({ extensions: [StarterKit] });
});

afterEach(() => {
  cleanup();
  editor.destroy();
  useInlineAiStore.getState().reset();
  useLinearEditorStore.getState().setInlineAiOwner(null);
  vi.clearAllMocks();
  vi.useRealTimers();
});

it.each(["deferred のまま期限切れ", "failed", "投影の変更"])(
  "開始しなければ仮の持ち主を外す（%s）",
  async (reason) => {
    const view = mount();
    if (reason === "failed") prepareSave.mockReturnValue("failed");
    press();
    expect(owner()).toBe(id);
    await tick();
    expect(prepareSave).toHaveBeenCalled();
    if (reason === "投影の変更") view.rerender("reloaded");
    if (reason === "deferred のまま期限切れ") {
      await tick(9999);
      expect(owner()).toBe(id);
      await tick(1);
    } else await tick();
    expect(owner()).toBeNull();
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(generateInlineAi).not.toHaveBeenCalled();
  },
);

it("別の場面が持ち主なら外さない", async () => {
  mount();
  press();
  await tick();
  expect(prepareSave).toHaveBeenCalledOnce();
  act(() => useLinearEditorStore.getState().setInlineAiOwner("next"));
  prepareSave.mockReturnValue("failed");
  await tick(50);
  expect(owner()).toBe("next");
  expect(generateInlineAi).not.toHaveBeenCalled();
});

it("先の要求が降りた後、準備中の次の要求が始まれば持ち主が付く", async () => {
  mount();
  press();
  await tick();
  let release!: () => void;
  vi.mocked(buildInlineAiContextForSend).mockReturnValueOnce(
    new Promise((resolve) => {
      release = () => resolve(context);
    }),
  );
  press();
  prepareSave.mockReturnValueOnce("failed");
  await tick(50);
  expect(owner()).toBeNull();
  expect(generateInlineAi).not.toHaveBeenCalled();
  prepareSave.mockReturnValue("done");
  release();
  await tick();
  expect(owner()).toBe(id);
  expect(useInlineAiStore.getState().activeEditor).toBe(editor);
  expect(generateInlineAi).toHaveBeenCalledOnce();
});

it("file の場面では前倒しも生成もしない", async () => {
  mount(true);
  press();
  await tick();
  expect(prepareSave).not.toHaveBeenCalled();
  expect(generateInlineAi).not.toHaveBeenCalled();
  expect(owner()).toBeNull();
});
