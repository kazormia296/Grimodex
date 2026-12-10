import { useLayoutEffect, useMemo } from "react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { useTranslation } from "react-i18next";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import { useAttribution } from "@/features/attribution/useAttribution";
import {
  phaseSummaryExtensions,
  readPhaseSummary,
} from "./phaseSummaryDocument";

interface PhaseSummaryEditorProps {
  value: string;
  onChange: (value: string) => void;
}

export function PhaseSummaryEditor({
  value,
  onChange,
}: PhaseSummaryEditorProps) {
  const { t } = useTranslation();
  const label = t("phase.summary");
  const placeholder = t("phase.summaryPlaceholder");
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
        class:
          "h-[3.375rem] w-full overflow-y-auto rounded-md border border-input bg-background px-2 py-1.5 text-sm",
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
        rows={2}
        className="mt-1.5 w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm"
        placeholder={placeholder}
      />
    );
  }
  return (
    <div className="relative mt-1.5">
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
