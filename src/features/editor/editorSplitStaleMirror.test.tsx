// @vitest-environment happy-dom
// 外部の書込み、場面を別の画面へ移す時の保存と読込み、linear への切替の回帰試験。
// 実物のまま通す：EditorPane、LinearSceneBlock、TabBar、useAutoSave、saveEditorDocument、persistSceneBody、
// editorSaveRegistry、documentSaveCoordinator、mutationGate、sceneContentStore、tabStore。
// 偽物：scene の読み込みと native の IPC（版の検査は grimodex-db の scene_body.rs と同じ条件）。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { treeNodes } from "@/db/schema";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useForeshadowStore } from "../foreshadow/foreshadowStore";
import { normalizeForeshadowRow } from "../foreshadow/normalizeForeshadowRow";
import { useEditorStore } from "./editorStore";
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
  /** 本物の読込み（linear の block と pane）に行を返すか。 */
  readSceneThroughIpc: false,
  /** 本文の前に書く履歴（タイムラプス）を止める。 */
  holdHistory: null as Promise<void> | null,
  historyStarted: false,
  /** pane ごとの手動保存（Ctrl+S）。useEditorKeyboard の mock が控える。 */
  manualSaves: new Map<number, () => Promise<void>>(),
  saves: [] as {
    sceneId: string;
    baseVersion: number | undefined;
    text: string;
    ok: boolean;
  }[],
  toasts: [] as string[],
  /** 非 null の間、保存の IPC はこの promise の後に版を調べる。 */
  heldSaves: new Map<string | undefined, Promise<void>>(),
  /** 止めた保存を全部流す。試験が途中で落ちても、次の試験へ持ち越さない。 */
  releases: [] as (() => void)[],
  requests: 0,
  autoSaveDelay: 200,
  loadBarrier: null as Promise<void> | null,
  loadRequests: 0,
  timelapseAppendStarted: false,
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

vi.mock("@/features/editor/extensions", async (importOriginal) => {
  // 外部の場面の拡張は、本物の定義の一部を使う。
  const actual = await importOriginal<Record<string, unknown>>();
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
    ...actual,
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

vi.mock(
  "@/features/editor/document/loadEditorDocument",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/editor/document/loadEditorDocument")
      >();
    return {
      targetFromTab: (contentType: string, id: string) =>
        contentType === "snippet"
          ? { kind: "snippet", id }
          : { kind: "tree", id, nodeType: "scene", storage: "database" },
      loadEditorDocument: vi.fn(
        async (target: Extract<EditorDocumentTarget, { kind: "tree" }>) => {
          if (harness.readSceneThroughIpc)
            return actual.loadEditorDocument(target);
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
    };
  },
);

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
vi.mock("@/features/license/useLicenseEditableSync", async () => {
  const { useEffect } = await import("react");
  return {
    useLicenseEditableSync: (
      editor: TiptapEditor | null,
      forceReadOnly = false,
    ) => {
      // 本物と同じく effect で切り替える。描画の中で切り替えると、版の引継ぎ先の
      // 登録（effect）より先に「打てる」が見え、待ちが早く抜ける。
      useEffect(() => {
        editor?.setEditable(!forceReadOnly, false);
      });
    },
  };
});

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
  EditorPaneViewport: ({
    contentAreaProps,
  }: Parameters<
    typeof import("./EditorPaneViewport").EditorPaneViewport
  >[0]) => (
    <div data-testid="tab-editor-viewport">
      {contentAreaProps.loadFailure?.choice}
    </div>
  ),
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

import { PREVIOUS_SAVE_WAIT_MS } from "./document/previousSceneSave";
import { EditorPane } from "./EditorPane";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { UnplacedBeatItem } from "./UnplacedBeatItem";
import { DndContext } from "@dnd-kit/core";
import { handOffSceneVersion } from "./sceneVersionHandoff";
import { addUnplacedBeatFromGrid } from "./beat/addUnplacedBeatFromGrid";
import { editUnplacedBeatFromGrid } from "./beat/editUnplacedBeatFromGrid";
import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import { isEditorComposing } from "./pendingForeshadowRefresh";
import { placeBeatAtEnd, unplaceBeat } from "./beat/beatOperations";
import { extractPlacedBeatPreviewFromString } from "./beat/placedBeatPreview";
import { createEditorInstanceId } from "./document/documentKey";
import type { Lineage } from "./document/splitLineage";
import type { LiveMirrorVersionReader } from "./document/liveMirrorVersion";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import type { UnplacedBeat } from "./beat/unplacedBeatsStore";
import { resetPendingGuardThrottle } from "./inlineAi/pendingGuard";
import { TabBar } from "./TabBar";
import { createEditorInputScopeKey } from "./editorInputReady";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  announcePersistedBinding,
  collectEditorRecoveryDrafts,
  draftScope,
  hasRetainedRecoveryDraftForDocument,
  registerPersistedBindingHandler,
  retainedDraftFor,
  saveScene,
  unregisterPersistedBindingHandler,
  type PersistedPeerContext,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useTabStore } from "./tabStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useExternalWriteStore } from "../concurrency/externalWriteStore";
import { autoApplyProseProposal } from "../agent-writes/autoApplyProse";
import { useProjectStore } from "../project/projectStore";
import { useTreeStore, type TreeNodeData } from "../tree/treeStore";
import { useWorkspaceStore } from "../workspace/store";
import {
  _resetRecorderForTests,
  initRecorderForProject,
  setRecorderEnabled,
} from "../timelapse/recorder";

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
      // 提案の適用は、同じ本文の書込みと確定を 1 度に行う命令。本文の側は同じに扱う。
      if (cmd === "agent_apply_prose_stage") {
        const { body } = args!.payload as { body: unknown };
        cmd = "save_scene_body_bundle";
        args = { payload: body };
      }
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
        const text = textOf(payload.contentJson);
        const hold =
          harness.heldSaves.get(text) ?? harness.heldSaves.get(undefined);
        if (hold) await hold;
        const row = harness.rows[payload.sceneId];
        const ok =
          !!row &&
          payload.projectId === PROJECT_ID &&
          (payload.baseVersion == null || payload.baseVersion === row.version);
        harness.saves.push({
          sceneId: payload.sceneId,
          baseVersion: payload.baseVersion,
          text,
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
            placedBeatPreview: placed
              ? extractPlacedBeatPreviewFromString(payload.contentJson)
              : null,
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
      if (cmd === "db_execute") {
        const { sql, params } = args as { sql: string; params: string[] };
        const row = harness.rows[params[0]!];
        const readsScene = sql.startsWith(
          'select "content", "unplaced_beats_doc", "project_id", "version" from "tree_nodes"',
        );
        return {
          ok: true,
          value: {
            rows:
              harness.readSceneThroughIpc && readsScene && row
                ? [
                    {
                      content: row.content,
                      unplacedBeatsDoc: row.unplacedBeatsDoc ?? "[]",
                      projectId: PROJECT_ID,
                      version: row.version,
                    },
                  ]
                : [],
          },
        };
      }
      if (cmd === "timelapse_append_batch") {
        harness.historyStarted = true;
        harness.timelapseAppendStarted = true;
        await harness.holdHistory;
        await harness.heldSaves.get("timelapse_append_batch");
        seq += 1;
        return { ok: true, value: { tailSequence: seq } };
      }
      if (cmd === "narrative_extraction_capture_workspace_binding") {
        return { ok: true, value: { authorityInstanceId: "1" } };
      }
      return { ok: true, value: null };
    },
  };
}

/** SceneEditor.tsx と同じ形の配線（onFocus は active group と active scene を替えるだけ）。 */
function SplitHarness({ mountLinear = false }: { mountLinear?: boolean }) {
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
      {linear && mountLinear && (
        <LinearSceneBlock
          sceneId={SCENE_ID}
          scene={node(SCENE_ID)}
          isMounted
          isActive
          placeholderHeight={300}
          onHeightChange={() => {}}
          onFocus={() => {}}
        />
      )}
    </>
  );
}

const sleep = async (ms: number) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
};

const sceneTab = (nodeId: string) => ({
  nodeId,
  contentType: "scene" as const,
  isPreview: false,
});

function showScenes(split = false, primary = SCENE_ID, mountLinear = false) {
  const secondary = primary === SCENE_ID ? OTHER_ID : SCENE_ID;
  useTabStore.setState({
    tabs: [sceneTab(primary)],
    activeTabId: primary,
    secondaryTabs: split ? [sceneTab(secondary)] : [],
    secondaryActiveTabId: split ? secondary : null,
    secondaryGroupOpen: split,
    activeGroupIndex: 0,
  });
  return render(<SplitHarness mountLinear={mountLinear} />);
}

async function loadedEditor(index: number, text: string) {
  await waitFor(() => {
    const editor = harness.editors[index];
    expect(editor?.isEditable).toBe(true);
    expect(editor?.isDestroyed).toBe(false);
    expect(editor?.state.doc.textContent).toBe(text);
  });
  return harness.editors[index]!;
}

async function openSingle(text = "start.") {
  const view = showScenes();
  const left = await loadedEditor(0, text);
  return { view, left };
}

async function openSplit(primary = SCENE_ID) {
  const view = showScenes(true, primary);
  const left = await loadedEditor(
    0,
    primary === SCENE_ID ? "start." : "other.",
  );
  const right = await loadedEditor(
    1,
    primary === SCENE_ID ? "other." : "start.",
  );
  return { view, left, right };
}

async function typeInSingle(editor: TiptapEditor, text: string) {
  act(() => {
    const end = editor.state.doc.firstChild!.nodeSize - 1;
    editor.commands.insertContentAt(end, text);
  });
  await sleep(60);
}

function holdSaves(text?: string) {
  let release!: () => void;
  harness.heldSaves.set(
    text,
    new Promise<void>((resolve) => {
      release = resolve;
      harness.releases.push(resolve);
    }),
  );
  return async () => {
    harness.heldSaves.delete(text);
    await act(async () => release());
  };
}

const dbText = (sceneId = SCENE_ID) => textOf(harness.rows[sceneId]!.content);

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
  harness.heldSaves.clear();
  harness.requests = 0;
  harness.autoSaveDelay = 200;
  harness.loadBarrier = null;
  harness.loadRequests = 0;
  harness.readSceneThroughIpc = false;
  harness.timelapseAppendStarted = false;
  harness.foreshadow = null;
  harness.historyStarted = false;
  harness.holdHistory = null;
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
  harness.heldSaves.clear();
  for (const release of harness.releases.splice(0)) release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  discardAllAutoSaves();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetDocumentSaveCoordinatorForTests();
  useTabStore.setState(useTabStore.getInitialState());
  if (harness.readSceneThroughIpc) {
    _resetRecorderForTests();
    const { activeWorkspacePath, workspaceOpenRevision } =
      useWorkspaceStore.getInitialState();
    useWorkspaceStore.setState({ activeWorkspacePath, workspaceOpenRevision });
  }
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

/** 欄の schema に無い型を持つ中身は、欄で読めない。 */
const unreadableBeats: UnplacedBeat[] = [
  {
    id: "unreadable-beat",
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "unknownInline" }],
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

describe("場面を開いている間の Grid・AI の書込み", () => {
  it("場面を右へ移して読み込んでいる間の Grid の書込みは版を引き継がず、保存は Grid の分を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSingle();
    let release!: () => void;
    harness.loadBarrier = new Promise<void>((resolve) => {
      release = resolve;
      harness.releases.push(resolve);
    });
    const requests = harness.loadRequests;
    act(() => useTabStore.getState().openInSecondaryGroup(SCENE_ID));
    expect(left.isDestroyed).toBe(true);
    await waitFor(() => expect(harness.loadRequests).toBeGreaterThan(requests));
    const beats = gridBeats();
    act(() => writeFromGrid(beats));
    await act(async () => release());
    const right = await loadedEditor(1, "start.");

    await typeInSingle(right, "[after-grid]");
    await act(async () => {
      await harness.manualSaves.get(1)!().catch(() => {});
    });

    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
    expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(
      JSON.stringify(beats),
    );
  }, 30_000);

  it("打った文を残して追いつかない欄がある間は版を引き継がず、欄の文で Grid の分を上書きしない", async () => {
    harness.autoSaveDelay = 60_000;
    harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(gridBeats());
    await openSingle();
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
      await openSingle();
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
    const { left } = await openSingle();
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
    ["欄が読めない中身のビートもある", unreadableBeats],
  ])(
    "通常表示の欄（%s）を開いたまま Grid の本物の書込み（編集・追加・削除）を通すと、版を引き継いで保存できる",
    async (_label, others) => {
      harness.autoSaveDelay = 60_000;
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify([
        ...others,
        ...gridBeats(),
      ]);
      const { left } = await openSingle();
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
    showScenes();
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
    const { left } = await openSingle();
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
    const { left } = await openSingle();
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
    const { left } = await openSingle();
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

  it.each([0, 1] as const)(
    "AI 自動反映後に pane %i で打った本文を保存できる",
    async (group) => {
      readScenesThroughIpc();
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify(gridBeats());
      render(
        <>
          {([0, 1] as const).slice(0, group + 1).map((index) => (
            <EditorPane
              key={index}
              nodeId={SCENE_ID}
              groupIndex={index}
              contentType="scene"
              onFocus={() => {}}
            />
          ))}
        </>,
      );
      const left = await loadedEditor(0, "start.");
      const editor = await loadedEditor(group, "start.");
      await act(async () => {});
      await act(async () => {
        expect(
          await autoApplyProseProposal({
            stagingId: "ai-handoff",
            sceneId: SCENE_ID,
            mode: "append",
            text: "[ai]",
            baseVersion: 0,
          }),
        ).toEqual({ applied: true });
        expect(left.state.doc.textContent).toBe("start.[ai]");
        expect(editor.state.doc.textContent).toBe("start.[ai]");
        editor.commands.insertContentAt(
          editor.state.doc.content.size - 1,
          "[mine]",
        );
        await saveScene(SCENE_ID);
      });
      expect(
        harness.saves.map(({ baseVersion, ok }) => [baseVersion, ok]),
      ).toEqual([
        [0, true],
        [1, true],
      ]);
      expect(dbText()).toBe("start.\n[ai][mine]");
      expect(harness.rows[SCENE_ID]!.unplacedBeatsDoc).toBe(
        JSON.stringify(gridBeats()),
      );
    },
    30_000,
  );

  it("中央の EditorPane で AI 自動反映と打鍵の保存を2回繰り返せる", async () => {
    readScenesThroughIpc();
    const { left } = await openSingle();
    const row = harness.rows[SCENE_ID]!;
    let expected = "start.";

    for (const [prose, typed] of [
      ["[ai-1]", "[mine-1]"],
      ["[ai-2]", "[mine-2]"],
    ] as const) {
      const baseVersion = row.version;
      await act(async () => {
        expect(
          await autoApplyProseProposal({
            stagingId: `ai-handoff-${baseVersion}`,
            sceneId: SCENE_ID,
            mode: "append",
            text: prose,
            baseVersion,
          }),
        ).toEqual({ applied: true });
      });
      expected += `\n${prose}`;
      expect(row.version).toBe(baseVersion + 1);
      expect(dbText()).toBe(expected);
      await waitFor(() =>
        expect(left.getText({ blockSeparator: "\n" })).toBe(expected),
      );

      await act(async () => {
        left.commands.insertContentAt(left.state.doc.content.size - 1, typed);
        await saveScene(SCENE_ID);
      });
      expected += typed;
      expect(row.version).toBe(baseVersion + 2);
      expect(dbText()).toBe(expected);
      expect(left.getText({ blockSeparator: "\n" })).toBe(expected);
    }
  }, 30_000);

  it("予約済みの本文だけの写しや、引継ぎの重複・逆順で巻き戻らない", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSingle();
    const one = {
      from: 0,
      to: 1,
      contentJson: paragraphDoc("first"),
      unplacedBeatsDoc: "[]",
    };
    const two = {
      from: 1,
      to: 2,
      contentJson: paragraphDoc("second"),
      unplacedBeatsDoc: "[]",
    };
    act(() => {
      useSceneContentStore
        .getState()
        .setLiveContent(SPLIT_KEY, JSON.parse(paragraphDoc("old frame")), -1);
      handOffSceneVersion(SCENE_ID, two);
      expect(left.state.doc.textContent).toBe("start.");
      handOffSceneVersion(SCENE_ID, one);
      handOffSceneVersion(SCENE_ID, two);
      handOffSceneVersion(SCENE_ID, one);
      handOffSceneVersion(SCENE_ID, two);
    });
    harness.rows[SCENE_ID]!.content = two.contentJson;
    harness.rows[SCENE_ID]!.version = 2;
    await sleep(60);
    expect(left.state.doc.textContent).toBe("second");
    await typeInSingle(left, "[mine]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 2, ok: true });
    expect(dbText()).toBe("second[mine]");
  }, 30_000);

  it.each(["打鍵", "未配置ビート"])(
    "AI の本文書込み中の %s は競合として画面に残る",
    async (draft) => {
      readScenesThroughIpc();
      const { left } = await openSingle();
      const release = holdSaves("start.\n[ai]");
      let apply!: ReturnType<typeof autoApplyProseProposal>;
      act(() => {
        apply = autoApplyProseProposal({
          stagingId: "ai-handoff",
          sceneId: SCENE_ID,
          mode: "append",
          text: "[ai]",
          baseVersion: 0,
        });
      });
      await waitFor(() => expect(harness.requests).toBe(1));
      if (draft === "打鍵") await typeInSingle(left, "[mine]");
      else addBeat();
      await release();
      await expect(apply).resolves.toEqual({ applied: true });
      expect(useExternalWriteStore.getState().conflicts).toMatchObject([
        { documentKey: SPLIT_KEY, opType: "doc.step" },
      ]);
      expect(left.state.doc.textContent).toBe(
        draft === "打鍵" ? "start.[mine]" : "start.",
      );
      if (draft === "未配置ビート") {
        expect(
          useUnplacedBeatsStore.getState().getBeats(SCENE_ID),
        ).toHaveLength(1);
      }
      expect(dbText()).toBe("start.\n[ai]");
    },
    30_000,
  );

  // 残る制限の確認：開いている欄が古い版のままになる順でも、打った文は画面に残る。
  it.each(["応答が失われる", "読込み中に確定する"])(
    "自動適用の確定後に%s時、打った文の保存は拒まれるが画面に残る",
    async (order) => {
      readScenesThroughIpc();
      const bridge = (
        window as unknown as {
          grimodex: {
            invoke: (
              c: string,
              a?: Record<string, unknown>,
            ) => Promise<unknown>;
          };
        }
      ).grimodex;
      const original = bridge.invoke;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held = false;
      bridge.invoke = async (cmd, args) => {
        const result = await original(cmd, args);
        if (order === "応答が失われる" && cmd === "agent_apply_prose_stage") {
          throw new Error("response lost");
        }
        const sql = (args as { sql?: string } | undefined)?.sql ?? "";
        if (
          order === "読込み中に確定する" &&
          !held &&
          cmd === "db_execute" &&
          sql.startsWith('select "content", "unplaced_beats_doc"')
        ) {
          held = true;
          await gate;
        }
        return result;
      };
      const apply = () =>
        autoApplyProseProposal({
          stagingId: "ai-lost",
          sceneId: SCENE_ID,
          mode: "append",
          text: "[ai]",
          baseVersion: 0,
        });

      let left: TiptapEditor;
      if (order === "応答が失われる") {
        ({ left } = await openSingle());
        await act(async () => {
          await expect(apply()).rejects.toThrow();
        });
      } else {
        showScenes();
        await waitFor(() => expect(held).toBe(true));
        await act(async () => {
          await expect(apply()).resolves.toEqual({ applied: true });
        });
        await act(async () => release());
        left = await loadedEditor(0, "start.");
      }
      expect(dbText()).toBe("start.\n[ai]");

      await typeInSingle(left, "[mine]");
      await act(async () => {
        await harness.manualSaves.get(0)!().catch(() => {});
      });

      expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 0, ok: false });
      expect(left.state.doc.textContent).toBe("start.[mine]");
      expect(left.isEditable).toBe(true);
      expect(dbText()).toBe("start.\n[ai]");
    },
    30_000,
  );

  it("未配置ビート欄の未保存編集が Grid 通知で戻ったり、本文版を進めたりしない", async () => {
    const { left } = await openSingle();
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
    const { left } = await openSingle();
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
});

describe("TabBar の linear のボタン：分割からは保存できてから切り替える", () => {
  it("右が保存できない時は分割のままにして知らせる", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left, right } = await openSplit();
    await typeInSingle(right, "[R1]");
    harness.rows[OTHER_ID] = {
      content: paragraphDoc("other.[external]"),
      version: 1,
    };
    fireEvent.click(linearButton(view));
    await sleep(300);

    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(left.isDestroyed).toBe(false);
    expect(right.isDestroyed).toBe(false);
    expect(right.state.doc.textContent).toBe("other.[R1]");
    expect(left.state.doc.textContent).toBe("start.");
    expect(dbText()).toBe("start.");
    expect(dbText(OTHER_ID)).toBe("other.[external]");
    await waitFor(() => expect(blockedToasts()).toHaveLength(1));
  }, 30_000);

  it("保存できる時は保存してから切り替える。待つ間の 2 回目の click は無視する", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, right } = await openSplit();
    await typeInSingle(right, "[R1]");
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
    expect(dbText(OTHER_ID)).toBe("other.[R1]");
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

  it("AI の差分が pending の間は事前の保存をせず、分割と差分を保持する", async () => {
    const { view, right } = await openSplit();
    act(() => {
      useInlineAiStore.setState({ status: "diffShown", activeEditor: right });
    });

    act(() => {
      fireEvent.click(linearButton(view));
    });
    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(right.isDestroyed).toBe(false);
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(harness.toasts).toHaveLength(1);
    expect(blockedToasts()).toEqual([]);
    expect(harness.requests).toBe(0);
  }, 30_000);
});

/** 左だけが dirty の状態で linear を押し、左の保存の IPC を止めたまま返す。 */
async function clickLinearWhileLeftSaving() {
  harness.autoSaveDelay = 60_000;
  const split = await openSplit();
  await typeInSingle(split.left, "[L1]");
  const release = holdSaves();
  fireEvent.click(linearButton(split.view));
  await waitFor(() => expect(harness.requests).toBe(1));
  return { ...split, release };
}

const blockedToasts = () =>
  harness.toasts.filter((t) => BLOCKED_MESSAGE.test(t));

describe("TabBar の linear のボタン：保存を待つ間と、切り替えない状態", () => {
  it("待つ間に右で打った文も保存してから切り替える", async () => {
    const { right, release } = await clickLinearWhileLeftSaving();
    await typeInSingle(right, "[R1]");
    await release();

    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    await sleep(300);
    expect(dbText()).toBe("start.[L1]");
    expect(dbText(OTHER_ID)).toBe("other.[R1]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("待つ間に右で打った文が保存できない時は、分割のままにして文を残す", async () => {
    const { left, right, release } = await clickLinearWhileLeftSaving();
    await typeInSingle(left, "[L2]");
    await typeInSingle(right, "[R1]");
    harness.rows[OTHER_ID] = {
      content: paragraphDoc("other.[external]"),
      version: 1,
    };
    await release();
    await sleep(300);

    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(right.isDestroyed).toBe(false);
    expect(right.state.doc.textContent).toBe("other.[R1]");
    expect(dbText(OTHER_ID)).toBe("other.[external]");
    expect(left.state.doc.textContent).toBe("start.[L1][L2]");
    expect(dbText()).toBe("start.[L1][L2]");
    await waitFor(() => expect(blockedToasts()).toHaveLength(1));
  }, 30_000);

  it("待つ間に打った分が保存し直せる時は、保存してから切り替える", async () => {
    const { left, release } = await clickLinearWhileLeftSaving();
    await typeInSingle(left, "[L2]");
    await release();

    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    await sleep(100);
    expect(dbText()).toBe("start.[L1][L2]");
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("保存し直しは 3 回まで。それでも未保存なら切り替えない", async () => {
    const first = await clickLinearWhileLeftSaving();
    const { left } = first;
    let release = first.release;
    for (let round = 1; round <= 3; round++) {
      await typeInSingle(left, `[+${round}]`);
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
    const { view, left } = await openSplit();
    await typeInSingle(left, "[L1]");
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

const statusOf = (view: ReturnType<typeof render>, group: 0 | 1) =>
  view.getByTestId(`pane-${group}`).querySelector('[data-testid="status"]')!
    .textContent;

const failedSaves = () => harness.saves.filter((s) => !s.ok);

async function expectSaved(
  view: ReturnType<typeof render>,
  group: 0 | 1,
  text: string,
  editor: TiptapEditor,
) {
  await waitFor(
    () => {
      expect(statusOf(view, group)).toBe("saved");
      expect(editor.state.doc.textContent).toBe(text);
      expect(editor.getJSON()).toEqual(
        JSON.parse(harness.rows[SCENE_ID]!.content),
      );
      expect(failedSaves()).toEqual([]);
      expect(harness.toasts).toEqual([]);
    },
    { timeout: 8_000 },
  );
}

describe("分割表示：左への移動と linear への切替", () => {
  it("右の画面を閉じた時の保存が終わってから、左の画面は同じ場面を読む", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, right } = await openSplit(OTHER_ID);
    await typeInSingle(right, "[L1]");
    await typeInSingle(right, "[R1]");
    const release = holdSaves();

    act(() => useTabStore.getState().closeSecondaryGroup());
    expect(right.isDestroyed).toBe(true);
    await waitFor(() => expect(harness.requests).toBe(1));
    act(() => useTabStore.getState().setActiveTab(SCENE_ID));
    // 閉じた画面の保存が終わるまで、左は読まず、打てない。
    await act(() => sleep(100));
    expect(harness.editors[0]!.isEditable).toBe(false);
    expect(dbText()).toBe("start.");
    await release();
    const next = await loadedEditor(0, "start.[L1][R1]");

    await expectSaved(view, 0, "start.[L1][R1]", next);
  }, 30_000);

  it("右 → 左の順で打ってから linear のボタンを押すと、両方保存して切り替わる", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSplit();
    await typeInSingle(split.right, "[R1]");
    await typeInSingle(split.left, "[L1]");
    fireEvent.click(linearButton(split.view));

    await waitFor(
      () => expect(useTabStore.getState().isLinearMode).toBe(true),
      { timeout: 4_000 },
    );
    // 外れた pane の flush が済むまで待ってから、通知を見る。
    await sleep(400);
    expect(dbText()).toBe("start.[L1]");
    expect(dbText(OTHER_ID)).toBe("other.[R1]");
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);
});

function readScenesThroughIpc() {
  harness.readSceneThroughIpc = true;
  harness.autoSaveDelay = 60_000;
  useWorkspaceStore.setState({
    activeWorkspacePath: "/m4.gdx",
    workspaceOpenRevision: 1,
  });
}

const observedBody = (editor: TiptapEditor) => ({
  db: dbText(),
  screen: editor.getText(),
});

function expectBody(editor: TiptapEditor, body: string, saveError?: string) {
  expect(observedBody(editor), saveError).toEqual({
    db: body,
    screen: body,
  });
}

describe("伏線の本文保存と版の引継ぎ", () => {
  const id = "fs-handoff";
  const payoff = { payoffSceneId: SCENE_ID, payoffFromPos: 1, payoffToPos: 4 };
  const release = {
    payoffSceneId: null,
    payoffFromPos: null,
    payoffToPos: null,
  };

  function installForeshadowWrites(
    placedPayoff = false,
    onCreate?: () => void,
  ) {
    readScenesThroughIpc();
    const row = harness.rows[SCENE_ID]!;
    const root = {
      id,
      projectId: PROJECT_ID,
      title: "clue",
      version: 0,
      ...release,
      ...(placedPayoff ? payoff : {}),
      createdAt: 0,
      updatedAt: 0,
      maintenanceTransactionId: "foreshadow-tx",
      undoJournalId: "foreshadow-undo",
    };
    const setups = new Map<string, Record<string, unknown>>();
    const createRequestIds = new Set<unknown>();
    const bridge = window.grimodex!;
    const invoke = vi.fn(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === "tree_node_patch") {
          const { baseVersion, patch, updatedAt } = args!.payload as {
            baseVersion?: number;
            patch: { content: string };
            updatedAt: string;
          };
          const ok = baseVersion === undefined || baseVersion === row.version;
          harness.saves.push({
            sceneId: SCENE_ID,
            baseVersion,
            text: textOf(patch.content),
            ok,
          });
          if (!ok) return { ok: false, error: "scene content conflict" };
          row.content = patch.content;
          row.version++;
          return {
            ok: true,
            value: {
              id: SCENE_ID,
              projectId: PROJECT_ID,
              version: row.version,
              updatedAt,
            },
          };
        }
        if (command === "db_execute") {
          const { sql } = args as { sql: string };
          if (
            sql.includes('from "tree_nodes" where "tree_nodes"."id" = ?') &&
            sql.startsWith('select "id",')
          ) {
            const record: Record<string, unknown> = {
              ...node(SCENE_ID),
              ...row,
            };
            return {
              ok: true,
              value: {
                rows: [
                  Object.fromEntries(
                    Object.entries(getTableColumns(treeNodes)).map(
                      ([key, column]) => [column.name, record[key] ?? null],
                    ),
                  ),
                ],
              },
            };
          }
          if (sql.startsWith('select "id" from "foreshadows"')) {
            return { ok: true, value: { rows: [{ id }] } };
          }
        }
        if (command === "foreshadow_setup_create_ai") {
          expect(args?.baseVersion).toBe(root.version);
          expect(createRequestIds.has(args?.requestId)).toBe(false);
          createRequestIds.add(args?.requestId);
          setups.set(String(args?.id), { ...args, createdAt: 0, updatedAt: 0 });
          root.version++;
          onCreate?.();
          return { ok: true, value: { ...root } };
        }
        if (command === "foreshadow_resolve_orphan") {
          const { setupId, baseVersion } = args!.payload as {
            setupId: string;
            baseVersion: number;
          };
          expect(baseVersion).toBe(root.version);
          expect(setups.delete(setupId)).toBe(true);
          root.version++;
          return { ok: true, value: { foreshadow: { ...root } } };
        }
        if (command === "foreshadow_update") {
          const patch = args!.patch as typeof payoff & { baseVersion: number };
          expect(patch.baseVersion).toBe(root.version);
          const next = patch.payoffSceneId ? payoff : release;
          Object.assign(root, next, { version: root.version + 1 });
          return { ok: true, value: { ...root } };
        }
        if (command === "foreshadow_save_anchors_for_scene") {
          return { ok: true, value: [{ ...root }] };
        }
        if (
          command === "foreshadow_get" ||
          command === "foreshadow_list_with_labels"
        ) {
          return {
            ok: true,
            value: { foreshadows: [{ ...root }], setups: [...setups.values()] },
          };
        }
        return bridge.invoke(command, args);
      },
    );
    vi.stubGlobal("grimodex", { ...bridge, invoke });
    useForeshadowStore.setState({
      items: [
        { ...normalizeForeshadowRow(root), label: "planned", setupCount: 0 },
      ],
      proposeResults: {
        [id]: ["[clue-1]", "[clue-2]"].map((suggestedText) => ({
          sceneId: SCENE_ID,
          kind: "inserted_new" as const,
          suggestedText,
          rationale: "",
          predictedStrength: "subtle" as const,
        })),
      },
    });
    return { setups, invoke };
  }

  beforeEach(() => {
    useGlobalHistoryStore.getState().clear();
    useForeshadowStore.getState().resetForProject();
  });
  afterEach(() => {
    useEditorStore.getState().setEditor(null);
    useGlobalHistoryStore.getState().clear();
    vi.unstubAllGlobals();
  });

  async function openBody(linear: boolean, placedPayoff = false) {
    if (placedPayoff) {
      harness.rows[SCENE_ID]!.content = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "sta",
                marks: [
                  {
                    type: "foreshadowPayoff",
                    attrs: { foreshadowId: id, baseVersion: 0 },
                  },
                ],
              },
              { type: "text", text: "rt." },
            ],
          },
        ],
      });
    }
    if (linear) {
      useTabStore.setState({ isLinearMode: true });
      showScenes(false, SCENE_ID, true);
    } else {
      showScenes();
    }
    const editor = await loadedEditor(0, "start.");
    useEditorStore.getState().setEditor(editor);
    return editor;
  }

  const insert = (editor: TiptapEditor) =>
    act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      await useForeshadowStore.getState().adoptInsertedNewSetup(id, 0);
    });

  it.each([false, true])(
    "未保存の文を保存し、挿入と追記を2回保存できる (linear=%s)",
    async (linear) => {
      const { setups } = installForeshadowWrites();
      const editor = await openBody(linear);
      await typeInSingle(editor, "[unsaved]");
      expect(dbText()).toBe("start.");
      await insert(editor);
      expectBody(editor, "start.[unsaved][clue-1]");
      await typeInSingle(editor, "[first]");
      await act(() => saveScene(SCENE_ID));
      await insert(editor);
      await typeInSingle(editor, "[second]");
      await act(() => saveScene(SCENE_ID));
      expectBody(editor, "start.[unsaved][clue-1][first][clue-2][second]");
      expect(setups.size).toBe(2);
      expect(
        harness.saves.map(({ baseVersion, ok }) => [baseVersion, ok]),
      ).toEqual([0, 1, 2, 3, 4].map((version) => [version, true]));
    },
  );

  it.each([false, true])(
    "外が先に本文を書いたら伏線行の作成前に断る (linear=%s)",
    async (linear) => {
      const { setups, invoke } = installForeshadowWrites();
      const editor = await openBody(linear);
      Object.assign(harness.rows[SCENE_ID]!, {
        content: paragraphDoc("[external]"),
        version: 1,
      });
      await insert(editor);
      expect(dbText()).toBe("[external]");
      expect(harness.saves).toEqual([]);
      expect(setups.size).toBe(0);
      expect(
        invoke.mock.calls.some(
          ([command]) => command === "foreshadow_setup_create_ai",
        ),
      ).toBe(false);
      expect(harness.toasts).toContain("採用に失敗しました");
    },
  );

  it.each([
    [false, "undo"],
    [false, "redo"],
    [true, "undo"],
    [true, "redo"],
  ] as const)("挿入の %s/%s 後に追記できる", async (linear, direction) => {
    const { setups } = installForeshadowWrites();
    const editor = await openBody(linear);
    await insert(editor);
    await act(() => useGlobalHistoryStore.getState().undo());
    if (direction === "redo")
      await act(() => useGlobalHistoryStore.getState().redo());
    await typeInSingle(editor, "[after]");
    await act(() => saveScene(SCENE_ID));
    expectBody(
      editor,
      direction === "redo" ? "start.[clue-1][after]" : "start.[after]",
    );
    expect(setups.size).toBe(direction === "redo" ? 1 : 0);
  });

  it.each([
    [false, "release"],
    [false, "undo"],
    [false, "redo"],
    [true, "release"],
    [true, "undo"],
    [true, "redo"],
  ] as const)("回収解除の %s/%s 後に追記できる", async (linear, direction) => {
    installForeshadowWrites(true);
    const editor = await openBody(linear, true);
    expect(JSON.stringify(editor.getJSON())).toContain("foreshadowPayoff");
    await act(() =>
      useForeshadowStore.getState().update(id, release, PROJECT_ID),
    );
    if (direction !== "release")
      await act(() => useGlobalHistoryStore.getState().undo());
    if (direction === "redo")
      await act(() => useGlobalHistoryStore.getState().redo());
    expect(JSON.stringify(editor.getJSON()).includes("foreshadowPayoff")).toBe(
      direction === "undo",
    );
    await typeInSingle(editor, "[after]");
    await act(() => saveScene(SCENE_ID));
    expectBody(editor, "start.[after]");
    expect(harness.rows[SCENE_ID]!.content.includes("foreshadowPayoff")).toBe(
      direction === "undo",
    );
  });

  it("照合の後に外が書いたら本文の条件で断り、採用成功を出さない", async () => {
    const { setups } = installForeshadowWrites(false, () => {
      Object.assign(harness.rows[SCENE_ID]!, {
        content: paragraphDoc("[external]"),
        version: 1,
      });
    });
    const editor = await openBody(false);
    await insert(editor);
    expect(dbText()).toBe("[external]");
    expect(editor.getText()).toBe("start.");
    expect(setups.size).toBe(1);
    expect(harness.saves).toEqual([
      { sceneId: SCENE_ID, baseVersion: 0, text: "start.[clue-1]", ok: false },
    ]);
    expect(harness.toasts).toContain("採用に失敗しました");
    expect(harness.toasts).not.toContain("採用しました");
  });

  it("閉じた場面でも挿入履歴が持つ版で取り消しとやり直しを保存する", async () => {
    const { setups } = installForeshadowWrites();
    const editor = await openBody(false);
    await insert(editor);
    cleanup();
    await act(() => useGlobalHistoryStore.getState().undo());
    expect(dbText()).toBe("start.");
    expect(setups.size).toBe(0);
    await act(() => useGlobalHistoryStore.getState().redo());
    expect(dbText()).toBe("start.[clue-1]");
    expect(setups.size).toBe(1);
    expect(
      harness.saves.map(({ baseVersion, ok }) => [baseVersion, ok]),
    ).toEqual([
      [0, true],
      [1, true],
      [2, true],
    ]);
  });

  it("外部の場面は伏線の印を持てないので、行を作らずに断り、本文は保存できる", async () => {
    const { setups } = installForeshadowWrites();
    const { useTreeStore } = await import("@/features/tree/treeStore");
    const nodes = useTreeStore.getState().nodes;
    useTreeStore.setState({
      nodes: nodes.map((n) =>
        n.id === SCENE_ID ? { ...n, sourceUri: "file:///tmp/a.md" } : n,
      ),
    });
    const editor = await openBody(false);
    await insert(editor);
    expect(harness.toasts).toContain("採用に失敗しました");
    expect(setups.size).toBe(0);
    await typeInSingle(editor, "[after]");
    await act(() => saveScene(SCENE_ID));
    expect(dbText()).toBe("start.[after]");
    useTreeStore.setState({ nodes });
  });

  it("挿入履歴は後から保存した本文を巻き戻さず、他の段は残す", async () => {
    const { setups } = installForeshadowWrites();
    const editor = await openBody(false);
    useGlobalHistoryStore.getState().push({
      kind: "foreshadow",
      label: "earlier",
      undo: async () => {},
      redo: async () => {},
    });
    await insert(editor);
    await typeInSingle(editor, "[later]");
    await act(() => useGlobalHistoryStore.getState().undo());
    // 版の衝突として扱う。別の扱いだと履歴が全部消える。
    expect(
      useGlobalHistoryStore.getState().past.map(({ label }) => label),
    ).toEqual(["earlier"]);
    expectBody(editor, "start.[clue-1][later]");
    expect(setups.size).toBe(1);
    expect(
      harness.saves.map(({ baseVersion, ok }) => [baseVersion, ok]),
    ).toEqual([
      [0, true],
      [1, true],
    ]);
  });

  it("回収解除の後に本文を保存していても、解除を取り消せる", async () => {
    installForeshadowWrites(true);
    const editor = await openBody(false, true);
    await act(() =>
      useForeshadowStore.getState().update(id, release, PROJECT_ID),
    );
    await typeInSingle(editor, "[later]");
    await act(() => saveScene(SCENE_ID));
    await act(() => useGlobalHistoryStore.getState().undo());
    expectBody(editor, "start.[later]");
    expect(harness.rows[SCENE_ID]!.content).toContain("foreshadowPayoff");
  });

  it.each([false, true])(
    "挿入した文が選択されたまま残る (linear=%s)",
    async (linear) => {
      installForeshadowWrites();
      const editor = await openBody(linear);
      await act(async () => {
        editor.commands.setTextSelection(1);
        await useForeshadowStore.getState().adoptInsertedNewSetup(id, 0);
      });
      const { from, to } = editor.state.selection;
      expect([from, to]).toEqual([1, 1 + "[clue-1]".length]);
    },
  );

  it.each([false, true])(
    "回収解除とその取り消しでカーソルが動かない (linear=%s)",
    async (linear) => {
      installForeshadowWrites(true);
      const editor = await openBody(linear, true);
      act(() => void editor.commands.setTextSelection(3));
      await act(() =>
        useForeshadowStore.getState().update(id, release, PROJECT_ID),
      );
      expect(editor.state.selection.from).toBe(3);
      await act(() => useGlobalHistoryStore.getState().undo());
      expect(editor.state.selection.from).toBe(3);
    },
  );
});

describe.each(["linear", "別の pane"] as const)(
  "保存中に %s へ移る",
  (target) => {
    async function switchWhileSaving(
      waitForHistory = false,
      autoSaveDelay?: number,
    ) {
      readScenesThroughIpc();
      if (autoSaveDelay) harness.autoSaveDelay = autoSaveDelay;
      // 履歴の書込み中は、本文を捕捉済みでも DB の本文保存はまだ始まらない。
      if (waitForHistory) {
        setRecorderEnabled(true);
        await initRecorderForProject(PROJECT_ID, "/m4.gdx");
      }
      const view = showScenes(false, SCENE_ID, true);
      const source = await loadedEditor(0, "start.");
      const releaseA = holdSaves(
        waitForHistory ? "timelapse_append_batch" : "start.[A]",
      );
      const releaseB = holdSaves("start.[A][B]");
      await typeInSingle(source, "[A]");
      const saveA = harness.manualSaves.get(0)!;
      // 保存が拒まれる試験もあるので、手動保存の拒否はここで受ける（通知は自動保存の側）。
      act(() => void Promise.resolve(saveA()).catch(() => {}));
      await waitFor(() => {
        if (waitForHistory) expect(harness.timelapseAppendStarted).toBe(true);
        else expect(harness.requests).toBeGreaterThan(0);
      });
      await typeInSingle(source, "[B]");

      fireEvent.click(linearButton(view));
      if (target === "別の pane") fireEvent.click(linearButton(view));
      const receiverIndex = target === "linear" ? 1 : 2;
      expect(source.isDestroyed).toBe(true);
      expect(harness.editors[receiverIndex]?.isEditable).toBe(false);
      expect(dbText()).toBe("start.");
      return { releaseA, releaseB, receiverIndex };
    }

    async function saveC(editor: TiptapEditor) {
      await typeInSingle(editor, "[C]");
      let saveError: string | undefined;
      await act(async () => {
        await saveScene(SCENE_ID).catch((error: unknown) => {
          saveError = String(error);
        });
      });
      expectBody(editor, "start.[A][B][C]", saveError);
    }

    /** 受け手が本文を読まず、打てないままであること。 */
    async function expectWaiting(index: number) {
      await act(() => sleep(100));
      expect(harness.editors[index]!.isEditable).toBe(false);
      expect(harness.editors[index]!.getText()).toBe("");
    }

    it.each([false, true])(
      "追従の保存まで確定してから読み込み、続きを保存できる（履歴の書込み待ち=%s）",
      async (waitForHistory) => {
        const { releaseA, releaseB, receiverIndex } =
          await switchWhileSaving(waitForHistory);
        await expectWaiting(receiverIndex);
        await releaseA();
        // A が確定しても、追従の B が残る間は読まない。
        await waitFor(() => expect(dbText()).toBe("start.[A]"));
        await expectWaiting(receiverIndex);
        await releaseB();

        await saveC(await loadedEditor(receiverIndex, "start.[A][B]"));
      },
      30_000,
    );

    it("上限を超えたら読込み失敗にし、保存が終わると読み直して続きを保存できる", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { releaseA, releaseB, receiverIndex } = await switchWhileSaving();
        harness.toasts.length = 0;
        await act(() => vi.advanceTimersByTimeAsync(PREVIOUS_SAVE_WAIT_MS));
        const limitToasts = () =>
          harness.toasts.filter((message) =>
            message.includes("前の保存がまだ終わっていません"),
          );
        await waitFor(() => expect(limitToasts()).toHaveLength(1));
        await expectWaiting(receiverIndex);
        // 打った分はまだ保存待ちで、DB は元のまま。
        expect(dbText()).toBe("start.");
        await releaseA();
        await releaseB();

        await saveC(await loadedEditor(receiverIndex, "start.[A][B]"));
        expect(limitToasts()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    }, 30_000);

    // 残る制限：pane の自動の読み直しは帯を閉じない（linear は読込みの成功で片付ける）。
    it.runIf(target === "別の pane")(
      "上限の後の読み直しでは帯が残り、もう一度再読み込みを要求すると閉じる",
      async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const { releaseA, releaseB, receiverIndex } =
            await switchWhileSaving();
          const conflicts = () => useExternalWriteStore.getState().conflicts;
          const reload = () =>
            act(() =>
              useExternalWriteStore.getState().bumpReloadNonce(SPLIT_KEY),
            );
          act(() =>
            useExternalWriteStore.getState().pushConflict({
              documentKey: SPLIT_KEY,
              sceneId: SCENE_ID,
              domain: "editor",
              opType: "doc.step",
              entityId: SCENE_ID,
            }),
          );
          reload();
          await act(() => vi.advanceTimersByTimeAsync(PREVIOUS_SAVE_WAIT_MS));
          await releaseA();
          await releaseB();
          await loadedEditor(receiverIndex, "start.[A][B]");
          expect(conflicts()).toHaveLength(1);

          reload();
          await waitFor(() => expect(conflicts()).toHaveLength(0));
          await loadedEditor(receiverIndex, "start.[A][B]");
        } finally {
          vi.useRealTimers();
        }
      },
      30_000,
    );

    // pane は切替の終わりで読込みの effect が走り直すので、linear だけ。
    it.runIf(target === "linear")(
      "待ちが明けた時に workspace の切替中なら、切替が終わるまで読まない",
      async () => {
        const { releaseA, releaseB, receiverIndex } = await switchWhileSaving();
        const switching = (workspaceSwitchInProgress: boolean) =>
          act(() => useWorkspaceStore.setState({ workspaceSwitchInProgress }));
        const loads = () => vi.mocked(loadSceneFull).mock.calls.length;
        const loadsBefore = loads();
        switching(true);
        try {
          await releaseA();
          await releaseB();
          await act(() => sleep(100));
          // 本文は完了の通知で先に入るので、読込みの要求と入力の可否で見る。
          expect(loads()).toBe(loadsBefore);
          expect(harness.editors[receiverIndex]?.isEditable).toBe(false);
        } finally {
          switching(false);
        }
        await loadedEditor(receiverIndex, "start.[A][B]");
        expect(loads()).toBeGreaterThan(loadsBefore);
      },
      30_000,
    );

    it("前の保存が失敗した時は、残った分の自動の再試行を待ってから、確定している本文を読む", async () => {
      const { releaseA, releaseB, receiverIndex } = await switchWhileSaving(
        false,
        1_000,
      );
      // 別の書込みが版を進めた形。止めている A も、残った B の再試行も拒まれる。
      harness.rows[SCENE_ID]!.version += 1;
      await releaseA();
      await expectWaiting(receiverIndex);
      await releaseB();

      // 再試行は自動保存の間隔の後に走る。上限（10 秒）は待たない。
      if (target === "別の pane") {
        fireEvent.click(await screen.findByText("sceneLoad.openSavedBody"));
      }
      await waitFor(
        () => expect(harness.editors[receiverIndex]?.isEditable).toBe(true),
        { timeout: 6_000 },
      );
      await loadedEditor(receiverIndex, "start.");
    }, 30_000);

    // linear の block は自分の場面しか読まないので、pane だけ。
    it.runIf(target === "別の pane")(
      "待っている画面が別の場面へ移っても、移った先で打った文は保存される",
      async () => {
        const { releaseA, releaseB, receiverIndex } = await switchWhileSaving();
        await expectWaiting(receiverIndex);
        act(() =>
          useTabStore.setState({
            tabs: [sceneTab(SCENE_ID), sceneTab(OTHER_ID)],
            activeTabId: OTHER_ID,
          }),
        );
        const other = await loadedEditor(receiverIndex, "other.");
        await typeInSingle(other, "[Y]");
        let save!: Promise<void>;
        act(() => {
          save = saveScene(OTHER_ID);
        });
        await releaseA();
        await releaseB();
        await act(async () => save);

        expect(dbText(OTHER_ID)).toBe("other.[Y]");
        expect(dbText()).toBe("start.[A][B]");
      },
      30_000,
    );
  },
);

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

async function typeAtStart(editor: TiptapEditor, text: string) {
  act(() => editor.commands.insertContentAt(1, text));
  await sleep(60);
}

function seedForeshadow() {
  harness.rows[SCENE_ID] = { content: foreshadowDoc, version: 0 };
  harness.foreshadow = { version: 1, from: 7, to: 11 };
}

function moveSceneTo(group: 0 | 1) {
  act(() => {
    const tabs = useTabStore.getState();
    if (group === 1) tabs.openInSecondaryGroup(SCENE_ID);
    else tabs.closeSecondaryGroup();
  });
}

describe("伏線の版を保存後に取り込む", () => {
  it("左で保存して右へ移して打っても、右の保存は伏線の版で拒まれない", async () => {
    seedForeshadow();
    const { view, left } = await openSingle("start.mark");
    await typeAtStart(left, "[L1]");
    await expectSaved(view, 0, "[L1]start.mark", left);

    moveSceneTo(1);
    expect(left.isDestroyed).toBe(true);
    const right = await loadedEditor(1, "[L1]start.mark");
    await typeAtStart(right, "[R1]");
    await expectSaved(view, 1, "[R1][L1]start.mark", right);
  }, 30_000);

  it("毎回保存して反対側へ移して打つと、伏線の版で拒まれない", async () => {
    seedForeshadow();
    const { view, left } = await openSingle("start.mark");
    let editor = left;
    let text = "start.mark";
    const turns = [
      [0, "[1]"],
      [1, "[2]"],
      [0, "[3]"],
      [1, "[4]"],
    ] as const;
    for (const [index, [group, added]] of turns.entries()) {
      if (index > 0) {
        moveSceneTo(group);
        expect(editor.isDestroyed).toBe(true);
        editor = await loadedEditor(index, text);
      }
      const before = harness.paneSaves[index] ?? 0;
      await typeAtStart(editor, added);
      text = added + text;
      await expectSaved(view, group, text, editor);
      expect(harness.paneSaves[index]).toBeGreaterThan(before);
      expect(harness.saves).toHaveLength(harness.requests);
    }
    expect(harness.foreshadow!.from).toBe(7 + "[4][3][2][1]".length);
  }, 30_000);

  it("保存中に同じ画面で続けて打っても、伏線の版の取込みと食い違わない", async () => {
    seedForeshadow();
    const { view, left } = await openSingle("start.mark");
    const release = holdSaves();
    await typeAtStart(left, "[1]");
    await waitFor(() => expect(harness.requests).toBe(1));
    await typeAtStart(left, "[2]");
    await release();
    await expectSaved(view, 0, "[2][1]start.mark", left);
    await typeAtStart(left, "[3]");
    await expectSaved(view, 0, "[3][2][1]start.mark", left);
  }, 30_000);

  it("移動元の伏線の保存を待って読んだ移動先は、未保存にならない", async () => {
    harness.autoSaveDelay = 60_000;
    seedForeshadow();
    const { view, left } = await openSingle("start.mark");
    const release = holdSaves();
    await typeAtStart(left, "[1]");
    moveSceneTo(1);
    expect(left.isDestroyed).toBe(true);
    await waitFor(() => expect(harness.requests).toBe(1));
    await act(() => sleep(100));
    expect(harness.editors[1]!.isEditable).toBe(false);
    await release();
    const right = await loadedEditor(1, "[1]start.mark");

    expect(dbText()).toBe("[1]start.mark");
    expect(right.state.doc.textContent).toBe("[1]start.mark");
    // 伏線の版は、読込みの付随データが DB の行から当て直す（この土台では空に差し替えている）。
    expect(statusOf(view, 1)).toBe("saved");
    expect(failedSaves()).toEqual([]);
    expect(harness.foreshadow?.version).toBe(2);
    expect(harness.requests).toBe(1);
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

describe("未配置ビートと本文の保存", () => {
  it("未配置ビートだけの変更を保存し、分割から linear にも切り替わる", async () => {
    const split = await openSplit();
    addBeat();
    await sleep(900);

    expect(failedSaves()).toEqual([]);
    await expectSaved(split.view, 0, "start.", split.left);
    expect(statusOf(split.view, 1)).toBe("saved");
    expect(dbText(OTHER_ID)).toBe("other.");
    expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
    expect(harness.toasts).toEqual([]);

    fireEvent.click(linearButton(split.view));
    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("autosave の前に打っても、本文とビートを保存できる", async () => {
    const split = await openSingle();
    addBeat();
    await typeInSingle(split.left, "[A1]");
    await sleep(900);
    await typeInSingle(split.left, "[A2]");
    await sleep(900);

    await expectSaved(split.view, 0, "start.[A1][A2]", split.left);
    expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
    expect(failedSaves()).toEqual([]);
    expect(harness.toasts).toEqual([]);
  }, 30_000);

  it("保存中にビートを足して打ち続けても、本文とビートを保存できる", async () => {
    const split = await openSingle();
    const release = holdSaves();
    await typeInSingle(split.left, "[L1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    addBeat();
    await typeInSingle(split.left, "[L2]");
    await sleep(300);
    await release();
    await sleep(1200);

    await expectSaved(split.view, 0, "start.[L1][L2]", split.left);
    expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
  }, 30_000);

  it.each([0, 1] as const)(
    "pane %i で未配置から本文へ置くと、保存でき、ビートはちょうど 1 回",
    async (group) => {
      harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify([BEAT]);
      const view = showScenes(group === 1, group === 0 ? SCENE_ID : OTHER_ID);
      const editor = await loadedEditor(group, "start.");
      act(() => {
        expect(placeBeatAtEnd(editor, SCENE_ID, BEAT)).toBe(true);
      });
      await sleep(1200);

      await expectSaved(view, group, "start.beat", editor);
      expect(beatCounts()).toEqual({ placed: 1, unplaced: 0 });
      expectOneBeatPerSave();
      expect(failedSaves()).toEqual([]);
      expect(harness.toasts).toEqual([]);
    },
    30_000,
  );

  it.each([0, 1] as const)(
    "pane %i で本文から未配置へ戻すと、保存でき、ビートはちょうど 1 回",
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
      const view = showScenes(group === 1, group === 0 ? SCENE_ID : OTHER_ID);
      const editor = await loadedEditor(group, "start.beat");
      act(() => {
        expect(unplaceBeat(editor, BEAT.id, SCENE_ID)).toBe(true);
      });
      await sleep(1200);

      await expectSaved(view, group, "start.", editor);
      expect(beatCounts()).toEqual({ placed: 0, unplaced: 1 });
      expectOneBeatPerSave();
      expect(failedSaves()).toEqual([]);
      expect(harness.toasts).toEqual([]);
    },
    30_000,
  );
});

describe("本文の編集をはさんだ未配置ビート", () => {
  it.each([0, 1] as const)(
    "pane %i で打つ → 未配置ビートを変える → 同じ pane で打つ",
    async (group) => {
      harness.autoSaveDelay = 600;
      const view = showScenes(group === 1, group === 0 ? SCENE_ID : OTHER_ID);
      const editor = await loadedEditor(group, "start.");
      await typeInSingle(editor, "[A]");
      addBeat();
      await typeInSingle(editor, "[B]");
      await expectSaved(view, group, "start.[A][B]", editor);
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
        if (direction === "place") {
          harness.rows[SCENE_ID]!.unplacedBeatsDoc = JSON.stringify([BEAT]);
        } else {
          harness.rows[SCENE_ID]!.content = placedStart;
          useTreeStore.setState({
            nodePreviews: { [SCENE_ID]: { placed: "[]", unplaced: null } },
          });
        }
        const view = showScenes(
          typist === 1,
          typist === 0 ? SCENE_ID : OTHER_ID,
        );
        const start = direction === "place" ? "start." : "start.beat";
        let editor = await loadedEditor(typist, start);
        await typeInSingle(editor, "[A]");
        if (saved) {
          await expectSaved(
            view,
            typist,
            start.replace("start.", "start.[A]"),
            editor,
          );
        }
        if (typist !== group) {
          if (group === 1) moveSceneTo(1);
          else {
            act(() => useTabStore.getState().setActiveGroup(1));
            moveSceneTo(0);
          }
          expect(editor.isDestroyed).toBe(true);
          editor = await loadedEditor(
            group,
            start.replace("start.", "start.[A]"),
          );
        }
        act(() => expect(directions[direction].move(editor)).toBe(true));

        const text = direction === "place" ? "start.[A]beat" : "start.[A]";
        await expectSaved(view, group, text, editor);
        expect(beatCounts()).toEqual(directions[direction].result);
        expect(dbText()).toContain("start.[A]");
        expectOneBeatPerSave();
      },
      30_000,
    );
  });
});

function notifySaved(
  version: number,
  content?: object,
  context?: PersistedPeerContext,
) {
  act(() => {
    announcePersistedBinding(
      SPLIT_KEY,
      createEditorInstanceId("other"),
      { ...SPLIT_KEY, nodeType: "scene", loadedVersion: version },
      content,
      context,
    );
  });
}

describe("外部の保存通知を受け取る場面", () => {
  function writeWithBodylessNotice(editor: TiptapEditor, text: string) {
    const row = harness.rows[SCENE_ID]!;
    const baseVersion = row.version;
    row.content = paragraphDoc(text);
    row.version += 1;
    notifySaved(row.version, undefined, {
      baseVersion,
      lineage: { other: row.version },
      savedDoc: editor.schema.nodeFromJSON(JSON.parse(row.content)),
    });
  }

  it("本文が省かれた通知でも保存済み本文を取り込み、その版から保存できる", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left } = await openSingle();
    writeWithBodylessNotice(left, "start.[1]");
    expect(left.state.doc.textContent).toBe("start.[1]");
    expect(statusOf(view, 0)).toBe("saved");

    await typeInSingle(left, "[R]");
    await act(async () => harness.manualSaves.get(0)!());
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
    await expectSaved(view, 0, "start.[1][R]", left);
  }, 30_000);

  it("本文が省かれた通知で取り込んだ外部の本文は undo で消えない", async () => {
    const { view, left } = await openSingle();
    writeWithBodylessNotice(left, "start.[1]");
    expect(left.state.doc.textContent).toBe("start.[1]");
    expect(undoDepth(left.state)).toBe(0);

    act(() => {
      left.commands.undo();
    });
    await expectSaved(view, 0, "start.[1]", left);
  }, 30_000);

  it("本文の無い通知が 2 回続いても追いつく", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left } = await openSingle();
    writeWithBodylessNotice(left, "start.[1]");
    writeWithBodylessNotice(left, "start.[1][2][3]");
    expect(left.state.doc.textContent).toBe("start.[1][2][3]");

    await typeInSingle(left, "[R]");
    await act(async () => harness.manualSaves.get(0)!());
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 2, ok: true });
    await expectSaved(view, 0, "start.[1][2][3][R]", left);
  }, 30_000);

  it("どちらも含まない本文の無い通知では、版を進めない", async () => {
    harness.autoSaveDelay = 60_000;
    const { left } = await openSingle();
    await typeInSingle(left, "[L]");
    await act(async () => harness.manualSaves.get(0)!());

    harness.rows[SCENE_ID] = { content: paragraphDoc("sent"), version: 2 };
    notifySaved(2, undefined, {
      baseVersion: 1,
      lineage: { other: 1 },
      savedDoc: left.schema.nodeFromJSON(JSON.parse(paragraphDoc("sent"))),
    });
    await typeInSingle(left, "[R]");
    await act(async () => harness.manualSaves.get(0)!().catch(() => {}));

    expect(left.state.doc.textContent).toBe("start.[L][R]");
    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: false });
    expect(dbText()).toBe("sent");
  }, 30_000);

  it("付記の無い通知の本文（linear の保存）を当てた画面の undo は、その本文を消さない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSingle();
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
    expect(split.left.state.doc.textContent).toBe("start.linear");
    expect(undoDepth(split.left.state)).toBe(0);
    act(() => {
      split.left.commands.undo();
    });
    await sleep(100);

    expect(split.left.state.doc.textContent).toBe("start.linear");
    expect(statusOf(split.view, 0)).toBe("saved");
  }, 30_000);

  it("付記の無い通知（読込み時の埋め戻し、改名）は、今までどおり版を進める", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSingle();
    harness.rows[SCENE_ID]!.version = 1;
    notifySaved(1);
    await typeInSingle(split.left, "[R]");
    await act(async () => harness.manualSaves.get(0)!());

    expect(harness.saves.at(-1)).toMatchObject({ baseVersion: 1, ok: true });
  }, 30_000);
});

describe("AI の差分を出している場面", () => {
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
    const { left } = await openSingle();
    addBeat();
    await sleep(60);
    showDiffIn(left);
    sendBody(
      "sent",
      Object.assign(() => 0, { lineage: { other: 1 } }),
    );
    await sleep(60);
    expect(left.state.doc.textContent).toBe("start.");

    act(() => useInlineAiStore.getState().reset());
    sendBody(
      "sent",
      Object.assign(() => 0, { lineage: { other: 1 } }),
    );
    await waitFor(() => expect(left.state.doc.textContent).toBe("sent"));
  }, 30_000);

  it("未採用の文は、閉じた後に同じ場面を開き直しても出ない", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left } = await openSingle();
    await typeInSingle(left, "[L]");
    showDiffIn(left);
    act(() => {
      const end = left.state.doc.firstChild!.nodeSize - 1;
      left.view.dispatch(
        left.state.tr.insertText("[AI]", end).setMeta("addToHistory", false),
      );
    });
    expect(left.state.doc.textContent).toBe("start.[L][AI]");

    view.unmount();
    expect(left.isDestroyed).toBe(true);
    showScenes(true, OTHER_ID);
    const right = await loadedEditor(2, "start.");

    expect(right.state.doc.textContent).toBe("start.");
  }, 30_000);

  it.each([
    ["accept", "start.[L][AI]"],
    ["reject", "start.[L]"],
  ] as const)(
    "実物の生成の %s の後、画面と DB の本文がそろう",
    async (action, text) => {
      const split = await openSingle();
      await typeInSingle(split.left, "[L]");
      await expectSaved(split.view, 0, "start.[L]", split.left);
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
      expect(dbText()).toBe("start.[L]");
      act(() => {
        const diff = harness.diffs.get(split.left)!;
        if (action === "accept") diff.accept();
        else diff.rejectOrAbort();
      });
      await sleep(900);

      await expectSaved(split.view, 0, text, split.left);
    },
    30_000,
  );

  it("差分がある間は linear に切り替わらず、差分の前の未保存の打鍵が失われない", async () => {
    harness.autoSaveDelay = 60_000;
    const { view, left } = await openSingle();
    await typeInSingle(left, "[L]");
    act(() => {
      left.commands.setTextSelection(left.state.doc.firstChild!.nodeSize - 1);
    });
    await act(async () => {
      await harness.diffs
        .get(left)!
        .generate({ id: "continue", mode: "insert" } as never, {} as never);
    });
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(dbText()).toBe("start.");

    // タブバーのボタン（製品の入口）を押しても、画面も差分もそのまま。
    fireEvent.click(linearButton(view));
    await act(async () => {
      await sleep(100);
    });
    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(left.isDestroyed).toBe(false);
    expect(useInlineAiStore.getState().status).toBe("diffShown");

    // 差分を終えれば切り替えられ、打った分は保存される。
    act(() => {
      harness.diffs.get(left)!.rejectOrAbort();
    });
    fireEvent.click(linearButton(view));
    await waitFor(() => expect(useTabStore.getState().isLinearMode).toBe(true));
    await waitFor(() => expect(dbText()).toBe("start.[L]"));
  }, 30_000);
});

describe("場面の外の書込みの後の読み直し", () => {
  it("場面を読み直して回数表が空になり、その後の打鍵も保存できる", async () => {
    const split = await openSingle();
    await typeInSingle(split.left, "[L]");
    await sleep(600);
    await expectSaved(split.view, 0, "start.[L]", split.left);
    harness.rows[SCENE_ID] = {
      content: paragraphDoc("restored."),
      version: harness.rows[SCENE_ID]!.version + 1,
    };
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce(SPLIT_KEY);
    });
    await waitFor(() => {
      expect(split.left.state.doc.textContent).toBe("restored.");
    });
    await sleep(100);
    expect(harness.lineages.map((lineage) => lineage.current())).toEqual([{}]);

    await typeInSingle(split.left, "[L2]");
    await typeInSingle(split.left, "[R2]");
    await sleep(900);
    await expectSaved(split.view, 0, "restored.[L2][R2]", split.left);
  }, 30_000);
});

describe("場面の外部競合の「自分を残す」", () => {
  it("残した本文は、自分で変えた本文として扱い、写しで置き換えない", async () => {
    harness.autoSaveDelay = 60_000;
    const split = await openSingle();
    addBeat();
    await sleep(60);
    const [keep] = harness.keepMine.values();
    await act(async () => {
      await keep!();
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
    await act(async () => harness.manualSaves.get(0)!());
    await expectSaved(split.view, 0, "start.", split.left);

    sendBody(
      "sent",
      Object.assign(() => harness.rows[SCENE_ID]!.version, {
        lineage: { ...mine, other: 1 },
      }),
    );
    await waitFor(() => expect(split.left.state.doc.textContent).toBe("sent"));
  }, 30_000);
});

function sendBody(text: string, senderVersion?: LiveMirrorVersionReader) {
  act(() => {
    useSceneContentStore
      .getState()
      .setLiveContent(
        SPLIT_KEY,
        JSON.parse(paragraphDoc(text)) as object,
        "other-sender",
        senderVersion,
      );
  });
}

describe("保存と外部の写しの回数表", () => {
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
    const split = await openSingle();
    const release = holdSaves();
    await typeInSingle(split.left, "[L1]");
    await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
    await typeInSingle(split.left, "[L2]");
    await release();
    await waitFor(() => expect(contexts.length).toBeGreaterThan(0));

    const first = contexts[0]!;
    expect(Object.values(first.lineage)).toEqual([1]);
    expect(first.baseVersion).toBe(0);
    expect(textOf(JSON.stringify(first.savedDoc.toJSON()))).toBe("start.[L1]");
    await sleep(900);
    await expectSaved(split.view, 0, "start.[L1][L2]", split.left);
    unregisterPersistedBindingHandler(SPLIT_KEY, observerId);
  }, 30_000);

  type Sent = {
    version: number;
    lineage: Record<string, number> | undefined;
  };

  /**
   * 保存した本文を持つ画面でビートを編集するか、本文の下書きを作ってから写しを流す。
   */
  async function sendToUnsaved(
    reader: (mine: Record<string, number>) => Sent,
    typed = false,
  ) {
    harness.autoSaveDelay = 60_000;
    const split = await openSingle();
    if (typed) await typeInSingle(split.left, "[R]");
    else {
      await typeInSingle(split.left, "[L]");
      await act(async () => harness.manualSaves.get(0)!());
      addBeat();
      await sleep(60);
    }
    const { version, lineage } = reader(harness.lineages[0]!.current()!);
    const ownVersion = typed ? 0 : 1;
    act(() => {
      useSceneContentStore.getState().setLiveContent(
        SPLIT_KEY,
        JSON.parse(paragraphDoc("sent")) as object,
        "other-sender",
        Object.assign(() => ownVersion + version, { lineage }),
      );
    });
    await sleep(60);
    return split.left.state.doc.textContent;
  }

  const containing = (mine: Record<string, number>) => ({
    version: 0,
    lineage: { ...mine, other: 1 },
  });

  it("ビートだけで未保存の画面は、同じ版で自分を含む写しを当てる", async () => {
    await expect(sendToUnsaved(containing)).resolves.toBe("sent");
  }, 30_000);

  it("本文を自分で変えた未保存の画面は、自分を含む写しも当てない", async () => {
    await expect(sendToUnsaved(containing, true)).resolves.toBe("start.[R]");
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
      await expect(sendToUnsaved(reader)).resolves.toBe("start.[L]");
    },
    30_000,
  );
});

describe("同じ本文の写しと通知の回数表", () => {
  /** 右が版 1 で保存済みの所へ、右と同じ本文の写しを指定の版と回数表で流す。 */
  async function sendSameBody(
    version: number,
    sent: (mine: Lineage) => Lineage,
  ) {
    harness.autoSaveDelay = 60_000;
    const split = await openSingle();
    await typeInSingle(split.left, "[L]");
    await act(async () => {
      await harness.manualSaves.get(0)!();
    });
    await sleep(100);
    const before = harness.lineages[0]!.current()!;
    const lineage = sent(before);
    act(() => {
      useSceneContentStore.getState().setLiveContent(
        SPLIT_KEY,
        split.left.getJSON(),
        "other-sender",
        Object.assign(() => version, { lineage }),
      );
    });
    await sleep(60);
    return { before, lineage, after: harness.lineages[0]!.current() };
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
    const split = await openSingle();
    const body = split.left.getJSON();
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
          savedDoc: split.left.schema.nodeFromJSON(body),
        },
      );
    });
    expect(harness.lineages[0]!.current()).toEqual({ other: 3 });
  }, 30_000);
});

describe("別々の断片の分割表示", () => {
  it("未保存の断片は外からの写しで戻らず、別の断片にも混ざらない", async () => {
    harness.autoSaveDelay = 60_000;
    const leftTab = { ...sceneTab(SCENE_ID), contentType: "snippet" as const };
    const rightTab = { ...sceneTab(OTHER_ID), contentType: "snippet" as const };
    useTabStore.setState({
      tabs: [leftTab],
      activeTabId: SCENE_ID,
      secondaryTabs: [],
      secondaryActiveTabId: null,
      secondaryGroupOpen: false,
    });
    const pane = (group: 0 | 1, id: string) => (
      <EditorPane
        key={group}
        nodeId={id}
        contentType="snippet"
        groupIndex={group}
        onFocus={() => {}}
      />
    );
    const view = render(<>{pane(0, SCENE_ID)}</>);
    const left = await loadedEditor(0, "start.");
    await typeInSingle(left, "[L1]");

    act(() => {
      useTabStore.setState({
        secondaryTabs: [rightTab],
        secondaryActiveTabId: OTHER_ID,
        secondaryGroupOpen: true,
      });
    });
    view.rerender(
      <>
        {pane(0, SCENE_ID)}
        {pane(1, OTHER_ID)}
      </>,
    );
    const right = await loadedEditor(1, "other.");

    act(() => {
      useSceneContentStore
        .getState()
        .setLiveContent(
          { kind: "snippet", id: SCENE_ID },
          JSON.parse(paragraphDoc("external")),
          "external-writer",
        );
    });
    await typeInSingle(right, "[R1]");
    expect(left.state.doc.textContent).toBe("start.[L1]");
    expect(right.state.doc.textContent).toBe("other.[R1]");
    expect(harness.lineages.map((lineage) => lineage.current())).toEqual([
      undefined,
      undefined,
    ]);
  }, 30_000);
});

describe("保存通知と外部の本文の当て方", () => {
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
    const split = await openSingle("beatai");
    const saved = split.left.schema.nodeFromJSON(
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

    expect(split.left.state.doc.textContent).toBe("beatai の続き");
    const flags: unknown[] = [];
    split.left.state.doc.descendants((node) => {
      if (node.type.name === "generatedProseBlock") {
        flags.push(node.attrs.modified);
      }
    });
    expect(flags).toEqual([false]);
  }, 30_000);
});
// 保存を始めた pane が別の場面へ替わった後に終わる保存は、本文なしで知らせる。
describe("linear：本文の無い保存の完了通知", () => {
  // linear の読込みは本物の loadSceneFull（発行済みの書込みを待ってから行を読む）。
  beforeEach(() => {
    harness.readSceneThroughIpc = true;
    useWorkspaceStore.setState({
      activeWorkspacePath: "/m4.gdx",
      workspaceOpenRevision: 1,
    });
  });
  afterEach(() => {
    _resetRecorderForTests();
    const { activeWorkspacePath, workspaceOpenRevision } =
      useWorkspaceStore.getInitialState();
    useWorkspaceStore.setState({ activeWorkspacePath, workspaceOpenRevision });
  });

  async function openLinearScene() {
    harness.autoSaveDelay = 100;
    const before = harness.editors.length;
    const view = render(
      <LinearSceneBlock
        sceneId={SCENE_ID}
        scene={node(SCENE_ID)}
        isMounted
        isActive
        placeholderHeight={100}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />,
    );
    return { linear: await loadedEditor(before, "start."), view };
  }

  /**
   * 作品チャットの送信と同じ口で保存を始め、本文を書く前（履歴の書込み中）に
   * 「保存せず閉じる」。左の pane が別の場面を読み終えてから、linear で同じ場面を開く。
   */
  async function openLinearWhileClosedPaneSaves() {
    harness.autoSaveDelay = 60_000;
    setRecorderEnabled(true);
    await initRecorderForProject(PROJECT_ID, "/m4.gdx");
    const view = showScenes();
    act(() =>
      useTabStore.setState({
        tabs: [sceneTab(SCENE_ID), sceneTab(OTHER_ID)],
      }),
    );
    const left = await loadedEditor(0, "start.");
    let release!: () => void;
    harness.holdHistory = new Promise<void>((resolve) => {
      release = resolve;
      harness.releases.push(resolve);
    });
    await typeInSingle(left, "[old]");
    let sent!: Promise<unknown>;
    act(() => {
      sent = saveScene(SCENE_ID);
    });
    await waitFor(() => expect(harness.historyStarted).toBe(true));
    expect(harness.requests).toBe(0);
    fireEvent.click(
      view.container.querySelector(
        `[data-editor-tab-id="${SCENE_ID}"] button[title="common.close"]`,
      )!,
    );
    fireEvent.click(
      view.getByRole("button", { name: "editor.tab.closeWithoutSave" }),
    );
    await loadedEditor(0, "other.");
    act(() => useTabStore.setState({ isLinearMode: true }));
    const { linear, view: linearView } = await openLinearScene();
    const finishSave = async () => {
      harness.holdHistory = null;
      await act(async () => release());
      await act(async () => {
        await sent;
      });
      expect(dbText()).toBe("start.[old]");
    };
    return { linear, linearView, finishSave };
  }

  const saveFailed = expect.stringContaining("自動保存に失敗しました");
  const linearSave = async () => {
    await waitFor(() => expect(harness.saves).toHaveLength(2));
    await sleep(40);
    return harness.saves[1];
  };

  it("打つ前に届いても版を進めず、後の保存は拒まれて知らせ、先の保存の文は残る", async () => {
    const { linear, finishSave } = await openLinearWhileClosedPaneSaves();
    await finishSave();
    await sleep(60);
    // 本文は当てない。版も進めないので、打つと拒まれる。
    expect(linear.getText()).toBe("start.");
    await typeInSingle(linear, "[new]");
    expect(await linearSave()).toMatchObject({ baseVersion: 0, ok: false });
    expect(dbText()).toBe("start.[old]");
    expect(linear.getText()).toBe("start.[new]");
    expect(harness.toasts).toContainEqual(saveFailed);
  }, 30_000);

  const sceneDraft = () => retainedDraftFor(SPLIT_KEY, draftScope(PROJECT_ID));

  async function closeLinearWithRejectedSave() {
    const { linear, linearView, finishSave } =
      await openLinearWhileClosedPaneSaves();
    await typeInSingle(linear, "[new]");
    await finishSave();
    expect(await linearSave()).toMatchObject({ baseVersion: 0, ok: false });
    expect(dbText()).toBe("start.[old]");
    expect(linear.getText()).toBe("start.[new]");
    expect(harness.toasts).toContainEqual(saveFailed);

    await act(async () => linearView.unmount());
  }

  it("打った後に届いても版を進めず、打った文は下書きに残る", async () => {
    await closeLinearWithRejectedSave();
    // 画面を閉じても打った文は下書きに残り、全部の保存（アプリの終了など）は失敗する。
    expect(collectEditorRecoveryDrafts()).toContainEqual(
      expect.objectContaining({ plainText: "start.[new]" }),
    );
    expect(hasRetainedRecoveryDraftForDocument(SPLIT_KEY)).toBe(true);
    expect(retainedDraftFor(SPLIT_KEY, draftScope("other"))).toBeUndefined();
    expect(sceneDraft()).toMatchObject({
      plainText: "start.[new]",
      base: { version: 0 },
    });
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow();
    });
  }, 30_000);

  it.each(["restoreDraft", "openSavedBody"] as const)(
    "中央で開き直して %s を選ぶと、linear の古い版で再試行しない",
    async (choice) => {
      await closeLinearWithRejectedSave();
      const index = harness.editors.length;
      // 最初の SplitHarness に中央を戻す。別の pane は作らない。
      act(() =>
        useTabStore.setState({
          isLinearMode: false,
          tabs: [sceneTab(SCENE_ID)],
          activeTabId: SCENE_ID,
        }),
      );
      const restore = await screen.findByText("sceneLoad.restoreDraft");
      const saved = screen.getByText("sceneLoad.openSavedBody");
      if (choice === "restoreDraft") {
        fireEvent.click(restore);
        await loadedEditor(index, "start.[new]");
        expect(useExternalWriteStore.getState().conflicts).toMatchObject([
          { documentKey: SPLIT_KEY, domain: "tree", opType: "tree.update" },
        ]);
        // 帯が出た後、控えを消して退役保存を取り消す effect まで待つ。
        await waitFor(() => expect(sceneDraft()).toBeUndefined());
      } else {
        fireEvent.click(saved);
        await loadedEditor(index, "start.[old]");
        expect(collectEditorRecoveryDrafts()).toContainEqual(
          expect.objectContaining({ plainText: "start.[new]" }),
        );
      }
      const oldAttempts = () =>
        harness.saves.filter(
          (s) => s.baseVersion === 0 && s.text === "start.[new]",
        );
      const before = oldAttempts().length;
      expect(before).toBeGreaterThan(0);
      await act(async () => {
        // 帯または一時停止で全体の保存は失敗しうる。退役分の書込みだけを数える。
        await flushAllAutoSaves().catch((error: unknown) => {
          expect(error).toBeInstanceOf(AggregateError);
        });
      });
      expect(oldAttempts()).toHaveLength(before);
      expect(dbText()).toBe("start.[old]");
      expect(harness.rows[SCENE_ID]!.version).toBe(1);
    },
    30_000,
  );

  it("linear の保存中に中央で開くと、成功を待って下書きの選択なしで読める", async () => {
    const { linear, view } = await openLinearScene();
    const release = holdSaves("start.[new]");
    await typeInSingle(linear, "[new]");
    await waitFor(() => expect(harness.requests).toBe(1));
    view.unmount();
    expect(hasRetainedRecoveryDraftForDocument(SPLIT_KEY)).toBe(true);
    showScenes();
    expect(harness.editors[1]?.isEditable).toBe(false);
    expect(dbText()).toBe("start.");
    await release();
    await loadedEditor(1, "start.[new]");
    expect(screen.queryByText("sceneLoad.restoreDraft")).toBeNull();
    expect(dbText()).toBe("start.[new]");
    expect(sceneDraft()).toBeUndefined();
    expect(collectEditorRecoveryDrafts()).toEqual([]);
  }, 30_000);

  it("linear の AI 差分が保留中なら、書き出しにだけ下書きを残す", async () => {
    const { linear, view } = await openLinearScene();
    await typeInSingle(linear, "[new]");
    act(() => {
      useInlineAiStore.setState({ status: "diffShown", activeEditor: linear });
    });
    view.unmount();
    expect(sceneDraft()).toBeUndefined();
    expect(collectEditorRecoveryDrafts()).toContainEqual(
      expect.objectContaining({ plainText: "start.[new]" }),
    );
  }, 30_000);

  const announce = (version: number) =>
    act(() =>
      announcePersistedBinding(SPLIT_KEY, createEditorInstanceId(), {
        ...SPLIT_KEY,
        nodeType: "scene",
        loadedVersion: version,
      }),
    );

  it("本文を変えない通知（読込み時の埋め戻し、改名）では版を進める", async () => {
    const { linear } = await openLinearScene();
    harness.rows[SCENE_ID]!.version = 1;
    announce(1);
    await typeInSingle(linear, "[new]");
    await waitFor(() => expect(harness.saves).toHaveLength(1));
    expect(harness.saves[0]).toMatchObject({ baseVersion: 1, ok: true });
  }, 30_000);
});
