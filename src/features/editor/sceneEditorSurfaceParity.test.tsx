// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocumentTarget } from "./document/types";
import type { useAgentProseStaging } from "./inlineAi/useAgentProseStaging";

const SCENE_ID = "scene-parity";
const DOCUMENT_KEY = {
  kind: "tree" as const,
  id: SCENE_ID,
  storage: "database" as const,
};

type Surface = "tab" | "linear";

interface AutoSaveController {
  scheduleCalls: number;
  schedule: () => boolean;
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  flush: () => Promise<void>;
}

const harness = vi.hoisted(() => ({
  sceneContent: {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "alpha" }],
      },
      {
        type: "sceneBeat",
        attrs: {
          id: "beat-1",
          collapsed: false,
          beatType: "free",
          pov: null,
        },
        content: [{ type: "text", text: "first beat" }],
      },
    ],
  } as Record<string, unknown>,
  adoption: null as void | boolean | Promise<boolean> | null,
  activeSurface: "tab" as Surface,
  editors: {
    tab: [] as TiptapEditor[],
    linear: [] as TiptapEditor[],
  },
  autoSave: {
    tab: [] as AutoSaveController[],
    linear: [] as AutoSaveController[],
  },
  timelapse: {
    tab: [] as unknown[],
    linear: [] as unknown[],
  },
  persisted: {
    tab: [] as unknown[],
    linear: [] as unknown[],
  },
}));

function makeSceneContent(text: string): Record<string, unknown> {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text }],
      },
      {
        type: "sceneBeat",
        attrs: {
          id: "beat-1",
          collapsed: false,
          beatType: "free",
          pov: null,
        },
        content: [{ type: "text", text: "first beat" }],
      },
    ],
  };
}

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  const { Editor } = await import("@tiptap/core");
  const { useEffect, useState } = await import("react");
  return {
    ...actual,
    useEditor: (config: Record<string, unknown>) => {
      const surface = harness.activeSurface;
      const [editor] = useState(() => {
        const instance = new Editor(config as never);
        harness.editors[surface].push(instance);
        return instance;
      });
      useEffect(
        () => () => {
          editor.destroy();
        },
        [editor],
      );
      return editor;
    },
    EditorContent: () => <div data-testid="linear-editor-content" />,
  };
});

vi.mock("@/features/editor/extensions", async () => {
  const [
    { default: StarterKit },
    { SceneBeatNode },
    { ForeshadowSetupMark },
    { ForeshadowPayoffMark },
  ] = await Promise.all([
    import("@tiptap/starter-kit"),
    import("@/features/editor/SceneBeatNode"),
    import("@/features/foreshadow/marks/ForeshadowSetupMark"),
    import("@/features/foreshadow/marks/ForeshadowPayoffMark"),
  ]);
  return {
    getEditorExtensions: () => [
      StarterKit,
      SceneBeatNode,
      ForeshadowSetupMark,
      ForeshadowPayoffMark,
    ],
  };
});

vi.mock("@/features/external-mount/fileBackedEditorExtensions", async () => {
  const [{ default: StarterKit }, { SceneBeatNode }] = await Promise.all([
    import("@tiptap/starter-kit"),
    import("@/features/editor/SceneBeatNode"),
  ]);
  return {
    getFileBackedEditorExtensions: () => [StarterKit, SceneBeatNode],
    sanitizePastedMarkdown: (value: string) => value,
  };
});

vi.mock("@/hooks/useAutoSave", async (importOriginal) => {
  const { useRef } = await import("react");
  return {
    ...(await importOriginal<typeof import("@/hooks/useAutoSave")>()),
    useAutoSave: (saveFn: () => Promise<void>) => {
      const saveRef = useRef(saveFn);
      saveRef.current = saveFn;
      const controllerRef = useRef<AutoSaveController | null>(null);
      const pendingRef = useRef(false);
      if (controllerRef.current === null) {
        const surface = harness.activeSurface;
        const controller: AutoSaveController = {
          scheduleCalls: 0,
          schedule() {
            controller.scheduleCalls += 1;
            pendingRef.current = true;
            return true;
          },
          cancel() {
            pendingRef.current = false;
          },
          pause() {},
          resume() {},
          async flush() {
            if (!pendingRef.current) return;
            pendingRef.current = false;
            await saveRef.current();
          },
        };
        controllerRef.current = controller;
        harness.autoSave[surface].push(controller);
      }
      return controllerRef.current;
    },
  };
});

vi.mock("@/features/timelapse/recorder", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/timelapse/recorder")>();
  return {
    ...actual,
    recordChangeEvent: (input: unknown) => {
      harness.timelapse[harness.activeSurface].push(input);
    },
  };
});

vi.mock("@/features/revision/autoRevisionScheduler", () => ({
  scheduleAutoRevision: vi.fn(),
}));

vi.mock("@/features/editor/document/loadEditorDocument", () => ({
  targetFromTab: (
    _contentType: string,
    id: string,
    options?: {
      tree?: { nodeType?: "scene" | "note"; storage?: "database" | "file" };
    },
  ) => ({
    kind: "tree",
    id,
    nodeType: options?.tree?.nodeType ?? "scene",
    storage: options?.tree?.storage ?? "database",
  }),
  loadEditorDocument: vi.fn(
    async (target: Extract<EditorDocumentTarget, { kind: "tree" }>) => ({
      binding: { ...target, loadedVersion: 0 },
      content: harness.sceneContent,
      unplacedBeatsDoc: "[]",
      projectId: "project-1",
    }),
  ),
}));

vi.mock("@/features/editor/document/sceneSidecars", () => ({
  loadSceneSidecars: vi.fn(async () => ({
    authorshipSpans: [],
    foreshadowAnchors: [],
  })),
  applySceneSidecars: vi.fn(),
}));

vi.mock("@/features/editor/document/saveEditorDocument", () => ({
  defaultEditorDocumentServices: {},
  saveEditorDocument: vi.fn(
    async (
      binding: { loadedVersion: number },
      doc: TiptapEditor["state"]["doc"],
    ) => {
      harness.persisted.tab.push(doc.toJSON());
      return {
        binding: { ...binding, loadedVersion: binding.loadedVersion + 1 },
      };
    },
  ),
}));

vi.mock("@/features/editor/persistSceneBody", () => ({
  persistSceneBody: vi.fn(
    async (_sceneId: string, doc: TiptapEditor["state"]["doc"]) => {
      harness.persisted.linear.push(doc.toJSON());
      return {
        placedBeatPreview: null,
        unplacedBeatPreview: null,
        contentVersion: 1,
        contentUpdatedAt: "2100-01-01T00:00:00.000Z",
        dbTransactionCount: 1,
        foreshadowRows: [],
      };
    },
  ),
}));

vi.mock("@/features/tree/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/tree/api")>();
  return {
    ...actual,
    loadSceneFull: vi.fn(async () => ({
      content: JSON.stringify(harness.sceneContent),
      unplacedBeatsDoc: "[]",
      projectId: "project-1",
      version: 0,
    })),
    savePlacedBeatPreviewOnly: vi.fn(async () => ({
      contentVersion: 1,
      contentUpdatedAt: "2100-01-01T00:00:00.000Z",
    })),
  };
});

vi.mock("@/features/attribution/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/attribution/api")>();
  return {
    ...actual,
    loadAuthorshipSpans: vi.fn(async () => []),
    spansToMarkData: vi.fn(() => []),
  };
});

vi.mock("@/features/license/useLicenseEditableSync", () => ({
  useLicenseEditableSync: (
    editor: TiptapEditor | null,
    forceReadOnly = false,
  ) => {
    editor?.setEditable(!forceReadOnly, false);
  },
}));

vi.mock("@/features/settings/hooks/useEditorSettings", () => ({
  useEditorSettings: () => ({
    autoSaveDelay: 600_000,
    showLineNumbers: false,
    linearBeatDisplay: "full",
    fontFamily: "serif",
    fontSize: 16,
    lineHeight: 1.8,
    maxContentWidth: 800,
    wordBreak: "normal",
    lineBreak: "auto",
    paragraphIndent: 0,
    paragraphSpacing: 8,
    spellCheck: false,
    focusModeHideBeats: false,
    sceneMetaPanelOpen: false,
    sceneMetaPanelWidth: 30,
    verticalMode: false,
  }),
}));

vi.mock("@/runtime/workspaceViewportContext", () => ({
  useWorkspaceViewportProfile: () => "wide",
}));

vi.mock("@/features/editor/useEditorViewReady", () => ({
  useEditorViewReady: (editor: TiptapEditor | null) => Boolean(editor),
}));

vi.mock("@/features/editor/isEditorViewReady", () => ({
  isEditorViewReady: (editor: TiptapEditor | null) =>
    Boolean(editor && !editor.isDestroyed),
}));

vi.mock("@/features/editor/useBeatDragDrop", () => ({
  useBeatDragDrop: () => ({
    sensors: [],
    collisionDetection: vi.fn(),
    draggingBeat: null,
    onDragStart: vi.fn(),
    onDragEnd: vi.fn(),
  }),
}));

vi.mock("@/features/editor/reorder/useParagraphReorderOverlay", () => ({
  useParagraphReorderOverlay: () => ({
    open: false,
    closeOverlay: vi.fn(),
    toggleOverlay: vi.fn(),
    units: [],
    order: [],
    setOrder: vi.fn(),
    granularity: "paragraph",
    setGranularity: vi.fn(),
    loading: false,
    errorMessage: null,
    canConfirm: false,
    confirm: vi.fn(),
  }),
}));

vi.mock("@/features/trash-bin/useDropTarget", async () => {
  const { createRef } = await import("react");
  return {
    useDropTarget: () => createRef<HTMLDivElement>(),
  };
});

vi.mock("@/features/editor/useRequestedEditorFocus", () => ({
  useRequestedEditorFocus: vi.fn(),
}));
vi.mock("@/features/editor/useInsertHighlight", () => ({
  useInsertHighlight: vi.fn(),
}));
vi.mock("@/features/editor/useGhostPreview", () => ({
  useGhostPreview: vi.fn(),
}));
vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("@/features/attribution/useAttribution", () => ({
  useAttribution: vi.fn(),
}));
vi.mock("@/features/editor/useCursorOverlay", () => ({
  useCursorOverlay: vi.fn(),
}));
vi.mock("@/features/editor/useImeDiagnostics", () => ({
  useImeDiagnostics: vi.fn(),
}));
vi.mock("@/features/editor/useCharacterFade", () => ({
  useCharacterFade: vi.fn(),
}));
vi.mock("@/features/editor/useTateChuYoko", () => ({
  useTateChuYoko: vi.fn(),
}));
vi.mock("@/features/editor/useShowInvisibles", () => ({
  useShowInvisibles: vi.fn(),
}));
vi.mock("@/features/editor/codexCompletion/useCodexCompletion", () => ({
  useCodexCompletion: vi.fn(),
}));
vi.mock("@/features/editor/useFocusMode", () => ({
  useFocusMode: vi.fn(),
}));
vi.mock("@/features/editor/useTypewriterScroll", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/editor/useTypewriterScroll")
    >();
  return {
    ...actual,
    useTypewriterScroll: vi.fn(),
  };
});
vi.mock("@/features/lint/useLinter", () => ({
  useLinter: vi.fn(),
}));
vi.mock("@/features/editor/useTrashBinCapture", () => ({
  useTrashBinCapture: vi.fn(),
}));
vi.mock("@/features/editor/useEditorKeyboard", () => ({
  useEditorKeyboard: vi.fn(),
}));

vi.mock("@/features/editor/inlineAi/useAgentProseStaging", () => ({
  useAgentProseStaging: (
    _editor: Parameters<typeof useAgentProseStaging>[0],
    _sceneId: Parameters<typeof useAgentProseStaging>[1],
    diff: Parameters<typeof useAgentProseStaging>[2],
  ) => ({
    acceptWithStaging: diff.accept,
    rejectWithStaging: diff.rejectOrAbort,
  }),
}));

vi.mock("@/features/editor/useLinearInlineAi", () => ({
  useLinearInlineAi: () => ({
    generate: vi.fn(),
    accept: vi.fn(),
    rejectOrAbort: vi.fn(),
    retry: vi.fn(),
    paletteOpen: false,
    palettePreselect: null,
    closePalette: vi.fn(),
    submitPalette: vi.fn(),
    toolbarVisible: false,
  }),
}));

vi.mock("@/features/editor/Toolbar", () => ({
  Toolbar: () => null,
}));
vi.mock("@/features/editor/EditorPaneRibbon", () => ({
  EditorPaneRibbon: () => null,
}));
vi.mock("@/features/editor/EditorPaneViewport", () => ({
  EditorPaneViewport: () => <div data-testid="tab-editor-viewport" />,
}));
vi.mock("@/features/editor/EditorPaneStatusBar", () => ({
  EditorPaneStatusBar: () => null,
}));
vi.mock("@/features/editor/EditorPaneOverlays", () => ({
  EditorPaneOverlays: ({
    abInline,
    onSubmitPaletteAb,
    onAdoptAb,
    onCloseAb,
    onAccept,
    onReject,
    isInlineAiOwner,
  }: React.ComponentProps<
    typeof import("./EditorPaneOverlays").EditorPaneOverlays
  >) => (
    <div>
      <button
        type="button"
        onClick={() =>
          onSubmitPaletteAb(
            {
              id: "rewrite",
              mode: "replace",
              label: "",
              description: "",
              needsSelection: true,
            },
            "",
          )
        }
      >
        Open comparison
      </button>
      {abInline && (
        <>
          <button
            type="button"
            onClick={() => {
              harness.adoption = onAdoptAb("候補");
            }}
          >
            Adopt result
          </button>
          <button type="button" onClick={onCloseAb}>
            Close comparison
          </button>
        </>
      )}
      {isInlineAiOwner && (
        <>
          <button type="button" onClick={onAccept}>
            Accept diff
          </button>
          <button type="button" onClick={onReject}>
            Reject diff
          </button>
        </>
      )}
    </div>
  ),
}));
vi.mock("@/features/editor/PhoneSceneMetaSheet", () => ({
  PhoneSceneMetaSheet: () => null,
}));
vi.mock("@/features/editor/SceneMetaPanel", () => ({
  SceneMetaPanel: () => null,
}));
vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: () => null,
}));
vi.mock("@/features/editor/EditorContentSkeleton", () => ({
  EditorContentSkeleton: () => null,
}));
vi.mock("@/features/editor/inlineAi/InlineAIToolbar", () => ({
  InlineAIToolbar: () => null,
}));
vi.mock("@/features/editor/inlineAi/InlineAIPalette", () => ({
  InlineAIPalette: () => null,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", StubResizeObserver);

import { EditorPane } from "./EditorPane";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { loadEditorDocument } from "./document/loadEditorDocument";
import { saveEditorDocument } from "./document/saveEditorDocument";
import {
  createEditorInstanceId,
  encodeDocumentKey,
} from "./document/documentKey";
import {
  registerSaveHandler,
  unregisterSaveHandler,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { getSplitSceneEditors } from "./inlineAi/editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useTabStore } from "./tabStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { useExternalWriteStore } from "../concurrency/externalWriteStore";
import { useProjectStore } from "../project/projectStore";
import { useTreeStore, type TreeNodeData } from "../tree/treeStore";

const SCENE: TreeNodeData = {
  id: SCENE_ID,
  projectId: "project-1",
  parentId: null,
  nodeType: "scene",
  title: "Parity Scene",
  synopsis: null,
  intent: null,
  sortOrder: "a0",
  status: "draft",
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  sourceUri: null,
  sourceMtime: null,
  archivedAt: null,
  createdAt: "2026-07-28T00:00:00.000Z",
  updatedAt: "2026-07-28T00:00:00.000Z",
};

interface SurfaceObservation {
  dirtyBeforeSave: boolean;
  dirtyAfterSave: boolean;
  saveWasScheduled: boolean;
  persistedDocument: unknown;
  timelapse: unknown[];
  unplacedBeats: unknown[];
  preview: unknown;
}

function latestEditor(surface: Surface): TiptapEditor {
  const editor = harness.editors[surface].at(-1);
  if (!editor) throw new Error(`No ${surface} editor was created`);
  return editor;
}

function latestAutoSave(surface: Surface): AutoSaveController {
  const controller = harness.autoSave[surface].at(-1);
  if (!controller) throw new Error(`No ${surface} autosave was created`);
  return controller;
}

function findBeat(editor: TiptapEditor): { pos: number; nodeSize: number } {
  let result: { pos: number; nodeSize: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== "sceneBeat") return true;
    result = { pos, nodeSize: node.nodeSize };
    return false;
  });
  if (!result) throw new Error("Loaded editor is missing sceneBeat");
  return result;
}

async function observeSurface(surface: Surface): Promise<SurfaceObservation> {
  harness.activeSurface = surface;
  const view =
    surface === "tab"
      ? render(
          <EditorPane
            nodeId={SCENE_ID}
            contentType="scene"
            groupIndex={0}
            onFocus={() => {}}
          />,
        )
      : render(
          <LinearSceneBlock
            sceneId={SCENE_ID}
            scene={SCENE}
            isMounted
            isActive
            placeholderHeight={300}
            onHeightChange={() => {}}
            onFocus={() => {}}
          />,
        );

  await waitFor(() => {
    expect(findBeat(latestEditor(surface))).toBeDefined();
    expect(latestEditor(surface).isEditable).toBe(true);
  });

  harness.timelapse[surface].length = 0;
  harness.persisted[surface].length = 0;
  useUnplacedBeatsStore.getState().setBeats(SCENE_ID, [], "load");
  useTreeStore.setState({ nodePreviews: {} });
  const autoSave = latestAutoSave(surface);
  autoSave.scheduleCalls = 0;

  const editor = latestEditor(surface);
  const beat = findBeat(editor);
  act(() => {
    editor.view.dispatch(
      editor.state.tr.delete(beat.pos, beat.pos + beat.nodeSize),
    );
  });

  await waitFor(() => {
    expect(useEditorSessionStore.getState().isDocumentDirty(DOCUMENT_KEY)).toBe(
      true,
    );
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE_ID)).toHaveLength(1);
  });

  const dirtyBeforeSave = useEditorSessionStore
    .getState()
    .isDocumentDirty(DOCUMENT_KEY);
  const saveWasScheduled = autoSave.scheduleCalls > 0;
  const timelapse = structuredClone(harness.timelapse[surface]);
  const unplacedBeats = structuredClone(
    useUnplacedBeatsStore.getState().getBeats(SCENE_ID),
  );
  const preview = structuredClone(
    useTreeStore.getState().nodePreviews[SCENE_ID] ?? null,
  );

  await act(async () => {
    await autoSave.flush();
  });
  await waitFor(() => {
    expect(useEditorSessionStore.getState().isDocumentDirty(DOCUMENT_KEY)).toBe(
      false,
    );
  });

  const observation = {
    dirtyBeforeSave,
    dirtyAfterSave: useEditorSessionStore
      .getState()
      .isDocumentDirty(DOCUMENT_KEY),
    saveWasScheduled,
    persistedDocument: structuredClone(harness.persisted[surface].at(-1)),
    timelapse,
    unplacedBeats,
    preview,
  };

  view.unmount();
  return observation;
}

beforeEach(() => {
  harness.activeSurface = "tab";
  harness.sceneContent = makeSceneContent("alpha");
  harness.adoption = null;
  for (const surface of ["tab", "linear"] as const) {
    harness.editors[surface].length = 0;
    harness.autoSave[surface].length = 0;
    harness.timelapse[surface].length = 0;
    harness.persisted[surface].length = 0;
  }
  useExternalWriteStore.getState().clear();
  useInlineAiStore.getState().reset();
  useEditorSessionStore.getState().resetForProject();
  useUnplacedBeatsStore.setState({ sceneBeats: {} });
  useTreeStore.setState({
    nodes: [SCENE],
    scenes: [SCENE],
    activeSceneId: SCENE_ID,
    projectId: "project-1",
    nodePreviews: {},
    charCounts: {},
  });
  useProjectStore.setState({ currentProjectId: "project-1" });
});

afterEach(() => {
  cleanup();
  useTabStore.setState(useTabStore.getInitialState());
  vi.clearAllMocks();
});

async function openSplitPanes(node = SCENE) {
  const { id: nodeId } = node;
  const tab = {
    nodeId,
    contentType: "scene",
    isPreview: false,
  } as const;
  useTabStore.setState({
    tabs: [tab],
    secondaryTabs: [tab],
    activeTabId: nodeId,
    secondaryActiveTabId: nodeId,
    secondaryGroupOpen: true,
  });
  const view = render(
    <>
      <div data-testid="left-pane">
        <EditorPane
          nodeId={nodeId}
          contentType="scene"
          groupIndex={0}
          inputProjectionAuthority="workspace"
          onFocus={() => {}}
        />
      </div>
      <EditorPane
        nodeId={nodeId}
        contentType="scene"
        groupIndex={1}
        inputProjectionAuthority="workspace"
        onFocus={() => {}}
      />
    </>,
  );
  const [left, right] = harness.editors.tab;
  await waitFor(() => {
    expect(left.isEditable).toBe(true);
    expect(right.isEditable).toBe(true);
    expect(left.state.doc.textContent).toContain("alpha");
    expect(right.getJSON()).toEqual(left.getJSON());
    expect(
      getSplitSceneEditors(encodeDocumentKey({ ...DOCUMENT_KEY, id: nodeId })),
    ).toHaveLength(2);
  });
  return { view, left, right };
}

it("keeps the peer selection on an equal persisted document and advances its save version", async () => {
  const { left, right } = await openSplitPanes();
  const [leftSave, rightSave] = harness.autoSave.tab;
  act(() => {
    right.commands.insertContentAt(2, "右");
  });
  await waitFor(() => expect(left.getJSON()).toEqual(right.getJSON()));
  act(() => {
    left.commands.setTextSelection({ from: 2, to: 4 });
  });
  const before = left.state;
  const save = vi.mocked(saveEditorDocument);
  const savesBefore = save.mock.calls.length;
  await act(async () => rightSave.flush());
  expect(save.mock.calls.length).toBeGreaterThan(savesBefore);
  const rightResult = await save.mock.results.at(-1)?.value;
  expect(rightResult).toBeDefined();
  expect(left.state.doc).toBe(before.doc);
  expect(left.state.selection.eq(before.selection)).toBe(true);
  const savesAfterRight = save.mock.calls.length;
  act(() => {
    left.commands.insertContentAt(2, "左");
  });
  await act(async () => leftSave.flush());
  expect(save.mock.calls[savesAfterRight]?.[1].textContent).toContain("左");
  expect(save.mock.calls[savesAfterRight]?.[0].loadedVersion).toBe(
    rightResult?.binding.loadedVersion,
  );
});

it("cancels a split A/B adoption when its comparison closes during save", async () => {
  seedWritableProject();
  const { view, left } = await openSplitPanes();
  const pane = within(view.getByTestId("left-pane"));
  const before = left.state.doc;
  let finishSave!: () => void;
  const waiting = new Promise<void>((resolve) => {
    finishSave = resolve;
  });
  const save = vi.fn(() => waiting);
  const id = createEditorInstanceId();
  registerSaveHandler(DOCUMENT_KEY, id, save);
  try {
    fireEvent.click(pane.getByText("Open comparison"));
    fireEvent.click(await pane.findByText("Adopt result"));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(useInlineAiStore.getState().status).toBe("idle");
    fireEvent.click(pane.getByText("Close comparison"));
    expect(pane.queryByText("Adopt result")).toBeNull();
    await act(async () => {
      finishSave();
      expect(await harness.adoption).toBe(false);
    });
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(left.state.doc).toBe(before);
  } finally {
    finishSave();
    unregisterSaveHandler(DOCUMENT_KEY, id, save);
  }
});

it.each(["before adoption", "during preparation"])(
  "starts split A/B adoption when a save refreshes foreshadow versions %s",
  async (when) => {
    seedWritableProject();
    const marks = [
      {
        type: "foreshadowSetup",
        attrs: { setupId: "setup-1", foreshadowId: "f-1", baseVersion: 0 },
      },
      {
        type: "foreshadowPayoff",
        attrs: { foreshadowId: "f-1", baseVersion: 0 },
      },
    ];
    harness.sceneContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "alpha", marks }],
        },
      ],
    };
    const { view, left } = await openSplitPanes();
    const pane = within(view.getByTestId("left-pane"));
    act(() => {
      left.view.dispatch(left.state.tr.insertText("追", 1));
      left.commands.setTextSelection({ from: 1, to: 2 });
    });
    expect(useEditorSessionStore.getState().isDocumentDirty(DOCUMENT_KEY)).toBe(
      true,
    );
    fireEvent.click(pane.getByText("Open comparison"));
    const adopt = await pane.findByText("Adopt result");
    vi.mocked(saveEditorDocument).mockImplementationOnce(
      async (binding, doc) => ({
        binding: { ...binding, loadedVersion: 1 },
        persistedSceneBody: {
          contentJson: JSON.stringify(doc.toJSON()),
          contentVersion: 1,
          contentUpdatedAt: "2100-01-01T00:00:00.000Z",
          foreshadowRows: [
            {
              id: "f-1",
              projectId: "project-1",
              title: "伏線",
              intent: null,
              notes: null,
              payoffSceneId: SCENE_ID,
              payoffFromPos: 2,
              payoffToPos: 7,
              payoffConfirmed: false,
              abandoned: false,
              secret: false,
              loadBearing: null,
              version: 1,
              createdAt: new Date(0),
              updatedAt: new Date(0),
            },
          ],
        },
      }),
    );
    if (when === "before adoption") {
      await act(async () => harness.autoSave.tab[0].flush());
    }
    await act(async () => {
      fireEvent.click(adopt);
      await harness.adoption;
    });
    expect(left.state.doc.firstChild?.lastChild?.marks).toMatchObject(
      marks.map(({ attrs }) => ({ attrs: { ...attrs, baseVersion: 1 } })),
    );
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(useInlineAiStore.getState().activeEditor).toBe(left);
  },
);

// ノートも場面と同じ守りに入る（差分の間はもう片側を読むだけにする）。
it.each([
  ["Accept diff", "候補"],
  ["Reject diff", "alpha"],
])(
  "keeps the other note pane read-only while a diff is shown, then %s",
  async (action, ownerText) => {
    seedWritableProject();
    const note: TreeNodeData = {
      ...SCENE,
      id: "note-parity",
      nodeType: "note",
    };
    useTreeStore.setState({
      nodes: [note],
      scenes: [],
      activeSceneId: note.id,
    });
    harness.sceneContent = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "alpha" }] },
      ],
    };
    const { view, left, right } = await openSplitPanes(note);
    const leftSave = harness.autoSave.tab[0];
    const pane = within(view.getByTestId("left-pane"));
    act(() => {
      left.commands.setTextSelection({ from: 1, to: 6 });
    });
    fireEvent.click(pane.getByText("Open comparison"));
    fireEvent.click(await pane.findByText("Adopt result"));
    await waitFor(() =>
      expect(useInlineAiStore.getState()).toMatchObject({
        status: "diffShown",
        activeEditor: left,
      }),
    );

    act(() => {
      right.commands.insertContentAt(2, "右の追記");
    });
    expect(right.state.doc.textContent).toBe("alpha");

    fireEvent.click(pane.getByText(action));
    expect(useInlineAiStore.getState().status).toBe("idle");
    await act(async () => leftSave.flush());
    const save = vi.mocked(saveEditorDocument);
    expect(save.mock.calls.at(-1)?.[1].textContent).toBe(ownerText);

    // 差分が終われば、もう片側はまた打てる。
    act(() => {
      right.commands.setContent("<p>右で打てる</p>");
    });
    expect(right.state.doc.textContent).toBe("右で打てる");
  },
);

describe("Editor scene surface parity", () => {
  it("observes identical dirty, save, Timelapse, Beat, and preview results from a real transaction", async () => {
    const tab = await observeSurface("tab");

    useEditorSessionStore.getState().resetForProject();
    useUnplacedBeatsStore.setState({ sceneBeats: {} });
    useTreeStore.setState({ nodePreviews: {} });

    const linear = await observeSurface("linear");

    expect(tab).toEqual(linear);
    expect(tab).toMatchObject({
      dirtyBeforeSave: true,
      dirtyAfterSave: false,
      saveWasScheduled: true,
      timelapse: [
        expect.objectContaining({
          domain: "editor",
          opType: "doc.step",
          sceneId: SCENE_ID,
        }),
      ],
      unplacedBeats: [
        expect.objectContaining({
          id: "beat-1",
          content: [{ type: "text", text: "first beat" }],
        }),
      ],
      preview: {
        placed: null,
        unplaced: JSON.stringify(["first beat"]),
      },
    });
  });

  it("EditorPaneは別sceneのInline AIがdiffShownでもexact file-backed reloadを反映する", async () => {
    const fileScene: TreeNodeData = {
      ...SCENE,
      sourceUri: "file:///workspace/scene-parity.md",
    };
    harness.sceneContent = makeSceneContent("取り込み前の本文");
    useTreeStore.setState({
      nodes: [fileScene],
      scenes: [fileScene],
      activeSceneId: SCENE_ID,
    });
    const loadMock = vi.mocked(loadEditorDocument);

    render(
      <EditorPane
        nodeId={SCENE_ID}
        contentType="scene"
        groupIndex={0}
        onFocus={() => {}}
      />,
    );
    await waitFor(() => {
      expect(latestEditor("tab").state.doc.textContent).toContain(
        "取り込み前の本文",
      );
      expect(latestEditor("tab").isEditable).toBe(true);
    });
    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(loadMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "tree",
      id: SCENE_ID,
      storage: "file",
    });

    const otherSceneEditor = {} as TiptapEditor;
    act(() => {
      useInlineAiStore.getState().startGeneration({
        commandId: "other-scene-continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 0,
        abortController: new AbortController(),
        activeEditor: otherSceneEditor,
        activeEditorGroup: 1,
      });
      useInlineAiStore.getState().finishGeneration("other-scene-model");
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "tree",
        id: "different-scene",
        storage: "file",
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadMock).toHaveBeenCalledTimes(1);

    harness.sceneContent = makeSceneContent("外部エディタで書き換えた本文");
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "tree",
        id: SCENE_ID,
        storage: "file",
      });
    });

    await waitFor(() => {
      expect(latestEditor("tab").state.doc.textContent).toContain(
        "外部エディタで書き換えた本文",
      );
      expect(loadMock).toHaveBeenCalledTimes(2);
    });
    expect(useInlineAiStore.getState()).toMatchObject({
      status: "diffShown",
      activeEditor: otherSceneEditor,
      activeEditorGroup: 1,
    });
  });
});
