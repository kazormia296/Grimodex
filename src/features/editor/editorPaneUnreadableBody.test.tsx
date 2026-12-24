// @vitest-environment happy-dom
// 中央のエディタで開いた断片と年表の出来事は、schema で読めない本文を空にして開かない。
// 空にすると、打った後の自動保存が原文を上書きする。読込みに失敗した画面は題名の入力欄を
// 開かず、別の文書の本文が残るなら本文を隠す（同じ文書の再読込の失敗は前の本文を読み取り専用で
// 見せる）。中身の無い doc は、場面と Codex を含むどの種類でも開ける。
// 実物のまま通す：EditorPane、中央の拡張、loader、saveEditorDocument、useAutoSave、
// useLicenseEditableSync、editorSaveRegistry。偽物は api と、画面の部品。
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor, JSONContent } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { useAgentProseStaging } from "./inlineAi/useAgentProseStaging";

const PROJECT_ID = "project-1";
const ENTRY = "entry-1";
const OTHER = "entry-2";

type Row = { content: string; version: number };

const harness = vi.hoisted(() => ({
  editors: [] as TiptapEditor[],
  panels: { desktop: null, phone: null } as Record<string, TiptapEditor | null>,
  getNode: vi.fn(),
  toasts: [] as string[],
  manualSaves: new Map<number, () => Promise<void>>(),
  autoSaveDelay: 50,
  diffs: new Map<unknown, unknown>(),
  rows: {} as Record<string, { content: string; version: number }>,
  reads: 0,
  writes: [] as { id: string; body: string | undefined }[],
  /** この場面の付随データの読込みを失敗させる（本文を入れた後の失敗を作る）。 */
  sidecarFailFor: null as string | null,
  /** 読込みを遅らせる（開いた直後の読込み中の画面を作る）。 */
  gate: null as Promise<void> | null,
  area: null as null | {
    loadFailure?: { nodeId: string; hideBody: boolean } | null;
    titleEditing: boolean;
    titleDraft: string;
    setTitleDraft: (value: string) => void;
    handleTitleEditStart: () => void;
  },
  /** 描画ごとの画面の状態。失敗の描画で入力欄が一瞬でも開いていないことを見る。 */
  areas: [] as { failed: boolean; titleEditing: boolean }[],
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

vi.mock("@/features/snippets/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/snippets/api")>()),
  getSnippet: vi.fn(async (_projectId: string, id: string) => {
    await harness.gate;
    harness.reads += 1;
    const row = harness.rows[id]!;
    return { id, projectId: "project-1", title: "T", ...row };
  }),
  updateSnippet: vi.fn(
    async (
      _projectId: string,
      id: string,
      data: { content?: string },
      options: { baseVersion?: number },
    ) => {
      const version = write(id, data.content, options?.baseVersion);
      return {
        id,
        projectId: "project-1",
        title: "T",
        content: harness.rows[id]!.content,
        version,
        __writeReceipt: {},
      };
    },
  ),
}));
vi.mock("@/features/chronicle/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/chronicle/api")>()),
  getEvent: vi.fn(async (_projectId: string, id: string) => {
    await harness.gate;
    harness.reads += 1;
    const row = harness.rows[id]!;
    return {
      id,
      projectId: "project-1",
      title: "E",
      detail: row.content,
      version: row.version,
    };
  }),
}));
vi.mock("@/features/agent-writes/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/agent-writes/event")>()),
  uiUpdateEvent: vi.fn(
    async (input: {
      eventId: string;
      detail?: string;
      baseVersion?: number;
    }) => ({
      entityId: input.eventId,
      version: write(input.eventId, input.detail, input.baseVersion),
    }),
  ),
}));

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
  loadSceneSidecars: vi.fn(async (id: string) => {
    if (id === harness.sidecarFailFor) throw new Error("sidecar down");
    return { authorshipSpans: [], foreshadowAnchors: [] };
  }),
  applySceneSidecars: vi.fn(),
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
  EditorPaneRibbon: () => null,
}));
vi.mock("@/features/editor/EditorPaneViewport", () => ({
  EditorPaneViewport: (props: {
    contentAreaProps: typeof harness.area;
    editor: TiptapEditor | null;
  }) => {
    harness.panels.desktop = props.editor;
    harness.area = props.contentAreaProps;
    harness.areas.push({
      failed: Boolean(props.contentAreaProps?.loadFailure),
      titleEditing: props.contentAreaProps?.titleEditing ?? false,
    });
    return <div data-testid="tab-editor-viewport" />;
  },
}));
vi.mock("@/features/codex/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/api")>()),
  getCodexEntry: vi.fn(async (_projectId: string, id: string) => {
    await harness.gate;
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
  getNode: harness.getNode,
  loadSceneFull: vi.fn(async (id: string) => {
    await harness.gate;
    harness.reads += 1;
    const row = harness.rows[id]!;
    return {
      content: row.content,
      unplacedBeatsDoc: "{}",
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
        contentVersion: version,
        contentJson: harness.rows[id]!.content,
        contentUpdatedAt: "",
        foreshadowRows: [],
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
  PhoneSceneMetaSheet: ({ children }: { children: React.ReactNode }) =>
    children,
}));
vi.mock("@/features/editor/SceneMetaPanel", () => ({
  SceneMetaPanel: ({ editor }: { editor: TiptapEditor | null }) => {
    harness.panels.phone = editor;
    return null;
  },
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
import { saveScene } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useTabStore } from "./tabStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { useSceneContentStore } from "./sceneContentStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import type { DocumentKey } from "./document/documentKey";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { SlashCommandPopup } from "./inlineAi/SlashCommandPopup";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  FIRST_TEXT,
  NOTATION_DOC,
  TYPED,
  UNREADABLE_DOC,
  normalizeDoc,
  savedDoc,
  withoutTyped,
} from "@/test-utils/detailNotationFixture";
import { useProjectStore } from "../project/projectStore";
import { useTreeStore } from "../tree/treeStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useSlashCommandStore } from "./inlineAi/slashCommandStore";
import { generateInlineAi } from "./inlineAi/inlineAiApi";
import { InlineAiPhaseBodyBlockedError } from "./inlineAi/inlineAiPhaseBody";
import { undoDepth } from "@tiptap/pm/history";
import { useCodexStore } from "../codex/codexStore";
import { usePhaseStore } from "../codex/phaseStore";
import { useSnippetStore } from "../snippets/snippetStore";
import { flushQuiescenceParticipants } from "@/application/lifecycle/quiescenceParticipants";

type Kind = "snippet" | "chronicle_event" | "codex" | "scene";
const KINDS: Kind[] = ["snippet", "chronicle_event"];
const ALL_KINDS: Kind[] = [...KINDS, "codex", "scene"];
const EMPTY_DOCS: [string, string][] = [
  ["中身の無い doc", JSON.stringify({ type: "doc", content: [] })],
  ["content の無い doc", JSON.stringify({ type: "doc" })],
];
/** 題名は本文の読込みと別の置き場から出るので、置き場にも行を置く。 */
function seedStores(kind: Kind, ids: string[]) {
  const entries = ids.map((id) => ({
    id,
    projectId: PROJECT_ID,
    title: "T",
    name: "C",
    type: "character",
    content: harness.rows[id]!.content,
    version: 3,
  }));
  if (kind === "snippet") {
    useSnippetStore.setState({ entries: entries as never });
  }
  if (kind === "codex") {
    useCodexStore.setState({ entries: entries as never });
    usePhaseStore.setState({
      phasesByEntry: {},
      loadPhasesForEntry: async () => {},
    });
  }
  if (kind === "scene") {
    useTreeStore.setState({
      nodes: ids.map((id) => ({
        id,
        projectId: PROJECT_ID,
        nodeType: "scene",
        title: "S",
        parentId: null,
        sortOrder: id,
      })) as never,
    });
  }
}

const paragraph = (value: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text: value }],
});
const doc = (...content: JSONContent[]): JSONContent => ({
  type: "doc",
  content,
});
const GOOD = JSON.stringify(doc(paragraph("読める本文")));
const UNREADABLE: [string, string][] = [
  [
    "未知の node",
    JSON.stringify(
      doc(paragraph("正常な段落"), {
        type: "futureNode",
        content: [{ type: "text", text: "未知の中身" }],
      }),
    ),
  ],
  [
    "未知の mark",
    JSON.stringify(
      doc({
        type: "paragraph",
        content: [
          { type: "text", text: "印つき", marks: [{ type: "futureMark" }] },
        ],
      }),
    ),
  ],
  ["詳細欄の試験の読めない本文", JSON.stringify(UNREADABLE_DOC)],
];

const waitLong = (check: () => void) => waitFor(check, { timeout: 8_000 });
const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
const settle = () => sleep(harness.autoSaveDelay * 4);
const loadFailures = () =>
  harness.toasts.filter((message) =>
    /本文の読み込みに失敗|Failed to load content|sceneLoad\.failed/.test(
      message,
    ),
  );

function pane(kind: Kind, id: string, workspaceOpenRevision = 1) {
  return (
    <div data-testid="pane-0">
      <EditorPane
        nodeId={id}
        contentType={kind}
        groupIndex={0}
        inputProjectionAuthority="workspace"
        inputProjectionScopeKey={createEditorInputScopeKey({
          projectId: PROJECT_ID,
          workspacePath: "/unreadable.gdx",
          workspaceOpenRevision,
        })}
        isForegroundInputProjection
        onFocus={() => {}}
      />
    </div>
  );
}

async function open(
  kind: Kind,
  rows: Record<string, string>,
  hiddenEntry = false,
) {
  harness.rows = Object.fromEntries(
    Object.entries(rows).map(([id, content]): [string, Row] => [
      id,
      { content, version: 3 },
    ]),
  );
  seedStores(kind, Object.keys(rows));
  if (hiddenEntry)
    useTreeStore.setState(({ nodes }) => ({
      nodes: nodes.map((n) =>
        n.id === ENTRY ? { ...n, nodeType: "note", contextMode: "hidden" } : n,
      ),
    }));
  useTabStore.setState({
    tabs: Object.keys(rows).map((nodeId) => ({
      nodeId,
      contentType: kind,
      isPreview: false,
    })) as never,
    activeTabId: ENTRY,
  });
  const view = render(pane(kind, ENTRY));
  const loaded = () =>
    waitLong(() => {
      expect(
        view.container.querySelector('[data-editor-document-loading="false"]'),
      ).not.toBeNull();
      expect(harness.reads).toBeGreaterThan(0);
    });
  await loaded();
  await sleep(30);
  return { view, editor: harness.editors[0]!, loaded };
}

const insertTyped = (editor: TiptapEditor) =>
  act(() => {
    editor.commands.insertContentAt(1, TYPED);
  });
/** 打った文字が文書に入ったことを確かめる（入らないと保存の試験が空振りになる）。 */
const type = (editor: TiptapEditor) => {
  insertTyped(editor);
  expect(editor.getText()).toContain(TYPED);
};
/** 読込みに失敗した画面では、編集の command は文書に入らない。 */
const typeRejected = (editor: TiptapEditor) => {
  insertTyped(editor);
  expect(editor.getText()).not.toContain(TYPED);
};
/**
 * 入力の守りを通る setContent で文書を実際に変え、更新の通知も流して保存の守りを確かめる。
 * 読める本文ではこの形で保存されることを、下の対照の試験で固定する。
 */
const forceChange = (editor: TiptapEditor) => {
  act(() => {
    editor.commands.setContent(doc(paragraph(TYPED)), { emitUpdate: false });
    editor.emit("update", {
      editor,
      transaction: editor.state.tr.insertText("x", 1),
      appendedTransactions: [],
    });
  });
  expect(editor.getText()).toContain(TYPED);
};
const manualSave = () =>
  act(async () => {
    await harness.manualSaves.get(0)!();
  });
const loadedKey = (container: HTMLElement) =>
  container
    .querySelector("[data-editor-loaded-document-id]")!
    .getAttribute("data-editor-loaded-document-id");

beforeEach(() => {
  harness.gate = null;
  harness.getNode.mockReset().mockResolvedValue({ nodeType: "scene" });
  vi.mocked(generateInlineAi).mockClear();
  useInlineAiStore.getState().reset();
  harness.sidecarFailFor = null;
  harness.areas.length = 0;
  harness.editors.length = 0;
  harness.writes.length = 0;
  harness.toasts.length = 0;
  harness.manualSaves.clear();
  harness.reads = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/unreadable.gdx", openRevision: 1 });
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
  "中央の %s の読めない本文",
  { timeout: 30_000 },
  (kind) => {
    it.each(UNREADABLE)(
      "%s は読込み失敗にし、打鍵・手動保存・閉じる・unmount の後も原文が残る",
      async (_name, raw) => {
        const { view, editor } = await open(kind, { [ENTRY]: raw });
        expect.soft(editor.isEditable).toBe(false);
        expect.soft(loadedKey(view.container)).toBe("");
        expect.soft(loadFailures()).toHaveLength(1);
        expect.soft(harness.area?.loadFailure).toEqual({
          nodeId: ENTRY,
          hideBody: true,
        });

        typeRejected(editor);
        await settle();
        expect.soft(harness.writes).toHaveLength(0);
        forceChange(editor);
        await settle();
        await manualSave();
        await act(() => saveScene(ENTRY));
        act(() => useTabStore.getState().closeTab(ENTRY));
        view.unmount();
        await settle();

        expect(harness.writes).toHaveLength(0);
        expect(harness.rows[ENTRY]).toEqual({ content: raw, version: 3 });
      },
    );

    it("記法入りの本文は開けて編集でき、保存で記法が残る", async () => {
      const { editor } = await open(kind, {
        [ENTRY]: JSON.stringify(NOTATION_DOC),
      });
      expect(editor.isEditable).toBe(true);
      expect(loadFailures()).toHaveLength(0);
      expect(editor.getText()).toContain(FIRST_TEXT);

      type(editor);
      await waitLong(() => expect(harness.writes.length).toBeGreaterThan(0));
      const saved = harness.rows[ENTRY]!.content;
      expect(saved).toContain(TYPED + FIRST_TEXT);
      // 断片は HTML、年表は JSON で保存する（この PR では保存の形を変えない）。
      if (kind === "chronicle_event") {
        expect(normalizeDoc(withoutTyped(savedDoc(saved)))).toEqual(
          normalizeDoc(NOTATION_DOC),
        );
      }
    });

    it.each([
      ["中身の無い doc", JSON.stringify({ type: "doc", content: [] })],
      ["content の無い doc", JSON.stringify({ type: "doc" })],
      ["空の object", "{}"],
      ["HTML の文字列", "<p>前の本文</p>"],
      ["JSON として読めない文字列", "{メモ"],
    ])("%s は今までどおり開けて保存できる", async (_name, raw) => {
      const { editor } = await open(kind, { [ENTRY]: raw });
      expect(editor.isEditable).toBe(true);
      expect(loadFailures()).toHaveLength(0);

      type(editor);
      await waitLong(() => expect(harness.writes.length).toBeGreaterThan(0));
      expect(harness.rows[ENTRY]!.content).toContain(TYPED);
    });

    it("読める本文から読めない本文へ切り替えても、どちらにも書かない", async () => {
      const raw = UNREADABLE[0]![1];
      const { view, editor, loaded } = await open(kind, {
        [ENTRY]: GOOD,
        [OTHER]: raw,
      });
      expect(editor.isEditable).toBe(true);

      act(() => useTabStore.setState({ activeTabId: OTHER }));
      view.rerender(pane(kind, OTHER));
      await waitLong(() => expect(loadFailures()).toHaveLength(1));
      await loaded();
      expect(editor.isEditable).toBe(false);
      expect(harness.area?.loadFailure).toEqual({
        nodeId: OTHER,
        hideBody: true,
      });
      typeRejected(editor);
      forceChange(editor);
      await manualSave();
      await act(() => saveScene(OTHER));
      await settle();
      expect(harness.writes).toHaveLength(0);
      expect(harness.rows[OTHER]).toEqual({ content: raw, version: 3 });
      expect(harness.rows[ENTRY]).toEqual({ content: GOOD, version: 3 });

      act(() => useTabStore.setState({ activeTabId: ENTRY }));
      view.rerender(pane(kind, ENTRY));
      await waitLong(() => expect(editor.isEditable).toBe(true));
      expect(editor.getText()).toBe("読める本文");
      expect(harness.area?.loadFailure).toBeNull();
      await settle();
      expect(harness.writes).toHaveLength(0);
    });

    it("開いた後に外から読めない本文になって再読込しても、書かない", async () => {
      const raw = UNREADABLE[0]![1];
      const { view, editor } = await open(kind, { [ENTRY]: GOOD });
      await settle();
      harness.rows[ENTRY] = { content: raw, version: 4 };
      const key = {
        kind: kind === "snippet" ? "snippet" : "chronicle-event",
        id: ENTRY,
      } as const;

      act(() => useExternalWriteStore.getState().bumpReloadNonce(key));
      await waitLong(() => expect(loadFailures().length).toBeGreaterThan(0));
      await settle();
      const reads = harness.reads;
      await settle();
      expect(harness.reads).toBe(reads);
      expect(loadFailures()).toHaveLength(1);
      expect(editor.isEditable).toBe(false);
      // 同じ文書の再読込の失敗：前の本文は隠さず、読み取り専用で残す。
      expect(harness.area?.loadFailure).toEqual({
        nodeId: ENTRY,
        hideBody: false,
      });
      expect(editor.getText()).toBe("読める本文");

      typeRejected(editor);
      forceChange(editor);
      await manualSave();
      await act(() => saveScene(ENTRY));
      view.unmount();
      await settle();
      expect(harness.writes).toHaveLength(0);
      expect(harness.rows[ENTRY]).toEqual({ content: raw, version: 4 });
    });

    it("読込みに失敗した画面は、同じ文書の写しを受けず、書かない", async () => {
      const raw = UNREADABLE[0]![1];
      const { view, editor } = await open(kind, { [ENTRY]: raw });
      const key = {
        kind: kind === "snippet" ? "snippet" : "chronicle-event",
        id: ENTRY,
      } as const;
      const before = editor.getJSON();

      act(() =>
        useSceneContentStore
          .getState()
          .setLiveContent(key, doc(paragraph("写し")), "other-surface"),
      );
      await settle();
      expect(editor.getJSON()).toEqual(before);
      expect(editor.isEditable).toBe(false);
      view.unmount();
      await settle();
      expect(harness.writes).toHaveLength(0);
      expect(harness.rows[ENTRY]).toEqual({ content: raw, version: 3 });
    });
  },
);

const KEYS = {
  snippet: { kind: "snippet", id: ENTRY },
  chronicle_event: { kind: "chronicle-event", id: ENTRY },
  codex: { kind: "codex", id: ENTRY, phaseId: null },
  scene: { kind: "tree", id: ENTRY, storage: "database" },
} as const satisfies Record<Kind, DocumentKey>;

/** 読込み中に（読込みを遅らせて）画面を作る。解放してから読込みが終わるまで待つ。 */
async function openWhileLoading(kind: Kind, rows: Record<string, string>) {
  harness.rows = Object.fromEntries(
    Object.entries(rows).map(([id, content]): [string, Row] => [
      id,
      { content, version: 3 },
    ]),
  );
  seedStores(kind, Object.keys(rows));
  useTabStore.setState({
    tabs: Object.keys(rows).map((nodeId) => ({
      nodeId,
      contentType: kind,
      isPreview: false,
    })) as never,
    activeTabId: ENTRY,
  });
  let release = () => {};
  harness.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const view = render(pane(kind, ENTRY));
  await waitLong(() => expect(harness.area).not.toBeNull());
  expect(
    view.container.querySelector('[data-editor-document-loading="true"]'),
  ).not.toBeNull();
  return {
    view,
    finish: async () => {
      harness.gate = null;
      release();
      await waitLong(() => {
        expect(
          view.container.querySelector(
            '[data-editor-document-loading="false"]',
          ),
        ).not.toBeNull();
        expect(harness.reads).toBeGreaterThan(0);
      });
      await sleep(30);
    },
  };
}

describe.each(ALL_KINDS)(
  "中央の %s の読込み失敗の画面と空の本文",
  { timeout: 30_000 },
  (kind) => {
    it("初めて開く文書の失敗は、残る本文が無いので隠して案内する", async () => {
      const { editor } = await open(kind, { [ENTRY]: UNREADABLE[0]![1] });

      expect(harness.area?.loadFailure).toEqual({
        nodeId: ENTRY,
        hideBody: true,
      });
      expect(editor.getText()).toBe("");
    });

    it("読込みに失敗した画面は題名の入力欄を開かず、終了前の flush を止めない", async () => {
      await open(kind, { [ENTRY]: UNREADABLE[0]![1] });
      expect(harness.area?.loadFailure).not.toBeNull();

      act(() => harness.area!.handleTitleEditStart());
      expect(harness.area?.titleEditing).toBe(false);
      await expect(
        act(() => flushQuiescenceParticipants()),
      ).resolves.toBeUndefined();
      expect(harness.writes).toHaveLength(0);
    });

    it("読込み中に開いた題名の入力欄は、失敗で閉じ、打った題名は保存せず捨てる", async () => {
      const raw = UNREADABLE[0]![1];
      const { finish } = await openWhileLoading(kind, { [ENTRY]: raw });

      act(() => harness.area!.handleTitleEditStart());
      expect(harness.area?.titleEditing).toBe(true);
      act(() => harness.area!.setTitleDraft("打った題名"));
      expect(harness.area?.titleDraft).toBe("打った題名");
      harness.areas.length = 0;

      await finish();
      expect(harness.area?.loadFailure).toEqual({
        nodeId: ENTRY,
        hideBody: true,
      });
      expect(harness.area?.titleEditing).toBe(false);
      expect(harness.area?.titleDraft).not.toBe("打った題名");
      // 失敗の描画で、入力欄が一瞬でも開いていない。
      expect(harness.areas.filter((a) => a.failed && a.titleEditing)).toEqual(
        [],
      );
      expect(harness.areas.some((a) => a.failed)).toBe(true);

      await expect(
        act(() => flushQuiescenceParticipants()),
      ).resolves.toBeUndefined();
      await settle();
      expect(harness.writes).toHaveLength(0);
      expect(harness.rows[ENTRY]).toEqual({ content: raw, version: 3 });

      // 失敗の後は、題名の入力を始められない。
      act(() => harness.area!.handleTitleEditStart());
      expect(harness.area?.titleEditing).toBe(false);
    });

    it("読める本文の再読込が失敗した時、開いていた題名の入力欄は閉じ、題名は保存しない", async () => {
      const raw = UNREADABLE[0]![1];
      const { view, editor } = await open(kind, { [ENTRY]: GOOD });
      act(() => harness.area!.handleTitleEditStart());
      act(() => harness.area!.setTitleDraft("打った題名"));
      expect(harness.area?.titleEditing).toBe(true);

      harness.rows[ENTRY] = { content: raw, version: 4 };
      act(() => useExternalWriteStore.getState().bumpReloadNonce(KEYS[kind]));
      await waitLong(() => expect(loadFailures()).toHaveLength(1));
      await settle();

      // 同じ文書の再読込の失敗（Codex の自動の Phase も、解決後の key で同じと分かる）：
      // 前の本文は隠さず、読み取り専用で残す。
      expect(harness.area?.loadFailure).toEqual({
        nodeId: ENTRY,
        hideBody: false,
      });
      expect(editor.getText()).toBe("読める本文");
      expect(harness.area?.titleEditing).toBe(false);
      // 保存先を失った題名の下書きは、終了前の flush を失敗させず、未保存の印も残さない。
      await expect(
        act(() => flushQuiescenceParticipants()),
      ).resolves.toBeUndefined();
      expect(useEditorSessionStore.getState().isDocumentDirty(KEYS[kind])).toBe(
        false,
      );
      view.unmount();
      await settle();
      expect(harness.writes).toHaveLength(0);
    });

    it("別の文書の本文が残る失敗は隠し、読める文書へ戻ると見せる", async () => {
      const raw = UNREADABLE[0]![1];
      const { view, editor, loaded } = await open(kind, {
        [ENTRY]: GOOD,
        [OTHER]: raw,
      });
      expect(harness.area?.loadFailure).toBeNull();

      act(() => useTabStore.setState({ activeTabId: OTHER }));
      view.rerender(pane(kind, OTHER));
      await waitLong(() => expect(loadFailures()).toHaveLength(1));
      await loaded();
      // 前の文書の本文は editor に残るが、読み取り専用で隠す側に倒す。
      expect(editor.getText()).toBe("読める本文");
      expect(editor.isEditable).toBe(false);
      expect(harness.area?.loadFailure).toEqual({
        nodeId: OTHER,
        hideBody: true,
      });

      act(() => useTabStore.setState({ activeTabId: ENTRY }));
      view.rerender(pane(kind, ENTRY));
      await waitLong(() => expect(editor.isEditable).toBe(true));
      expect(harness.area?.loadFailure).toBeNull();
      expect(editor.getText()).toBe("読める本文");
    });

    it("対照: 読める本文では、強制した文書の変更が保存される", async () => {
      const { editor } = await open(kind, { [ENTRY]: GOOD });
      forceChange(editor);
      await waitLong(() => expect(harness.writes.length).toBeGreaterThan(0));
      expect(harness.rows[ENTRY]!.content).toContain(TYPED);
    });

    it("読める本文の画面は題名の入力欄を開ける", async () => {
      await open(kind, { [ENTRY]: GOOD });
      expect(harness.area?.loadFailure).toBeNull();

      act(() => harness.area!.handleTitleEditStart());
      expect(harness.area?.titleEditing).toBe(true);
    });

    it.each(EMPTY_DOCS)(
      "%s は読込み失敗にせず、打った文字を保存する",
      async (_name, raw) => {
        const { editor } = await open(kind, { [ENTRY]: raw });
        expect(loadFailures()).toHaveLength(0);
        expect(editor.isEditable).toBe(true);
        expect(harness.area?.loadFailure).toBeNull();

        type(editor);
        await waitLong(() => expect(harness.writes.length).toBeGreaterThan(0));
        expect(harness.rows[ENTRY]!.content).toContain(TYPED);
      },
    );
  },
);

describe("中央の場面：AI 操作の文書", { timeout: 15000 }, () => {
  const other = JSON.stringify(doc(paragraph("別の場面")));
  const hidden = { nodeType: "note", contextMode: "hidden" };
  it.each([true, false])(
    "詳細欄には読込済みの場面だけを渡す（成功: %s）",
    async (ok) => {
      const { view, editor, loaded } = await open(
        "scene",
        { [ENTRY]: GOOD, [OTHER]: ok ? other : UNREADABLE[0][1] },
        true,
      );
      const check = (expected: TiptapEditor | null) => {
        expect(harness.panels.desktop === expected).toBe(true);
        expect(harness.panels.phone === expected).toBe(true);
      };
      check(editor);
      let release!: () => void;
      harness.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      act(() => useTabStore.setState({ activeTabId: OTHER }));
      view.rerender(pane("scene", OTHER));
      try {
        check(null);
      } finally {
        release();
      }
      await loaded();
      if (!ok) await waitLong(() => expect(loadFailures()).toHaveLength(1));
      check(ok ? editor : null);
    },
  );

  it.each(["設定", "IPC 直前", "中止"])(
    "生成開始後の停止（%s）でも打鍵を保存し、戻ったタブで読める",
    async (mode) => {
      const { view, editor } = await open("scene", {
        [ENTRY]: GOOD,
        [OTHER]: other,
      });
      let release!: (node: typeof hidden | undefined) => void;
      harness.getNode
        .mockResolvedValueOnce({ nodeType: "scene" })
        .mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        );
      type(editor);
      act(() => {
        editor.view.dom.dispatchEvent(
          new CustomEvent("inlineai:slash-command", {
            detail: { command: { id: "continue", mode: "insert" } },
          }),
        );
      });
      await waitLong(() =>
        expect(useInlineAiStore.getState().status).toBe("generating"),
      );
      // 生成中の保存は、押した時点の打鍵の 1 件だけ（U3a の門）。生成文は入らない。
      expect(harness.writes).toHaveLength(1);
      expect(harness.writes[0]!.body).toContain(TYPED);
      expect(harness.writes[0]!.body).not.toContain("[AI]");
      if (mode === "IPC 直前")
        vi.mocked(generateInlineAi).mockRejectedValueOnce(
          new InlineAiPhaseBodyBlockedError(),
        );
      if (mode === "中止") {
        act(() => useInlineAiStore.getState().abortGeneration("test-model"));
        act(() => useInlineAiStore.getState().reset());
      }
      release(mode === "設定" ? hidden : undefined);
      await waitLong(() =>
        expect(useInlineAiStore.getState().status).toBe("idle"),
      );
      expect(generateInlineAi).toHaveBeenCalledTimes(
        mode === "IPC 直前" ? 1 : 0,
      );
      await settle();
      expect(harness.rows[ENTRY].content).toContain(TYPED);
      act(() => useTabStore.setState({ activeTabId: OTHER }));
      view.rerender(pane("scene", OTHER));
      await waitLong(() => expect(editor.getText()).toBe("別の場面"));
      act(() => useTabStore.setState({ activeTabId: ENTRY }));
      view.rerender(pane("scene", ENTRY));
      await waitLong(() => expect(editor.getText()).toContain("読める本文"));
      expect(editor.getText()).toContain(TYPED);
      expect(harness.rows[ENTRY].content).toContain(TYPED);
    },
  );

  it("投影が変わった後の自動保存に未採用の生成文を含めない", async () => {
    const { view, editor } = await open("scene", { [ENTRY]: GOOD });
    type(editor);
    act(() => {
      editor.view.dom.dispatchEvent(
        new CustomEvent("inlineai:slash-command", {
          detail: { command: { id: "continue", mode: "insert" } },
        }),
      );
    });
    await waitLong(() => expect(editor.getText()).toContain("[AI]"));
    // 押した時点の打鍵は AI 開始の前に 1 件保存される（U3a の門）。保存に生成文は入らない。
    expect(harness.writes).toHaveLength(1);
    expect(harness.writes[0]!.body).toContain(TYPED);
    expect(harness.writes[0]!.body).not.toContain("[AI]");
    view.rerender(pane("scene", ENTRY, 2));
    await waitLong(() =>
      expect(useInlineAiStore.getState().status).toBe("idle"),
    );
    await settle();
    await act(flushAllAutoSaves);
    expect(harness.writes.some(({ body }) => body?.includes("[AI]"))).toBe(
      false,
    );
  });

  it.each([
    "Enter",
    "クリック",
    "除外",
    "追加入力",
    "Esc",
    "外側",
    "構造",
    "一括Esc",
    "一括外側",
  ])("スラッシュ候補の確定: %s", async (mode) => {
    const { editor } = await open("scene", {
      [ENTRY]: JSON.stringify(doc({ type: "paragraph" })),
    });
    render(<SlashCommandPopup />);
    const command = vi.fn();
    editor.view.dom.addEventListener("inlineai:slash-command", command);
    const input = mode === "構造" ? "/sce" : "/con";
    for (const char of mode.startsWith("一括") ? [input] : input) {
      await act(async () => {
        editor.commands.insertContent(char);
      });
    }
    const id = mode === "構造" ? "sceneBeat" : "continue";
    await waitLong(() =>
      expect(document.getElementById(`slash-opt-${id}`)).toBeTruthy(),
    );
    const depth = undoDepth(editor.state);
    const key = (key: string) => fireEvent.keyDown(editor.view.dom, { key });
    if (mode === "構造") {
      act(() => useUnplacedBeatsStore.getState().setBeats(ENTRY, [], "load"));
      key("Enter");
      expect(command).toHaveBeenCalledOnce();
      await settle();
      expect(editor.getText()).not.toContain("sce");
      expect(
        editor.getJSON().content?.filter((n) => n.type === "sceneBeat"),
      ).toHaveLength(1);
      return;
    }
    let release!: (node: { nodeType: string }) => void;
    harness.getNode.mockClear().mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    if (mode === "クリック") {
      const option = document.getElementById(`slash-opt-${id}`)!;
      fireEvent.mouseDown(option);
      fireEvent.click(option);
    } else key("Enter");
    await waitLong(() => expect(harness.getNode).toHaveBeenCalledOnce());
    if (mode === "追加入力")
      act(() => {
        editor.commands.insertContent("t");
      });
    if (mode.endsWith("Esc")) key("Escape");
    if (mode.endsWith("外側")) fireEvent.mouseDown(document.body);
    if (mode.endsWith("Esc") || mode.endsWith("外側"))
      expect(useSlashCommandStore.getState().isOpen).toBe(false);
    release(mode === "除外" ? hidden : { nodeType: "scene" });
    await settle();
    if (mode === "Enter" || mode === "クリック") {
      expect(command).toHaveBeenCalledOnce();
      expect(generateInlineAi).toHaveBeenCalledOnce();
      expect(editor.getText()).toBe("[AI]");
    } else {
      expect(command).not.toHaveBeenCalled();
      expect(generateInlineAi).not.toHaveBeenCalled();
      expect(editor.getText()).toBe(mode === "追加入力" ? "/cont" : input);
      if (mode !== "追加入力") expect(undoDepth(editor.state)).toBe(depth);
      if (mode === "除外")
        expect(
          harness.toasts.some((t) => /AI から除外|noteHidden/.test(t)),
        ).toBe(true);
    }
  });

  it.each(["除外", "許可", "編集"])(
    "/con の確定は同じ入力と保存設定を確認する: %s",
    async (mode) => {
      const { editor } = await open("scene", {
        [ENTRY]: JSON.stringify(doc({ type: "paragraph" })),
      });
      act(() => {
        editor.commands.insertContent("/con");
      });
      await waitLong(() =>
        expect(useSlashCommandStore.getState().query).toBe("con"),
      );
      const { items, commandFn } = useSlashCommandStore.getState();
      const depth = undoDepth(editor.state);
      const update = vi.fn();
      editor.on("update", update);
      let release!: (node: { nodeType: string }) => void;
      harness.getNode.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      act(() => {
        commandFn!(items.find((item) => item.id === "continue")!);
      });
      if (mode === "編集")
        act(() => {
          editor.commands.insertContentAt({ from: 1, to: 5 }, "変更");
        });
      release(mode === "除外" ? hidden : { nodeType: "scene" });
      await settle();
      if (mode === "許可") {
        expect(generateInlineAi).toHaveBeenCalledOnce();
        expect(editor.getText()).not.toContain("/con");
      } else {
        expect(generateInlineAi).not.toHaveBeenCalled();
        expect(editor.getText()).toBe(mode === "除外" ? "/con" : "変更");
        if (mode === "除外") {
          expect(update).not.toHaveBeenCalled();
          expect(undoDepth(editor.state)).toBe(depth);
          expect(harness.rows[ENTRY].content).toContain("/con");
          expect(
            harness.toasts.some(
              (t) => t.includes("AI から除外") || t.includes("noteHidden"),
            ),
          ).toBe(true);
        }
      }
    },
  );
});

describe("中央の場面：本文を入れた後の失敗", { timeout: 30_000 }, () => {
  it("付随データの失敗で残った本文は、その文書のもの。別の文書へ戻って失敗しても、隠す", async () => {
    const OTHER_BODY = JSON.stringify(doc(paragraph("Bの本文")));
    const { view, editor, loaded } = await open("scene", {
      [ENTRY]: GOOD,
      [OTHER]: OTHER_BODY,
    });
    expect(editor.getText()).toBe("読める本文");

    // B：本文は入るが、付随データで失敗する。残る本文は B のもの（同じ文書）。
    harness.sidecarFailFor = OTHER;
    act(() => useTabStore.setState({ activeTabId: OTHER }));
    view.rerender(pane("scene", OTHER));
    await waitLong(() => expect(loadFailures()).toHaveLength(1));
    await loaded();
    expect(editor.getText()).toBe("Bの本文");
    expect(editor.isEditable).toBe(false);
    expect(harness.area?.loadFailure).toEqual({
      nodeId: OTHER,
      hideBody: false,
    });

    // A に戻ると、A が読めない本文になっていて失敗する。残っているのは B の本文なので隠す。
    harness.sidecarFailFor = null;
    harness.rows[ENTRY] = { content: UNREADABLE[0]![1], version: 4 };
    act(() => useTabStore.setState({ activeTabId: ENTRY }));
    view.rerender(pane("scene", ENTRY));
    await waitLong(() => expect(loadFailures()).toHaveLength(2));
    await loaded();
    expect(editor.getText()).toBe("Bの本文");
    expect(harness.area?.loadFailure).toEqual({
      nodeId: ENTRY,
      hideBody: true,
    });
    expect(harness.writes).toHaveLength(0);
  });
});
