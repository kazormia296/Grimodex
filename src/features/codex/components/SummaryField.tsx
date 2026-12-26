import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  Extension,
  type Attributes,
  type Editor,
  type EditorOptions,
} from "@tiptap/core";
import type { EditorView } from "@tiptap/pm/view";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { summaryDisplay } from "@/../electron/shared/summaryDocument";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import { useAttribution } from "@/features/attribution/useAttribution";
import { resetPeerUndo } from "@/features/editor/document/applyPeerDocument";
import { isEditorViewReady } from "@/features/editor/isEditorViewReady";
import {
  isEditableSummaryDraft,
  summaryDraftFromEditor,
  summaryDraftFromPlain,
  summaryEditorDoc,
  type SummaryDraft,
} from "./summaryDraft";

export interface SummaryFieldProps {
  value: SummaryDraft;
  reloadToken?: number;
  onChange: (next: SummaryDraft) => void;
  onReadState: (readable: boolean) => void;
  readOnly: boolean;
  rows: number;
  placeholder: string;
  ariaLabel: string;
  testId: string;
}

const fieldClass =
  "w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm read-only:opacity-60";
const extensions = [
  // Chromium の範囲選択は p の後に LF を二つ置く。文書の段落は保ち、DOM だけ div にする。
  StarterKit.extend({
    addExtensions() {
      return this.parent!().map((extension) =>
        extension.name === "paragraph"
          ? extension.extend({
              renderHTML: () => [
                "div",
                {
                  "data-summary-paragraph": "",
                  style:
                    "text-indent: var(--editor-paragraph-indent); margin-block: var(--editor-paragraph-spacing)",
                },
                0,
              ],
              parseHTML: () => [
                { tag: "div[data-summary-paragraph]" },
                { tag: "p" },
              ],
            })
          : extension,
      );
    },
  }).configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    dropcursor: false,
    gapcursor: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    listItem: false,
    listKeymap: false,
    link: false,
    orderedList: false,
    strike: false,
    underline: false,
    trailingNode: false,
  }),
  AuthorshipMark.extend({
    dispatchTransaction({ transaction, next }) {
      // 削除後に次の入力用として残された AI・不明の印は引き継がない。
      for (const mark of transaction.storedMarks ?? []) {
        if (mark.type.name === this.name && mark.attrs.source !== "human")
          transaction.removeStoredMark(mark);
      }
      next(transaction);
    },
    addAttributes() {
      const attributes: Attributes = this.parent!();
      for (const name of [
        "timestamp",
        "model",
        "chatMessageId",
        "traceId",
        "toolName",
        "toolVersion",
      ]) {
        attributes[name].parseHTML = (el: HTMLElement) => el.getAttribute(name);
      }
      return {
        ...attributes,
        // 手動指定の内側も、新しく打った文字には AI・不明の印を引き継がせない。
        summaryManual: {
          default: false,
          parseHTML: (el: HTMLElement) =>
            el.getAttribute("data-summary-manual") === "true",
          renderHTML: ({ summaryManual, source }) =>
            summaryManual
              ? {
                  "data-summary-manual": "true",
                  ...(source !== "human" && {
                    style:
                      "outline: var(--summary-manual-outline, none); outline-offset: -1px",
                  }),
                }
              : {},
        },
      };
    },
  }),
  Extension.create({
    name: "summaryUndoKeys",
    priority: 1,
    addKeyboardShortcuts() {
      const consume = () => true;
      return {
        "Mod-z": consume,
        "Shift-Mod-z": consume,
        "Mod-y": consume,
        "Mod-я": consume,
        "Shift-Mod-я": consume,
      };
    },
  }),
];
const content = summaryEditorDoc("");
const coreExtensionOptions = {
  clipboardTextSerializer: { blockSeparator: "\n" },
};

function plainSlice(view: EditorView, text: string) {
  const doc = view.state.schema.nodeFromJSON(
    summaryEditorDoc(summaryDraftFromPlain(text)),
  );
  return doc.slice(1, doc.content.size - 1);
}
function dropPosition(view: EditorView, event: DragEvent) {
  return view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
}

// 欄の外から欄をまたいで選択すると、editor にイベントが届かない。
function captureSelection(dom: HTMLElement) {
  function transfer(event: ClipboardEvent | DragEvent) {
    const selection = document.getSelection();
    if (
      dom.contains(event.target as Node) ||
      !selection?.rangeCount ||
      selection.isCollapsed ||
      !selection.getRangeAt(0).intersectsNode(dom)
    )
      return;
    if ("dataTransfer" in event) event.dataTransfer?.clearData("text/html");
    else {
      event.preventDefault();
      if (event.type === "copy")
        event.clipboardData?.setData("text/plain", selection.toString());
    }
  }
  document.addEventListener("copy", transfer, true);
  document.addEventListener("cut", transfer, true);
  document.addEventListener("dragstart", transfer, true);
  return () => {
    document.removeEventListener("copy", transfer, true);
    document.removeEventListener("cut", transfer, true);
    document.removeEventListener("dragstart", transfer, true);
  };
}

export function SummaryField(props: SummaryFieldProps) {
  const { value, readOnly, rows, placeholder, ariaLabel, testId } = props;
  const [failed, setFailed] = useState<string | null>(null);
  if (failed !== null && failed !== value) setFailed(null);
  const editable =
    !readOnly && failed !== value && isEditableSummaryDraft(value);
  const focused = useRef(false);
  const bind = useCallback((root: HTMLElement | null) => {
    if (!root) return;
    const field = root.querySelector<HTMLElement>("[role=textbox]") ?? root;
    if (focused.current) field.focus({ preventScroll: true });
    return () => {
      focused.current = root.contains(document.activeElement);
    };
  }, []);
  if (!editable)
    return (
      <textarea
        ref={bind}
        data-testid={testId}
        readOnly
        value={summaryDisplay(value)}
        rows={rows}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className={fieldClass}
      />
    );
  return (
    <SummaryEditor
      {...props}
      bind={bind}
      onReadState={(ok) => {
        if (!ok) setFailed(value);
        props.onReadState(ok);
      }}
    />
  );
}

function SummaryEditor({
  value,
  reloadToken,
  onChange,
  onReadState,
  rows,
  placeholder,
  ariaLabel,
  testId,
  bind,
}: SummaryFieldProps & { bind: React.RefCallback<HTMLDivElement> }) {
  const last = useRef<{
    editor: Editor;
    value: SummaryDraft;
    reloadToken?: number;
  } | null>(null);
  const reading = useRef(onReadState);
  reading.current = onReadState;
  const composition = useRef<{ from: number; to: number } | null>(null);
  const showManual = useAttributionStore(
    (s) => s.showAttribution && !s.filterSource,
  );
  function publish(editor: Editor) {
    const { state, view } = editor;
    let doc = state.doc;
    if (view.composing && composition.current) {
      const { from, to } = composition.current;
      // 変換中の DOM は変更せず、保存用の写しからだけ印を外す。
      const tr = state.tr;
      doc.nodesBetween(from, to, (node, start) => {
        const mark = node.marks.find(
          (m) => m.type.name === "authorship" && m.attrs.source !== "human",
        );
        if (mark)
          tr.removeMark(
            Math.max(start, from),
            Math.min(start + node.nodeSize, to),
            mark,
          );
      });
      doc = tr.doc;
    }
    const next = summaryDraftFromEditor(doc.toJSON());
    if (next !== last.current?.value) {
      last.current = { editor, value: next, reloadToken };
      onChange(next);
    }
  }
  const editorProps = useMemo<EditorOptions["editorProps"]>(
    () => ({
      attributes: {
        class: fieldClass,
        "data-testid": testId,
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": ariaLabel,
        "aria-placeholder": placeholder,
        "data-ui-typography": "",
        style: `height:calc(${rows * 1.25}rem + 0.75rem + 2px); overflow-y:auto; outline:revert;`,
      },
      handleDOMEvents: {
        keydown: (view, event) =>
          event.key === "Escape" && !view.composing && !event.isComposing,
        compositionstart(view) {
          const { from, to } = view.state.selection;
          composition.current = { from, to };
          return false;
        },
        paste(view, event) {
          if (!view.composing) return false;
          event.preventDefault();
          return true;
        },
        drop(view, event) {
          if (dropPosition(view, event) !== undefined) return false;
          event.preventDefault();
          return true;
        },
      },
      handlePaste(view, event) {
        const text = event.clipboardData?.getData("text/plain");
        if (text)
          view.dispatch(
            view.state.tr
              .replaceSelection(plainSlice(view, text))
              .scrollIntoView(),
          );
        return true;
      },
      handleDrop(view, event, slice, move) {
        const target = dropPosition(view, event);
        if (target === undefined) return true;
        const tr = view.state.tr;
        if (view.dragging) {
          if (move) tr.deleteSelection();
          tr.setMeta("programmaticInsert", true);
        } else {
          const text = event.dataTransfer?.getData("text/plain");
          if (!text) return true;
          slice = plainSlice(view, text);
        }
        const from = tr.mapping.map(target);
        const before = tr.doc;
        tr.replaceRange(from, from, slice);
        if (tr.doc.eq(before)) return true;
        let to = from;
        tr.mapping.maps.at(-1)?.forEach((_a, _b, _c, end) => {
          to = end;
        });
        view.focus();
        view.dispatch(tr.setMeta("uiEvent", "drop"));
        (
          view.dom as HTMLElement & { editor: Editor }
        ).editor.commands.setTextSelection({ from, to });
        return true;
      },
    }),
    [ariaLabel, placeholder, rows, testId],
  );
  const editor = useEditor({
    extensions,
    editorProps,
    content,
    coreExtensionOptions,
    enableInputRules: false,
    enablePasteRules: false,
    onTransaction({ editor, transaction }) {
      const range = composition.current;
      if (!range) return;
      if (transaction.docChanged) {
        range.from = transaction.mapping.map(range.from, -1);
        range.to = transaction.mapping.map(range.to, 1);
      } else if (
        !editor.view.composing &&
        transaction.getMeta("composition") !== undefined
      ) {
        // 確定時に文字を変更しない場合にも、確定後の印を渡す。
        composition.current = null;
        publish(editor);
      }
    },
    onUpdate: ({ editor }) => publish(editor),
  });
  useAttribution(editor);
  useLayoutEffect(() => {
    if (!isEditorViewReady(editor)) return;
    const same =
      last.current?.editor === editor && last.current.value === value;
    if (same && last.current?.reloadToken === reloadToken) return;
    composition.current = null;
    try {
      if (!same) {
        editor.commands.setContent(summaryEditorDoc(value), {
          emitUpdate: false,
          errorOnInvalidContent: true,
        });
      }
      resetPeerUndo(editor);
      last.current = { editor, value, reloadToken };
    } catch {
      reading.current(false);
      return;
    }
    reading.current(true);
  }, [editor, value, reloadToken]);
  useLayoutEffect(
    () =>
      isEditorViewReady(editor) ? captureSelection(editor.view.dom) : undefined,
    [editor],
  );
  return (
    <div
      ref={bind}
      style={
        {
          position: "relative",
          paddingBottom: 5,
          "--editor-paragraph-spacing": "0",
          "--editor-paragraph-indent": "0",
          "--summary-manual-outline": showManual
            ? "1px dashed var(--content-accent)"
            : undefined,
        } as CSSProperties
      }
      onCopy={(e) => e.clipboardData.clearData("text/html")}
      onCut={(e) => e.clipboardData.clearData("text/html")}
      onDragStart={(e) => e.dataTransfer.clearData("text/html")}
    >
      <EditorContent editor={editor} />
      {!value && (
        <span
          aria-hidden="true"
          className="text-sm"
          style={{
            pointerEvents: "none",
            position: "absolute",
            left: 9,
            top: 7,
            color: "color-mix(in oklab, currentColor 50%, transparent)",
          }}
        >
          {placeholder}
        </span>
      )}
    </div>
  );
}
