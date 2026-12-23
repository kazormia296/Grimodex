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
import { hasRetainedRecoveryDraftForDocument } from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { createPaneSessionBinding } from "../sceneSession/paneSessionBinding";
import { useEditorPaneSave } from "../useEditorPaneSave";
import { generateInlineAi } from "./inlineAiApi";
import { useInlineAiStore } from "./inlineAiStore";
import { useEditorPaneInlineAi } from "./useEditorPaneInlineAi";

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
vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: async () => null,
}));
vi.mock("./inlineAiApi", async (original) => ({
  ...(await original<typeof import("./inlineAiApi")>()),
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  useInlineAiStore.getState().reset();
  useEditorSessionStore.getState().resetForProject();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("予約だけの稿は、前倒しの保存が確定してから一度だけ開始し、旧期限の後も書き直さない", async () => {
  vi.useFakeTimers();
  seedWritableProject();
  const key = documentKeyForEditor("scene", "scheduled-start");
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
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let version = 0;
  const write = vi
    .spyOn(services, "persistSceneBody")
    .mockImplementation(async (_scene, doc) => {
      await gate;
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
    const ai = useEditorPaneInlineAi({
      editor,
      dbNativeEditor: editor,
      nodeId: key.id,
      groupIndex: 0,
      inlineAiProjection: projection,
      splitSceneKey: key,
      isDatabaseScene: true,
      prepareSave: save.prepareSave,
      captureSave: pane.mutationGate.captureSave,
      persistStagedProse: save.persistStagedProse,
      reloadStagedProse: save.reloadStagedProse,
      cancel: save.cancel,
      isDirtyRef: pane.isDirtyRef,
      schedule: save.schedule,
    });
    return { save, ai };
  });
  const snapshot = () => ({
    version,
    dirty: pane.isDirtyRef.current,
    pending: hasPendingOrFailedAutoSaveForDocument(key),
  });
  const atStart: ReturnType<typeof snapshot>[] = [];
  const unsubscribe = useInlineAiStore.subscribe((state, previous) => {
    if (previous.status === "idle" && state.status === "generating")
      atStart.push(snapshot());
  });
  try {
    editor.commands.insertContent("abc");
    expect(result.current.save.schedule()).toBe(true);
    pane.setDirtyRef.current(true);
    useEditorSessionStore.getState().setDocumentDirty(key, true, instance);
    const before = editor.getJSON();
    expect(write).not.toHaveBeenCalled();
    expect(snapshot()).toEqual({ version: 0, dirty: true, pending: true });

    let run!: Promise<void>;
    act(() => {
      run = result.current.ai.generate(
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
      );
    });
    for (const ms of [0, 200]) {
      await act(() => vi.advanceTimersByTimeAsync(ms));
      expect(atStart).toHaveLength(0);
      expect(useInlineAiStore.getState().status).toBe("idle");
      expect(generateInlineAi).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledTimes(1);
      expect(version).toBe(0);
    }
    await act(async () => {
      release();
      await run;
    });
    expect(atStart).toEqual([{ version: 1, dirty: false, pending: false }]);
    expect(generateInlineAi).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    const [scene, doc, optionsAtWrite] = write.mock.calls[0];
    expect(scene).toBe(key.id);
    expect(doc.textContent).toBe("abc");
    expect(optionsAtWrite.baseVersion).toBe(0);
    const issued = write.mock.calls.length;
    const saved = version;
    expect(saved).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(2100));
    expect(write.mock.calls.length - issued).toBe(0);
    expect(version - saved).toBe(0);
    expect(atStart).toHaveLength(1);
    expect(generateInlineAi).toHaveBeenCalledTimes(1);
    expect(editor.getJSON()).toEqual(before);
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
  } finally {
    unsubscribe();
    unmount();
    editor.destroy();
  }
});
