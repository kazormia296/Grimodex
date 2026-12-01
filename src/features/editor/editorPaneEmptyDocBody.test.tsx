// @vitest-environment happy-dom
// 中身の無い doc の場面と Codex の項目は、中央のエディタで開けて編集でき、打つと保存される。
// 読込みは errorOnInvalidContent 付きなので、そのまま渡すと読込み失敗になる。
// 実物のまま通す：EditorPane、中央の拡張、loader、saveEditorDocument、useAutoSave、
// useLicenseEditableSync、editorSaveRegistry。偽物は api、場面の保存（persistSceneBody）と
// 付随データの読込み、画面の部品。
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { useAgentProseStaging } from "./inlineAi/useAgentProseStaging";

const PROJECT_ID = "project-1";
const ENTRY = "entry-1";

const harness = vi.hoisted(() => ({
  editors: [] as TiptapEditor[],
  toasts: [] as string[],
  rows: {} as Record<string, { content: string; version: number }>,
  reads: 0,
  writes: [] as { id: string; body: string | undefined }[],
}));

const write = vi.hoisted(
  () => (id: string, body: string | undefined, baseVersion?: number) => {
    harness.writes.push({ id, body });
    const row = harness.rows[id]!;
    if (baseVersion !== row.version) throw new Error("conflict");
    row.version += 1;
    if (body !== undefined) row.content = body;
    return row.version;
  },
);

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

vi.mock("@/features/revision/autoRevisionScheduler", () => ({
  scheduleAutoRevision: vi.fn(),
}));

vi.mock("@/features/editor/document/sceneSidecars", () => ({
  loadSceneSidecars: vi.fn(async () => ({
    authorshipSpans: [],
    foreshadowAnchors: [],
  })),
  applySceneSidecars: vi.fn(),
}));

vi.mock("@/features/settings/hooks/useEditorSettings", () => ({
  useEditorSettings: () => ({
    autoSaveDelay: 50,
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
vi.mock("@/features/codex/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/api")>()),
  getCodexEntry: vi.fn(async (_projectId: string, id: string) => {
    harness.reads += 1;
    const row = harness.rows[id]!;
    return { id, projectId: "project-1", name: "C", ...row };
  }),
  updateCodexEntry: vi.fn(
    async (
      _projectId: string,
      id: string,
      data: { content?: string },
      options: { baseVersion?: number },
    ) => {
      const version = write(id, data.content, options?.baseVersion);
      return { id, version, __writeReceipt: {} };
    },
  ),
}));
vi.mock("@/features/tree/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/tree/api")>()),
  loadSceneFull: vi.fn(async (id: string) => {
    harness.reads += 1;
    const row = harness.rows[id]!;
    return {
      content: row.content,
      unplacedBeatsDoc: "[]",
      projectId: "project-1",
      version: row.version,
    };
  }),
}));
vi.mock("@/features/editor/persistSceneBody", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/editor/persistSceneBody")
  >()),
  persistSceneBody: vi.fn(
    async (
      id: string,
      body: { toJSON: () => unknown },
      options: { baseVersion?: number },
    ) => {
      const version = write(
        id,
        JSON.stringify(body.toJSON()),
        options.baseVersion,
      );
      return {
        persisted: true,
        version,
        contentStr: harness.rows[id]!.content,
        charCount: 0,
      };
    },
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

import { EditorPane } from "./EditorPane";
import { createEditorInputScopeKey } from "./editorInputReady";
import { useEditorSessionStore } from "./editorSessionStore";
import { useTabStore } from "./tabStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { compileCreateCodexEntryOperation } from "@/features/codex/extraction/compiler";
import { EMPTY_PROSEMIRROR_DOC } from "@/features/import/core/importSourceDocument";
import { kakuyomuBodyToProseMirror } from "@/features/import/kakuyomuMarkup";
import { novelBodyToProseMirror } from "@/features/import/novelImporter";
import { useProjectStore } from "../project/projectStore";
import { useTreeStore } from "../tree/treeStore";
import { useCodexStore } from "../codex/codexStore";
import { usePhaseStore } from "../codex/phaseStore";

type Kind = "codex" | "scene";
const KINDS: Kind[] = ["scene", "codex"];
const AUTO_SAVE_DELAY = 50;
const TYPED = "打った文字";

/** 取込みと構造抽出が実際に書く文字列。最後だけは content の無い形。 */
const EMPTY_DOCS: [string, string][] = [
  [
    "構造抽出の承認で作る Codex の項目",
    compileCreateCodexEntryOperation({
      narrativeEntityId: "entity-1" as never,
      typeSlug: "character",
      name: "C",
      summary: "",
      aliases: [],
    } as never).payload.content,
  ],
  ["取込みの共通の空の本文", EMPTY_PROSEMIRROR_DOC],
  [".novel の本文の無い話", novelBodyToProseMirror("")],
  ["カクヨム記法の本文の無い話", kakuyomuBodyToProseMirror("")],
  ["content の無い doc", JSON.stringify({ type: "doc" })],
];
const UNREADABLE: [string, string][] = [
  [
    "未知の node",
    JSON.stringify({ type: "doc", content: [{ type: "futureNode" }] }),
  ],
  [
    "中身のある doc の中の空の段落でない node",
    JSON.stringify({
      type: "doc",
      content: [{ type: "bulletList", content: [] }],
    }),
  ],
  ["content が配列でない doc", JSON.stringify({ type: "doc", content: "x" })],
];

/** 題名は本文の読込みと別の置き場から出るので、置き場にも行を置く。 */
function seedStores(kind: Kind, content: string) {
  if (kind === "codex") {
    useCodexStore.setState({
      entries: [
        {
          id: ENTRY,
          projectId: PROJECT_ID,
          name: "C",
          type: "character",
          content,
          version: 3,
        },
      ] as never,
    });
    usePhaseStore.setState({
      phasesByEntry: {},
      loadPhasesForEntry: async () => {},
    });
    return;
  }
  useTreeStore.setState({
    nodes: [
      {
        id: ENTRY,
        projectId: PROJECT_ID,
        nodeType: "scene",
        title: "S",
        parentId: null,
        sortOrder: "a",
      },
    ] as never,
  });
}

const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
const settle = () => sleep(AUTO_SAVE_DELAY * 4);
const loadFailures = () =>
  harness.toasts.filter((message) =>
    /本文の読み込みに失敗|Failed to load content|sceneLoad\.failed/.test(
      message,
    ),
  );

async function open(kind: Kind, content: string) {
  harness.rows = { [ENTRY]: { content, version: 3 } };
  seedStores(kind, content);
  useTabStore.setState({
    tabs: [{ nodeId: ENTRY, contentType: kind, isPreview: false }] as never,
    activeTabId: ENTRY,
  });
  const view = render(
    <div data-testid="pane-0">
      <EditorPane
        nodeId={ENTRY}
        contentType={kind}
        groupIndex={0}
        inputProjectionAuthority="workspace"
        inputProjectionScopeKey={createEditorInputScopeKey({
          projectId: PROJECT_ID,
          workspacePath: "/empty-doc.gdx",
          workspaceOpenRevision: 1,
        })}
        isForegroundInputProjection
        onFocus={() => {}}
      />
    </div>,
  );
  await waitFor(
    () => {
      expect(
        view.container.querySelector('[data-editor-document-loading="false"]'),
      ).not.toBeNull();
      expect(harness.reads).toBeGreaterThan(0);
    },
    { timeout: 8_000 },
  );
  await sleep(30);
  return { view, editor: harness.editors[0]! };
}

const type = (editor: TiptapEditor) =>
  act(() => {
    editor.commands.insertContentAt(1, TYPED);
  });

beforeEach(() => {
  harness.editors.length = 0;
  harness.writes.length = 0;
  harness.toasts.length = 0;
  harness.reads = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/empty-doc.gdx", openRevision: 1 });
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (command: string) =>
      command === "db_execute"
        ? { ok: true, value: { rows: [] } }
        : { ok: true, value: null },
  };
  useEditorSessionStore.getState().resetForProject();
  useTreeStore.setState({
    nodes: [],
    scenes: [],
    activeSceneId: undefined,
    projectId: PROJECT_ID,
    nodePreviews: {},
    charCounts: {},
  });
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
});

afterEach(async () => {
  cleanup();
  discardAllAutoSaves();
  await sleep(0);
  _resetDocumentSaveCoordinatorForTests();
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  vi.restoreAllMocks();
});

describe.each(KINDS)(
  "中央の %s の中身の無い doc",
  { timeout: 30_000 },
  (kind) => {
    it.each(EMPTY_DOCS)(
      "%s は空の本文として開け、開いただけでは書かず、打つと保存される",
      async (_name, raw) => {
        const { editor } = await open(kind, raw);
        expect(loadFailures()).toHaveLength(0);
        expect(editor.isEditable).toBe(true);
        expect(editor.getText()).toBe("");
        await settle();
        expect(harness.writes).toHaveLength(0);

        type(editor);
        await waitFor(() => expect(harness.writes.length).toBeGreaterThan(0), {
          timeout: 8_000,
        });
        expect(JSON.parse(harness.rows[ENTRY]!.content)).toMatchObject({
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: TYPED }] },
          ],
        });
      },
    );

    it.each(UNREADABLE)(
      "対照: %s はこれまで通り読込み失敗にし、書かない",
      async (_name, raw) => {
        const { view, editor } = await open(kind, raw);
        expect(loadFailures()).toHaveLength(1);
        expect(editor.isEditable).toBe(false);

        type(editor);
        await settle();
        view.unmount();
        await settle();
        expect(harness.writes).toHaveLength(0);
        expect(harness.rows[ENTRY]).toEqual({ content: raw, version: 3 });
      },
    );
  },
);
