import { snippetSource } from "@/features/snippets/snippetSource";
import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { Editor } from "@tiptap/react";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { BUILTIN_CODEX_TYPES, getCodexEntry } from "@/features/codex/api";
import { announceOwnWrite } from "@/features/codex/announceOwnWrite";
import { useCodexStore } from "@/features/codex/codexStore";
import { requestOpenInCodex } from "@/features/codex/multiwindow/codexSelectionRouting";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  findMentionedEntries,
  type CodexMatchTarget,
} from "@/features/codex/codexMatcher";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { useEditorStore } from "@/features/editor/editorStore";
import { snippetOneLine } from "@/features/editor/snippetInsertText";
import { useSceneStore } from "@/features/tree/store";
import {
  canReadNodeForAi,
  notifyHiddenNote,
} from "@/features/tree/noteAiVisibility";
import { useLayoutStore } from "@/features/layout/layoutStore";
import {
  LintDisablePicker,
  selectionFromEditor,
} from "@/features/lint/LintDisablePicker";
import { sanitiseRules } from "@/features/lint/lintDisableWalker";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import { useChatStore } from "@/features/chat/chatStore";
import { useAiGate } from "@/features/ai-policy/useAiGate";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  assertInlineAiCodexBodyReadable,
  InlineAiPhaseBodyBlockedError,
} from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { useCursorSettingsStore } from "@/features/editor/cursorSettingsStore";
import { resolveReadingForSurface } from "@/features/codex/reading";
import {
  applyRubyToRange,
  removeRubyAt,
  rubyTargetAtCoords,
  type RubyTarget,
} from "@/features/editor/rubyRange";
import { useCodexReadingRegistrationPrompt } from "@/features/editor/useCodexReadingRegistrationPrompt";
import type { ToolbarActions } from "@/features/editor/Toolbar";

interface Position {
  x: number;
  y: number;
}

interface EditorContextMenuProps {
  editor: Editor | null;
  /** null はツリー以外、false は文書が未確定。 */
  treeNodeId?: string | null | false;
  /** 設定資料などツリー以外の文書の鍵。押した時の保存済み設定の読み直しに使う。 */
  documentKey?: DocumentKey | null;
  containerRef: React.RefObject<HTMLElement | null>;
  toolbarActionsRef?: React.RefObject<ToolbarActions | null>;
  /** DB-backed sceneだけが明示Codexリンクを作成できる。 */
  canEditCodexSemanticLink?: boolean;
  /** Editorの表示専用付箋を、右クリック位置へ追加する。 */
  onAddSticky?: (
    clientX: number,
    clientY: number,
    target: EventTarget | null,
  ) => void;
}

/** 右クリックした所のルビか項目名と、項目名なら一意に決まる代表読み。 */
function findRubyTarget(
  editor: Editor,
  event: MouseEvent,
): (RubyTarget & { reading: string | null }) | null {
  if (!editor.view?.dom) return null;
  const entries = useCodexStore.getState().completionTargets;
  const target = rubyTargetAtCoords(editor.view, event, entries);
  if (!target) return null;
  return {
    ...target,
    reading:
      target.kind === "name"
        ? resolveReadingForSurface(target.surface, entries)
        : null,
  };
}

/** 読みが登録されていない（または決められない）項目名に、ふりがなを打つ欄。 */
function RubyReadingInput({
  x,
  y,
  surface,
  onSubmit,
  onClose,
}: Position & {
  surface: string;
  onSubmit: (reading: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [reading, setReading] = useState("");
  const ref = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [onClose]);

  return createPortal(
    <form
      ref={ref}
      className="fixed z-50 flex items-center gap-2 rounded-md border border-border bg-popover p-2 text-xs shadow-md"
      style={{ left: Math.min(x, window.innerWidth - 300 - 8), top: y }}
      onSubmit={(e) => {
        e.preventDefault();
        if (reading.trim()) onSubmit(reading);
      }}
      onKeyDown={(e) => {
        // 変換中の Escape は IME のもの。
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        onClose();
      }}
    >
      <span className="max-w-24 truncate">{surface}</span>
      <input
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        type="text"
        value={reading}
        onChange={(e) => setReading(e.target.value)}
        placeholder={t("editor.toolbar.rubyAnnotation")}
        aria-label={t("editor.toolbar.rubyAnnotation")}
        className="w-32 rounded border border-border bg-background px-2 py-1 focus:outline-none focus:ring-1 focus:ring-ring"
      />
      <button
        type="submit"
        disabled={!reading.trim()}
        className="rounded bg-primary px-2 py-1 text-primary-foreground disabled:opacity-50"
      >
        {t("editor.contextMenu.applyReading")}
      </button>
    </form>,
    document.body,
  );
}

/**
 * C-6: Right-click context menu for editor selection.
 * "コデックスに追加" / "スニペットとして保存"
 */
export function EditorContextMenu({
  editor,
  treeNodeId,
  documentKey,
  containerRef,
  toolbarActionsRef,
  canEditCodexSemanticLink = false,
  onAddSticky,
}: EditorContextMenuProps) {
  const { t } = useTranslation();
  const [pos, setPos] = useState<
    | (Position & {
        lookup?: boolean;
        owner: EditorContextMenuProps["treeNodeId"];
      })
    | null
  >(null);
  const [selectedText, setSelectedText] = useState("");
  const [contextTarget, setContextTarget] = useState<EventTarget | null>(null);
  const [lintDisableOpen, setLintDisableOpen] = useState(false);
  /**
   * Snapshot of disable presence at context-menu open time. Captured at
   * open rather than recomputed on render so the menu is stable while
   * the user moves the cursor between actions.
   */
  const [disableState, setDisableState] = useState<{
    hasMark: boolean;
    hasBlockAttr: boolean;
  }>({ hasMark: false, hasBlockAttr: false });
  const menuRef = useRef<HTMLDivElement>(null);

  const [hasAuthorship, setHasAuthorship] = useState(false);
  /**
   * 単一の Codex 項目にだけマッチする選択時、その対象を保持する。
   * 「除外エイリアスとして登録」項目を出すかどうかの判定に使う。
   */
  const [singleMatchedCodex, setSingleMatchedCodex] =
    useState<CodexMatchTarget | null>(null);

  /** 右クリックした所にあるルビか Codex の項目名。メニューを開いた時に決める。 */
  const [rubyTarget, setRubyTarget] = useState<
    (RubyTarget & { reading: string | null }) | null
  >(null);
  /** 読みが決まらない項目名に、ふりがなを打つ小さな入力欄。 */
  const [readingInput, setReadingInput] = useState<
    | (Position & {
        editor: Editor;
        document: string | null;
        target: RubyTarget;
      })
    | null
  >(null);
  const promptReadingRegistration = useCodexReadingRegistrationPrompt();

  const activeSceneId = useSceneStore((s) => s.activeSceneId);
  const owner = treeNodeId === undefined ? activeSceneId : treeNodeId;
  const codexCreate = useCodexStore((s) => s.create);
  const snippetCreate = useSnippetStore((s) => s.create);
  const snippetEntries = useSnippetStore((s) => s.entries);
  const loadSnippets = useSnippetStore((s) => s.loadEntries);
  const incrementSnippetUsage = useSnippetStore((s) => s.incrementUsageCount);
  const showAttribution = useAttributionStore((s) => s.showAttribution);
  const setPendingLookupText = useChatStore((s) => s.setPendingLookupText);
  const chatGate = useAiGate("chat");
  // 読み直しの待ちの間に文書・エディタが替わった（または画面から外れた）かを数える。
  // 替わった時は、待っていた選択を入力欄へ入れない。
  const documentIdentity = documentKey ? encodeDocumentKey(documentKey) : null;
  const documentEpochRef = useRef(0);
  const openForeshadowPicker = useCursorSettingsStore(
    (s) => s.openForeshadowPicker,
  );
  const setSemanticLinkPickerOpen = useCursorSettingsStore(
    (s) => s.setSemanticLinkPickerOpen,
  );

  const [snippetPickerPos, setSnippetPickerPos] = useState<Position | null>(
    null,
  );
  const [snippetSearch, setSnippetSearch] = useState("");
  const snippetPickerRef = useRef<HTMLDivElement>(null);

  // preview と検索は、保存形式の生の文字ではなく本文の文字。読むのは picker が開いて
  // 表示・検索する時だけ（常時 mount なので、閉じている間は読まない）。
  const snippetTextCache = useRef(
    new Map<string, { content: string; text: string }>(),
  );
  const readSnippetText = useCallback((s: { id: string; content: string }) => {
    const hit = snippetTextCache.current.get(s.id);
    if (hit?.content === s.content) return hit.text;
    const text = snippetOneLine(s.content);
    snippetTextCache.current.set(s.id, { content: s.content, text });
    return text;
  }, []);

  const filteredSnippets = useMemo(() => {
    const q = snippetSearch.trim().toLowerCase();
    if (!q) return snippetEntries.slice(0, 50);
    return snippetEntries
      .filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          readSnippetText(s).toLowerCase().includes(q),
      )
      .slice(0, 50);
  }, [snippetEntries, snippetSearch, readSnippetText]);

  const close = useCallback(() => {
    setPos(null);
    setContextTarget(null);
  }, []);

  // 開いているかを、文書の替わりの効果から読むための ref。pos を依存に入れると、開いた時に閉じてしまう。
  const posRef = useRef(pos);
  useEffect(() => {
    posRef.current = pos;
  }, [pos]);

  // 文書・エディタが替わったら、開いているメニューを閉じ、待ちの選択も捨てる。
  // 読み直しの待ちは epoch で落とすので、替わった後の鍵で前の選択は入らない。
  // 閉じている時は何もしない（不要な状態の更新を出さない）。
  useEffect(() => {
    documentEpochRef.current += 1;
    if (posRef.current !== null) close();
    return () => {
      documentEpochRef.current += 1;
    };
  }, [close, editor, documentIdentity]);

  // Context menu handler
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !editor) return;

    function onContextMenu(e: MouseEvent) {
      if (!editor) return;
      if (
        e.target instanceof Element &&
        e.target.closest("[data-editor-sticky-card]")
      ) {
        return;
      }
      e.preventDefault();

      const sel = editor.state.selection;
      const text = sel.empty
        ? ""
        : editor.state.doc.textBetween(sel.from, sel.to, " ");

      const disableSnapshot = detectDisableAtSelection(editor);
      const authorshipSnapshot = detectAuthorshipAtSelection(editor);

      const trimmed = text.trim();
      let single: CodexMatchTarget | null = null;
      if (trimmed.length > 0 && trimmed.length <= 200) {
        const entries = useCodexStore.getState().entries as CodexMatchTarget[];
        const matches = findMentionedEntries(text, entries);
        if (matches.length === 1) single = matches[0];
      }

      setSelectedText(text);
      setDisableState(disableSnapshot);
      setHasAuthorship(authorshipSnapshot);
      setSingleMatchedCodex(single);
      setRubyTarget(findRubyTarget(editor, e));
      setContextTarget(e.target);
      const menu = {
        x: e.clientX,
        y: e.clientY,
        owner,
        lookup: owner ? undefined : true,
      };
      setPos(menu);
      if (owner && trimmed && chatGate.presentation !== "hidden") {
        void canReadNodeForAi(owner).then((lookup) => {
          setPos((open) => (open === menu ? { ...menu, lookup } : open));
        });
      }
    }

    container.addEventListener("contextmenu", onContextMenu);
    return () => container.removeEventListener("contextmenu", onContextMenu);
  }, [editor, containerRef, owner, chatGate.presentation]);

  // Close on outside click or Escape
  useEffect(() => {
    if (!pos) return;

    function onMouseDown(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        close();
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    }

    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pos, close]);

  // Snippet picker: close on outside click / Escape
  useEffect(() => {
    if (!snippetPickerPos) return;

    function onMouseDown(e: MouseEvent) {
      if (
        snippetPickerRef.current &&
        !snippetPickerRef.current.contains(e.target as Node)
      ) {
        setSnippetPickerPos(null);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        setSnippetPickerPos(null);
      }
    }

    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [snippetPickerPos]);

  const handleAddToCodex = async () => {
    close();
    const entry = await codexCreate({
      type: BUILTIN_CODEX_TYPES[0],
      name: selectedText.trim().slice(0, 60),
      summary: "",
    });
    if (entry) {
      void requestOpenInCodex(entry.id);
    }
  };

  const handleRegisterExcludedAlias = async () => {
    close();
    const target = singleMatchedCodex;
    const trimmed = selectedText.trim();
    if (!target || !trimmed) return;

    // 一覧は外の書込みより遅れうるので、保存の直前に読み直し、読み直した配列に足して、
    // 読んだ版で書く。版が合わない時は store が既存の編集競合の表示を出し、成功は出さない。
    // 読めない時と行が無い時は、store の更新の失敗と同じ表示で知らせる。
    const current = await getCodexEntry(getCurrentProjectId(), target.id).catch(
      (error: unknown) => {
        debugLog.error(
          "EditorContextMenu",
          "excluded alias re-read failed",
          errorDetail(error),
        );
        return undefined;
      },
    );
    if (!current) {
      toast.error(t("codex.store.updateFailed"));
      return;
    }

    let existing: string[] = [];
    try {
      const parsed = JSON.parse(current.excludedAliases ?? "[]");
      if (Array.isArray(parsed)) existing = parsed as string[];
    } catch {
      existing = [];
    }

    if (existing.includes(trimmed)) {
      toast.info(t("editor.contextMenu.excludedAliasAlreadyExists"));
      return;
    }

    const outcome = await useCodexStore
      .getState()
      .update(
        target.id,
        { excludedAliases: JSON.stringify([...existing, trimmed]) },
        { baseVersion: current.version, baseRow: current },
      );
    if (!outcome.persisted) return;
    // baseVersion を渡すと store は構造の書込みの知らせを出さないので、ここで出す。
    announceOwnWrite("codex", target.id, outcome.version);
    toast.success(
      t("editor.contextMenu.excludedAliasRegistered", { name: target.name }),
    );
  };

  const handleSaveAsSnippet = () => {
    close();
    snippetCreate({
      title: selectedText.trim().slice(0, 30),
      content: selectedText,
      sceneId: activeSceneId || undefined,
    });
  };

  const handleLintDisable = () => {
    close();
    setLintDisableOpen(true);
  };

  const handleLintUnset = () => {
    close();
    if (!editor) return;
    unsetDisableAtSelection(editor);
  };

  const handleCut = () => {
    close();
    document.execCommand("cut");
  };

  const handleCopy = () => {
    close();
    document.execCommand("copy");
  };

  const handlePaste = () => {
    close();
    document.execCommand("paste");
  };

  const handleSelectAll = () => {
    close();
    editor?.commands.selectAll();
  };

  /**
   * 設定資料の本文は、押した時に保存済みの項目と段階を読み直してから入力欄へ渡す。
   * 拒んだ理由は判定の中で一度だけ知らせ済みなので、ここでは入力しないだけにする。
   */
  const lookUpCodexBodyInChat = (key: DocumentKey, text: string) => {
    const epoch = documentEpochRef.current;
    const projectId = getCurrentProjectId();
    void assertInlineAiCodexBodyReadable(key).then(
      () => {
        if (
          documentEpochRef.current !== epoch ||
          getCurrentProjectId() !== projectId
        ) {
          return;
        }
        useLayoutStore.getState().showPanel("chat");
        setPendingLookupText(text);
      },
      (error: unknown) => {
        if (!(error instanceof InlineAiPhaseBodyBlockedError)) throw error;
      },
    );
  };

  const handleLookUpInChat = () => {
    close();
    if (documentKey?.kind === "codex") {
      lookUpCodexBodyInChat(documentKey, selectedText);
      return;
    }
    if (!pos?.lookup) {
      notifyHiddenNote();
      return;
    }
    useLayoutStore.getState().showPanel("chat");
    setPendingLookupText(selectedText);
  };

  const handleAddComment = () => {
    close();
    useCursorSettingsStore.getState().setCommentPickerOpen(true);
  };

  const handleOpenSemanticLinkPicker = () => {
    close();
    setSemanticLinkPickerOpen(true, editor);
  };

  const handleRequestForeshadow = () => {
    close();
    openForeshadowPicker("payoff");
  };

  const handleRegisterForeshadow = () => {
    close();
    openForeshadowPicker("setup");
  };

  const handleDesignatePayoff = () => {
    close();
    openForeshadowPicker("payoff-unanchored");
  };

  const handleInsertSceneBreak = () => {
    close();
    editor?.chain().focus().insertSceneBreak().run();
  };

  const handleAddSticky = () => {
    if (!pos || !onAddSticky) return;
    const point = pos;
    const target = contextTarget;
    close();
    onAddSticky(point.x, point.y, target);
  };

  const handleSetRuby = () => {
    close();
    toolbarActionsRef?.current?.openRuby();
  };

  const handleTargetRuby = () => {
    const target = rubyTarget;
    const point = pos;
    close();
    if (!editor || !target || !point) return;
    if (target.kind === "ruby") {
      removeRubyAt(editor.view, target);
      editor.commands.focus();
    } else if (target.reading) {
      applyRubyToRange(editor.view, target, target.reading);
      editor.commands.focus();
    } else {
      setReadingInput({
        x: point.x,
        y: point.y,
        editor,
        document: documentIdentity,
        target,
      });
    }
  };

  const handleReadingSubmit = (reading: string) => {
    const input = readingInput;
    setReadingInput(null);
    if (!input || input.editor.isDestroyed) return;
    const { target } = input;
    const applied = applyRubyToRange(input.editor.view, target, reading);
    input.editor.commands.focus();
    if (applied) promptReadingRegistration(target.surface, reading);
  };

  const handleOpenSnippetPicker = () => {
    if (!pos) return;
    setSnippetPickerPos(pos);
    setSnippetSearch("");
    setPos(null);
    void loadSnippets();
  };

  const handleInsertSnippet = (snippetId: string) => {
    const snippet = snippetEntries.find((s) => s.id === snippetId);
    if (!snippet) {
      setSnippetPickerPos(null);
      return;
    }
    const source = snippetSource(snippet);
    const success = useEditorStore
      .getState()
      .insertFromSnippet(
        snippet.id,
        snippet.content,
        source,
        null,
        undefined,
        snippet.sourceChatMessageId,
        editor ?? undefined,
      );
    if (success) {
      void incrementSnippetUsage(snippet.id);
      toast.success(t("snippets.inserted"));
    }
    setSnippetPickerPos(null);
  };

  const handleAttributionOverride = (newSource: AuthorshipSource) => {
    close();
    if (!editor) return;
    const { from, to } = editor.state.selection;
    const authorshipType = editor.schema.marks["authorship"];
    if (!authorshipType) return;
    const mark = authorshipType.create({
      source: newSource,
      manualOverride: true,
      timestamp: new Date().toISOString(),
    });
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.addMark(from, to, mark);
        return true;
      })
      .run();
  };

  // Hide the "選択範囲で Lint ルールを無効化" entry when there is no
  // real text selection (cursor-only right-click meant to unset).
  const canSetDisable = selectedText.trim().length > 0;
  const canUnsetDisable = disableState.hasMark || disableState.hasBlockAttr;
  const canOverrideAttribution =
    showAttribution && hasAuthorship && selectedText.trim().length > 0;

  const lintPickerSelection =
    lintDisableOpen && editor ? selectionFromEditor(editor) : null;

  const snippetPickerNode =
    snippetPickerPos &&
    createPortal(
      <div
        ref={snippetPickerRef}
        className="fixed z-50 flex w-72 flex-col rounded-md border border-border bg-popover shadow-md"
        style={{
          left: Math.min(snippetPickerPos.x, window.innerWidth - 288 - 8),
          top: snippetPickerPos.y,
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          type="text"
          value={snippetSearch}
          onChange={(e) => setSnippetSearch(e.target.value)}
          placeholder={t("editor.contextMenu.searchSnippet")}
          aria-label={t("editor.contextMenu.searchSnippet")}
          className="m-2 rounded border border-border bg-background px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <div className="max-h-64 overflow-y-auto pb-1">
          {filteredSnippets.length === 0 ? (
            <div className="px-3 py-2 text-xs text-muted-foreground">
              {t("editor.contextMenu.noSnippet")}
            </div>
          ) : (
            filteredSnippets.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => handleInsertSnippet(s.id)}
                className="flex w-full flex-col items-start px-3 py-1.5 text-left text-sm hover:bg-accent"
              >
                <span className="truncate font-medium">{s.title}</span>
                <span className="line-clamp-1 text-[10px] text-muted-foreground">
                  {readSnippetText(s).slice(0, 80)}
                </span>
              </button>
            ))
          )}
        </div>
      </div>,
      document.body,
    );

  // 文書・エディタが替わったら、前の文書の名前への入力欄は出さない。
  const readingInputNode = readingInput?.editor === editor &&
    readingInput.document === documentIdentity && (
      <RubyReadingInput
        x={readingInput.x}
        y={readingInput.y}
        surface={readingInput.target.surface}
        onSubmit={handleReadingSubmit}
        onClose={() => setReadingInput(null)}
      />
    );

  if (!pos && !lintDisableOpen) {
    return snippetPickerNode || readingInputNode || null;
  }

  if (!pos) {
    // Menu already closed, picker still open.
    return (
      <>
        {lintPickerSelection && editor ? (
          <LintDisablePicker
            editor={editor}
            selection={lintPickerSelection}
            onClose={() => setLintDisableOpen(false)}
          />
        ) : null}
        {snippetPickerNode}
      </>
    );
  }

  // Adjust position to stay within viewport
  const menuWidth = 220;
  const x = Math.min(pos.x, window.innerWidth - menuWidth - 8);
  const y = pos.y;

  return createPortal(
    <div
      ref={menuRef}
      className="fixed z-50 rounded-md border border-border bg-popover shadow-md"
      style={{ left: x, top: y, minWidth: menuWidth }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="flex flex-col py-1">
        {/* Selection preview */}
        {selectedText.trim().length > 0 && (
          <div className="px-3 py-1 text-xs text-muted-foreground truncate border-b border-border mb-1">
            「{selectedText.slice(0, 30)}
            {selectedText.length > 30 ? "…" : ""}」
          </div>
        )}

        {/* ポインタの下のルビ・Codex の項目名。文字を選ばなくても使える。 */}
        {rubyTarget && (
          <>
            <button
              type="button"
              data-testid="context-ruby-target"
              className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
              onClick={handleTargetRuby}
            >
              {rubyTarget.kind === "ruby"
                ? t("editor.contextMenu.removeRuby", {
                    surface: rubyTarget.surface,
                  })
                : rubyTarget.reading
                  ? t("editor.contextMenu.addRubyWithReading", {
                      surface: rubyTarget.surface,
                      reading: rubyTarget.reading,
                    })
                  : t("editor.contextMenu.addRuby", {
                      surface: rubyTarget.surface,
                    })}
            </button>
            <div className="my-1 border-t border-border" />
          </>
        )}

        {/* Clipboard */}
        {canSetDisable && (
          <button
            type="button"
            className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
            onClick={handleCut}
          >
            {t("editor.contextMenu.cut")}
          </button>
        )}
        {canSetDisable && (
          <button
            type="button"
            className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
            onClick={handleCopy}
          >
            {t("editor.contextMenu.copy")}
          </button>
        )}
        <button
          type="button"
          className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
          onClick={handlePaste}
        >
          {t("editor.contextMenu.paste")}
        </button>
        <button
          type="button"
          className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
          onClick={handleSelectAll}
        >
          {t("editor.contextMenu.selectAll")}
        </button>

        {/* Insert */}
        <div className="my-1 border-t border-border" />
        <button
          type="button"
          className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
          onClick={handleInsertSceneBreak}
        >
          {t("editor.contextMenu.insertSceneBreak")}
        </button>
        <button
          type="button"
          className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
          onClick={handleOpenSnippetPicker}
        >
          {t("editor.contextMenu.insertFromSnippet")}
        </button>
        {onAddSticky && (
          <button
            type="button"
            className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
            onClick={handleAddSticky}
          >
            {t("editor.contextMenu.addSticky", "付箋を追加")}
          </button>
        )}

        {/* Selection actions */}
        {canSetDisable && (
          <>
            <div className="my-1 border-t border-border" />
            {toolbarActionsRef && (
              <button
                type="button"
                className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
                onClick={handleSetRuby}
              >
                {t("editor.contextMenu.setRuby")}
              </button>
            )}
            <button
              type="button"
              className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
              onClick={handleAddToCodex}
            >
              {t("editor.contextMenu.addToCodex")}
            </button>
            {canEditCodexSemanticLink && (
              <button
                type="button"
                data-testid="context-semantic-link"
                className="px-3 py-1.5 text-left text-sm hover:bg-primary hover:text-primary-foreground"
                onClick={handleOpenSemanticLinkPicker}
              >
                {t(
                  "editor.contextMenu.semanticLink",
                  "既存の Codex エントリにリンク…",
                )}
              </button>
            )}
            {singleMatchedCodex && (
              <button
                type="button"
                className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
                onClick={handleRegisterExcludedAlias}
              >
                {t("editor.contextMenu.registerAsExcludedAlias", {
                  name: singleMatchedCodex.name,
                })}
              </button>
            )}
            <button
              type="button"
              className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
              onClick={handleSaveAsSnippet}
            >
              {t("editor.contextMenu.saveAsSnippet")}
            </button>
            {/* chat がポリシーで OFF のときは「チャットで調べる」を隠す
                (composer が hide され指す先が無くなるため)。 */}
            {owner !== false &&
              owner === pos.owner &&
              chatGate.presentation !== "hidden" && (
                <button
                  type="button"
                  disabled={pos.lookup === undefined}
                  className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
                  onClick={handleLookUpInChat}
                >
                  {t("editor.contextMenu.lookUpInChat")}
                </button>
              )}
            <button
              type="button"
              className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
              onClick={handleAddComment}
            >
              {t("editor.contextMenu.addComment")}
            </button>
            <button
              type="button"
              className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
              onClick={handleRequestForeshadow}
            >
              {t("editor.contextMenu.requestForeshadow")}
            </button>
            <button
              type="button"
              className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
              onClick={handleRegisterForeshadow}
            >
              {t("editor.contextMenu.registerForeshadow")}
            </button>
            <button
              type="button"
              className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
              onClick={handleDesignatePayoff}
            >
              {t("editor.contextMenu.designatePayoff")}
            </button>
          </>
        )}

        {/* Lint */}
        {(canSetDisable || canUnsetDisable) && (
          <div className="my-1 border-t border-border" />
        )}
        {canSetDisable && (
          <button
            type="button"
            className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
            onClick={handleLintDisable}
          >
            {t("editor.contextMenu.lintDisable")}
          </button>
        )}
        {canUnsetDisable && (
          <button
            type="button"
            className="px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground text-amber-700 dark:text-amber-400"
            onClick={handleLintUnset}
          >
            {disableState.hasMark && disableState.hasBlockAttr
              ? t("editor.contextMenu.lintUnsetBoth")
              : disableState.hasMark
                ? t("editor.contextMenu.lintUnsetSpan")
                : t("editor.contextMenu.lintUnsetBlock")}
          </button>
        )}

        {/* Attribution override */}
        {canOverrideAttribution && (
          <div data-testid="attribution-override-menu">
            <div className="my-1 border-t border-border" />
            <div className="px-3 py-1 text-xs font-semibold text-muted-foreground">
              {t("attribution.changeAttribution")}
            </div>
            {(
              [
                {
                  value: "human" as AuthorshipSource,
                  label: t("attribution.human"),
                },
                { value: "ai" as AuthorshipSource, label: t("attribution.ai") },
                {
                  value: "unknown" as AuthorshipSource,
                  label: t("attribution.unknown"),
                },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-testid={`override-${opt.value}`}
                className="flex w-full items-center px-3 py-1.5 text-sm text-left hover:bg-primary hover:text-primary-foreground"
                onClick={() => handleAttributionOverride(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

const DISABLE_BLOCK_KINDS = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "listItem",
  "tableCell",
]);

/**
 * Inspect the current selection (or cursor position) for overlapping
 * `lintDisable` Marks and enclosing blocks carrying a `lintDisabled`
 * attribute. Used to decide whether the right-click menu should offer
 * "Lint 無効化を解除".
 */
function detectDisableAtSelection(editor: Editor): {
  hasMark: boolean;
  hasBlockAttr: boolean;
} {
  const { state } = editor;
  const { from, to } = state.selection;

  let hasMark = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (hasMark) return false;
    if (!node.isText) return true;
    for (const m of node.marks) {
      if (m.type.name === "lintDisable") {
        const rules = sanitiseRules(m.attrs.rules);
        if (rules) {
          hasMark = true;
          return false;
        }
      }
    }
    return true;
  });

  // Also catch the cursor-at-edge-of-Mark case: when `from === to`,
  // `nodesBetween` iterates zero-width and may skip the Mark. Use
  // `isActive` as a fallback.
  if (!hasMark && from === to && editor.isActive("lintDisable")) {
    hasMark = true;
  }

  let hasBlockAttr = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (hasBlockAttr) return false;
    if (!DISABLE_BLOCK_KINDS.has(node.type.name)) return true;
    const rules = sanitiseRules(node.attrs.lintDisabled);
    if (rules) {
      hasBlockAttr = true;
      return false;
    }
    return true;
  });

  return { hasMark, hasBlockAttr };
}

/**
 * Remove `lintDisable` Marks overlapping the selection AND clear the
 * `lintDisabled` attribute from every enclosing block. One transaction
 * so undo is a single step.
 */
function unsetDisableAtSelection(editor: Editor): void {
  const { state } = editor;
  const { from, to } = state.selection;
  const tr = state.tr;

  // Mark removal — `removeMark` accepts a range; use the full selection,
  // or grow a zero-width cursor into the enclosing Mark range so the
  // whole Span disappears (the design doc says "解除" should clear the
  // entire directive, not split it).
  const markType = state.schema.marks.lintDisable;
  if (markType) {
    let rangeFrom = from;
    let rangeTo = to;
    if (from === to) {
      const $pos = state.doc.resolve(from);
      // Walk outward from cursor to find the Mark boundaries.
      const marks = $pos.marks();
      if (marks.some((m) => m.type === markType)) {
        // Scan forward / backward for the end of the Mark coverage.
        let start = from;
        let end = from;
        while (start > 0) {
          const $p = state.doc.resolve(start - 1);
          if (!$p.marks().some((m) => m.type === markType)) break;
          start--;
        }
        while (end < state.doc.content.size) {
          const $p = state.doc.resolve(end + 1);
          if (!$p.marks().some((m) => m.type === markType)) break;
          end++;
        }
        rangeFrom = start;
        rangeTo = end;
      }
    }
    if (rangeTo > rangeFrom) {
      tr.removeMark(rangeFrom, rangeTo, markType);
    }
  }

  // Block attr removal — for each enclosing block inside the selection
  // (or containing the cursor), wipe `lintDisabled`.
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!DISABLE_BLOCK_KINDS.has(node.type.name)) return true;
    if (!sanitiseRules(node.attrs.lintDisabled)) return true;
    tr.setNodeMarkup(
      pos,
      undefined,
      { ...node.attrs, lintDisabled: null },
      node.marks,
    );
    return true;
  });

  editor.view.dispatch(tr);
}

function detectAuthorshipAtSelection(editor: Editor): boolean {
  const { state } = editor;
  const { from, to } = state.selection;
  if (from === to) return false;
  let found = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (found) return false;
    if (node.isText && node.marks.some((m) => m.type.name === "authorship")) {
      found = true;
    }
    return true;
  });
  return found;
}
