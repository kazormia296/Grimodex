// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useEditorStore } from "@/features/editor/editorStore";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { registerEditorDocument } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { seedWritableProject } from "@/test-utils/writableProject";
import { useAnnotationStore } from "./annotationStore";
import {
  startLiveReaderComments,
  stopLiveReaderComments,
} from "./liveReaderRuntime";

const SCENE = { kind: "tree", storage: "database", id: "scene" } as const;
const PHASE = { kind: "codex", id: "entry", phaseId: "hidden-phase" } as const;
const invoke = vi.fn(async (command: string, _args?: unknown) => ({
  ok: true,
  value: command === "start_post_effect_run" ? { run_id: "run" } : {},
}));
let editor: Editor;
let loadedKey: DocumentKey;

function showDocument(key: DocumentKey) {
  const store = useEditorStore.getState();
  store.setEditor(null);
  loadedKey = key;
  editor.commands.setContent("<p>冒頭。</p>", { emitUpdate: false });
  store.setEditor(editor);
}

async function addText(text: string) {
  editor.commands.insertContentAt(3, text.repeat(40) + "。");
  await vi.advanceTimersByTimeAsync(2_500);
}

function readerStarts() {
  return invoke.mock.calls.filter(([cmd]) => cmd === "start_post_effect_run");
}

describe("live reader document target", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockReset();
    vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
    vi.stubGlobal("grimodex", {
      shell: "electron",
      invoke,
      listen: () => () => {},
    });
    publishCurrentProjectId("test-project");
    seedWritableProject();
    setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
    useTreeStore.setState({
      activeSceneId: SCENE.id,
      scenes: [{ id: SCENE.id, title: "場面", sortOrder: "a0" }],
    });
    useAnnotationStore.setState({ liveReaderEnabled: true });
    editor = new Editor({ extensions: [StarterKit] });
    registerEditorDocument(editor, () => encodeDocumentKey(loadedKey));
  });

  afterEach(() => {
    stopLiveReaderComments();
    useEditorStore.getState().setEditor(null);
    editor.destroy();
    useAnnotationStore.setState({ liveReaderEnabled: false });
    setCurrentWorkspaceIdentity(null);
    publishCurrentProjectId(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    ["Codex Phase", PHASE],
    ["Codex base", { ...PHASE, phaseId: null }],
    ["snippet", { kind: "snippet", id: SCENE.id }],
    ["chronicle event", { kind: "chronicle-event", id: SCENE.id }],
    ["different scene", { ...SCENE, id: "other" }],
  ] as const)("excludes the primary editor for %s", async (_label, key) => {
    showDocument(key);
    startLiveReaderComments();
    await addText("非対象の本文");
    expect(readerStarts()).toHaveLength(0);
  });

  it("sends edits from the active scene", async () => {
    showDocument(SCENE);
    startLiveReaderComments();
    await addText("場面の追記");
    expect(readerStarts()).toEqual([
      [
        "start_post_effect_run",
        expect.objectContaining({
          args: expect.objectContaining({
            scope_target_id: SCENE.id,
            scene_text: expect.stringContaining("場面の追記"),
          }),
        }),
      ],
    ]);
  });

  it("detaches and reattaches as the same editor switches scene, Codex, scene", async () => {
    showDocument(SCENE);
    startLiveReaderComments();
    const off = vi.spyOn(editor, "off");
    showDocument(PHASE);
    expect(off).toHaveBeenCalledWith("update", expect.any(Function));
    await addText("Phase の追記");
    showDocument(SCENE);
    await addText("場面に戻って追記");
    expect(readerStarts()).toHaveLength(1);
    expect(readerStarts()[0]?.[1]).toMatchObject({
      args: { scene_text: expect.stringContaining("場面に戻って追記") },
    });
  });

  it("stops a pending scene read when the editor is rebound to a Phase", async () => {
    let resolveSettings!: () => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSettings = () => resolve({ ok: true, value: {} });
        }),
    );
    showDocument(SCENE);
    startLiveReaderComments();
    await addText("場面の追記");
    expect(invoke).toHaveBeenCalledWith("get_ai_settings", undefined);

    showDocument(PHASE);
    editor.commands.setContent("<p>Phase の本文</p>", { emitUpdate: false });
    resolveSettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(readerStarts()).toHaveLength(0);
  });
});
