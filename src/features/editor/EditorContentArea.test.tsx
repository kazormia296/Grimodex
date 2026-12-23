// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import type { EditorSettings } from "@/features/settings/hooks/useEditorSettings";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";

/**
 * editor.spellCheck 設定が本文ラッパーの spellcheck 属性に届く配線契約
 * (regression gate)。spellcheck は属性継承するため、ラッパー div に
 * 付けば中の contenteditable に効く。
 *
 * EditorContentArea は render-only (設定は props 経由) なので、重い
 * サブコンポーネントは描画だけ落とし、props → DOM 属性の流れを assert する。
 */

vi.mock("@tiptap/react", () => ({
  EditorContent: () => null,
}));
vi.mock("@/features/editor/beat/SceneBeatEditorContext", () => ({
  SceneBeatEditorContextProvider: ({
    children,
  }: {
    children: React.ReactNode;
  }) => <>{children}</>,
}));
vi.mock("@/features/editor/CodexPopover", () => ({
  CodexPopover: () => null,
}));
vi.mock("@/features/editor/EditorBubbleMenu", () => ({
  EditorBubbleMenu: () => null,
}));
const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ getNode }));
vi.mock("@/features/editor/CommentAddPopover", () => ({
  CommentAddPopover: () => null,
}));
vi.mock("@/features/editor/CommentHoverPopover", () => ({
  CommentHoverPopover: () => null,
}));
vi.mock("@/features/post-effect/PseudoCommentBubble", () => ({
  PseudoCommentBubble: () => null,
}));
vi.mock("@/features/foreshadow/ForeshadowMarkPopover", () => ({
  ForeshadowMarkPopover: () => null,
}));
vi.mock("@/features/foreshadow/ForeshadowMarkHoverPopover", () => ({
  ForeshadowMarkHoverPopover: () => null,
}));
vi.mock("@/features/editor/FindReplaceBar", () => ({
  FindReplaceBar: () => null,
}));
vi.mock("@/features/editor/FindScrollbarMarkers", () => ({
  FindScrollbarMarkers: ({
    editor,
    enabled,
    verticalMode,
  }: {
    editor: Editor | null;
    enabled: boolean;
    verticalMode: boolean;
  }) => (
    <div
      data-testid="find-scrollbar-markers-mock"
      data-has-editor={editor ? "true" : "false"}
      data-enabled={enabled ? "true" : "false"}
      data-vertical={verticalMode ? "true" : "false"}
    />
  ),
}));
vi.mock("@/features/editor/EditorContentSkeleton", () => ({
  EditorBodyWithLoading: ({
    children,
    hidden,
  }: {
    children: React.ReactNode;
    hidden?: boolean;
  }) => (
    <div data-testid="editor-body-mock" hidden={hidden}>
      {children}
    </div>
  ),
}));
vi.mock("@/features/editor/EditorDropDiv", () => ({
  EditorDropDiv: ({
    children,
    outerRef: _outerRef,
    ...props
  }: React.HTMLAttributes<HTMLDivElement> & {
    children: React.ReactNode;
    outerRef?: React.MutableRefObject<HTMLDivElement | null>;
  }) => (
    <div ref={_outerRef} {...props}>
      {children}
    </div>
  ),
}));
vi.mock("@/features/editor/useVerticalWheelScroll", () => ({
  useVerticalWheelScroll: () => {},
}));
vi.mock("@/features/editor/zen/useZenBackgroundAppearance", () => ({
  useZenBackgroundEnabled: () => true,
}));
vi.mock("@/features/editor/ZenAmbientBackdrop", () => ({
  ZenAmbientBackdrop: () => <div data-zen-ambient aria-hidden="true" />,
}));

vi.mock("@/features/editor/EditorContextMenu", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/editor/EditorContextMenu")
    >();
  return { ...actual, EditorContextMenu: vi.fn(actual.EditorContextMenu) };
});

import { EditorContextMenu } from "@/features/editor/EditorContextMenu";
import { EditorContentArea } from "./EditorContentArea";

function makeSettings(spellCheck: boolean): EditorSettings {
  return {
    fontFamily: "serif",
    fontSize: 16,
    fontWeight: 400,
    lineHeight: 1.8,
    maxContentWidth: 800,
    paragraphSpacing: 8,
    typewriterMode: false,
    focusMode: false,
    autoSaveDelay: 600000,
    spellCheck,
    smartQuotes: false,
    smartDashes: false,
    inlineAiCommand: true,
    inlineAiShortcut: true,
    smoothCaret: false,
    cursorBlink: false,
    characterFadeOut: false,
    disableAllAnimations: false,
    wordBreak: "normal",
    lineBreak: "auto",
    textAutospace: "normal",
    focusModeHideBeats: false,
    linearBeatDisplay: "normal",
    sceneMetaPanelOpen: false,
    sceneMetaPanelWidth: 20,
    showLineNumbers: false,
    aozoraInput: true,
    showInvisibles: false,
    showStickies: true,
    autoPairBrackets: true,
    paragraphIndent: 0,
    verticalMode: false,
  };
}

function renderArea(
  spellCheck: boolean,
  filterSource: "human" | "ai" | "unknown" | null = null,
  zenMode = false,
  options: {
    profile?: "wide" | "compact" | "phone";
    gutterReserve?: string | null;
    showLineNumbers?: boolean;
    titleEditing?: boolean;
    titleDraft?: string;
    editorTitle?: string;
    handleTitleSave?: () => Promise<void>;
    editor?: Editor | null;
    findOpen?: boolean;
    isSceneContentLoading?: boolean;
    verticalMode?: boolean;
    loadFailure?: { nodeId: string; hideBody: boolean } | null;
    loadFailureIsTree?: boolean;
    handleTitleEditStart?: () => void;
    documentKey?: DocumentKey | null;
    sceneId?: string;
  } = {},
) {
  const settings = makeSettings(spellCheck);
  settings.showLineNumbers = options.showLineNumbers ?? false;
  settings.verticalMode = options.verticalMode ?? false;
  return render(
    <WorkspaceViewportProvider profile={options.profile ?? "wide"}>
      <EditorContentArea
        editor={options.editor ?? null}
        editorContainerRef={{ current: null }}
        toolbarActionsRef={{ current: null }}
        findOpen={options.findOpen ?? false}
        findShowReplace={false}
        setFindOpen={() => {}}
        showForeshadowMarks
        gutterReserve={options.gutterReserve ?? null}
        focusModeHideBeats={false}
        focusMode={false}
        typewriterMode={false}
        filterSource={filterSource}
        editorSettings={settings}
        editorTitle={options.editorTitle ?? ""}
        loadedPhaseLabel={null}
        titleEditing={options.titleEditing ?? false}
        titleDraft={options.titleDraft ?? ""}
        setTitleDraft={() => {}}
        handleTitleSave={options.handleTitleSave ?? (() => Promise.resolve())}
        handleTitleCancel={() => {}}
        handleTitleEditStart={options.handleTitleEditStart ?? (() => {})}
        loadFailure={options.loadFailure}
        loadFailureIsTree={options.loadFailureIsTree}
        isSceneContentLoading={options.isSceneContentLoading ?? false}
        sceneId={options.sceneId ?? "scene-1"}
        zenMode={zenMode}
        documentKey={options.documentKey ?? null}
      />
    </WorkspaceViewportProvider>,
  );
}

describe("EditorContentArea のチャット検索の配線", () => {
  it("設定資料の文書の鍵を右クリックメニューへ渡す", () => {
    const documentKey = {
      kind: "codex",
      id: "entry-1",
      phaseId: "phase-1",
    } as const;
    vi.mocked(EditorContextMenu).mockClear();
    renderArea(false, null, false, { documentKey });
    const props = vi.mocked(EditorContextMenu).mock.lastCall?.[0];
    expect(props?.documentKey).toEqual(documentKey);
  });
});

describe("EditorContentArea の読込失敗時の右クリックメニューの持ち主", () => {
  it("ツリー以外の文書の読込失敗では、項目の id を場面の持ち主にしない", () => {
    vi.mocked(EditorContextMenu).mockClear();
    renderArea(false, null, false, {
      sceneId: "entry-1",
      loadFailure: { nodeId: "entry-1", hideBody: false },
      loadFailureIsTree: false,
    });
    const props = vi.mocked(EditorContextMenu).mock.lastCall?.[0];
    expect(props?.treeNodeId).toBe(false);
  });

  it("ツリーの場面の読込失敗では、場面を持ち主にする", () => {
    vi.mocked(EditorContextMenu).mockClear();
    renderArea(false, null, false, {
      loadFailure: { nodeId: "scene-1", hideBody: false },
      loadFailureIsTree: true,
    });
    const props = vi.mocked(EditorContextMenu).mock.lastCall?.[0];
    expect(props?.treeNodeId).toBe("scene-1");
  });
});

describe("EditorContentArea spellcheck wiring", () => {
  it("reflects editor.spellCheck=false on the content wrapper", () => {
    const { container } = renderArea(false);
    const el = container.querySelector("div[spellcheck]");
    expect(el).not.toBeNull();
    expect(el!.getAttribute("spellcheck")).toBe("false");
  });

  it("reflects editor.spellCheck=true on the content wrapper", () => {
    const { container } = renderArea(true);
    const el = container.querySelector("div[spellcheck]");
    expect(el).not.toBeNull();
    expect(el!.getAttribute("spellcheck")).toBe("true");
  });
});

describe("EditorContentArea attribution filter live region", () => {
  it("announces the active filter via role=status", () => {
    const { getByRole } = renderArea(false, "ai");
    const status = getByRole("status");
    // 既存キー: attribution.filtering="フィルタ中:" / attribution.ai="AI生成"
    expect(status.textContent).toContain("AI生成");
    expect(status.className).toContain("sr-only");
  });

  it("keeps the live region mounted but empty without a filter", () => {
    const { getByRole } = renderArea(false, null);
    expect(getByRole("status").textContent).toBe("");
  });
});

describe("EditorContentArea background boundary", () => {
  it("leaves the shared background at App level and applies alpha only to the paper", () => {
    const { container } = renderArea(false, null, true);

    const paper = container.querySelector('[data-zen-editor-column="true"]');
    expect(paper).not.toBeNull();
    expect(container.querySelector("[data-zen-ambient]")).toBeNull();
    expect(paper).toHaveStyle({
      background:
        "color-mix(in oklch, var(--content-background) 35%, transparent)",
    });
    expect((paper as HTMLElement).style.opacity).toBe("");
  });
});

describe("EditorContentArea phone projection", () => {
  it("uses equal compact padding and removes every inline-start gutter reserve", () => {
    const { container } = renderArea(false, null, false, {
      profile: "phone",
      gutterReserve: "40px",
      showLineNumbers: true,
    });

    const body = container.querySelector(
      '[data-editor-layer-projection="codex-only"]',
    );
    expect(body).toBeInTheDocument();
    expect(body).toHaveClass("px-2", "py-4");
    expect(body).not.toHaveClass("p-4");
    expect(body).toHaveAttribute("data-show-foreshadow-marks", "false");

    const paper = container.querySelector("div[spellcheck]") as HTMLElement;
    expect(paper).not.toHaveClass(
      "editor-line-numbers",
      "editor-gutter-reserve",
    );
    expect(paper.style.getPropertyValue("--gutter-reserve")).toBe("");
  });
});

describe("EditorContentArea find scrollbar markers", () => {
  it("binds the active editor and writing axis while find is open", () => {
    const editor = {} as Editor;
    const { getByTestId } = renderArea(false, null, false, {
      editor,
      findOpen: true,
      verticalMode: true,
    });

    expect(getByTestId("find-scrollbar-markers-mock")).toHaveAttribute(
      "data-has-editor",
      "true",
    );
    expect(getByTestId("find-scrollbar-markers-mock")).toHaveAttribute(
      "data-enabled",
      "true",
    );
    expect(getByTestId("find-scrollbar-markers-mock")).toHaveAttribute(
      "data-vertical",
      "true",
    );
  });

  it("disables markers while the editor is loading a different document", () => {
    const { getByTestId } = renderArea(false, null, false, {
      editor: {} as Editor,
      findOpen: true,
      isSceneContentLoading: true,
    });

    expect(getByTestId("find-scrollbar-markers-mock")).toHaveAttribute(
      "data-enabled",
      "false",
    );
  });
});

describe("EditorContentArea load failure", () => {
  it.each(["除外", "場面", "読込中"])(
    "表示本文の持ち主でチャットへの転送を決める: %s",
    async (mode) => {
      const { useChatStore } = await import("@/features/chat/chatStore");
      useChatStore.setState({ pendingLookupText: null });
      getNode
        .mockReset()
        .mockResolvedValue(
          mode === "除外"
            ? { nodeType: "note", contextMode: "hidden" }
            : { nodeType: "scene" },
        );
      const { Editor } = await import("@tiptap/core");
      const { default: StarterKit } = await import("@tiptap/starter-kit");
      const editor = new Editor({
        extensions: [StarterKit],
        content: "<p>選択</p>",
      });
      editor.commands.selectAll();
      try {
        const { container } = renderArea(false, null, false, {
          editor,
          isSceneContentLoading: mode === "読込中",
          loadFailure:
            mode === "読込中" ? null : { nodeId: "scene-1", hideBody: false },
          loadFailureIsTree: true,
        });
        fireEvent.contextMenu(container.querySelector(".glass-editor-body")!);
        expect(await screen.findByText("コデックスに追加")).toBeEnabled();
        if (mode === "読込中") {
          expect(screen.queryByText("チャットで調べる")).toBeNull();
          return;
        }
        const button = screen.getByText("チャットで調べる");
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        expect(getNode).toHaveBeenCalledWith("scene-1", "ai");
        expect(useChatStore.getState().pendingLookupText).toBe(
          mode === "場面" ? "選択" : null,
        );
      } finally {
        editor.destroy();
      }
    },
  );
  it("別の文書の本文が残る失敗では、本文を隠して案内を出し、題名の入力を始めさせない", () => {
    const handleTitleEditStart = vi.fn();
    const view = renderArea(false, null, false, {
      editorTitle: "題名",
      loadFailure: { nodeId: "scene-1", hideBody: true },
      findOpen: true,
      editor: {} as Editor,
      handleTitleEditStart,
    });

    expect(view.getByTestId("editor-body-mock")).not.toBeVisible();
    expect(view.getByRole("alert").textContent).toContain(
      "本文を読み込めませんでした",
    );
    expect(view.queryByRole("button", { name: "題名" })).toBeNull();
    fireEvent.click(view.getByText("題名"));
    fireEvent.keyDown(view.getByText("題名"), { key: "F2" });
    expect(handleTitleEditStart).not.toHaveBeenCalled();
    expect(view.getByTestId("find-scrollbar-markers-mock")).toHaveAttribute(
      "data-enabled",
      "false",
    );
  });

  it("同じ文書の再読込の失敗では、前の本文を見せたまま、題名の入力を始めさせない", () => {
    const handleTitleEditStart = vi.fn();
    const view = renderArea(false, null, false, {
      editorTitle: "題名",
      loadFailure: { nodeId: "scene-1", hideBody: false },
      findOpen: true,
      editor: {} as Editor,
      handleTitleEditStart,
    });

    expect(view.getByTestId("editor-body-mock")).toBeVisible();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.queryByRole("button", { name: "題名" })).toBeNull();
    fireEvent.click(view.getByText("題名"));
    fireEvent.keyDown(view.getByText("題名"), { key: "F2" });
    expect(handleTitleEditStart).not.toHaveBeenCalled();
    expect(view.getByTestId("find-scrollbar-markers-mock")).toHaveAttribute(
      "data-enabled",
      "true",
    );
  });

  it("失敗の画面では、入力欄が開いている状態を渡されても入力欄を出さない", () => {
    const view = renderArea(false, null, false, {
      editorTitle: "題名",
      titleEditing: true,
      titleDraft: "打った題名",
      loadFailure: { nodeId: "scene-1", hideBody: true },
    });

    expect(view.queryByDisplayValue("打った題名")).toBeNull();
    expect(view.getByText("題名")).toBeInTheDocument();
  });

  it("読込みに成功した画面は、本文と題名のボタンを出す", () => {
    const view = renderArea(false, null, false, { editorTitle: "題名" });

    expect(view.getByTestId("editor-body-mock")).toBeVisible();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByRole("button", { name: "題名" })).toBeInTheDocument();
  });
});

describe("EditorContentArea title IME boundary", () => {
  it("does not commit or blur the title on composition Enter", () => {
    const handleTitleSave = vi.fn().mockResolvedValue(undefined);
    renderArea(false, null, false, {
      titleEditing: true,
      titleDraft: "変換中",
      editorTitle: "元の題",
      handleTitleSave,
    });
    const input = screen.getByRole("textbox");
    input.focus();

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(handleTitleSave).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
  });
});
