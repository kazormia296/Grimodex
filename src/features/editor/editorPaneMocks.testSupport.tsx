/**
 * 中央の EditorPane と詳細欄を happy-dom に実物で mount する試験の、共通の mock。
 * 試験の file は、EditorPane などを import する前にこの module を import する。
 * 面の外側（ツール帯、重ね表示、lint など）だけを外し、保存と読込みは実物のまま。
 */
import type { Editor as TiptapEditor } from "@tiptap/core";
import type { DocumentKey } from "./document/documentKey";
import { vi } from "vitest";

/** mock が書き込む観測と、試験が mock に与える設定。 */
export const paneMockState = {
  editors: [] as unknown[],
  autoSaveDelay: 600_000,
  sceneMetaPanelOpen: false,
  Ribbon: null as typeof import("./EditorPaneRibbon").EditorPaneRibbon | null,
  toasts: [] as string[],
  /** 通知に渡した id（無ければ null）。toasts と同じ順。 */
  toastIds: [] as (string | null)[],
  /** 面ごとの、題の欄に渡る props。 */
  titles: [] as {
    editor: TiptapEditor | null;
    documentKey: DocumentKey | null;
    handleTitleEditStart: () => void;
    setTitleDraft: (value: string) => void;
    handleTitleSave: () => Promise<void>;
  }[],
};

vi.mock("sonner", () => {
  const record = (message: unknown, options?: { id?: unknown }) => {
    paneMockState.toasts.push(String(message));
    paneMockState.toastIds.push(options?.id ? String(options.id) : null);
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
  const { useEffect } = await import("react");
  const { summaryTestIds } =
    await import("@/features/codex/components/summaryField.testSupport");
  return {
    ...actual,
    useEditor: (config: Record<string, unknown>, deps?: unknown[]) => {
      const editor = actual.useEditor(config as never, deps as never);
      const props = config.editorProps as
        | { attributes?: Record<string, string> }
        | undefined;
      const summary = summaryTestIds.has(
        props?.attributes?.["data-testid"] ?? "",
      );
      useEffect(() => {
        if (!summary && editor && !paneMockState.editors.includes(editor))
          paneMockState.editors.push(editor);
      }, [editor, summary]);
      return editor;
    },
  };
});

vi.mock(
  "@/features/settings/hooks/useEditorSettings",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/settings/hooks/useEditorSettings")
      >();
    return {
      ...actual,
      useEditorSettings: () => ({
        ...actual.useEditorSettings(),
        autoSaveDelay: paneMockState.autoSaveDelay,
        verticalMode: false,
        sceneMetaPanelOpen: paneMockState.sceneMetaPanelOpen,
      }),
    };
  },
);

vi.mock("@/features/revision/api", () => ({
  createRevision: vi.fn(() => Promise.resolve(null)),
  pruneRevisions: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/features/license/useLicenseEditableSync", () => ({
  useLicenseEditableSync: (
    editor: TiptapEditor | null,
    forceReadOnly = false,
  ) => {
    editor?.setEditable(!forceReadOnly, false);
  },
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
vi.mock("@/features/editor/useFocusMode", () => ({ useFocusMode: vi.fn() }));
vi.mock("@/features/editor/useTypewriterScroll", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/editor/useTypewriterScroll")
  >()),
  useTypewriterScroll: vi.fn(),
}));
vi.mock("@/features/lint/useLinter", () => ({ useLinter: vi.fn() }));
vi.mock("@/features/editor/useTrashBinCapture", () => ({
  useTrashBinCapture: vi.fn(),
}));
vi.mock("@/features/editor/useEditorKeyboard", () => ({
  useEditorKeyboard: vi.fn(),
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
  EditorPaneRibbon: (
    props: Parameters<typeof import("./EditorPaneRibbon").EditorPaneRibbon>[0],
  ) => {
    const Ribbon = paneMockState.Ribbon;
    return Ribbon ? <Ribbon {...props} /> : null;
  },
}));
vi.mock("@/features/editor/EditorPaneViewport", () => ({
  EditorPaneViewport: (props: {
    contentAreaProps: unknown;
    isPanelVisible: boolean;
  }) => {
    paneMockState.titles.push(
      props.contentAreaProps as (typeof paneMockState.titles)[number],
    );
    return props.isPanelVisible ? <div data-testid="scene-meta-panel" /> : null;
  },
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
vi.mock("@/features/editor/CodexPopover", () => ({ CodexPopover: () => null }));
vi.mock("@/features/codex/components/DetailTabs", () => ({
  DetailTabs: () => null,
}));
vi.mock("@/features/codex/components/DetailsSection", () => ({
  DetailsSection: () => null,
}));
vi.mock("@/features/codex/components/TagSelector", () => ({
  TagSelector: () => null,
}));
vi.mock("@/features/codex/components/TagsChip", () => ({
  TagsChip: () => null,
}));

vi.mock("@/features/codex/CodexCandidatesReport", () => ({
  CodexCandidatesReport: () => null,
}));

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", StubResizeObserver);
