// @vitest-environment happy-dom
// 分割表示で同じ場面を左右に開いた時の回帰試験。
// (1) 版の古い側の live mirror が、保存済みの本文を画面と DB から消さない。
// (2) TabBar の linear のボタンは、保存できない本文がある間は分割のままにする。
// 実物のまま通す：EditorPane、TabBar、useAutoSave、saveEditorDocument、persistSceneBody、
// editorSaveRegistry、documentSaveCoordinator、mutationGate、sceneContentStore、tabStore。
// 偽物：scene の読み込みと native の IPC（版の検査は grimodex-db の scene_body.rs と同じ条件）。
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocumentTarget } from "./document/types";
import type { useAgentProseStaging } from "./inlineAi/useAgentProseStaging";

const SCENE_ID = "scene-split";
const OTHER_ID = "scene-other";
const PROJECT_ID = "project-1";

const SPLIT_KEY = {
  kind: "tree",
  id: SCENE_ID,
  storage: "database",
} as const;

const harness = vi.hoisted(() => ({
  editors: [] as TiptapEditor[],
  rows: {} as Record<
    string,
    { content: string; version: number; unplacedBeatsDoc?: string }
  >,
  /** 伏線の root と印の位置。版の照合は scene_body.rs と同じく位置が変わる時だけ。 */
  foreshadow: null as { version: number; from: number; to: number } | null,
  /** pane ごとの手動保存（Ctrl+S）。useEditorKeyboard の mock が控える。 */
  manualSaves: new Map<number, () => Promise<void>>(),
  /** この回数目より後の保存の IPC を止める。 */
  gate: null as { from: number; promise: Promise<void> } | null,
  saves: [] as {
    sceneId: string;
    baseVersion: number | undefined;
    text: string;
    ok: boolean;
  }[],
  toasts: [] as string[],
  /** 非 null の間、保存の IPC はこの promise の後に版を調べる。 */
  hold: null as Promise<void> | null,
  /** 止めた保存を全部流す。試験が途中で落ちても、次の試験へ持ち越さない。 */
  releases: [] as (() => void)[],
  requests: 0,
  autoSaveDelay: 200,
  loadBarrier: null as Promise<void> | null,
  loadRequests: 0,
  /** この回数目の保存の IPC だけを一時的な失敗にする（版は進めない）。 */
  failRequest: 0,
  /** pane ごとの「自分を残す」。リボンの mock が控える（editor instance の順）。 */
  keepMine: new Map<string, () => Promise<void>>(),
  /** pane ごとの本文の回数表（editors と同じ順）。 */
  lineages: [] as { current(): Record<string, number> | undefined }[],
  /** pane ごとの成功した保存の回数（editors と同じ順）。 */
  paneSaves: [] as number[],
  /** 成功した保存ごとの、DB の beat-1 の数（本文＋未配置）。 */
  beatTotals: [] as number[],
  /** 実物の useInlineAiDiff（editor ごと）。 */
  diffs: new Map<
    TiptapEditor,
    ReturnType<typeof import("./inlineAi/useInlineAiDiff").useInlineAiDiff>
  >(),
}));

// 作品の AI ポリシーは読み込まないので、本文の AI は許可されている扱いにする。
vi.mock("@/features/ai-policy/policyGuard", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/ai-policy/policyGuard")
  >()),
  blockIfPolicyOff: () => false,
  isAiFeatureBlockedByPolicy: () => false,
}));

vi.mock("@/features/editor/inlineAi/inlineAiApi", () => ({
  generateInlineAi: vi.fn(
    async (
      _command: unknown,
      _context: unknown,
      onChunk: (chunk: string) => void,
    ) => {
      onChunk("[AI]");
      return { stopReason: "end_turn", model: "test-model", promptText: "p" };
    },
  ),
}));

vi.mock("@/features/editor/document/splitLineage", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/editor/document/splitLineage")
    >();
  return {
    ...actual,
    createSplitLineage: (editorId: string) => {
      const lineage = actual.createSplitLineage(editorId);
      const pane = harness.lineages.push(lineage) - 1;
      harness.paneSaves[pane] = 0;
      const noteSaveResult = lineage.noteSaveResult;
      lineage.noteSaveResult = (ok) => {
        if (ok) harness.paneSaves[pane]! += 1;
        noteSaveResult(ok);
      };
      return lineage;
    },
  };
});

vi.mock("sonner", () => {
  const record = (message: unknown) => {
    harness.toasts.push(String(message));
  };
  const toast = Object.assign(record, {
    error: record,
    info: record,
    warning: record,
    success: record,
    message: record,
    loading: record,
    custom: () => {},
    dismiss: () => {},
  });
  return { toast, Toaster: () => null };
});

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  const { Editor } = await import("@tiptap/core");
  const { useEffect, useState } = await import("react");
  return {
    ...actual,
    useEditor: (config: Record<string, unknown>) => {
      const [editor] = useState(() => {
        const instance = new Editor(config as never);
        harness.editors.push(instance);
        return instance;
      });
      useEffect(() => () => editor.destroy(), [editor]);
      return editor;
    },
    EditorContent: () => null,
  };
});

vi.mock("@/features/editor/extensions", async () => {
  const [
    { default: StarterKit },
    { SceneBeatNode },
    { ForeshadowSetupMark },
    { ForeshadowPayoffMark },
    { AuthorshipMark },
    { GeneratedProseBlockNode },
  ] = await Promise.all([
    import("@tiptap/starter-kit"),
    import("@/features/editor/SceneBeatNode"),
    import("@/features/foreshadow/marks/ForeshadowSetupMark"),
    import("@/features/foreshadow/marks/ForeshadowPayoffMark"),
    import("@/features/attribution/AuthorshipMark"),
    import("@/features/editor/GeneratedProseBlockNode"),
  ]);
  return {
    getEditorExtensions: () => [
      StarterKit,
      SceneBeatNode,
      ForeshadowSetupMark,
      ForeshadowPayoffMark,
      AuthorshipMark,
      GeneratedProseBlockNode,
    ],
  };
});

vi.mock("@/features/revision/autoRevisionScheduler", () => ({
  scheduleAutoRevision: vi.fn(),
}));

vi.mock("@/features/editor/document/loadEditorDocument", () => ({
  targetFromTab: (contentType: string, id: string) =>
    contentType === "snippet"
      ? { kind: "snippet", id }
      : { kind: "tree", id, nodeType: "scene", storage: "database" },
  loadEditorDocument: vi.fn(
    async (target: Extract<EditorDocumentTarget, { kind: "tree" }>) => {
      const row = { ...harness.rows[target.id]! };
      harness.loadRequests += 1;
      if (harness.loadBarrier) await harness.loadBarrier;
      return {
        binding: { ...target, loadedVersion: row.version },
        content: JSON.parse(row.content),
        unplacedBeatsDoc: row.unplacedBeatsDoc ?? "[]",
        projectId: "project-1",
      };
    },
  ),
}));

vi.mock("@/features/editor/document/sceneSidecars", () => ({
  loadSceneSidecars: vi.fn(async () => ({
    authorshipSpans: [],
    foreshadowAnchors: [],
  })),
  applySceneSidecars: vi.fn(),
}));

// Grid の本物の書込みを通す試験だけが、場面の読み書きを差し替える。
vi.mock("@/features/tree/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/tree/api")>();
  return {
    ...actual,
    loadSceneFull: vi.fn(actual.loadSceneFull),
    saveSceneBeatsOnly: vi.fn(actual.saveSceneBeatsOnly),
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
    autoSaveDelay: harness.autoSaveDelay,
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
  useEditorKeyboard: (options: {
    paneRef: { current: HTMLElement | null };
    handleManualSave: () => Promise<void>;
  }) => {
    const group = options.paneRef.current
      ?.closest("[data-testid^='pane-']")
      ?.getAttribute("data-testid");
    if (group) {
      harness.manualSaves.set(Number(group.slice(5)), options.handleManualSave);
    }
  },
}));

vi.mock("@/features/editor/inlineAi/useAgentProseStaging", () => ({
  useAgentProseStaging: (
    editor: Parameters<typeof useAgentProseStaging>[0],
    _sceneId: Parameters<typeof useAgentProseStaging>[1],
    diff: Parameters<typeof useAgentProseStaging>[2],
  ) => {
    if (editor) harness.diffs.set(editor, diff as never);
    return {
      acceptWithStaging: diff.accept,
      rejectWithStaging: diff.rejectOrAbort,
    };
  },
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
  EditorPaneRibbon: (props: {
    editorInstanceId: string;
    onKeepExternalEdit: () => Promise<void>;
  }) => {
    harness.keepMine.set(props.editorInstanceId, props.onKeepExternalEdit);
    return null;
  },
}));
vi.mock("@/features/editor/EditorPaneViewport", () => ({
  EditorPaneViewport: () => <div data-testid="tab-editor-viewport" />,
}));
vi.mock("@/features/editor/EditorPaneStatusBar", () => ({
  EditorPaneStatusBar: ({
    isDirty,
    isSaving,
  }: {
    isDirty: boolean;
    isSaving: boolean;
  }) => (
    <div data-testid="status">
      {isSaving ? "saving" : isDirty ? "unsaved" : "saved"}
    </div>
  ),
}));
vi.mock("@/features/editor/EditorPaneOverlays", () => ({
  EditorPaneOverlays: () => null,
}));
vi.mock("@/features/editor/PhoneSceneMetaSheet", () => ({
  PhoneSceneMetaSheet: () => null,
}));
vi.mock("@/features/editor/SceneMetaPanel", () => ({
  SceneMetaPanel: () => null,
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
import { UnplacedBeatItem } from "./UnplacedBeatItem";
import { DndContext } from "@dnd-kit/core";
import { handOffSceneVersion } from "./sceneVersionHandoff";
import { addUnplacedBeatFromGrid } from "./beat/addUnplacedBeatFromGrid";
import { editUnplacedBeatFromGrid } from "./beat/editUnplacedBeatFromGrid";
import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import { isEditorComposing } from "./pendingForeshadowRefresh";
import { placeBeatAtEnd, unplaceBeat } from "./beat/beatOperations";
import { createEditorInstanceId } from "./document/documentKey";
import { isLineageWithin, type Lineage } from "./document/splitLineage";
import { areSplitInlineAiDocumentsEqual } from "./inlineAi/prepareSplitInlineAi";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import type { UnplacedBeat } from "./beat/unplacedBeatsStore";
import { resetPendingGuardThrottle } from "./inlineAi/pendingGuard";
import { TabBar } from "./TabBar";
import { createEditorInputScopeKey } from "./editorInputReady";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
  type PersistedPeerContext,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useTabStore } from "./tabStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useExternalWriteStore } from "../concurrency/externalWriteStore";
import { useProjectStore } from "../project/projectStore";
import { useTreeStore, type TreeNodeData } from "../tree/treeStore";

function node(id: string): TreeNodeData {
  return {
    id,
    projectId: PROJECT_ID,
    parentId: null,
    nodeType: "scene",
    title: id,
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
}

const paragraphDoc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

const textOf = (contentJson: string) =>
  (
    JSON.parse(contentJson) as {
      content: { content?: { text?: string }[] }[];
    }
  ).content
    .map((p) => (p.content ?? []).map((t) => t.text ?? "").join(""))
    .join("\n");

/** grimodex-db scene_body.rs と同じ：base_version があり version と違えば何も書かずに失敗。 */
function installBridge() {
  let seq = 0;
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "save_scene_body_bundle") {
        const payload = args!.payload as {
          sceneId: string;
          projectId: string;
          contentJson: string;
          baseVersion?: number;
          updatedAt: string;
          unplacedBeatsDoc: string;
          foreshadowSetups?: {
            foreshadowId: string;
            baseVersion: number;
            fromPos: number;
            toPos: number;
          }[];
        };
        harness.requests += 1;
        const request = harness.requests;
        if (harness.hold) await harness.hold;
        if (harness.gate && request >= harness.gate.from) {
          await harness.gate.promise;
        }
        if (request === harness.failRequest) {
          return { ok: false, error: "transient save failure" };
        }
        const row = harness.rows[payload.sceneId];
        const ok =
          !!row &&
          payload.projectId === PROJECT_ID &&
          (payload.baseVersion == null || payload.baseVersion === row.version);
        harness.saves.push({
          sceneId: payload.sceneId,
          baseVersion: payload.baseVersion,
          text: textOf(payload.contentJson),
          ok,
        });
        if (!ok) {
          return {
            ok: false,
            error: `scene content conflict or scene not found in project: ${payload.projectId} / ${payload.sceneId}`,
          };
        }
        const setup = payload.foreshadowSetups?.[0];
        const root = harness.foreshadow;
        const moved =
          !!setup &&
          !!root &&
          (setup.fromPos !== root.from || setup.toPos !== root.to);
        if (moved && setup.baseVersion !== root.version) {
          harness.saves.at(-1)!.ok = false;
          return {
            ok: false,
            error: `FORESHADOW_VERSION_MISMATCH: expected version ${setup.baseVersion}, found ${root.version}`,
          };
        }
        if (moved) {
          root.version += 1;
          root.from = setup.fromPos;
          root.to = setup.toPos;
        }
        row.content = payload.contentJson;
        row.unplacedBeatsDoc = payload.unplacedBeatsDoc;
        row.version += 1;
        const { placed, unplaced } = beatCounts();
        harness.beatTotals.push(placed + unplaced);
        return {
          ok: true,
          value: {
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            contentVersion: row.version,
            contentUpdatedAt: payload.updatedAt,
            foreshadowRows:
              setup && root
                ? [
                    {
                      id: setup.foreshadowId,
                      projectId: PROJECT_ID,
                      title: "fs",
                      version: root.version,
                      createdAt: 0,
                      updatedAt: 0,
                    },
                  ]
                : [],
            dbTransactionCount: 1,
          },
        };
      }
      if (cmd === "db_execute") return { ok: true, value: { rows: [] } };
      if (cmd === "timelapse_append_batch") {
        seq += 1;
        return { ok: true, value: { tailSequence: seq } };
      }
      return { ok: true, value: null };
    },
  };
}

/** SceneEditor.tsx と同じ形の配線（onFocus は active group と active scene を替えるだけ）。 */
function SplitHarness() {
  const primary = useTabStore((s) => s.activeTabId);
  const secondary = useTabStore((s) => s.secondaryActiveTabId);
  const open = useTabStore((s) => s.secondaryGroupOpen);
  const linear = useTabStore((s) => s.isLinearMode);
  const activeGroup = useTabStore((s) => s.activeGroupIndex);
  const scopeKey = createEditorInputScopeKey({
    projectId: PROJECT_ID,
    workspacePath: "/m4.gdx",
    workspaceOpenRevision: 1,
  });
  const pane = (group: 0 | 1, id: string) => (
    <div data-testid={`pane-${group}`}>
      <EditorPane
        nodeId={id}
        contentType="scene"
        groupIndex={group}
        inputProjectionAuthority="workspace"
        inputProjectionScopeKey={scopeKey}
        isForegroundInputProjection={activeGroup === group}
        onFocus={() => {
          useTabStore.getState().setActiveGroup(group);
          useTreeStore.getState().setActiveScene(id);
        }}
      />
    </div>
  );
  return (
    <>
      <TabBar groupIndex={0} />
      {!linear && primary && pane(0, primary)}
      {!linear && open && secondary && pane(1, secondary)}
    </>
  );
}

/** 不変条件：回数表が等しい 2 画面は、本文が等しい（伏線の baseVersion を除く）。 */
function expectEqualLineagesMeanEqualBodies() {
  const live = harness.editors
    .map((editor, i) => ({ editor, lineage: harness.lineages[i]?.current() }))
    .filter(({ editor, lineage }) => lineage && !editor.isDestroyed);
  for (const a of live) {
    for (const b of live) {
      const same =
        isLineageWithin(a.lineage!, b.lineage!) &&
        isLineageWithin(b.lineage!, a.lineage!);
      if (a === b || !same) continue;
      // editor ごとに schema が別なので、相手の schema に読み直して比べる。
      const other = a.editor.schema.nodeFromJSON(b.editor.getJSON());
      expect(areSplitInlineAiDocumentsEqual(a.editor.state.doc, other)).toBe(
        true,
      );
    }
  }
}

const sleep = async (ms: number) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  expectEqualLineagesMeanEqualBodies();
};

async function openSplit(
  options: { rightLater?: boolean; text?: string } = {},
) {
  const text = options.text ?? "start.";
  const tab = (nodeId: string) => ({
    nodeId,
    contentType: "scene" as const,
    isPreview: false,
  });
  useTabStore.setState({
    tabs: [tab(SCENE_ID)],
    secondaryTabs: [tab(SCENE_ID), tab(OTHER_ID)],
    activeTabId: SCENE_ID,
    secondaryActiveTabId: SCENE_ID,
    secondaryGroupOpen: !options.rightLater,
  });
  const view = render(<SplitHarness />);
  const loaded = async (index: number) => {
    await waitFor(() => {
      const editor = harness.editors[index]!;
      expect(editor.isEditable).toBe(true);
      expect(editor.state.doc.textContent).toBe(
        index === 0 ? text : harness.editors[0]!.state.doc.textContent,
      );
    });
    await sleep(50);
    return harness.editors[index]!;
  };
  const left = await loaded(0);
  const right = options.rightLater ? left : await loaded(1);
  const openRight = async () => {
    act(() => {
      useTabStore.setState({ secondaryGroupOpen: true });
    });
    await waitFor(() => {
      expect(harness.editors[1]?.isEditable).toBe(true);
      expect(harness.editors[1]!.state.doc.textContent).not.toBe("");
    });
    await sleep(80);
    return harness.editors[1]!;
  };
  return { view, left, right, openRight };
}

async function typeInSingle(editor: TiptapEditor, text: string) {
  act(() => {
    const end = editor.state.doc.firstChild!.nodeSize - 1;
    editor.commands.insertContentAt(end, text);
  });
  await sleep(60);
}

/** 利用者の移動に合わせて blur と focus の DOM event を出してから、末尾に打つ。 */
async function typeIn(editor: TiptapEditor, other: TiptapEditor, text: string) {
  await act(async () => {
    other.view.dom.dispatchEvent(new FocusEvent("blur"));
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
  });
  act(() => {
    const end = editor.state.doc.firstChild!.nodeSize - 1;
    editor.commands.insertContentAt(end, text);
  });
  // live mirror は rAF でまとめて適用する。
  await sleep(60);
}

const waitSaves = async (count: number) => {
  await waitFor(
    () => expect(harness.saves.length).toBeGreaterThanOrEqual(count),
    { timeout: 8_000 },
  );
  await sleep(60);
};

/** 以後の保存の IPC を、返した関数を呼ぶまで止める。 */
function holdSaves() {
  let release!: () => void;
  harness.hold = new Promise<void>((resolve) => {
    release = resolve;
    harness.releases.push(resolve);
  });
  return async () => {
    harness.hold = null;
    await act(async () => release());
  };
}

/** 右の失敗する保存も件数に入るので、左の保存は DB の本文で待つ。 */
const waitDbText = async (text: string) => {
  await waitFor(() => expect(dbText()).toBe(text), { timeout: 8_000 });
  await sleep(60);
};

/** 写し（rAF）を待たずに、左右の両方へ打つ。どちらも相手の打鍵を含まない。 */
async function typeTogether(
  left: TiptapEditor,
  right: TiptapEditor,
  leftText: string,
  rightText: string,
) {
  act(() => {
    left.commands.insertContentAt(
      left.state.doc.firstChild!.nodeSize - 1,
      leftText,
    );
    right.commands.insertContentAt(
      right.state.doc.firstChild!.nodeSize - 1,
      rightText,
    );
  });
  await sleep(60);
}

/**
 * 本当の食い違い：先の保存の前に左 → 右 → 左と移って打つ。未保存の画面は写しを
 * 無視するので自動では混ぜず、右の保存は古い版で拒まれる。
 */
async function reachConflict() {
  harness.autoSaveDelay = 600;
  const split = await openSplit();
  const { left, right } = split;
  await typeIn(left, right, "[L1]");
  await typeIn(right, left, "[R1]");
  await typeIn(left, right, "[L2]");
  expect(right.state.doc.textContent).toBe("start.[L1][R1]");
  expect(left.state.doc.textContent).toBe("start.[L1][L2]");
  await act(async () => {
    await harness.manualSaves.get(0)!();
  });
  await waitDbText("start.[L1][L2]");
  await waitFor(
    () => expect(harness.saves.filter((s) => !s.ok).length).toBeGreaterThan(0),
    { timeout: 8_000 },
  );
  return split;
}

const dbText = () => textOf(harness.rows[SCENE_ID]!.content);

function linearButton(view: ReturnType<typeof render>) {
  return view
    .getByTitle("editor.tabBar.linearMode")
    .querySelector("button") as HTMLButtonElement;
}

const BLOCKED_MESSAGE =
  /リニア表示に切り替えませんでした|Couldn't switch to linear view/;

beforeEach(() => {
  harness.editors.length = 0;
  harness.lineages.length = 0;
  harness.paneSaves.length = 0;
  harness.beatTotals.length = 0;
  harness.diffs.clear();
  harness.keepMine.clear();
  harness.saves.length = 0;
  harness.toasts.length = 0;
  harness.hold = null;
  harness.requests = 0;
  harness.failRequest = 0;
  harness.autoSaveDelay = 200;
  harness.loadBarrier = null;
  harness.loadRequests = 0;
  harness.foreshadow = null;
  harness.gate = null;
  harness.manualSaves.clear();
  harness.rows = {
    [SCENE_ID]: { content: paragraphDoc("start."), version: 0 },
    [OTHER_ID]: { content: paragraphDoc("other."), version: 0 },
  };
  installBridge();
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/m4.gdx", openRevision: 1 });
  useExternalWriteStore.getState().clear();
  useInlineAiStore.getState().reset();
  resetPendingGuardThrottle();
  useUnplacedBeatsStore.getState().resetForProject();
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useTreeStore.setState({
    nodes: [node(SCENE_ID), node(OTHER_ID)],
    scenes: [node(SCENE_ID), node(OTHER_ID)],
    activeSceneId: SCENE_ID,
    projectId: PROJECT_ID,
    nodePreviews: {},
    charCounts: {},
  });
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
});

afterEach(async () => {
  harness.hold = null;
  for (const release of harness.releases.splice(0)) release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  discardAllAutoSaves();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetDocumentSaveCoordinatorForTests();
  useTabStore.setState(useTabStore.getInitialState());
});

const gridBeats = (): UnplacedBeat[] => [
  {
    id: "grid-beat",
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text: "Grid" }],
  },
];

/** 本文から置き場へ戻したビートは、欄の schema に無いルビを持ち得る。 */
const rubyBeats: UnplacedBeat[] = [
  {
    id: "ruby-beat",
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } }],
  },
];

/** Grid の書込み：置き場と DB のビートを書き、版を 1 つ進めて引き継ぐ。 */
function writeFromGrid(beats: UnplacedBeat[]) {
  useUnplacedBeatsStore.getState().setBeats(SCENE_ID, beats, "load");
  harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(beats);
  harness.rows[SCENE_ID]!.version = 1;
  handOffSceneVersion(SCENE_ID, {
    from: 0,
    to: 1,
    unplacedBeatsDoc: JSON.stringify(beats),
  });
}

const NO_BEATS: UnplacedBeat[] = [];
/** 通常の表示の未配置ビートの欄（この土台では pane の中に描かれないので並べて描く）。 */
function BeatFields() {
  const beats = useUnplacedBeatsStore(
    (state) => state.sceneBeats[SCENE_ID] ?? NO_BEATS,
  );
  return (
    <DndContext>
      {beats.map((item) => (
        <UnplacedBeatItem
          key={item.id}
          sceneId={SCENE_ID}
          beat={item}
          mainEditor={null}
          setMentionPopup={() => {}}
        />
      ))}
    </DndContext>
  );
}

describe("分割表示の同じ場面：版の古い側の live mirror", () => {
  it("分割の反対側が読み込んでいる間の Grid の書込みは版を引き継がず、保存は Grid の分を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const { left, openRight } = await openSplit({ rightLater: true });
    let release!: () => void;
    harness.loadBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = harness.loadRequests;
    const opened = openRight();
    await waitFor(() => expect(harness.loadRequests).toBeGreaterThan(requests));
    const beats = gridBeats();
    act(() => writeFromGrid(beats));
    await act(async () => release());
    await opened;

    await typeInSingle(left, "[after-grid]");
    await act(async () => {
      await harness.manualSaves.get(0)!().catch(() => {});
    });

    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(
      JSON.stringify(beats),
    );
  }, 30_000);

  it("打った文を残して追いつかない欄がある間は版を引き継がず、欄の文で Grid の分を上書きしない", async () => {
    harness.autoSaveDelay = 60_000;
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(gridBeats());
    await openSplit({ rightLater: true });
    render(<BeatFields />);
    await act(async () => {});
    const field = harness.editors.at(-1)!;
    const typeInField = (value: string) =>
      act(async () => {
        field.commands.focus("end");
        field.commands.insertContent(value);
      });
    await typeInField("と打鍵");
    // 読込みで置き場が古い列に戻り、打った文は欄にだけ残る。
    await act(async () => {
      useUnplacedBeatsStore.getState().setBeats(SCENE_ID, gridBeats(), "load");
    });
    let doc = "";
    act(() => {
      const store = useUnplacedBeatsStore.getState();
      store.updateBeat(SCENE_ID, "grid-beat", {
        content: [{ type: "text", text: "Grid の直し" }],
      });
      doc = JSON.stringify(store.getBeats(SCENE_ID));
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = doc;
      harness.rows[SCENE_ID]!.version = 1;
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        unplacedBeatsDoc: doc,
      });
    });

    await typeInField("続き");
    await act(async () => {
      await harness.manualSaves.get(0)!().catch(() => {});
    });

    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(doc);
  }, 30_000);

  it.each([
    ["変換中", false],
    ["変換の確定の直後（欄が置き場へ書き戻す前）", true],
  ])(
    "欄の%sは、Grid が書いた版は引き継がず、欄の文で Grid の分を上書きしない",
    async (_label, endFirst) => {
      harness.autoSaveDelay = 60_000;
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(gridBeats());
      await openSplit({ rightLater: true });
      render(<BeatFields />);
      await act(async () => {});
      const field = harness.editors.at(-1)!;
      fireEvent.compositionStart(field.view.dom);
      expect(isEditorComposing(field)).toBe(true);
      await act(async () => {
        field.commands.focus("end");
        field.commands.insertContent("へんかん");
      });
      // Grid が置き場を直す。変換中の欄は追いつかない。
      let doc = "";
      await act(async () => {
        const store = useUnplacedBeatsStore.getState();
        store.updateBeat(SCENE_ID, "grid-beat", {
          content: [{ type: "text", text: "Grid の直し" }],
        });
        doc = JSON.stringify(store.getBeats(SCENE_ID));
        harness.rows[SCENE_ID]!.unplacedBeatsDoc = doc;
        harness.rows[SCENE_ID]!.version = 1;
      });
      if (endFirst) fireEvent.compositionEnd(field.view.dom);
      act(() =>
        handOffSceneVersion(SCENE_ID, {
          from: 0,
          to: 1,
          unplacedBeatsDoc: doc,
        }),
      );
      if (!endFirst) fireEvent.compositionEnd(field.view.dom);
      // 確定の後、欄は自分の文を置き場へ書き戻す。
      await sleep(60);
      await act(async () => {
        await harness.manualSaves.get(0)!().catch(() => {});
      });

      expect(harness.saves.at(-1)).toMatchObject({
        baseVersion: 0,
        ok: false,
      });
      expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(doc);
    },
    30_000,
  );

  it("通常表示で開いた欄は Grid の編集に追いつき、欄と本文に打って保存しても Grid の分が残る", async () => {
    harness.autoSaveDelay = 60_000;
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(gridBeats());
    const { left } = await openSplit({ rightLater: true });
    render(<BeatFields />);
    await act(async () => {});
    const field = harness.editors.at(-1)!;
    expect(field.getText()).toBe("Grid");

    // Grid の編集欄と同じ順：置き場を直し、DB に書き（待つ間に欄が追いつく）、版を引き継ぐ。
    let doc = "";
    act(() => {
      const store = useUnplacedBeatsStore.getState();
      store.updateBeat(SCENE_ID, "grid-beat", {
        content: [{ type: "text", text: "Grid の直し" }],
      });
      doc = JSON.stringify(store.getBeats(SCENE_ID));
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = doc;
      harness.rows[SCENE_ID]!.version = 1;
    });
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        unplacedBeatsDoc: doc,
      }),
    );
    await act(async () => {
      field.commands.focus("end");
      field.commands.insertContent("と欄の打鍵");
    });
    await typeInSingle(left, "[body]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });

    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
    expect(dbText()).toBe("start.[body]");
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toContain(
      "Grid の直しと欄の打鍵",
    );
  }, 30_000);

  it.each([
    ["読める中身だけ", []],
    ["欄が読めない中身（ルビ）のビートもある", rubyBeats],
  ])(
    "通常表示の欄（%s）を開いたまま Grid の本物の書込み（編集・追加・削除）を通すと、版を引き継いで保存できる",
    async (_label, others) => {
      harness.autoSaveDelay = 60_000;
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify([
        ...others,
        ...gridBeats(),
      ]);
      const { left } = await openSplit({ rightLater: true });
      render(<BeatFields />);
      await act(async () => {});
      const field = harness.editors.at(-1)!;
      const load = vi.mocked(loadSceneFull).getMockImplementation()!;
      const save = vi.mocked(saveSceneBeatsOnly).getMockImplementation()!;
      vi.mocked(loadSceneFull).mockImplementation(async () => {
        const row = harness.rows[SCENE_ID]!;
        return {
          content: row.content,
          unplacedBeatsDoc: row.unplacedBeatsDoc!,
          projectId: PROJECT_ID,
          version: row.version,
        };
      });
      vi.mocked(saveSceneBeatsOnly).mockImplementation(
        async (_sceneId, payload) => {
          // IPC の往復に当たる 1 task。欄が置き場に追いつく順は実物の React に任せる。
          await sleep(0);
          const row = harness.rows[SCENE_ID]!;
          expect(payload.baseVersion).toBe(row.version);
          row.unplacedBeatsDoc = payload.unplacedBeatsDoc;
          row.version += 1;
          return {
            unplacedBeatPreview: null,
            contentVersion: row.version,
            contentUpdatedAt: "2026-01-01T00:00:00.000Z",
          };
        },
      );
      const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      const actEnvironment = env.IS_REACT_ACT_ENVIRONMENT;
      env.IS_REACT_ACT_ENVIRONMENT = false;
      try {
        await editUnplacedBeatFromGrid(SCENE_ID, "grid-beat", "Grid の直し");
        expect(field.getText()).toBe("Grid の直し");
        await addUnplacedBeatFromGrid(SCENE_ID, "足したビート");
        await editUnplacedBeatFromGrid(SCENE_ID, "grid-beat", "");
      } finally {
        env.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
        vi.mocked(loadSceneFull).mockImplementation(load);
        vi.mocked(saveSceneBeatsOnly).mockImplementation(save);
      }

      await typeInSingle(left, "[body]");
      await act(async () => {
        await harness.manualSaves.get(0)!();
      });

      expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 3, ok: true });
      expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toContain(
        "足したビート",
      );
      expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).not.toContain(
        "Grid の直し",
      );
    },
    30_000,
  );

  it("読み込み中に Grid が書くと古い読込みは版を進めず、DB の追加を保つ", async () => {
    let release!: () => void;
    harness.loadBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    useTabStore.setState({
      tabs: [{ nodeId: SCENE_ID, contentType: "scene", isPreview: false }],
      secondaryTabs: [
        { nodeId: SCENE_ID, contentType: "scene", isPreview: false },
      ],
      activeTabId: SCENE_ID,
      secondaryActiveTabId: SCENE_ID,
      secondaryGroupOpen: false,
    });
    render(<SplitHarness />);
    await waitFor(() => expect(harness.loadRequests).toBeGreaterThan(0));
    const beats: UnplacedBeat[] = [
      {
        id: "grid-beat",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "Grid" }],
      },
    ];
    useUnplacedBeatsStore.getState().setBeats(SCENE_ID, beats, "load");
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(beats);
    harness.rows[SCENE_ID]!.version = 1;
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        unplacedBeatsDoc: JSON.stringify(beats),
      }),
    );
    await act(async () => release());
    await waitFor(() => expect(harness.editors[0]?.isEditable).toBe(true));
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE_ID)).toEqual([]);
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(
      JSON.stringify(beats),
    );
    await typeInSingle(harness.editors[0]!, "[after-grid]");
    await act(async () => {
      await harness.manualSaves.get(0)!().catch(() => {});
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(
      JSON.stringify(beats),
    );
  }, 30_000);

  it("通常表示は Grid のビートだけの版更新を引き継いで次の本文を保存する", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSplit();
    const beats: UnplacedBeat[] = [
      {
        id: "grid-beat",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "Grid" }],
      },
    ];
    useUnplacedBeatsStore.getState().setBeats(SCENE_ID, beats, "load");
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(beats);
    harness.rows[SCENE_ID]!.version = 1;
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        unplacedBeatsDoc: JSON.stringify(beats),
      }),
    );
    await typeInSingle(left, "[after-grid]");
    await act(async () => {
      await harness.manualSaves.get(0)!().catch(() => {});
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
    expect(dbText()).toBe("start.[after-grid]");
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(
      JSON.stringify(beats),
    );
  }, 30_000);

  it("通常表示に未保存の本文があっても版を引き継ぎ、本文と Grid の追加を保存する", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSplit();
    await typeInSingle(left, "[mine]");
    const beats = gridBeats();
    act(() => writeFromGrid(beats));
    expect(left.state.doc.textContent).toBe("start.[mine]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
    expect(dbText()).toBe("start.[mine]");
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toContain("grid-beat");
  }, 30_000);

  it("画面より新しい本文の上に Grid が書いた版は引き継がず、その本文を上書きしない", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSplit();
    // 画面が知らない本文の書込み（版 1）の上に、Grid が書く（版 2）。
    harness.rows[SCENE_ID]!.content = paragraphDoc("start.[other]");
    const beats = gridBeats();
    useUnplacedBeatsStore.getState().setBeats(SCENE_ID, beats, "load");
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(beats);
    harness.rows[SCENE_ID]!.version = 2;
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 1,
        to: 2,
        unplacedBeatsDoc: JSON.stringify(beats),
      }),
    );
    await typeInSingle(left, "[mine]");
    await act(async () => {
      await harness.manualSaves.get(0)!().catch(() => {});
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
    expect(dbText()).toBe("start.[other]");
  }, 30_000);

  it("本文のある引継ぎ（AI の自動反映）は版を進めず、反映された本文を上書きしない", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSplit();
    const beats = gridBeats();
    useUnplacedBeatsStore.getState().setBeats(SCENE_ID, beats, "load");
    harness.rows[SCENE_ID]!.content = paragraphDoc("start.[ai]");
    harness.rows[SCENE_ID]!.version = 1;
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        content: JSON.parse(paragraphDoc("start.[ai]")) as object,
        unplacedBeatsDoc: JSON.stringify(beats),
      }),
    );
    await typeInSingle(left, "[mine]");
    await act(async () => {
      await harness.manualSaves.get(0)!().catch(() => {});
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
    expect(dbText()).toBe("start.[ai]");
  }, 30_000);

  it("未配置ビート欄の未保存編集が Grid 通知で戻ったり、本文版を進めたりしない", async () => {
    const { left } = await openSplit();
    const local: UnplacedBeat[] = [
      {
        id: "beat",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "local" }],
      },
    ];
    const grid: UnplacedBeat[] = [
      {
        id: "beat",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "grid" }],
      },
    ];
    useUnplacedBeatsStore.getState().setBeats(SCENE_ID, local, "user");
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(grid);
    harness.rows[SCENE_ID]!.version = 1;
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        unplacedBeatsDoc: JSON.stringify(grid),
      }),
    );
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE_ID)).toEqual(local);
    await typeInSingle(left, "[after-grid]");
    await act(async () => {
      await harness.manualSaves.get(0)!().catch(() => {});
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
    expect(dbText()).toBe("start.");
  }, 30_000);

  it("IME 変換中でも本文を触らず版だけを引き継ぎ、変換確定後に保存できる", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSplit();
    fireEvent.compositionStart(left.view.dom);
    expect(isEditorComposing(left)).toBe(true);
    const beats: UnplacedBeat[] = [
      {
        id: "grid-beat",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "Grid" }],
      },
    ];
    useUnplacedBeatsStore.getState().setBeats(SCENE_ID, beats, "load");
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(beats);
    harness.rows[SCENE_ID]!.version = 1;
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        unplacedBeatsDoc: JSON.stringify(beats),
      }),
    );
    fireEvent.compositionEnd(left.view.dom);
    await typeInSingle(left, "[ime]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
    expect(dbText()).toBe("start.[ime]");
    expect(left.state.doc.textContent).toBe("start.[ime]");
  }, 30_000);

  it("同じ場面を開いた分割の両面が Grid の版通知を個別に引き継ぐ", async () => {
    const { left, right } = await openSplit();
    const beats: UnplacedBeat[] = [
      {
        id: "grid-beat",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "Grid" }],
      },
    ];
    useUnplacedBeatsStore.getState().setBeats(SCENE_ID, beats, "load");
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(beats);
    harness.rows[SCENE_ID]!.version = 1;
    act(() =>
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        unplacedBeatsDoc: JSON.stringify(beats),
      }),
    );
    await typeInSingle(left, "[left]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
    expect(right.state.doc.textContent).toBe("start.[left]");
    expect(left.state.doc.textContent).toBe("start.[left]");
  }, 30_000);

  it("衝突の後に右で打っても、左の保存済みの文は画面からも DB からも消えない", async () => {
    const { left, right } = await reachConflict();

    // 左は版が進んでいる。右の追記を左へ写さない。
    await typeIn(right, left, "[R2]");
    expect(left.state.doc.textContent).toBe("start.[L1][L2]");

    await typeIn(left, right, "[L3]");
    await waitDbText("start.[L1][L2][L3]");

    await typeIn(right, left, "[R3]");
    expect(left.state.doc.textContent).toBe("start.[L1][L2][L3]");

    await typeIn(left, right, "[L4]");
    await waitDbText("start.[L1][L2][L3][L4]");
    // 保存できていない右の文は右の画面に残る。
    expect(right.state.doc.textContent).toBe("start.[L1][R1][R2][R3]");
    // 本文が違う右の版は、左の保存の通知で進まない（右の保存は古い版のまま拒まれる）。
    const rightSaves = harness.saves.filter((s) => s.text.includes("[R"));
    expect(rightSaves.length).toBeGreaterThan(0);
    expect(rightSaves.map((s) => [s.baseVersion, s.ok])).toEqual(
      rightSaves.map(() => [0, false]),
    );
  }, 30_000);

  it("通常の写しは変わらない：左の保存の後に右で打つと、両方の文が残る", async () => {
    const { left, right } = await openSplit();
    await typeIn(left, right, "[L1]");
    expect(right.state.doc.textContent).toBe("start.[L1]");
    await waitSaves(1);
    await typeIn(right, left, "[R1]");
    expect(left.state.doc.textContent).toBe("start.[L1][R1]");
    await waitSaves(2);
    expect(harness.rows[SCENE_ID]!.version).toBe(2);
    expect(dbText()).toBe("start.[L1][R1]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);
});

describe("TabBar の linear のボタン：分割からは保存できてから切り替える", () => {
  it("右が保存できない時は分割のままにして知らせる", async () => {
    const { view, left, right } = await reachConflict();
    fireEvent.click(linearButton(view));
    await sleep(300);

    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(left.isDestroyed).toBe(false);
    expect(right.isDestroyed).toBe(false);
    expect(right.state.doc.textContent).toBe("start.[L1][R1]");
    expect(left.state.doc.textContent).toBe("start.[L1][L2]");
    expect(dbText()).toBe("start.[L1][L2]");
    await waitFor(() => expect(blockedToasts()).toHaveLength(1));
  }, 30_000);

  it("保存できる時は保存してから切り替える。待つ間の 2 回目の click は無視する", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left, right } = await openSplit();
    await typeIn(right, left, "[R1]");
    expect(harness.saves).toHaveLength(0);
    const release = holdSaves();

    fireEvent.click(linearButton(view));
    fireEvent.click(linearButton(view));
    await sleep(100);
    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(harness.requests).toBeGreaterThan(0);

    // 切り替わった瞬間までの要求は 1 回。切替えの後に、pane が外れる時の flush
    // （直接の保存では debounce の予約が残る）が 1 回だけ続く。2 回目の click を
    // 受け付けると、保存がもう 1 回増える。
    const requestsAtSwitch: number[] = [];
    const unsubscribe = useTabStore.subscribe((state, previous) => {
      if (state.isLinearMode && !previous.isLinearMode) {
        requestsAtSwitch.push(harness.requests);
      }
    });
    await release();
    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    await sleep(200);
    unsubscribe();
    expect(useTabStore.getState().isLinearMode).toBe(true);
    expect(requestsAtSwitch).toEqual([1]);
    expect(harness.requests).toBe(2);
    expect(dbText()).toBe("start.[R1]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("分割が無い時は今まで通り、その場で切り替える", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left, right } = await openSplit();
    act(() => {
      useTabStore.getState().closeSecondaryGroup();
    });
    expect(right.isDestroyed).toBe(true);
    act(() => {
      left.commands.insertContentAt(
        left.state.doc.firstChild!.nodeSize - 1,
        "[L1]",
      );
    });

    act(() => {
      fireEvent.click(linearButton(view));
    });
    expect(useTabStore.getState().isLinearMode).toBe(true);
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("保存の登録が無い詳細欄だけが未保存なら、止めずに切り替える", async () => {
    const { view } = await openSplit();
    // Codex や断片の小さい詳細欄と同じ形：保存の登録をせず、同じ項目に別の instance の
    // 未保存の印だけを立てる。
    act(() => {
      useEditorSessionStore
        .getState()
        .setDocumentDirty(
          { kind: "tree", id: SCENE_ID, storage: "database" },
          true,
          createEditorInstanceId("detail-field"),
        );
    });

    fireEvent.click(linearButton(view));
    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    expect(blockedToasts()).toEqual([]);
    expect(harness.requests).toBe(0);
  }, 30_000);

  it("AI の差分が pending の間は事前の保存をせず、今まで通り切り替える", async () => {
    const { view } = await openSplit();
    act(() => {
      useInlineAiStore.setState({ status: "diffShown" });
    });

    act(() => {
      fireEvent.click(linearButton(view));
    });
    expect(useTabStore.getState().isLinearMode).toBe(true);
    // pending の通知（既存の toggleLinearMode の守り）は出るが、保存失敗の通知は出ない。
    expect(harness.toasts.filter((m) => BLOCKED_MESSAGE.test(m))).toEqual([]);
    expect(harness.requests).toBe(0);
  }, 30_000);
});

/** 左だけが dirty の状態で linear を押し、左の保存の IPC を止めたまま返す。 */
async function clickLinearWhileLeftSaving() {
  harness.autoSaveDelay = 60_000;
  const split = await openSplit();
  await typeIn(split.left, split.right, "[L1]");
  const release = holdSaves();
  fireEvent.click(linearButton(split.view));
  await waitFor(() => expect(harness.requests).toBe(1));
  return { ...split, release };
}

const blockedToasts = () =>
  harness.toasts.filter((t) => BLOCKED_MESSAGE.test(t));

describe("TabBar の linear のボタン：保存を待つ間と、切り替えない状態", () => {
  it("待つ間に右で打った文も保存してから切り替える", async () => {
    const { left, right, release } = await clickLinearWhileLeftSaving();
    await typeIn(right, left, "[R1]");
    await release();

    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    await sleep(300);
    expect(dbText()).toBe("start.[L1][R1]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("待つ間に右で打った文が保存できない時は、分割のままにして文を残す", async () => {
    const { left, right, release } = await clickLinearWhileLeftSaving();
    await typeTogether(left, right, "[L2]", "[R1]");
    await release();
    await sleep(300);

    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(right.isDestroyed).toBe(false);
    expect(right.state.doc.textContent).toBe("start.[L1][R1]");
    expect(left.state.doc.textContent).toBe("start.[L1][L2]");
    expect(dbText()).toBe("start.[L1][L2]");
    await waitFor(() => expect(blockedToasts()).toHaveLength(1));
  }, 30_000);

  it("待つ間に打った分が保存し直せる時は、保存してから切り替える", async () => {
    const { left, right, release } = await clickLinearWhileLeftSaving();
    await typeIn(left, right, "[L2]");
    await release();

    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    await sleep(100);
    expect(dbText()).toBe("start.[L1][L2]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("保存し直しは 3 回まで。それでも未保存なら切り替えない", async () => {
    const first = await clickLinearWhileLeftSaving();
    const { left, right } = first;
    let release = first.release;
    for (let round = 1; round <= 3; round++) {
      await typeIn(left, right, `[+${round}]`);
      // 今の保存だけを通し、次の保存はまた止める。
      const released = release();
      release = holdSaves();
      await released;
      await sleep(150);
    }

    expect(harness.requests).toBe(3);
    expect(useTabStore.getState().isLinearMode).toBe(false);
    await waitFor(() => expect(blockedToasts()).toHaveLength(1));
    await release();
  }, 30_000);

  it("待つ間に AI の差分が pending になったら切り替えない", async () => {
    const { right, release } = await clickLinearWhileLeftSaving();
    act(() => {
      useInlineAiStore.setState({ status: "diffShown" });
    });
    await release();
    await sleep(300);

    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(right.isDestroyed).toBe(false);
    expect(harness.toasts).toHaveLength(1);
    expect(blockedToasts()).toEqual([]);
  }, 30_000);

  it("外部競合の表示中は事前の保存をせず、今まで通り切り替えない", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left, right } = await openSplit();
    await typeIn(left, right, "[L1]");
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: { kind: "tree", id: SCENE_ID, storage: "database" },
        sceneId: SCENE_ID,
        domain: "editor",
        opType: "doc.step",
        entityId: SCENE_ID,
      });
    });

    fireEvent.click(linearButton(view));
    await sleep(300);

    expect(harness.requests).toBe(0);
    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(blockedToasts()).toEqual([]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2 本目：未保存の受け手の版を、出発点が合う時だけ進める
// ---------------------------------------------------------------------------

const statusOf = (view: ReturnType<typeof render>, group: 0 | 1) =>
  view.getByTestId(`pane-${group}`).querySelector('[data-testid="status"]')!
    .textContent;

/** 両方の画面が保存済みになるまで待つ。 */
const waitAllSaved = async (view: ReturnType<typeof render>) => {
  await waitFor(
    () => {
      expect([statusOf(view, 0), statusOf(view, 1)]).toEqual([
        "saved",
        "saved",
      ]);
    },
    { timeout: 8_000 },
  );
  await sleep(300);
};

const expectBothKept = (
  split: { left: TiptapEditor; right: TiptapEditor },
  text: string,
) => {
  expect(dbText()).toBe(text);
  expect(split.left.state.doc.textContent).toBe(text);
  expect(split.right.state.doc.textContent).toBe(text);
};

const failedSaves = () => harness.saves.filter((s) => !s.ok);

describe("分割表示の同じ場面：左で打って右で打つ", () => {
  it("保存の前に左 → 右と打つと、両方の文が保存される", async () => {
    const split = await openSplit();
    await typeIn(split.left, split.right, "[L1]");
    await typeIn(split.right, split.left, "[R1]");
    await sleep(900);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expectBothKept(split, "start.[L1][R1]");
    expect(harness.toasts).toEqual([]);

    // その後に左へ戻って打っても食い違わない。
    await typeIn(split.left, split.right, "[L2]");
    await sleep(600);
    await waitAllSaved(split.view);
    expectBothKept(split, "start.[L1][R1][L2]");
    expect(failedSaves()).toEqual([]);
  }, 30_000);

  it("左の保存の応答待ちに右で打つと、両方の文が保存される", async () => {
    const split = await openSplit();
    const release = holdSaves();
    await typeIn(split.left, split.right, "[L1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeIn(split.right, split.left, "[R1]");
    await sleep(300);
    await release();
    await sleep(900);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expectBothKept(split, "start.[L1][R1]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("左の保存が済んでも、右の保存の前に左へ戻って打つと衝突する（混ぜない）", async () => {
    let release!: () => void;
    const split = await openSplit();
    harness.gate = {
      from: 2,
      promise: new Promise<void>((resolve) => {
        release = resolve;
        harness.releases.push(resolve);
      }),
    };
    await typeIn(split.left, split.right, "[L1]");
    await typeIn(split.right, split.left, "[R1]");
    await waitFor(() => expect(harness.requests).toBe(2), { timeout: 8_000 });
    await sleep(100);
    expect(statusOf(split.view, 0)).toBe("saved");
    expect(split.left.state.doc.textContent).toBe("start.[L1]");
    await typeIn(split.left, split.right, "[L2]");
    harness.gate = null;
    await act(async () => release());
    await waitFor(() => expect(failedSaves().length).toBeGreaterThan(0), {
      timeout: 8_000,
    });
    await sleep(300);

    expect(dbText()).toBe("start.[L1][R1]");
    expect(split.left.state.doc.textContent).toBe("start.[L1][L2]");
    expect(split.right.state.doc.textContent).toBe("start.[L1][R1]");
    expect(statusOf(split.view, 0)).not.toBe("saved");
    expect(harness.toasts.length).toBeGreaterThan(0);
  }, 30_000);

  it("左が保存中にもう一度打ってから右へ移っても、両方の文が保存される", async () => {
    const split = await openSplit();
    const release = holdSaves();
    await typeIn(split.left, split.right, "[L1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeIn(split.left, split.right, "[L2]");
    await typeIn(split.right, split.left, "[R1]");
    await sleep(300);
    await release();
    await sleep(1200);

    await waitAllSaved(split.view);
    expectBothKept(split, "start.[L1][L2][R1]");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("左が未保存（保存の前）の間に右を開いて打つと、両方の文が保存される", async () => {
    harness.autoSaveDelay = 800;
    const split = await openSplit({ rightLater: true });
    await typeInSingle(split.left, "[L1]");
    const right = await split.openRight();
    await typeIn(right, split.left, "[R1]");
    await sleep(1500);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expectBothKept({ left: split.left, right }, "start.[L1][R1]");
  }, 30_000);

  it("左の保存の応答待ちの間に右を開いて打つと、両方の文が保存される", async () => {
    const split = await openSplit({ rightLater: true });
    const release = holdSaves();
    await typeInSingle(split.left, "[L1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    const right = await split.openRight();
    await typeIn(right, split.left, "[R1]");
    await sleep(300);
    await release();
    await sleep(900);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expectBothKept({ left: split.left, right }, "start.[L1][R1]");
  }, 30_000);

  it("右で打った直後に右を保存（Ctrl+S）しても、左も保存できる", async () => {
    harness.autoSaveDelay = 1200;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[L1]");
    await typeIn(split.right, split.left, "[R1]");
    await act(async () => {
      await harness.manualSaves.get(1)!().catch(() => {});
    });
    expect(harness.saves[0]).toMatchObject({
      text: "start.[L1][R1]",
      ok: true,
    });
    await sleep(1800);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expectBothKept(split, "start.[L1][R1]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("右で打った直後に右を閉じても、左も保存できる", async () => {
    harness.autoSaveDelay = 1200;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[L1]");
    await typeIn(split.right, split.left, "[R1]");
    await act(async () => {
      useTabStore.getState().closeSecondaryGroup();
    });
    await sleep(2000);

    expect(failedSaves()).toEqual([]);
    expect(statusOf(split.view, 0)).toBe("saved");
    expect(dbText()).toBe("start.[L1][R1]");
    expect(split.left.state.doc.textContent).toBe("start.[L1][R1]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("右 → 左の順で打ってから linear のボタンを押すと、両方保存して切り替わる", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.right, split.left, "[R1]");
    await typeIn(split.left, split.right, "[L1]");
    fireEvent.click(linearButton(split.view));

    await waitFor(
      () => expect(useTabStore.getState().isLinearMode).toBe(true),
      { timeout: 4_000 },
    );
    // 外れた pane の flush が済むまで待ってから、通知を見る。
    await sleep(400);
    expect(dbText()).toBe("start.[R1][L1]");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);
});

const foreshadowDoc = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "start." },
        {
          type: "text",
          text: "mark",
          marks: [
            {
              type: "foreshadowSetup",
              attrs: { setupId: "s1", foreshadowId: "f1", baseVersion: 1 },
            },
          ],
        },
      ],
    },
  ],
});

/** 伏線の印（"mark"）より前（段落の先頭）に打つ。 */
async function typeAtStart(
  editor: TiptapEditor,
  other: TiptapEditor,
  text: string,
) {
  await act(async () => {
    other.view.dom.dispatchEvent(new FocusEvent("blur"));
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
  });
  act(() => {
    editor.commands.insertContentAt(1, text);
  });
  await sleep(60);
}

describe("分割表示の同じ場面：伏線の印がある場面で、印より前で打つ", () => {
  const open = () => {
    harness.rows[SCENE_ID] = { content: foreshadowDoc, version: 0 };
    harness.foreshadow = { version: 1, from: 7, to: 11 };
    return openSplit({ text: "start.mark" });
  };

  it("保存の前に左 → 右と打つと、両方の文が保存される", async () => {
    const split = await open();
    await typeAtStart(split.left, split.right, "[L1]");
    await typeAtStart(split.right, split.left, "[R1]");
    await sleep(900);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expectBothKept(split, "[R1][L1]start.mark");

    await typeAtStart(split.left, split.right, "[L2]");
    await sleep(600);
    await waitAllSaved(split.view);
    expectBothKept(split, "[L2][R1][L1]start.mark");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("左の保存の後に右で打っても、右の保存は伏線の版で拒まれない", async () => {
    const split = await open();
    await typeAtStart(split.left, split.right, "[L1]");
    await sleep(600);
    await waitAllSaved(split.view);
    await typeAtStart(split.right, split.left, "[R1]");
    await sleep(600);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expectBothKept(split, "[R1][L1]start.mark");
    expect(harness.toasts).toEqual([]);
  }, 30_000);
});

const BEAT = {
  id: "beat-1",
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "beat" }],
};

const addBeat = () =>
  act(() => {
    useUnplacedBeatsStore.getState().addBeat(SCENE_ID, BEAT);
  });

/** DB の本文と未配置にある beat-1 の数。 */
function beatCounts() {
  const row = harness.rows[SCENE_ID]!;
  const placed = (
    JSON.parse(row.content) as {
      content: { type: string; attrs?: { id?: string } }[];
    }
  ).content.filter(
    (n) => n.type === "sceneBeat" && n.attrs?.id === BEAT.id,
  ).length;
  const unplaced = (
    JSON.parse(row.unplacedBeatsDoc ?? "[]") as { id: string }[]
  ).filter((b) => b.id === BEAT.id).length;
  return { placed, unplaced };
}

/** 成功した保存のたびに、DB の beat-1 は本文と未配置を合わせてちょうど 1。 */
function expectOneBeatPerSave() {
  expect(harness.beatTotals.length).toBeGreaterThan(0);
  expect(harness.beatTotals).toEqual(harness.beatTotals.map(() => 1));
}

describe("分割表示の同じ場面：未配置ビート", () => {
  it("未配置ビートだけの変更は両方の画面で保存でき、linear にも切り替わる", async () => {
    const split = await openSplit();
    addBeat();
    await sleep(900);

    expect(failedSaves()).toEqual([]);
    await waitAllSaved(split.view);
    expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
    expect(harness.toasts).toEqual([]);

    fireEvent.click(linearButton(split.view));
    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("片方の 2 本目の保存を止める間に反対側で打っても、両方保存できる", async () => {
    const split = await openSplit();
    let release!: () => void;
    harness.gate = {
      from: 2,
      promise: new Promise<void>((resolve) => {
        release = resolve;
        harness.releases.push(resolve);
      }),
    };
    addBeat();
    await waitFor(() => expect(harness.requests).toBe(2), { timeout: 8_000 });
    await sleep(60);
    const rightIsSaving = statusOf(split.view, 1) === "saving";
    const [a, b] = rightIsSaving
      ? [split.left, split.right]
      : [split.right, split.left];
    await typeIn(a, b, "[A1]");
    harness.gate = null;
    await act(async () => release());
    await sleep(900);
    await typeIn(a, b, "[A2]");
    await sleep(900);

    await waitAllSaved(split.view);
    expectBothKept(split, "start.[A1][A2]");
    expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
    expect(failedSaves()).toEqual([]);
  }, 30_000);

  it("autosave の前に打っても、両方保存できる", async () => {
    const split = await openSplit();
    addBeat();
    await typeIn(split.left, split.right, "[A1]");
    await sleep(900);
    await typeIn(split.left, split.right, "[A2]");
    await sleep(900);

    await waitAllSaved(split.view);
    expectBothKept(split, "start.[A1][A2]");
    expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("左の保存中にビートを足して左で打ち続けても、右の画面が追いつく", async () => {
    const split = await openSplit();
    const release = holdSaves();
    await typeIn(split.left, split.right, "[L1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    addBeat();
    await typeIn(split.left, split.right, "[L2]");
    await sleep(300);
    await release();
    await sleep(1200);

    // 左の追従の保存は、直前に保存した本文を出発点として通知する。
    await waitAllSaved(split.view);
    expectBothKept(split, "start.[L1][L2]");
    expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
  }, 30_000);

  it.each([0, 1] as const)(
    "pane %i で未配置から本文へ置くと、両方保存でき、ビートはちょうど 1 回",
    async (group) => {
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify([BEAT]);
      const split = await openSplit();
      const editor = group === 0 ? split.left : split.right;
      act(() => {
        expect(placeBeatAtEnd(editor, SCENE_ID, BEAT)).toBe(true);
      });
      await sleep(1200);

      await waitAllSaved(split.view);
      expect(beatCounts()).toEqual({ placed: 1, unplaced: 0 });
      expectOneBeatPerSave();
      expect(failedSaves()).toEqual([]);
      expect(split.right.getJSON()).toEqual(split.left.getJSON());
      expect(harness.toasts).toEqual([]);
    },
    30_000,
  );

  it.each([0, 1] as const)(
    "pane %i で本文から未配置へ戻すと、両方保存でき、ビートはちょうど 1 回",
    async (group) => {
      harness.rows[SCENE_ID]!.content = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "start." }],
          },
          {
            type: "sceneBeat",
            attrs: {
              id: BEAT.id,
              beatType: "free",
              pov: null,
              collapsed: false,
            },
            content: BEAT.content,
          },
        ],
      });
      // 読込み時の配置ビートの preview の埋め戻しは、この試験の対象ではない。
      useTreeStore.setState({
        nodePreviews: { [SCENE_ID]: { placed: "[]", unplaced: null } },
      });
      const split = await openSplit({ text: "start.beat" });
      const editor = group === 0 ? split.left : split.right;
      act(() => {
        expect(unplaceBeat(editor, BEAT.id, SCENE_ID)).toBe(true);
      });
      await sleep(1200);

      await waitAllSaved(split.view);
      expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
      expectOneBeatPerSave();
      expect(failedSaves()).toEqual([]);
      expect(split.right.getJSON()).toEqual(split.left.getJSON());
      expect(harness.toasts).toEqual([]);
    },
    30_000,
  );
});

describe("分割表示の同じ場面：相手の打った文を消してから打つ順", () => {
  /** 利用者の移動に合わせて blur と focus を出してから、指定の文字列を消す。 */
  async function deleteIn(
    editor: TiptapEditor,
    other: TiptapEditor,
    text: string,
  ) {
    await act(async () => {
      other.view.dom.dispatchEvent(new FocusEvent("blur"));
      editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    });
    act(() => {
      const from = editor.state.doc.firstChild!.textContent.indexOf(text) + 1;
      expect(from).toBeGreaterThan(0);
      editor.commands.deleteRange({ from, to: from + text.length });
    });
    await sleep(60);
  }

  it.each([0, 1] as const)(
    "左で打つ → 右で消す → 左で打つと衝突し、pane %i を先に保存しても黙って上書きしない",
    async (first) => {
      harness.autoSaveDelay = 3_000;
      const split = await openSplit();
      await typeIn(split.left, split.right, "[A]");
      await deleteIn(split.right, split.left, "[A]");
      await typeIn(split.left, split.right, "[C]");
      await act(async () => {
        await harness.manualSaves.get(first)!();
      });
      await waitFor(() => expect(failedSaves().length).toBeGreaterThan(0), {
        timeout: 8_000,
      });
      await sleep(300);

      const bodies = ["start.[A][C]", "start."] as const;
      expect(harness.saves[0]).toMatchObject({ text: bodies[first], ok: true });
      expect(dbText()).toBe(bodies[first]);
      expect(harness.saves.filter((s) => s.ok)).toHaveLength(1);
      expect(split.left.state.doc.textContent).toBe(bodies[0]);
      expect(split.right.state.doc.textContent).toBe(bodies[1]);
      expect(statusOf(split.view, first === 0 ? 1 : 0)).not.toBe("saved");
      expect(harness.toasts.length).toBeGreaterThan(0);
    },
    30_000,
  );

  it.each([0, 1] as const)(
    "左で打つ → 右で消すだけで、pane %i を先に保存しても、消した文は戻らない",
    async (first) => {
      harness.autoSaveDelay = 3_000;
      const split = await openSplit();
      await typeIn(split.left, split.right, "[A]");
      await deleteIn(split.right, split.left, "[A]");
      await act(async () => {
        await harness.manualSaves.get(first)!();
      });
      await sleep(4_000);

      await waitAllSaved(split.view);
      expectBothKept(split, "start.");
      expect(failedSaves()).toEqual([]);
      expect(harness.toasts).toEqual([]);
    },
    30_000,
  );
});

const paneOf =
  (split: { left: TiptapEditor; right: TiptapEditor }) => (group: 0 | 1) =>
    group === 0
      ? ([split.left, split.right] as const)
      : ([split.right, split.left] as const);

/** 写し（rAF）を、返した関数を呼ぶまで止める。 */
function holdMirrorFrames() {
  const real = globalThis.requestAnimationFrame;
  const held: FrameRequestCallback[] = [];
  vi.stubGlobal(
    "requestAnimationFrame",
    (callback: FrameRequestCallback) => -held.push(callback),
  );
  // 試験が途中で落ちても、止めた rAF を次の試験へ持ち越さない。
  harness.releases.push(() => vi.stubGlobal("requestAnimationFrame", real));
  return async () => {
    vi.stubGlobal("requestAnimationFrame", real);
    act(() => {
      for (const callback of held) real(callback);
    });
    await sleep(100);
  };
}

/** 保存の失敗が無く、両方の画面と DB が同じ本文で保存済み。 */
const expectCleanResult = async (
  split: Awaited<ReturnType<typeof openSplit>>,
  text: string,
) => {
  await waitAllSaved(split.view);
  expectBothKept(split, text);
  expect(failedSaves()).toEqual([]);
  expect(harness.toasts).toEqual([]);
};

describe("分割表示の同じ場面：未配置ビートの変更をはさむ", () => {
  it.each([
    [0, 0],
    [0, 1],
    [1, 0],
    [1, 1],
  ] as const)(
    "pane %i で打つ → 未配置ビートを変える → pane %i で打つ",
    async (first, second) => {
      harness.autoSaveDelay = 600;
      const split = await openSplit();
      const pane = paneOf(split);
      await typeIn(...pane(first), "[A]");
      addBeat();
      await typeIn(...pane(second), "[B]");
      await sleep(1_500);

      await expectCleanResult(split, "start.[A][B]");
      expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
      expectOneBeatPerSave();
    },
    30_000,
  );

  const placedStart = JSON.stringify({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "start." }] },
      {
        type: "sceneBeat",
        attrs: { id: BEAT.id, beatType: "free", pov: null, collapsed: false },
        content: BEAT.content,
      },
    ],
  });

  const directions = {
    place: {
      name: "未配置から本文へ置く",
      result: { placed: 1, unplaced: 0 },
      move: (editor: TiptapEditor) => placeBeatAtEnd(editor, SCENE_ID, BEAT),
    },
    unplace: {
      name: "本文から未配置へ戻す",
      result: { placed: 0, unplaced: 1 },
      move: (editor: TiptapEditor) => unplaceBeat(editor, BEAT.id, SCENE_ID),
    },
  } as const;

  /** pane typist で打ち、（saved なら保存を待ってから）pane group でビートを移す。 */
  async function typeThenMove(
    direction: keyof typeof directions,
    typist: 0 | 1,
    group: 0 | 1,
    saved: boolean,
  ) {
    if (direction === "place") {
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify([BEAT]);
    } else {
      harness.rows[SCENE_ID]!.content = placedStart;
      useTreeStore.setState({
        nodePreviews: { [SCENE_ID]: { placed: "[]", unplaced: null } },
      });
    }
    const split = await openSplit({
      text: direction === "place" ? "start." : "start.beat",
    });
    const pane = paneOf(split);
    await typeIn(...pane(typist), "[A]");
    if (saved) await waitAllSaved(split.view);
    else await sleep(100);
    const [editor, other] = pane(group);
    await act(async () => {
      other.view.dom.dispatchEvent(new FocusEvent("blur"));
      editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    });
    act(() => {
      expect(directions[direction].move(editor)).toBe(true);
    });
    await sleep(60);
    return split;
  }

  const expectMoved = async (
    split: Awaited<ReturnType<typeof openSplit>>,
    direction: keyof typeof directions,
  ) => {
    await waitAllSaved(split.view);
    expect(beatCounts()).toEqual(directions[direction].result);
    expect(dbText()).toContain("start.[A]");
    expect(failedSaves()).toEqual([]);
    expect(split.right.getJSON()).toEqual(split.left.getJSON());
    expect(split.left.getJSON()).toEqual(
      JSON.parse(harness.rows[SCENE_ID]!.content),
    );
    expect(harness.toasts).toEqual([]);
  };

  describe.each(["place", "unplace"] as const)("%s", (direction) => {
    it.each([
      [0, 0, false],
      [1, 1, false],
      [0, 0, true],
      [0, 1, true],
      [1, 0, true],
      [1, 1, true],
    ] as const)(
      "pane %i で打つ → pane %i でビートを移す（打った分は保存済み=%s）：保存のたびに 1 個",
      async (typist, group, saved) => {
        harness.autoSaveDelay = 600;
        const split = await typeThenMove(direction, typist, group, saved);
        await sleep(1_500);

        await expectMoved(split, direction);
        expectOneBeatPerSave();
      },
      30_000,
    );

    /**
     * 現状の固定（残る穴）。打った側は本文を自分で変えて未保存なので写しを受けない。
     * その側が先に保存すると、DB のビートは一時的に 0 個か 2 個になる。移した側の保存で戻る。
     */
    it.each([
      [0, 1],
      [1, 0],
    ] as const)(
      "現状：pane %i で打って未保存のまま pane %i で移し、打った側が先に保存すると 1 個でない",
      async (typist, group) => {
        harness.autoSaveDelay = 60_000;
        const split = await typeThenMove(direction, typist, group, false);
        await act(async () => {
          await harness.manualSaves.get(typist)!();
        });
        expect(harness.beatTotals).toEqual([direction === "place" ? 0 : 2]);
        await act(async () => {
          await harness.manualSaves.get(group)!();
        });

        await expectMoved(split, direction);
        expect(harness.beatTotals.at(-1)).toBe(1);
      },
      30_000,
    );
  });

  /**
   * 現状の固定（残る穴）。上の順で、移した側の保存の前に打った側へ戻って打つと衝突し、
   * 置いたビートは DB のどちらにも無いまま、移した側の画面にだけ残る。
   */
  it("現状：打った側が先に保存し、戻って打ってまた先に保存すると、置いたビートは DB に残らない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await typeThenMove("place", 0, 1, false);
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await typeIn(split.left, split.right, "[B]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await act(async () => {
      await harness.manualSaves.get(1)!().catch(() => {});
    });
    await sleep(100);

    expect(beatCounts()).toEqual({ placed: 0, unplaced: 0 });
    expect(failedSaves()).toHaveLength(1);
    expect(split.right.state.doc.textContent).toBe("start.[A]beat");
    expect(statusOf(split.view, 1)).not.toBe("saved");
  }, 30_000);
});

describe("分割表示の同じ場面：受け手の保存の応答待ちに写しが届く", () => {
  it("右の保存中に左で打っても、右は DB に無い本文を持って「保存済み」にならない", async () => {
    const split = await openSplit();
    const releaseFirst = holdSaves();
    await typeIn(split.right, split.left, "[R]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeIn(split.left, split.right, "[L]");
    expect(split.right.state.doc.textContent).toBe("start.[R]");
    // 1 本目の応答だけを通し、後の保存は止めたままにする。
    const first = releaseFirst();
    const releaseRest = holdSaves();
    await first;
    await sleep(400);

    // 本文を自分で変えた右は左の写しを受けないので、保存した本文のまま「保存済み」になる。
    expect(dbText()).toBe("start.[R]");
    expect(split.right.state.doc.textContent).toBe("start.[R]");
    expect(statusOf(split.view, 1)).toBe("saved");
    await releaseRest();
    await sleep(900);
    await expectCleanResult(split, "start.[R][L]");
  }, 30_000);

  it("ビートだけの右が保存中に写しを受けたら、その保存で「保存済み」にしない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    addBeat();
    const release = holdSaves();
    let saving!: Promise<void>;
    await act(async () => {
      saving = harness.manualSaves.get(1)!();
    });
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeIn(split.left, split.right, "[L]");
    expect(split.right.state.doc.textContent).toBe("start.[L]");
    await release();
    await act(async () => {
      await saving;
    });
    await sleep(100);

    expect(dbText()).toBe("start.");
    expect(statusOf(split.view, 1)).toBe("unsaved");
    await act(async () => {
      await harness.manualSaves.get(1)!();
    });
    await sleep(100);
    expect(dbText()).toBe("start.[L]");
    expect(failedSaves()).toEqual([]);
  }, 30_000);

  it("右の保存が一時的に失敗した後、左の保存で版が進んだら保存し直す", async () => {
    harness.autoSaveDelay = 1_500;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[L]");
    await typeIn(split.right, split.left, "[R]");
    harness.failRequest = 1;
    await act(async () => {
      await harness.manualSaves.get(1)!().catch(() => {});
    });
    expect(failedSaves()).toEqual([]);
    harness.failRequest = 0;
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await sleep(2_500);

    await waitAllSaved(split.view);
    expectBothKept(split, "start.[L][R]");
  }, 30_000);
});

describe("分割表示の同じ場面：保存をまたいで 左 → 右 → 左 → 右（伏線の印あり）", () => {
  // 打った画面の保存が済む前に相手の画面へ戻って打つと衝突するのが今の動き（上の
  // 「右の保存の前に左へ戻って打つと衝突する」が固定）なので、毎回保存が済んでから次を打つ。
  it("毎回の保存が済んでから反対側で打つと、伏線の版で拒まれない", async () => {
    harness.rows[SCENE_ID] = { content: foreshadowDoc, version: 0 };
    harness.foreshadow = { version: 1, from: 7, to: 11 };
    const split = await openSplit({ text: "start.mark" });
    const panes = [split.left, split.right] as const;
    const turns = [
      [0, "[1]"],
      [1, "[2]"],
      [0, "[3]"],
      [1, "[4]"],
    ] as const;
    let text = "start.mark";
    for (const [group, added] of turns) {
      const before = harness.paneSaves[group]!;
      await typeAtStart(panes[group], panes[group === 0 ? 1 : 0], added);
      text = added + text;
      // 版を取り込んだ相手の画面ももう 1 回保存するので、保存は画面を区別して数える。
      await waitFor(
        () => {
          expect(harness.paneSaves[group]).toBeGreaterThan(before);
          expect(dbText()).toBe(text);
          expect(harness.saves.length).toBe(harness.requests);
          expect([statusOf(split.view, 0), statusOf(split.view, 1)]).toEqual([
            "saved",
            "saved",
          ]);
        },
        { timeout: 8_000 },
      );
      await waitAllSaved(split.view);
    }

    await expectCleanResult(split, "[4][3][2][1]start.mark");
    expect(harness.foreshadow!.from).toBe(7 + "[4][3][2][1]".length);
  }, 30_000);
});

describe("分割表示の同じ場面：伏線の版の取込みは本文の変更に数えない", () => {
  const open = () => {
    harness.rows[SCENE_ID] = { content: foreshadowDoc, version: 0 };
    harness.foreshadow = { version: 1, from: 7, to: 11 };
    return openSplit({ text: "start.mark" });
  };

  it("左だけで打ち、保存中にもう一度打っても、食い違いにならない", async () => {
    const split = await open();
    const release = holdSaves();
    await typeAtStart(split.left, split.right, "[1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeAtStart(split.left, split.right, "[2]");
    await release();
    await sleep(1_500);
    await expectCleanResult(split, "[2][1]start.mark");

    await typeAtStart(split.right, split.left, "[3]");
    await sleep(1_500);
    await expectCleanResult(split, "[3][2][1]start.mark");
  }, 30_000);

  it("保存済みの受け手は、伏線の版を取り込んでも未保存にならない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await open();
    await typeAtStart(split.left, split.right, "[1]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    expect(statusOf(split.view, 1)).toBe("saved");
  }, 30_000);

  it("保存中に打った左の版の取込みは、右の続きの打鍵を食い違いにしない", async () => {
    const split = await open();
    const release = holdSaves();
    await typeAtStart(split.left, split.right, "[1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeAtStart(split.left, split.right, "[2]");
    // 左の応答が、右の打鍵の写しより先に届く。
    const releaseFrames = holdMirrorFrames();
    act(() => {
      split.right.commands.insertContentAt(1, "[3]");
    });
    await release();
    await releaseFrames();
    await sleep(1_500);

    await expectCleanResult(split, "[3][2][1]start.mark");
  }, 30_000);

  it("写しが届く前に相手が保存しても、受け手は保存後の伏線の版で保存できる", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await open();
    await typeAtStart(split.left, split.right, "[1]");
    // 写し（rAF）を止めたまま、右で打ち、左 → 右の順に直接保存する。
    const releaseFrames = holdMirrorFrames();
    act(() => {
      split.right.commands.insertContentAt(1, "[2]");
    });
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await act(async () => {
      await harness.manualSaves.get(1)!().catch(() => {});
    });
    await releaseFrames();

    expect(failedSaves()).toEqual([]);
    expect(dbText()).toBe("[2][1]start.mark");
    expect(harness.toasts).toEqual([]);
    // 両方の直接保存より後に届いた古い写しは、保存済みの受け手も当てない。
    expect(split.right.state.doc.textContent).toBe("[2][1]start.mark");
    expect(statusOf(split.view, 1)).toBe("saved");

    await typeAtStart(split.right, split.left, "[3]");
    await act(async () => {
      await harness.manualSaves.get(1)!();
    });
    await sleep(100);
    expect(dbText()).toBe("[3][2][1]start.mark");
    expect(failedSaves()).toEqual([]);
  }, 30_000);
});

describe("分割表示の同じ場面：本文の無い保存の通知", () => {
  const insertAtEnd = (editor: TiptapEditor, text: string) =>
    act(() => {
      editor.commands.insertContentAt(
        editor.state.doc.firstChild!.nodeSize - 1,
        text,
      );
    });

  /** 左で打って保存し、応答の前にもう一度打つ（通知に本文が付かない）。 */
  async function saveWhileTyping(
    left: TiptapEditor,
    saved: string,
    after: string,
  ) {
    insertAtEnd(left, saved);
    const release = holdSaves();
    const requests = harness.requests;
    let saving!: Promise<void>;
    await act(async () => {
      saving = harness.manualSaves.get(0)!();
    });
    await waitFor(() => expect(harness.requests).toBe(requests + 1), {
      timeout: 8_000,
    });
    insertAtEnd(left, after);
    await release();
    await act(async () => {
      await saving;
    });
  }

  const saveRight = () =>
    act(async () => {
      await harness.manualSaves.get(1)!();
    });

  it("保存した分をまだ持たない画面は、保存した本文を当てて版を進め、相手の文を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    holdMirrorFrames();
    await saveWhileTyping(split.left, "[1]", "[2]");
    expect(split.right.state.doc.textContent).toBe("start.[1]");
    expect(statusOf(split.view, 1)).toBe("saved");

    insertAtEnd(split.right, "[R]");
    await saveRight();
    expect(dbText()).toBe("start.[1][R]");
    expect(failedSaves()).toEqual([]);
    expect(split.left.state.doc.textContent).toBe("start.[1][2]");
  }, 30_000);

  it("保存した本文を当てた画面の undo は、相手の文を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    holdMirrorFrames();
    await saveWhileTyping(split.left, "[1]", "[2]");
    expect(split.right.state.doc.textContent).toBe("start.[1]");
    expect(undoDepth(split.right.state)).toBe(0);

    act(() => {
      split.right.commands.undo();
    });
    await sleep(100);
    expect(split.right.state.doc.textContent).toBe("start.[1]");
    expect(statusOf(split.view, 1)).toBe("saved");
    expect(dbText()).toBe("start.[1]");
  }, 30_000);

  it("通知の後に写しが届き、右で打って保存できる", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    const releaseFrames = holdMirrorFrames();
    await saveWhileTyping(split.left, "[1]", "[2]");
    await releaseFrames();
    expect(split.right.state.doc.textContent).toBe("start.[1][2]");

    await typeIn(split.right, split.left, "[R]");
    await saveRight();
    expect(dbText()).toBe("start.[1][2][R]");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("本文の無い通知が 2 回続いても追いつく", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    holdMirrorFrames();
    await saveWhileTyping(split.left, "[1]", "[2]");
    await saveWhileTyping(split.left, "[3]", "[4]");
    expect(split.right.state.doc.textContent).toBe("start.[1][2][3]");

    insertAtEnd(split.right, "[R]");
    await saveRight();
    expect(dbText()).toBe("start.[1][2][3][R]");
    expect(failedSaves()).toEqual([]);
  }, 30_000);

  const announce = (
    split: Awaited<ReturnType<typeof openSplit>>,
    context?: PersistedPeerContext,
  ) => {
    act(() => {
      announcePersistedBinding(
        SPLIT_KEY,
        createEditorInstanceId("other"),
        {
          kind: "tree",
          id: SCENE_ID,
          nodeType: "scene",
          storage: "database",
          loadedVersion: 1,
        },
        undefined,
        context,
      );
    });
    harness.rows[SCENE_ID]!.version = 1;
    return split;
  };

  it("どちらも含まない本文の無い通知では、版を進めない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[L]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    announce(split, {
      baseVersion: 1,
      lineage: { other: 1 },
      savedDoc: split.right.schema.nodeFromJSON(
        JSON.parse(paragraphDoc("sent")),
      ),
    });
    insertAtEnd(split.right, "[R]");
    await act(async () => {
      await harness.manualSaves.get(1)!().catch(() => {});
    });

    expect(split.right.state.doc.textContent).toBe("start.[L][R]");
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1 });
  }, 30_000);

  it("付記の無い通知の本文（linear の保存）を当てた画面の undo は、その本文を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    act(() => {
      announcePersistedBinding(
        SPLIT_KEY,
        createEditorInstanceId("other"),
        {
          kind: "tree",
          id: SCENE_ID,
          nodeType: "scene",
          storage: "database",
          loadedVersion: 1,
        },
        JSON.parse(paragraphDoc("start.linear")) as object,
      );
    });
    expect(split.right.state.doc.textContent).toBe("start.linear");
    expect(undoDepth(split.right.state)).toBe(0);
    act(() => {
      split.right.commands.undo();
    });
    await sleep(100);

    expect(split.right.state.doc.textContent).toBe("start.linear");
    expect(statusOf(split.view, 1)).toBe("saved");
  }, 30_000);

  it("付記の無い通知（読込み時の埋め戻し、改名）は、今までどおり版を進める", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    announce(split);
    insertAtEnd(split.right, "[R]");
    await saveRight();

    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
  }, 30_000);
});

describe("分割表示の同じ場面：AI の差分を出している画面", () => {
  /** AI の差分の持ち主にする（表示中の状態だけを作る）。 */
  const showDiffIn = (editor: TiptapEditor) =>
    act(() => {
      useInlineAiStore.setState({
        status: "diffShown",
        activeEditor: editor,
      });
    });

  it("ビートだけで未保存の持ち主は、自分を含む写しでも本文を変えない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    addBeat();
    await sleep(60);
    showDiffIn(split.right);
    act(() => {
      useSceneContentStore.getState().setLiveContent(
        SPLIT_KEY,
        JSON.parse(paragraphDoc("sent")) as object,
        "other-sender",
        Object.assign(() => 0, { lineage: { other: 1 } }),
      );
    });
    await sleep(60);

    expect(split.right.state.doc.textContent).toBe("start.");
    expect(split.left.state.doc.textContent).toBe("sent");
  }, 30_000);

  it("未採用の文は、後から開いた画面への写し直しに載せない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit({ rightLater: true });
    await typeInSingle(split.left, "[L]");
    showDiffIn(split.left);
    act(() => {
      const end = split.left.state.doc.firstChild!.nodeSize - 1;
      const tr = split.left.state.tr.insertText("[AI]", end);
      tr.setMeta("addToHistory", false);
      split.left.view.dispatch(tr);
    });
    expect(split.left.state.doc.textContent).toBe("start.[L][AI]");

    const right = await split.openRight();

    expect(right.state.doc.textContent).toBe("start.");
  }, 30_000);

  it.each([
    ["accept", "start.[L][AI]"],
    ["reject", "start.[L]"],
  ] as const)(
    "実物の生成の %s の後、両画面と DB の本文がそろう",
    async (action, text) => {
      const split = await openSplit();
      await typeIn(split.left, split.right, "[L]");
      await waitAllSaved(split.view);
      act(() => {
        split.left.commands.setTextSelection(
          split.left.state.doc.firstChild!.nodeSize - 1,
        );
      });
      await act(async () => {
        await harness.diffs
          .get(split.left)!
          .generate({ id: "continue", mode: "insert" } as never, {} as never);
      });
      await waitFor(() =>
        expect(useInlineAiStore.getState().status).toBe("diffShown"),
      );
      expect(split.left.state.doc.textContent).toBe("start.[L][AI]");
      expect(split.right.state.doc.textContent).toBe("start.[L]");
      act(() => {
        const diff = harness.diffs.get(split.left)!;
        if (action === "accept") diff.accept();
        else diff.rejectOrAbort();
      });
      await sleep(900);

      await expectCleanResult(split, text);
      expectEqualLineagesMeanEqualBodies();
      const other = split.left.schema.nodeFromJSON(split.right.getJSON());
      expect(areSplitInlineAiDocumentsEqual(split.left.state.doc, other)).toBe(
        true,
      );
    },
    30_000,
  );
});

describe("分割表示の同じ場面：外の書込みの後の読み直し", () => {
  it("両画面が読み直して回数表が空になり、その後の左右の打鍵も保存できる", async () => {
    const split = await openSplit();
    await typeIn(split.left, split.right, "[L]");
    await sleep(600);
    await waitAllSaved(split.view);
    harness.rows[SCENE_ID] = {
      content: paragraphDoc("restored."),
      version: harness.rows[SCENE_ID]!.version + 1,
    };
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce(SPLIT_KEY);
    });
    await waitFor(() => {
      expect(split.left.state.doc.textContent).toBe("restored.");
      expect(split.right.state.doc.textContent).toBe("restored.");
    });
    await sleep(100);
    expect(harness.lineages.map((lineage) => lineage.current())).toEqual([
      {},
      {},
    ]);

    await typeIn(split.left, split.right, "[L2]");
    await typeIn(split.right, split.left, "[R2]");
    await sleep(900);
    await expectCleanResult(split, "restored.[L2][R2]");
  }, 30_000);
});

describe("分割表示の同じ場面：外部競合の「自分を残す」", () => {
  it("残した本文は、自分で変えた本文として扱い、写しで置き換えない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    addBeat();
    await sleep(60);
    const [leftKeep] = [...harness.keepMine].sort(
      ([a], [b]) => Number(a.split(":")[1]) - Number(b.split(":")[1]),
    );
    await act(async () => {
      await leftKeep![1]();
    });
    const mine = harness.lineages[0]!.current()!;
    act(() => {
      useSceneContentStore.getState().setLiveContent(
        SPLIT_KEY,
        JSON.parse(paragraphDoc("sent")) as object,
        "other-sender",
        Object.assign(() => 0, { lineage: { ...mine, other: 1 } }),
      );
    });
    await sleep(60);

    expect(split.left.state.doc.textContent).toBe("start.");
    expect(split.right.state.doc.textContent).toBe("sent");
  }, 30_000);
});

describe("分割表示の同じ場面：undo", () => {
  it("左が未保存のまま undo しても、右の画面の B は消えず、衝突になる", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[A]");
    await typeIn(split.right, split.left, "[B]");
    expect(split.left.state.doc.textContent).toBe("start.[A]");

    await act(async () => {
      split.right.view.dom.dispatchEvent(new FocusEvent("blur"));
      split.left.view.dom.dispatchEvent(new FocusEvent("focus"));
    });
    act(() => {
      split.left.commands.undo();
    });
    await sleep(60);
    expect(split.left.state.doc.textContent).toBe("start.");
    expect(split.right.state.doc.textContent).toBe("start.[A][B]");

    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await act(async () => {
      await harness.manualSaves.get(1)!().catch(() => {});
    });
    expect(dbText()).toBe("start.");
    expect(failedSaves()).toHaveLength(1);
    expect(split.right.state.doc.textContent).toBe("start.[A][B]");
  }, 30_000);

  /** 右が末尾に段落を作り、左がその中に打ち、右で undo を 1 回。 */
  it.each([0, 1] as const)(
    "右の段落の中に左が打った後の右の undo で、左の画面の文は消えない（pane %i を先に保存）",
    async (first) => {
      harness.autoSaveDelay = 60_000;
      const split = await openSplit();
      const pane = paneOf(split);
      const focus = (group: 0 | 1) =>
        act(async () => {
          const [editor, other] = pane(group);
          other.view.dom.dispatchEvent(new FocusEvent("blur"));
          editor.view.dom.dispatchEvent(new FocusEvent("focus"));
        });
      await focus(1);
      act(() => {
        split.right.commands.insertContentAt(
          split.right.state.doc.content.size,
          "[R]",
        );
      });
      await sleep(60);
      await focus(0);
      act(() => {
        split.left.commands.insertContentAt(
          split.left.state.doc.content.size - 1,
          "Q",
        );
      });
      await sleep(60);
      await focus(1);
      act(() => {
        split.right.commands.undo();
      });
      await sleep(60);
      await act(async () => {
        await harness.manualSaves.get(first)!();
      });
      await act(async () => {
        await harness.manualSaves.get(first === 0 ? 1 : 0)!().catch(() => {});
      });
      await sleep(100);

      expect(split.left.state.doc.textContent).toBe("start.[R]Q");
      expect(split.right.state.doc.textContent).toBe("start.");
      expect(dbText()).toBe(first === 0 ? "start.\n[R]Q" : "start.");
      expect(failedSaves()).toHaveLength(1);
      expect(harness.toasts.length).toBeGreaterThan(0);
    },
    30_000,
  );
});

describe("分割表示の同じ場面：回数表の運び方", () => {
  it("保存の通知の回数表は、保存した本文を取った時点のもの", async () => {
    const contexts: PersistedPeerContext[] = [];
    const observerId = createEditorInstanceId("observer");
    registerPersistedBindingHandler(
      SPLIT_KEY,
      observerId,
      (_binding, _content, context) => {
        if (context) contexts.push(context);
      },
    );
    const split = await openSplit();
    const release = holdSaves();
    await typeIn(split.left, split.right, "[L1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeIn(split.left, split.right, "[L2]");
    await release();
    await waitFor(() => expect(contexts.length).toBeGreaterThan(0));

    const first = contexts[0]!;
    expect(Object.values(first.lineage)).toEqual([1]);
    expect(first.baseVersion).toBe(0);
    expect(textOf(JSON.stringify(first.savedDoc.toJSON()))).toBe("start.[L1]");
    await sleep(900);
    await expectCleanResult(split, "start.[L1][L2]");
    unregisterPersistedBindingHandler(SPLIT_KEY, observerId);
  }, 30_000);

  type Sent = {
    version: number;
    lineage: Record<string, number> | undefined;
  };

  /**
   * 左で打ち（右へ写る）、右を未配置ビートだけ（typed なら本文の打鍵）で未保存にしてから、
   * 別の送り手の写しを 1 本流す。
   */
  async function sendToUnsavedRight(
    reader: (mine: Record<string, number>) => Sent,
    typed = false,
  ) {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    if (typed) await typeIn(split.right, split.left, "[R]");
    else {
      await typeIn(split.left, split.right, "[L]");
      addBeat();
      await sleep(60);
    }
    const { version, lineage } = reader(harness.lineages[1]!.current()!);
    act(() => {
      useSceneContentStore.getState().setLiveContent(
        SPLIT_KEY,
        JSON.parse(paragraphDoc("sent")) as object,
        "other-sender",
        Object.assign(() => version, { lineage }),
      );
    });
    await sleep(60);
    return split.right.state.doc.textContent;
  }

  const containing = (mine: Record<string, number>) => ({
    version: 0,
    lineage: { ...mine, other: 1 },
  });

  it("ビートだけで未保存の画面は、同じ版で自分を含む写しを当てる", async () => {
    await expect(sendToUnsavedRight(containing)).resolves.toBe("sent");
  }, 30_000);

  it("本文を自分で変えた未保存の画面は、自分を含む写しも当てない", async () => {
    await expect(sendToUnsavedRight(containing, true)).resolves.toBe(
      "start.[R]",
    );
  }, 30_000);

  it.each([
    [
      "版の違う写し",
      (mine: Record<string, number>) => ({
        ...containing(mine),
        version: 1,
      }),
    ],
    ["自分を含まない写し", () => ({ version: 0, lineage: { other: 9 } })],
    ["回数表の無い写し", () => ({ version: 0, lineage: undefined })],
  ])(
    "ビートだけで未保存の画面は、%sを当てない",
    async (_name, reader) => {
      await expect(sendToUnsavedRight(reader)).resolves.toBe("start.[L]");
    },
    30_000,
  );
});

describe("分割表示の同じ場面：同じ本文の写しと通知の回数表", () => {
  /** 右が版 1 で保存済みの所へ、右と同じ本文の写しを指定の版と回数表で流す。 */
  async function sendSameBody(
    version: number,
    sent: (mine: Lineage) => Lineage,
  ) {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[L]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await sleep(100);
    const before = harness.lineages[1]!.current()!;
    const lineage = sent(before);
    act(() => {
      useSceneContentStore.getState().setLiveContent(
        SPLIT_KEY,
        split.right.getJSON(),
        "other-sender",
        Object.assign(() => version, { lineage }),
      );
    });
    await sleep(60);
    return { before, lineage, after: harness.lineages[1]!.current() };
  }

  it("当てないが、回数表は引き継ぐ", async () => {
    const { lineage, after } = await sendSameBody(1, (mine) => ({
      ...mine,
      other: 1,
    }));
    expect(after).toEqual(lineage);
  }, 30_000);

  it.each([
    ["版の古い写し", 0, { other: 9 }],
    ["自分の一部しか持たない古い写し", 1, {}],
  ])(
    "%sは、本文が同じでも回数表を引き継がない",
    async (_name, version, sent) => {
      const { before, after } = await sendSameBody(version, () => sent);
      expect(after).toEqual(before);
    },
    30_000,
  );

  it("同じ本文の保存の通知も、当てないが回数表は引き継ぐ", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    const body = split.right.getJSON();
    act(() => {
      announcePersistedBinding(
        SPLIT_KEY,
        createEditorInstanceId("other"),
        {
          kind: "tree",
          id: SCENE_ID,
          nodeType: "scene",
          storage: "database",
          loadedVersion: 1,
        },
        body,
        {
          baseVersion: 0,
          lineage: { other: 3 },
          savedDoc: split.right.schema.nodeFromJSON(body),
        },
      );
    });
    expect(harness.lineages[1]!.current()).toEqual({ other: 3 });
  }, 30_000);
});

describe("分割表示の同じ場面：遅れて届く古い写し", () => {
  it("左の保存、右の保存の後に止めていた写しが届いても、右の保存済みの文は消えない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    const releaseFrames = holdMirrorFrames();
    await typeIn(split.left, split.right, "[L1]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await sleep(100);
    expect(split.right.state.doc.textContent).toBe("start.[L1]");
    await typeIn(split.right, split.left, "[R1]");
    await act(async () => {
      await harness.manualSaves.get(1)!();
    });
    await sleep(100);

    await releaseFrames();
    expectBothKept(split, "start.[L1][R1]");

    await typeIn(split.right, split.left, "[R2]");
    await act(async () => {
      await harness.manualSaves.get(1)!();
    });
    await sleep(100);
    expectBothKept(split, "start.[L1][R1][R2]");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);
});

describe("分割表示の同じ場面：ビートだけで未保存の画面の undo", () => {
  it("写しを当てた後の undo で、相手の文は消えない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    addBeat();
    await sleep(60);
    await typeIn(split.left, split.right, "[L]");
    expect(split.right.state.doc.textContent).toBe("start.[L]");
    expect(statusOf(split.view, 1)).toBe("unsaved");
    expect(undoDepth(split.right.state)).toBe(0);
    expect(harness.lineages[1]!.current()).toEqual(
      harness.lineages[0]!.current(),
    );

    // 記録を空にする transaction は本文の変更に数えない。次の写しも当たる。
    await typeIn(split.left, split.right, "[M]");
    expect(split.right.state.doc.textContent).toBe("start.[L][M]");
    expect(undoDepth(split.right.state)).toBe(0);

    act(() => {
      split.right.commands.undo();
    });
    await sleep(100);
    expect(split.right.state.doc.textContent).toBe("start.[L][M]");
    for (const group of [1, 0]) {
      await act(async () => {
        await harness.manualSaves.get(group)!();
      });
      await sleep(100);
    }
    expectBothKept(split, "start.[L][M]");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);
});

describe("分割表示の同じ場面：通知で追いついた未保存の画面と undo", () => {
  /**
   * 右で打つ → 写しを止めて左が前後に打って保存 → 右は保存した本文を当てる（adopt）。
   * wait は右の打鍵から当てるまでの空き。
   */
  async function adopt(wait: number) {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.right, split.left, "[R]");
    const releaseFrames = holdMirrorFrames();
    if (wait) await sleep(wait);
    act(() => {
      split.left.commands.insertContentAt(1, "Y");
      split.left.commands.insertContentAt(
        split.left.state.doc.firstChild!.nodeSize - 1,
        "Z",
      );
    });
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    expect(split.right.state.doc.textContent).toBe("Ystart.[R]Z");
    expect(statusOf(split.view, 1)).toBe("unsaved");
    // 記録は空になる。空にする transaction は本文の変更に数えず、回数表は相手のもの。
    expect(undoDepth(split.right.state)).toBe(0);
    expect(harness.lineages[1]!.current()).toEqual(
      harness.lineages[0]!.current(),
    );
    await releaseFrames();
    return split;
  }

  it.each([700, 0])(
    "undo を 2 回しても、当てた相手の文は消えない（打鍵の %i ms 後に当たる）",
    async (wait) => {
      const split = await adopt(wait);
      for (let i = 0; i < 2; i += 1) {
        act(() => {
          split.right.commands.undo();
        });
        await sleep(100);
        expect(split.right.state.doc.textContent).toBe("Ystart.[R]Z");
      }
      await act(async () => {
        await harness.manualSaves.get(1)!();
      });
      await sleep(100);

      expectBothKept(split, "Ystart.[R]Z");
      expect(failedSaves()).toEqual([]);
      expect(harness.toasts).toEqual([]);
    },
    30_000,
  );
});

describe("分割表示：tree でない文書は master の動きのまま", () => {
  it("未保存の断片の画面は相手の写しを受けず、後から開いた画面への写し直しもしない", async () => {
    harness.autoSaveDelay = 60_000;
    harness.rows[SCENE_ID] = { content: paragraphDoc("start."), version: 0 };
    const pane = (group: 0 | 1) => (
      <EditorPane
        key={group}
        nodeId={SCENE_ID}
        contentType="snippet"
        groupIndex={group}
        onFocus={() => {}}
      />
    );
    const view = render(<>{pane(0)}</>);
    const loaded = (index: number) =>
      waitFor(() => {
        const editor = harness.editors[index]!;
        expect(editor.isEditable).toBe(true);
        expect(editor.state.doc.textContent).toBe("start.");
        return editor;
      });
    const left = await loaded(0);
    await sleep(50);
    await typeInSingle(left, "[L1]");

    view.rerender(
      <>
        {pane(0)}
        {pane(1)}
      </>,
    );
    const right = await loaded(1);
    await sleep(80);
    expect(right.state.doc.textContent).toBe("start.");

    await typeIn(right, left, "[R1]");
    expect(left.state.doc.textContent).toBe("start.[L1]");
    expect(harness.lineages.map((lineage) => lineage.current())).toEqual([
      undefined,
      undefined,
    ]);
  }, 30_000);
});

/**
 * 写しを受けた画面の undo・redo。当てる時に記録は空になるので、戻せるのは受けた後に打った
 * 分だけ。undo・redo は打鍵と同じ自分の変更として数える。
 */
describe("分割表示の同じ場面：写しを受けた画面の undo・redo", () => {
  const run = async (editor: TiptapEditor, command: "undo" | "redo") => {
    act(() => {
      editor.commands[command]();
    });
    await sleep(80);
  };

  /** pane first、もう片方の順に手動保存する。拒まれた保存は件数で確かめる。 */
  const saveInOrder = async (first: 0 | 1) => {
    for (const group of [first, first === 0 ? 1 : 0]) {
      await act(async () => {
        await harness.manualSaves.get(group)!().catch(() => {});
      });
      await sleep(100);
    }
  };

  it("左が保存済みになってから右が打つと、左の undo は何も戻さず、右の B は残る", async () => {
    const split = await openSplit();
    await typeIn(split.left, split.right, "[A]");
    await sleep(600);
    await waitAllSaved(split.view);
    await typeIn(split.right, split.left, "[B]");
    await run(split.left, "undo");
    await waitAllSaved(split.view);

    expectBothKept(split, "start.[A][B]");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  /** 左で A（未保存）→ wait → 右で B → 右で undo 1 回。 */
  async function undoAfterReceiving(wait: number) {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[A]");
    if (wait) await sleep(wait);
    await typeIn(split.right, split.left, "[B]");
    await run(split.right, "undo");
    return split;
  }

  it.each([
    [0, 0],
    [0, 1],
    [700, 0],
    [700, 1],
  ] as const)(
    "受けて %i ms 後に打って undo 1 回：右の打った文だけが戻り、左の文は残る（pane %i を先に保存）",
    async (wait, first) => {
      const split = await undoAfterReceiving(wait);
      expect(split.right.state.doc.textContent).toBe("start.[A]");

      await saveInOrder(first);
      await expectCleanResult(split, "start.[A]");
    },
    30_000,
  );

  it.each([0, 1] as const)(
    "undo をもう 1 回しても左の未保存の文は戻らない（pane %i を先に保存）",
    async (first) => {
      const split = await undoAfterReceiving(0);
      await run(split.right, "undo");

      await saveInOrder(first);
      await expectCleanResult(split, "start.[A]");
    },
    30_000,
  );

  describe.each([
    ["redo", ["redo"]],
    ["もう一度 undo して redo", ["undo", "redo"]],
  ] as const)("undo の後に%s", (_name, commands) => {
    it.each([0, 1] as const)(
      "右の打った文が戻り、両方の文が保存される（pane %i を先に保存）",
      async (first) => {
        const split = await undoAfterReceiving(0);
        for (const command of commands) await run(split.right, command);
        expect(split.right.state.doc.textContent).toBe("start.[A][B]");

        await saveInOrder(first);
        await expectCleanResult(split, "start.[A][B]");
      },
      30_000,
    );
  });

  // 写しは rAF を止めて遅らせる。
  it("undo の写しより先に本文の無い保存の通知が来ても、両方の文が保存される", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[A]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await sleep(100);
    await typeIn(split.right, split.left, "[B]");
    const releaseFrames = holdMirrorFrames();
    await run(split.right, "undo");
    const release = holdSaves();
    const requests = harness.requests;
    let saving!: Promise<void>;
    await act(async () => {
      saving = harness.manualSaves.get(1)!();
    });
    await waitFor(() => expect(harness.requests).toBe(requests + 1), {
      timeout: 8_000,
    });
    act(() => {
      split.right.commands.insertContentAt(
        split.right.state.doc.firstChild!.nodeSize - 1,
        "[C]",
      );
    });
    await release();
    await act(async () => {
      await saving;
    });
    await releaseFrames();
    await typeIn(split.left, split.right, "[D]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await sleep(100);
    // 右は左の保存した本文を当てても未保存の印と予約を残すので、その保存も通す。
    expect(split.right.state.doc.textContent).toBe("start.[A][C][D]");
    await act(async () => {
      await harness.manualSaves.get(1)!();
    });
    await sleep(100);

    await expectCleanResult(split, "start.[A][C][D]");
  }, 30_000);

  /**
   * 右で [y] を打ち、左がそれを消して同じ文字を打ち直す。打ち直しが届いた右は本文が
   * 同じなので当てないが、記録は空にする。残すと右の undo が左の打ち直した文を消す。
   */
  const deleteEndInLeft = async (
    split: Awaited<ReturnType<typeof openSplit>>,
  ) => {
    act(() => {
      const to = split.left.state.doc.firstChild!.nodeSize - 1;
      split.left.commands.deleteRange({ from: to - 3, to });
    });
    await sleep(60);
  };
  const saveRight = async () => {
    await act(async () => {
      await harness.manualSaves.get(1)!();
    });
    await sleep(100);
  };
  const saveLeft = async () => {
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await sleep(100);
  };
  const undoRightAfterRetype = async (
    split: Awaited<ReturnType<typeof openSplit>>,
  ) => {
    expect(undoDepth(split.right.state)).toBe(0);
    await run(split.right, "undo");
    await saveInOrder(0);
    await expectCleanResult(split, "start.[y]");
  };

  it("右の保存の後に打ち直しの写しが届いた右の undo は、打ち直した文を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.right, split.left, "[y]");
    await deleteEndInLeft(split);
    await saveRight();
    act(() => {
      split.right.commands.setTextSelection(3);
    });
    await typeIn(split.left, split.right, "[y]");
    expect(split.right.state.selection.from).toBe(3);
    await undoRightAfterRetype(split);
  }, 30_000);

  it("打ち直しの写しより先に保存の通知が届いても、右の undo は打ち直した文を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.right, split.left, "[y]");
    await deleteEndInLeft(split);
    await saveRight();
    const releaseFrames = holdMirrorFrames();
    await typeIn(split.left, split.right, "[y]");
    await saveLeft();
    expect(undoDepth(split.right.state)).toBe(0);
    await releaseFrames();
    await undoRightAfterRetype(split);
  }, 30_000);

  it("右が未保存の間に打ち直した時も、左の保存の通知の後の右の undo は文を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.right, split.left, "[y]");
    await deleteEndInLeft(split);
    await typeIn(split.left, split.right, "[y]");
    await saveRight();
    await saveLeft();
    await undoRightAfterRetype(split);
  }, 30_000);

  /** 左で A → 右で誤字 x を打って undo し、y を打ち直す。 */
  async function fixTypo(leftSaved: boolean) {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeIn(split.left, split.right, "[A]");
    if (leftSaved) {
      await act(async () => {
        await harness.manualSaves.get(0)!();
      });
      await sleep(100);
    }
    await typeIn(split.right, split.left, "[x]");
    await run(split.right, "undo");
    await typeIn(split.right, split.left, "[y]");
    expect(split.right.state.doc.textContent).toBe("start.[A][y]");
    return split;
  }

  it("右の誤字の undo：左が保存済みなら、そのまま保存できる", async () => {
    const split = await fixTypo(true);
    await act(async () => {
      await harness.manualSaves.get(1)!();
    });
    await sleep(100);
    await expectCleanResult(split, "start.[A][y]");
  }, 30_000);

  it.each([0, 1] as const)(
    "右の誤字の undo：左が未保存でも、両方の文が保存される（pane %i を先に保存）",
    async (first) => {
      const split = await fixTypo(false);

      await saveInOrder(first);
      await expectCleanResult(split, "start.[A][y]");
    },
    30_000,
  );
});

describe("分割表示の同じ場面：相手の本文の当て方", () => {
  it("相手の写しと版の読み手の無い写しが同じ frame に重なった画面は、保存の通知の前でも記録が空", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    const releaseFrames = holdMirrorFrames();
    await typeIn(split.left, split.right, "[L]");
    act(() => {
      useSceneContentStore
        .getState()
        .setLiveContent(SPLIT_KEY, split.left.getJSON(), "version-less");
    });
    await releaseFrames();

    expect(split.right.state.doc.textContent).toBe("start.[L]");
    expect(undoDepth(split.right.state)).toBe(0);
  }, 30_000);

  it("保存の通知の本文を当てた画面は、生成ブロックに「手で直した」の印を立てない", async () => {
    const generated = (text: string) =>
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "sceneBeat",
            attrs: { id: "b1", beatType: "free", pov: null, collapsed: false },
            content: [{ type: "text", text: "beat" }],
          },
          {
            type: "generatedProseBlock",
            attrs: { beatId: "b1", modified: false },
            content: [{ type: "paragraph", content: [{ type: "text", text }] }],
          },
        ],
      });
    harness.autoSaveDelay = 60_000;
    harness.rows[SCENE_ID] = { content: generated("ai"), version: 0 };
    // 読込み時の配置ビートの preview の埋め戻しは、この試験の対象ではない。
    useTreeStore.setState({
      nodePreviews: { [SCENE_ID]: { placed: "[]", unplaced: null } },
    });
    const split = await openSplit({ text: "beatai" });
    const saved = split.right.schema.nodeFromJSON(
      JSON.parse(generated("ai の続き")),
    );
    act(() => {
      announcePersistedBinding(
        SPLIT_KEY,
        createEditorInstanceId("other"),
        {
          kind: "tree",
          id: SCENE_ID,
          nodeType: "scene",
          storage: "database",
          loadedVersion: 1,
        },
        saved.toJSON(),
        { baseVersion: 0, lineage: { other: 1 }, savedDoc: saved },
      );
    });

    expect(split.right.state.doc.textContent).toBe("beatai の続き");
    const flags: unknown[] = [];
    split.right.state.doc.descendants((node) => {
      if (node.type.name === "generatedProseBlock") {
        flags.push(node.attrs.modified);
      }
    });
    expect(flags).toEqual([false]);
  }, 30_000);
});
