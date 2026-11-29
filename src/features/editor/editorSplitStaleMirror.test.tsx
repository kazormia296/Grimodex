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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocumentTarget } from "./document/types";
import type { useAgentProseStaging } from "./inlineAi/useAgentProseStaging";

const SCENE_ID = "scene-split";
const OTHER_ID = "scene-other";
const PROJECT_ID = "project-1";

const harness = vi.hoisted(() => ({
  editors: [] as TiptapEditor[],
  rows: {} as Record<string, { content: string; version: number }>,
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
}));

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

vi.mock("@/features/revision/autoRevisionScheduler", () => ({
  scheduleAutoRevision: vi.fn(),
}));

vi.mock("@/features/editor/document/loadEditorDocument", () => ({
  targetFromTab: (_contentType: string, id: string) => ({
    kind: "tree",
    id,
    nodeType: "scene",
    storage: "database",
  }),
  loadEditorDocument: vi.fn(
    async (target: Extract<EditorDocumentTarget, { kind: "tree" }>) => {
      const row = harness.rows[target.id]!;
      return {
        binding: { ...target, loadedVersion: row.version },
        content: JSON.parse(row.content),
        unplacedBeatsDoc: "[]",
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
import { createEditorInstanceId } from "./document/documentKey";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { resetPendingGuardThrottle } from "./inlineAi/pendingGuard";
import { TabBar } from "./TabBar";
import { createEditorInputScopeKey } from "./editorInputReady";
import { _resetRetainedEditorRecoveryDraftsForTests } from "./editorSaveRegistry";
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
        };
        harness.requests += 1;
        if (harness.hold) await harness.hold;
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
        row.content = payload.contentJson;
        row.version += 1;
        return {
          ok: true,
          value: {
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            contentVersion: row.version,
            contentUpdatedAt: payload.updatedAt,
            foreshadowRows: [],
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

const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

async function openSplit() {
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
    secondaryGroupOpen: true,
  });
  const view = render(<SplitHarness />);
  const [left, right] = harness.editors as [TiptapEditor, TiptapEditor];
  await waitFor(() => {
    expect(left.isEditable).toBe(true);
    expect(right.isEditable).toBe(true);
    expect(left.state.doc.textContent).toBe("start.");
    expect(right.state.doc.textContent).toBe("start.");
  });
  await sleep(50);
  return { view, left, right };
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

/** 左で打ち、左の保存が終わる前に右で打つ。右の保存は古い版で拒まれる。 */
async function reachConflict() {
  const split = await openSplit();
  const { left, right } = split;
  const release = holdSaves();
  await typeIn(left, right, "[L1]");
  await waitFor(() => expect(harness.requests).toBe(1), { timeout: 8_000 });
  await typeIn(right, left, "[R1]");
  expect(right.state.doc.textContent).toBe("start.[L1][R1]");
  await release();
  await waitSaves(2);
  expect(harness.saves.map((s) => s.ok)).toEqual([true, false]);
  expect(dbText()).toBe("start.[L1]");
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
  harness.saves.length = 0;
  harness.toasts.length = 0;
  harness.hold = null;
  harness.requests = 0;
  harness.autoSaveDelay = 200;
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

describe("分割表示の同じ場面：版の古い側の live mirror", () => {
  it("衝突の後に右で打っても、左の保存済みの文は画面からも DB からも消えない", async () => {
    const { left, right } = await reachConflict();

    // 左は版が進んでいる。右の追記を左へ写さない。
    await typeIn(right, left, "[R2]");
    expect(left.state.doc.textContent).toBe("start.[L1]");

    await typeIn(left, right, "[L2]");
    await waitDbText("start.[L1][L2]");

    await typeIn(right, left, "[R3]");
    expect(left.state.doc.textContent).toBe("start.[L1][L2]");

    await typeIn(left, right, "[L3]");
    await waitDbText("start.[L1][L2][L3]");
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
    expect(harness.toasts.filter((t) => BLOCKED_MESSAGE.test(t))).toHaveLength(
      1,
    );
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
  it("待つ間に右で打った文が保存できない時は、分割のままにして文を残す", async () => {
    const { left, right, release } = await clickLinearWhileLeftSaving();
    await typeIn(right, left, "[R1]");
    await release();
    await sleep(300);

    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
    expect(right.isDestroyed).toBe(false);
    expect(right.state.doc.textContent).toBe("start.[L1][R1]");
    expect(blockedToasts()).toHaveLength(1);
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
    expect(blockedToasts()).toHaveLength(1);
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
