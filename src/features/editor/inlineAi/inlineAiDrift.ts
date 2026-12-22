import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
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
  return findUniqueTextIn(editor.state.doc, text);
}

function findUniqueTextIn(
  doc: ProseMirrorNode,
  text: string,
): { from: number; to: number } | null {
  let full = "";
  const nodes: Array<{ offset: number; pos: number }> = [];
  doc.descendants((node, pos) => {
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
 * 範囲と生成文が一致しない時に本文へ残る文へ、帰属の印を tr に積む。
 * 生成文を一意に見つけられた時は AI の印。見つけられない時（分かれた・動いた）は、
 * 古い範囲がある段落の、印の無い字を「不明」にする。人の文にはしない。既にある印は変えない。
 */
export function markDriftedInlineAiText(
  tr: Transaction,
  info: {
    generatedText: string;
    staleRange: { from: number; to: number };
    model: string;
    traceId: string | null;
  },
): void {
  const authorship = tr.doc.type.schema.marks["authorship"];
  if (!authorship) return;
  const found = findUniqueTextIn(tr.doc, info.generatedText);
  if (found) {
    tr.addMark(
      found.from,
      found.to,
      authorship.create({
        source: "ai",
        model: info.model,
        traceId: info.traceId,
      }),
    );
    return;
  }
  const size = tr.doc.content.size;
  const from = Math.min(info.staleRange.from, size);
  const to = Math.min(info.staleRange.to, size);
  const $from = tr.doc.resolve(from);
  const $to = tr.doc.resolve(to);
  if (!$from.parent.isTextblock || !$to.parent.isTextblock) return;
  const start = $from.start();
  const end = $to.end();
  const unknown = authorship.create({ source: "unknown" });
  tr.doc.nodesBetween(start, end, (node, pos) => {
    if (!node.isText || node.marks.some((m) => m.type === authorship)) return;
    tr.addMark(
      Math.max(pos, start),
      Math.min(pos + node.nodeSize, end),
      unknown,
    );
  });
}

/** 範囲がずれた時の知らせ（反映を止めた旨）。 */
export function notifyInlineAiDrift(mode: string): void {
  const key = mode === "replace" ? "driftStoppedReplace" : "driftStopped";
  toast.warning(i18next.t(`inlineAi.${key}`));
}

/**
 * 反映・破棄の時に範囲が動いていた場合の最後の受け皿。何も消さず、残る生成文に
 * 印を付けて閉じる。置換では元の文も本文に残る。
 */
export function stopInlineAiAfterDrift(
  editor: Editor,
  info: {
    mode: string;
    generatedText: string;
    model: string;
    traceId: string | null;
    staleRange: { from: number; to: number };
  },
): void {
  const tr = editor.state.tr;
  markDriftedInlineAiText(tr, info);
  if (tr.steps.length > 0) {
    editor.view.dispatch(tr.setMeta("addToHistory", false));
  }
  notifyInlineAiDrift(info.mode);
}
