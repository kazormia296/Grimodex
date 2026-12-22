import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import i18next from "@/lib/i18n";

/** 覚えた範囲に生成した文がそのまま入っているか。文を覚えていない時は確かめられないので通す。 */
export function rangeHoldsText(
  editor: Editor,
  range: { from: number; to: number },
  text: string,
): boolean {
  const { doc } = editor.state;
  return (
    !text ||
    (range.to <= doc.content.size &&
      doc.textBetween(range.from, range.to, "", "") === text)
  );
}

/** 本文のどこかに、この文が 1 か所だけ入っている時のその範囲。 */
export function findUniqueText(
  editor: Editor,
  text: string,
): { from: number; to: number } | null {
  let full = "";
  const nodes: Array<{ offset: number; pos: number }> = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    nodes.push({ offset: full.length, pos });
    full += node.text;
  });
  const at = text ? full.indexOf(text) : -1;
  if (at < 0 || full.indexOf(text, at + 1) >= 0) return null;
  const posOf = (offset: number) => {
    const node = nodes.filter((n) => n.offset <= offset).pop()!;
    return node.pos + offset - node.offset;
  };
  return { from: posOf(at), to: posOf(at + text.length - 1) + 1 };
}

/**
 * 反映・破棄の時に範囲が動いていた場合の最後の受け皿。何も消さず、生成した文を
 * 探せた時だけ AI の印を付けて閉じる。置換では元の文も本文に残る。
 */
export function stopInlineAiAfterDrift(
  editor: Editor,
  info: {
    mode: string;
    generatedText: string;
    model: string;
    traceId: string | null;
  },
): void {
  const found = findUniqueText(editor, info.generatedText);
  const authorship = editor.schema.marks["authorship"];
  if (found && authorship) {
    const mark = authorship.create({
      source: "ai",
      model: info.model,
      traceId: info.traceId,
    });
    editor.view.dispatch(
      editor.state.tr
        .addMark(found.from, found.to, mark)
        .setMeta("addToHistory", false),
    );
  }
  const key = info.mode === "replace" ? "driftStoppedReplace" : "driftStopped";
  toast.warning(i18next.t(`inlineAi.${key}`));
}
