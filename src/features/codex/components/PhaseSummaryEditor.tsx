import { Slice } from "@tiptap/pm/model";
import { useLayoutEffect, useMemo } from "react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { useTranslation } from "react-i18next";
import {
  summaryDocFromPlain,
  summaryPlain,
} from "@/../electron/shared/summaryDocument";
import { useAttribution } from "@/features/attribution/useAttribution";
import {
  phaseSummaryExtensions,
  readPhaseSummary,
} from "./phaseSummaryDocument";

interface PhaseSummaryEditorProps {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder?: string;
  rows?: 2 | 3;
}

export function PhaseSummaryEditor({
  value,
  onChange,
  label: labelOverride,
  placeholder: placeholderOverride,
  rows = 2,
}: PhaseSummaryEditorProps) {
  const { t } = useTranslation();
  const label = labelOverride ?? t("phase.summary");
  const placeholder = placeholderOverride ?? t("phase.summaryPlaceholder");
  const fieldClass =
    "w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm";
  const margin = rows === 2 ? "mt-1.5" : "";
  const height = rows === 2 ? "h-[3.375rem]" : "h-[4.625rem]";
  const content = useMemo(() => readPhaseSummary(value)?.toJSON(), [value]);
  const editor = useEditor({
    extensions: phaseSummaryExtensions,
    content,
    editable: content !== undefined,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-label": label,
        "aria-placeholder": placeholder,
        "aria-multiline": "true",
        class: `${height} overflow-y-auto ${fieldClass}`,
      },
      clipboardTextParser(text, _context, _plain, view) {
        const normalized = text.replace(/\r\n?/g, "\n");
        // 型は Slice 必須だが、実装は undefined なら既定のパーサーに戻る。
        if (!normalized.includes("\n\n")) return undefined as unknown as Slice;
        const doc = view.state.schema.nodeFromJSON(
          JSON.parse(summaryDocFromPlain(normalized)),
        );
        return Slice.maxOpen(doc.content);
      },
    },
    onUpdate: ({ editor: current }) => {
      if (current.isEditable) onChange(JSON.stringify(current.getJSON()));
    },
  });
  useAttribution(editor);
  const empty = useEditorState({
    editor,
    selector: ({ editor }) => editor?.isEmpty,
  });

  useLayoutEffect(() => {
    if (
      !editor ||
      !content ||
      editor.state.doc.eq(editor.schema.nodeFromJSON(content))
    )
      return;
    editor
      .chain()
      .setMeta("programmaticInsert", true)
      .setMeta("addToHistory", false)
      .setContent(content, { emitUpdate: false })
      .run();
  }, [editor, content]);

  // 読めない保存値を編集可能な空文書に置き換えない。
  if (!content) {
    return (
      <textarea
        aria-label={label}
        value={summaryPlain(value)}
        readOnly
        rows={rows}
        className={`${margin} resize-none ${fieldClass}`}
        placeholder={placeholder}
      />
    );
  }
  return (
    <div className={`relative ${margin}`}>
      <EditorContent editor={editor} />
      {empty && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1.5 left-2.5 text-sm text-muted-foreground"
        >
          {placeholder}
        </span>
      )}
    </div>
  );
}
