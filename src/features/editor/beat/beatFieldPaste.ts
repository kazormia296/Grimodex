import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import type { EditorProps } from "@tiptap/pm/view";
import { segmentsToSlice } from "@/features/editor/segmentSlice";
import {
  parseClipboardHtml,
  type AttributedSegment,
} from "@/lib/clipboardAttribution";

/** 貼り付けやドロップの段落を、改行でつないだ inline の並びにする。 */
function toSingleLine(slice: Slice, hardBreak: () => PMNode): Slice {
  const inline: PMNode[] = [];
  let lines = 0;
  const visit = (node: PMNode) => {
    if (node.isInline) {
      inline.push(node);
      return;
    }
    if (node.isTextblock && lines++ > 0) inline.push(hardBreak());
    node.forEach(visit);
  };
  slice.content.forEach(visit);
  return new Slice(Fragment.from(inline), 0, 0);
}

export const beatFieldPasteProps: EditorProps = {
  transformPasted: (slice, view) =>
    toSingleLine(slice, () => view.state.schema.nodes.hardBreak.create()),

  handlePaste(view, event, slice) {
    if (!view.editable) return true;
    const { schema } = view.state;
    const html = event.clipboardData?.getData("text/html") ?? "";
    const plainText = event.clipboardData?.getData("text/plain");

    // 内部コピーは伏線除去と平坦化を通った Slice の印・inline node を保持する。
    let pasted = slice;
    if (!html.includes("data-pm-slice")) {
      const attributed = html.includes("data-grimodex-source")
        ? parseClipboardHtml(html)
        : null;
      const segments: AttributedSegment[] | null =
        attributed ??
        (plainText
          ? [{ text: plainText.replace(/\r\n?/g, "\n"), source: "unknown" }]
          : null);
      if (segments) {
        const marked = segmentsToSlice(
          schema,
          segments,
          ({ source, model, chatMessageId }) => ({
            source,
            model,
            chatMessageId,
          }),
        );
        if (!marked) return false;
        pasted = toSingleLine(marked, () => schema.nodes.hardBreak.create());
      } else if (html) {
        const unknown = schema.marks.authorship.create({ source: "unknown" });
        const inline: PMNode[] = [];
        slice.content.forEach((node) => {
          inline.push(
            node.isText ? node.mark(unknown.addToSet(node.marks)) : node,
          );
        });
        pasted = new Slice(Fragment.from(inline), 0, 0);
      } else {
        return false;
      }
    }
    if (pasted.size === 0) return false;

    view.dispatch(
      view.state.tr
        .setMeta("programmaticInsert", true)
        .setMeta("paste", true)
        .setMeta("uiEvent", "paste")
        .replaceSelection(pasted)
        .scrollIntoView(),
    );
    return true;
  },
};
