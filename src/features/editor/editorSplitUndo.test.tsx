// @vitest-environment happy-dom
// 分割表示で同じ文書を左右に開いた時、反対側の本文を受けた画面の「元に戻す・やり直し」が
// 相手の文を画面と DB から消さないことの回帰試験。
// 実物のまま通す：EditorPane、useAutoSave、saveEditorDocument、persistSceneBody、
// editorSaveRegistry、documentSaveCoordinator、mutationGate、sceneContentStore、
// 記録を空にする処理、ごみ箱の捕捉の plugin と store。
// 偽物：文書の読み込み、native の IPC（版の検査は grimodex-db の scene_body.rs と同じ条件）、
// 断片の store の保存。
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { redoDepth, undoDepth } from "@tiptap/pm/history";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocumentTarget } from "./document/types";
import type { useAgentProseStaging } from "./inlineAi/useAgentProseStaging";
import type { TabContentType } from "./tabStore";

const SCENE_ID = "scene-split";
const SNIPPET_ID = "snippet-split";
const PROJECT_ID = "project-1";

const harness = vi.hoisted(() => ({
  editors: [] as TiptapEditor[],
  /** 場面・ノートの本文の行。断片の本文も同じ形で持つ。 */
  row: { content: "", version: 0 },
  saves: [] as { baseVersion: number | undefined; ok: boolean }[],
  trashCreates: [] as string[],
  loadedTargets: [] as unknown[],
  /** 伏線の版。印の位置か文字列が前の保存と違う時だけ上げる。 */
  foreshadow: null as { version: number; anchor: string } | null,
}));

vi.mock("sonner", () => {
  const record = () => {};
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
  targetFromTab: (
    contentType: string,
    id: string,
    options?: { tree?: { nodeType: string; storage: string } },
  ) =>
    contentType === "snippet"
      ? { kind: "snippet", id }
      : {
          kind: "tree",
          id,
          nodeType: options?.tree?.nodeType ?? "scene",
          storage: options?.tree?.storage ?? "database",
        },
  loadEditorDocument: vi.fn(async (target: EditorDocumentTarget) => {
    harness.loadedTargets.push(target);
    return {
      binding: { ...target, loadedVersion: harness.row.version },
      content: JSON.parse(harness.row.content),
      unplacedBeatsDoc: "[]",
      projectId: "project-1",
    };
  }),
}));

vi.mock("@/features/editor/document/sceneSidecars", () => ({
  loadSceneSidecars: vi.fn(async () => ({
    authorshipSpans: [],
    foreshadowAnchors: [],
  })),
  applySceneSidecars: vi.fn(),
}));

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
    autoSaveDelay: 200,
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
  return { useDropTarget: () => createRef<HTMLDivElement>() };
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
  return { ...actual, useTypewriterScroll: vi.fn() };
});
vi.mock("@/features/lint/useLinter", () => ({ useLinter: vi.fn() }));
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
vi.mock("@/features/editor/Toolbar", () => ({ Toolbar: () => null }));
vi.mock("@/features/editor/EditorPaneRibbon", () => ({
  EditorPaneRibbon: () => null,
}));
vi.mock("@/features/editor/EditorPaneViewport", () => ({
  EditorPaneViewport: () => null,
}));
vi.mock("@/features/editor/EditorPaneStatusBar", () => ({
  EditorPaneStatusBar: () => null,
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
  useTranslation: () => ({ t: (key: string) => key }),
}));

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", StubResizeObserver);

import { EditorPane } from "./EditorPane";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { _resetRetainedEditorRecoveryDraftsForTests } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useSceneContentStore } from "./sceneContentStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useExternalWriteStore } from "../concurrency/externalWriteStore";
import { useProjectStore } from "../project/projectStore";
import { useSnippetStore } from "../snippets/snippetStore";
import { useTrashBinStore } from "../trash-bin/trashBinStore";
import { useTreeStore, type TreeNodeData } from "../tree/treeStore";

function node(nodeType: "scene" | "note"): TreeNodeData {
  return {
    id: SCENE_ID,
    projectId: PROJECT_ID,
    parentId: null,
    nodeType,
    title: SCENE_ID,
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

const paragraphDoc = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

/** JSON の本文と断片の HTML のどちらからも、文字だけを取り出す。 */
function textOf(content: string): string {
  if (!content.startsWith("{")) return content.replace(/<[^>]*>/g, "");
  const walk = (json: { text?: string; content?: unknown[] }): string =>
    json.text ?? (json.content ?? []).map((c) => walk(c as never)).join("");
  return walk(JSON.parse(content));
}
const dbText = () => textOf(harness.row.content);
const text = (editor: TiptapEditor) => editor.state.doc.textContent;

function foreshadowAnchor(json: unknown): string {
  let offset = 0;
  const out: string[] = [];
  const walk = (n: {
    text?: string;
    marks?: { type: string }[];
    content?: unknown[];
  }) => {
    if (n.text != null) {
      if (n.marks?.some((m) => m.type === "foreshadowSetup")) {
        out.push(`${offset}:${n.text}`);
      }
      offset += n.text.length;
    }
    for (const child of n.content ?? []) walk(child as never);
  };
  walk(json as never);
  return out.join(",");
}

/** grimodex-db scene_body.rs と同じ：base_version があり version と違えば何も書かずに失敗。 */
function writeRow(content: string, baseVersion: number | undefined) {
  const ok = baseVersion == null || baseVersion === harness.row.version;
  harness.saves.push({ baseVersion, ok });
  if (ok) harness.row = { content, version: harness.row.version + 1 };
  return ok;
}

function installBridge() {
  let sequence = 0;
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "db_execute") return { ok: true, value: { rows: [] } };
      if (cmd === "timelapse_append_batch") {
        sequence += 1;
        return { ok: true, value: { tailSequence: sequence } };
      }
      if (cmd === "trash_bin_create") {
        harness.trashCreates.push(JSON.stringify(args));
        return { ok: false, error: "trash stub" };
      }
      if (cmd === "save_scene_body_bundle") {
        const payload = args!.payload as {
          contentJson: string;
          baseVersion?: number;
          foreshadowBaseVersions?: Record<string, number>;
          updatedAt: string;
        };
        const fs = harness.foreshadow;
        const anchor = foreshadowAnchor(JSON.parse(payload.contentJson));
        const fsStale =
          !!fs &&
          anchor !== fs.anchor &&
          payload.foreshadowBaseVersions?.["fs-1"] !== fs.version;
        if (fsStale || !writeRow(payload.contentJson, payload.baseVersion)) {
          return {
            ok: false,
            error: fsStale
              ? "FORESHADOW_VERSION_MISMATCH: expected version"
              : "scene content conflict or scene not found in project",
          };
        }
        if (fs && anchor !== fs.anchor) {
          fs.anchor = anchor;
          fs.version += 1;
        }
        return {
          ok: true,
          value: {
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            contentVersion: harness.row.version,
            contentUpdatedAt: payload.updatedAt,
            foreshadowRows: fs ? [{ id: "fs-1", version: fs.version }] : [],
            dbTransactionCount: 1,
          },
        };
      }
      return { ok: true, value: null };
    },
  };
}

const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

interface OpenOptions {
  contentType?: TabContentType;
  panes?: 1 | 2;
}

async function openPanes({
  contentType = "scene",
  panes = 2,
}: OpenOptions = {}) {
  const nodeId = contentType === "snippet" ? SNIPPET_ID : SCENE_ID;
  const initial = dbText();
  render(
    <>
      {([0, 1] as const).slice(0, panes).map((group) => (
        <EditorPane
          key={group}
          nodeId={nodeId}
          contentType={contentType}
          groupIndex={group}
          onFocus={() => {}}
        />
      ))}
    </>,
  );
  const left = harness.editors[0]!;
  const right = harness.editors[panes - 1]!;
  await waitFor(() => {
    for (const editor of [left, right]) {
      expect(editor.isEditable).toBe(true);
      expect(text(editor)).toBe(initial);
    }
  });
  await sleep(50);
  return { left, right };
}

const end = (editor: TiptapEditor) => editor.state.doc.firstChild!.nodeSize - 1;

/** 末尾に打ち、写し（rAF でまとめて当てる）が届くまで待つ。 */
async function typeIn(editor: TiptapEditor, input: string) {
  act(() => {
    editor.commands.insertContentAt(end(editor), input);
  });
  await sleep(60);
}

const waitDbText = async (expected: string) => {
  await waitFor(() => expect(dbText()).toBe(expected), { timeout: 4_000 });
  await sleep(60);
};

/** 打って、保存が通るまで待つ。 */
async function typeAndSave(editor: TiptapEditor, input: string, db: string) {
  await typeIn(editor, input);
  await waitDbText(db);
}

/** 自動保存の遅延（200ms）より長く待ち、後続の保存まで流す。 */
const settle = () => sleep(600);

async function undoIn(editor: TiptapEditor) {
  act(() => {
    editor.commands.undo();
  });
  await settle();
}

async function redoIn(editor: TiptapEditor) {
  act(() => {
    editor.commands.redo();
  });
  await settle();
}

function expectAll(expected: string, left: TiptapEditor, right: TiptapEditor) {
  expect(dbText()).toBe(expected);
  expect(text(left)).toBe(expected);
  expect(text(right)).toBe(expected);
}

/** 写しを、返した関数を呼ぶまで止める。 */
function holdFrames() {
  const real = globalThis.requestAnimationFrame;
  const held: FrameRequestCallback[] = [];
  const spy = vi
    .spyOn(globalThis, "requestAnimationFrame")
    .mockImplementation((callback) => -held.push(callback));
  return () => {
    spy.mockRestore();
    act(() => {
      for (const callback of held) real(callback);
    });
  };
}

const SCENE_KEY = {
  kind: "tree" as const,
  id: SCENE_ID,
  storage: "database" as const,
};

beforeEach(() => {
  harness.editors.length = 0;
  harness.saves.length = 0;
  harness.trashCreates.length = 0;
  harness.loadedTargets.length = 0;
  harness.foreshadow = null;
  harness.row = {
    content: JSON.stringify(paragraphDoc("start.")),
    version: 0,
  };
  installBridge();
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/m4.gdx", openRevision: 1 });
  useExternalWriteStore.getState().clear();
  useInlineAiStore.getState().reset();
  useUnplacedBeatsStore.getState().resetForProject();
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useTreeStore.setState({
    nodes: [node("scene")],
    scenes: [node("scene")],
    activeSceneId: SCENE_ID,
    projectId: PROJECT_ID,
    nodePreviews: {},
    charCounts: {},
  });
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  useTrashBinStore.setState({
    activeProjectId: PROJECT_ID,
    pendingQueue: [],
    isCapturing: true,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  discardAllAutoSaves();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetDocumentSaveCoordinatorForTests();
  useTrashBinStore.getState().resetForProject(PROJECT_ID);
  useTrashBinStore.setState({ activeProjectId: null });
});

// 打鍵ごとに自動保存の遅延を実時間で待つので、既定の 5 秒では足りない。
describe(
  "分割表示：反対側の本文を受けた画面の元に戻す",
  { timeout: 20_000 },
  () => {
    it.each(["scene", "note"] as const)(
      "%s：左で打って保存した後、触っていない右の undo は何も変えない",
      async (nodeType) => {
        useTreeStore.setState({
          nodes: [node(nodeType)],
          scenes: [node(nodeType)],
        });
        const { left, right } = await openPanes();
        expect(harness.loadedTargets).toEqual([
          expect.objectContaining({ kind: "tree", nodeType }),
          expect.objectContaining({ kind: "tree", nodeType }),
        ]);
        await typeAndSave(left, "L1", "start.L1");
        await settle();
        const saves = harness.saves.length;

        await undoIn(right);

        expectAll("start.L1", left, right);
        expect(harness.saves).toHaveLength(saves);
      },
    );

    it("断片の本文：左で打って保存した後、触っていない右の undo は何も変えない", async () => {
      harness.row = {
        content: JSON.stringify(paragraphDoc("start.")),
        version: 0,
      };
      useSnippetStore.setState({
        entries: [
          {
            id: SNIPPET_ID,
            projectId: PROJECT_ID,
            title: "snippet",
            content: "<p>start.</p>",
            version: 0,
          } as never,
        ],
        update: (async (
          _id: string,
          data: { content?: string },
          options?: { baseVersion?: number },
        ) =>
          writeRow(data.content!, options?.baseVersion)
            ? { persisted: true, version: harness.row.version }
            : { persisted: false }) as never,
      });
      const { left, right } = await openPanes({ contentType: "snippet" });
      await typeAndSave(left, "L1", "start.L1");
      await settle();
      const saves = harness.saves.length;

      await undoIn(right);

      expectAll("start.L1", left, right);
      expect(harness.saves).toHaveLength(saves);
    });

    it("左右が交互に打った後の右の undo は、最後に受けた後の打鍵だけを戻す", async () => {
      const { left, right } = await openPanes();
      await typeAndSave(left, "L1", "start.L1");
      await typeAndSave(right, "R1", "start.L1R1");
      await typeAndSave(left, "L2", "start.L1R1L2");
      await typeAndSave(right, "R2", "start.L1R1L2R2");
      await settle();

      await undoIn(right);
      expectAll("start.L1R1L2", left, right);
      await undoIn(right);
      await undoIn(right);
      expectAll("start.L1R1L2", left, right);
    });

    it("右、左の順に打った後、右の undo は何も戻さず、左の undo は左の打鍵だけを戻す", async () => {
      const { left, right } = await openPanes();
      await typeAndSave(right, "R1", "start.R1");
      await typeAndSave(left, "L1", "start.R1L1");
      await settle();

      await undoIn(right);
      expectAll("start.R1L1", left, right);

      await undoIn(left);
      expectAll("start.R1", left, right);
    });

    it("受けてから 0.5 秒以内に打った分は、それだけが戻る", async () => {
      const { left, right } = await openPanes();
      let receivedAt = 0;
      right.on("transaction", ({ transaction }) => {
        if (transaction.docChanged) receivedAt = transaction.time;
      });
      await typeAndSave(left, "L1", "start.L1");
      expect(receivedAt).toBeGreaterThan(0);

      // 記録のまとめ方は transaction の時刻で決まるので、受けた 100ms 後にする。
      act(() => {
        right.view.dispatch(
          right.state.tr.insertText("R1", end(right)).setTime(receivedAt + 100),
        );
      });
      await waitDbText("start.L1R1");

      await undoIn(right);
      expectAll("start.L1", left, right);
    });

    it("受けた画面では redo も何も戻さない。受けた後の打鍵は undo と redo ができる", async () => {
      const { left, right } = await openPanes();
      await typeAndSave(right, "R1", "start.R1");
      await undoIn(right);
      expectAll("start.", left, right);
      expect(redoDepth(right.state)).toBe(1);

      await typeAndSave(left, "L1", "start.L1");
      await settle();
      await redoIn(right);
      expectAll("start.L1", left, right);
      await undoIn(right);
      expectAll("start.L1", left, right);

      await typeAndSave(right, "R2", "start.L1R2");
      await settle();
      await undoIn(right);
      expectAll("start.L1", left, right);
      await redoIn(right);
      expectAll("start.L1R2", left, right);
    });

    it("写しより保存の通知が先に届いても、受けた画面の undo は相手の文を消さない", async () => {
      const { left, right } = await openPanes();
      await typeAndSave(right, "R1", "start.R1");
      await settle();

      const releaseFrames = holdFrames();
      await typeAndSave(left, "L1", "start.R1L1");
      // 写しは止まったままで、保存の通知の本文が右に当たっている。
      expect(text(right)).toBe("start.R1L1");
      releaseFrames();
      await settle();

      await undoIn(right);
      expectAll("start.R1L1", left, right);
    });

    it("写しが当たる前に受け手が undo しても、相手の文は画面と DB に残る", async () => {
      const { left, right } = await openPanes();
      await typeAndSave(right, "R1", "start.R1");
      await settle();

      // 左の打鍵の写し（次の frame）より前に、右が自分の打鍵を戻す。
      act(() => {
        left.commands.insertContentAt(end(left), "L1");
        right.commands.undo();
      });
      await waitDbText("start.R1L1");
      await settle();
      // 右は未保存の下書きとして写しを当てず、古い版の保存は拒まれる。
      expect(text(left)).toBe("start.R1L1");
      expect(text(right)).toBe("start.");
      expect(harness.saves.at(-1)?.ok).toBe(false);

      await undoIn(right);
      expect(dbText()).toBe("start.R1L1");
      expect(text(left)).toBe("start.R1L1");
    });

    it("相手の写しと版の読み手の無い写しが同じ frame に重なっても、受けた画面の undo は相手の文を消さない", async () => {
      const { left, right } = await openPanes();
      const releaseFrames = holdFrames();
      act(() => {
        left.commands.insertContentAt(end(left), "L1");
        useSceneContentStore
          .getState()
          .setLiveContent(SCENE_KEY, paragraphDoc("start.L1"), -1);
      });
      releaseFrames();
      await waitDbText("start.L1");
      await settle();

      await undoIn(right);
      expectAll("start.L1", left, right);
    });

    it("画面が 1 つの時、版の読み手の無い写し（AI の反映の形）は今まで通り undo で戻る", async () => {
      const { left } = await openPanes({ panes: 1 });
      await typeAndSave(left, "A1", "start.A1");
      // 打鍵と写しが記録の 1 つのまとまりにならないように間を空ける。
      await settle();

      act(() => {
        useSceneContentStore
          .getState()
          .setLiveContent(SCENE_KEY, paragraphDoc("start.A1AI"), -1);
      });
      await sleep(60);
      expect(text(left)).toBe("start.A1AI");
      expect(undoDepth(left.state)).toBe(2);

      await undoIn(left);
      expect(text(left)).toBe("start.A1");
      await undoIn(left);
      expect(text(left)).toBe("start.");
      expect(dbText()).toBe("start.");
    });

    it("中身が同じ写しでは、打った側の記録と caret が変わらない", async () => {
      const { left, right } = await openPanes();
      await typeAndSave(left, "L1", "start.L1");
      await settle();
      act(() => {
        left.commands.setTextSelection(3);
      });

      act(() => {
        useSceneContentStore
          .getState()
          .setLiveContent(
            SCENE_KEY,
            left.getJSON(),
            "peer",
            () => harness.row.version,
          );
      });
      await sleep(60);

      expect(left.state.selection.from).toBe(3);
      expect(undoDepth(left.state)).toBe(1);
      await undoIn(left);
      expectAll("start.", left, right);
    });

    it("分割で削除した後に打っても、削除した文はごみ箱に入る", async () => {
      const { left, right } = await openPanes();
      act(() => {
        left.commands.deleteRange({ from: 1, to: end(left) });
      });
      await waitFor(
        () => expect(useTrashBinStore.getState().pendingQueue).toHaveLength(1),
        { timeout: 3_000 },
      );

      await typeIn(left, "NEW");
      expect(text(right)).toBe("NEW");

      await waitFor(() => expect(harness.trashCreates).toHaveLength(1), {
        timeout: 4_000,
      });
      expect(harness.trashCreates[0]).toContain('"previewText":"start."');
    });

    it("伏線の印がある場面で、印より後ろに打って保存した分は同じ側の undo で戻る", async () => {
      const marked = {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "fsmark",
                marks: [
                  {
                    type: "foreshadowSetup",
                    attrs: {
                      setupId: "setup-1",
                      foreshadowId: "fs-1",
                      baseVersion: 1,
                    },
                  },
                ],
              },
              { type: "text", text: " tail" },
            ],
          },
        ],
      };
      harness.row = { content: JSON.stringify(marked), version: 0 };
      harness.foreshadow = { version: 1, anchor: foreshadowAnchor(marked) };
      const { left, right } = await openPanes();
      await typeAndSave(left, "L1", "fsmark tailL1");
      await settle();

      await undoIn(left);

      expectAll("fsmark tail", left, right);
      expect(foreshadowAnchor(JSON.parse(harness.row.content))).toBe(
        "0:fsmark",
      );
      expect(harness.saves.every((save) => save.ok)).toBe(true);
    });
  },
);
