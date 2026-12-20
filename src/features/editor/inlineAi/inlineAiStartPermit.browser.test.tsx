import { act, cleanup, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  discardAllAutoSaves,
  hasPendingOrFailedAutoSaveForDocument,
} from "@/hooks/useAutoSave";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  createEditorInstanceId,
  documentKeyForEditor,
} from "../document/documentKey";
import { defaultEditorDocumentServices as services } from "../document/saveEditorDocument";
import { createSplitLineage } from "../document/splitLineage";
import { createLoadedEditorBinding } from "../document/types";
import { saveScene } from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { createPaneSessionBinding } from "../sceneSession/paneSessionBinding";
import { useEditorPaneSave } from "../useEditorPaneSave";
import { useInlineAiStore } from "./inlineAiStore";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock("@/features/settings/hooks/useEditorSettings", async (original) => ({
  ...(await original<
    typeof import("@/features/settings/hooks/useEditorSettings")
  >()),
  useEditorSettings: () => ({ autoSaveDelay: 2000 }),
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  getSceneVersion: async () => 1,
  getNode: async () => null,
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => null,
}));
vi.mock("./inlineAiApi", async (original) => ({
  ...(await original<typeof import("./inlineAiApi")>()),
  generateInlineAi: async () => ({ model: "test", text: "" }),
}));

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  useInlineAiStore.getState().reset();
  useEditorSessionStore.getState().resetForProject();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("T7 直接保存後は旧期限前の開始時点で予約が消え、旧期限後も版差はゼロ", async () => {
  vi.useFakeTimers();
  seedWritableProject();
  const key = documentKeyForEditor("scene", "permit-direct");
  useTreeStore.setState({ activeSceneId: key.id });
  const pane = createPaneSessionBinding();
  pane.mutationGate.commitLoad(createLoadedEditorBinding("scene", key.id));
  const instance = createEditorInstanceId();
  const editor = new Editor({ extensions: [StarterKit] });
  const projection = {
    keyRef: { current: key.id },
    readyRef: { current: true },
    documentKeyRef: { current: key },
  };
  let version = 0;
  const write = vi
    .spyOn(services, "persistSceneBody")
    .mockImplementation(async (scene, doc, options) => {
      expect(scene).toBe(key.id);
      expect(doc.textContent).toBe("abc");
      expect(options.baseVersion).toBe(version);
      return {
        contentVersion: ++version,
        contentJson: JSON.stringify(doc.toJSON()),
        contentUpdatedAt: "",
        foreshadowRows: [],
      };
    });
  const options = {
    documentSession: {
      ...pane,
      sceneBodyBaselineRef: { current: null },
      isDirty: false,
    },
    activeLoadedDocumentKey: key,
    sceneDocumentKey: key,
    editorRef: { current: editor },
    editorInstanceIdRef: { current: instance },
    loadedDocumentKeyRef: projection.documentKeyRef,
    loadedTimelapseDescriptorRef: { current: null },
    inputProjectionReadyRef: projection.readyRef,
    inputProjectionKeyRef: projection.keyRef,
    splitLineage: createSplitLineage(instance),
    beginApplyingExternalUpdate: () => () => {},
    runProgrammaticProjectionUpdate: (run: () => void) => run(),
    groupIndex: 0 as const,
  };
  const { result, unmount } = renderHook(() => {
    const save = useEditorPaneSave(options);
    const ai = useInlineAiDiff(editor, 0, projection, key, save.prepareSave);
    return { save, ai };
  });
  const atStart: boolean[] = [];
  const unsubscribe = useInlineAiStore.subscribe((state, previous) => {
    if (previous.status === "idle" && state.status === "generating")
      atStart.push(hasPendingOrFailedAutoSaveForDocument(key));
  });
  try {
    editor.commands.insertContent("abc");
    expect(result.current.save.schedule()).toBe(true);
    pane.setDirtyRef.current(true);
    useEditorSessionStore.getState().setDocumentDirty(key, true, instance);
    await saveScene(key.id);
    const saved = version;
    expect(saved).toBe(1);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
    await act(() =>
      result.current.ai.generate(
        {
          id: "continue",
          label: "",
          description: "",
          mode: "insert",
          needsSelection: false,
        },
        {
          projectTitle: "",
          sceneTitle: "",
          sceneText: "abc",
          codexSummaries: "",
          arg: "",
        },
      ),
    );
    expect(atStart).toEqual([false]);
    await act(() => vi.advanceTimersByTimeAsync(2100));
    expect(write).toHaveBeenCalledTimes(1);
    expect(version - saved).toBe(0);
  } finally {
    unsubscribe();
    unmount();
    editor.destroy();
  }
});
