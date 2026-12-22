import type { Editor } from "@tiptap/core";
import type { Mark, MarkType, Node as ProseMirrorNode } from "@tiptap/pm/model";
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
 * 古い範囲の中の、印の無い字を「不明」にする（範囲の外の字は変えない）。人の文にはしない。
 * 既にある印は変えない。印を 1 字でも付けられたら true。
 */
export function markDriftedInlineAiText(
  tr: Transaction,
  info: {
    generatedText: string;
    staleRange: { from: number; to: number };
    model: string;
    traceId: string | null;
  },
): boolean {
  const authorship = tr.doc.type.schema.marks["authorship"];
  if (!authorship) return false;
  const found = findUniqueTextIn(tr.doc, info.generatedText);
  if (found) {
    return addMarkToUnmarkedText(
      tr,
      found,
      authorship,
      authorship.create({
        source: "ai",
        model: info.model,
        traceId: info.traceId,
      }),
    );
  }
  return markGeneratedCharsUnknown(tr, info, authorship);
}

/**
 * 範囲の中の、印の無い字に mark を付ける。範囲は段落の外から始まってもよい
 * （文書の末尾への挿入は、段落の外の位置から範囲が始まる）。既にある印は変えない。
 * 1 字でも付けたら true。
 */
function addMarkToUnmarkedText(
  tr: Transaction,
  range: { from: number; to: number },
  authorship: MarkType,
  mark: Mark,
): boolean {
  if (range.to <= range.from) return false;
  const targets: Array<{ from: number; to: number }> = [];
  tr.doc.nodesBetween(range.from, range.to, (node, pos) => {
    if (!node.isText || node.marks.some((m) => m.type === authorship)) return;
    targets.push({
      from: Math.max(pos, range.from),
      to: Math.min(pos + node.nodeSize, range.to),
    });
  });
  for (const target of targets) tr.addMark(target.from, target.to, mark);
  return targets.length > 0;
}

/**
 * 生成文が一意に見つからない時の印。古い範囲の始まりから生成文の字を順に探し、見つけた字だけに
 * 「不明」を付ける。画面の外からの字が間に入っても拾えるよう、探すのは古い範囲の終わりから
 * 生成文の長さの分まで。生成文の字でない字（範囲の中でも、範囲の外でも）は変えない。
 * 既にある印は変えない。1 字でも付けたら true。
 */
function markGeneratedCharsUnknown(
  tr: Transaction,
  info: { generatedText: string; staleRange: { from: number; to: number } },
  authorship: MarkType,
): boolean {
  // 字はコードポイント単位で比べる。UTF-16 の 1 単位ずつだと、上位サロゲートだけが
  // 別の字と合い、対の半分にだけ印が付いてしまう。
  const want = Array.from(info.generatedText);
  const size = tr.doc.content.size;
  const from = Math.max(0, Math.min(info.staleRange.from, size));
  const to = Math.max(from, Math.min(info.staleRange.to, size));
  const limit = Math.min(size, to + info.generatedText.length);
  if (want.length === 0 || limit <= from) return false;
  const chars: Array<{
    pos: number;
    char: string;
    size: number;
    marked: boolean;
  }> = [];
  tr.doc.nodesBetween(from, limit, (node, pos) => {
    if (!node.isText || !node.text) return;
    const marked = node.marks.some((m) => m.type === authorship);
    let offset = 0;
    for (const char of node.text) {
      const at = pos + offset;
      offset += char.length;
      // 窓の端で対が切れる字は拾わない（窓の内に全部入る字だけを数える）。
      if (at >= from && at + char.length <= limit) {
        chars.push({ pos: at, char, size: char.length, marked });
      }
    }
  });
  const unknown = authorship.create({ source: "unknown" });
  let next = 0;
  let marked = false;
  for (const c of chars) {
    if (next >= want.length) break;
    if (c.char !== want[next]) continue;
    next += 1;
    if (c.marked) continue;
    tr.addMark(c.pos, c.pos + c.size, unknown);
    marked = true;
  }
  return marked;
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
