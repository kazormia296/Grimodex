// @vitest-environment happy-dom
/**
 * 注釈の位置を文書の印で持つ作り直しの試験（設計 annotation-mark-design-20270101.md の 4 章）。
 * 各試験は実際の Editor（StarterKit＋AnnotationMark）と applyAnnotationsToEditor で動かす。
 * 「赤」は作り直しで直す振る舞い、「守り」は今の振る舞いを作り直しでも保つ振る舞い。
 */
import { describe, it, expect } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { AnnotationMark } from "./AnnotationMark";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { replaceableBetween } from "./resolveAnnotationRange";
import { appliedSpanFor } from "./annotationSpans";
import type { PostEffectAnnotation } from "./types";

const markAttrs = {
  annotationId: "a1",
  category: "consistency_anchor",
  severity: "warning",
  status: "open",
  live: false,
};

const ANN_HTML =
  '<span data-pe-annotation="" data-pe-ann-id="a1" data-pe-category="consistency_anchor" data-pe-severity="warning" data-pe-status="open" data-pe-live="false">会う</span>';

const text = (t: string): JSONContent => ({ type: "text", text: t });
const marked = (t: string): JSONContent => ({
  type: "text",
  text: t,
  marks: [{ type: "peAnnotation", attrs: markAttrs }],
});

function makeEditor(content: JSONContent[]) {
  return new Editor({
    extensions: [StarterKit, AnnotationMark],
    content: {
      type: "doc",
      content: [{ type: "paragraph", content }],
    },
  });
}

function ann(
  status: "open" | "resolved",
  rangeStart: number,
  rangeEnd: number,
  textSnapshot: string,
): PostEffectAnnotation {
  return {
    id: "a1",
    category: "consistency_anchor",
    severity: "warning",
    status,
    rangeStart,
    rangeEnd,
    textSnapshot,
  } as unknown as PostEffectAnnotation;
}

/** 適用の経路と同じ判定：場所を解決し、置換してよいかを見る。 */
function applicable(doc: ProseMirrorNode, a: PostEffectAnnotation) {
  const r = appliedSpanFor(doc, a.id, a.textSnapshot);
  return r !== null && replaceableBetween(doc, r.from, r.to) ? r : null;
}

/** id a1 の印の連続した範囲（開始位置と文字）。隣接する範囲は一つにまとめる。 */
function markRuns(editor: Editor): Array<{ from: number; text: string }> {
  const runs: Array<{ from: number; to: number; text: string }> = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const hit = node.marks.some(
      (m) => m.type.name === "peAnnotation" && m.attrs.annotationId === "a1",
    );
    if (!hit) return false;
    const last = runs[runs.length - 1];
    if (last && last.to === pos) {
      last.to = pos + node.nodeSize;
      last.text += node.text ?? "";
    } else {
      runs.push({ from: pos, to: pos + node.nodeSize, text: node.text ?? "" });
    }
    return false;
  });
  return runs.map(({ from, text }) => ({ from, text }));
}

describe("注釈の印を正本にする作り直し：4 章の操作", () => {
  it("（守り）語の末尾の字を消して打ち直しても、貼り直しで引用の全体に付く", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    editor.commands.deleteRange({ from: 4, to: 5 });
    editor.commands.insertContentAt(4, "う");
    applyAnnotationsToEditor(editor, [ann("open", 3, 5, "会う")]);
    expect(markRuns(editor)).toEqual([{ from: 3, text: "会う" }]);
    editor.destroy();
  });

  it("赤：コピーして貼った側に下線が出ず、元の側は適用できる", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [ann("open", 3, 5, "会う")]);
    const end = editor.state.doc.content.size - 1;
    editor.commands.setTextSelection(end);
    editor.view.pasteHTML(ANN_HTML);
    // 貼り付けが実際に起きたことを先に確かめる（効いていない試験を緑にしない）。
    expect(editor.getText()).toBe("朝に会う。会う");
    // 下線は元の場所（3〜5）の一つだけ。
    expect(markRuns(editor)).toEqual([{ from: 3, text: "会う" }]);
    // 元の側は適用できる。
    expect(
      applicable(editor.state.doc, ann("open", 3, 5, "会う")),
    ).not.toBeNull();
    editor.destroy();
  });

  it("切り取って貼ると、貼った先で適用できる", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    // 切り取り：語を消す（元が無くなる）。
    editor.commands.deleteRange({ from: 3, to: 5 });
    expect(markRuns(editor)).toEqual([]);
    // 貼り付け：文書の末尾へ。
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.pasteHTML(ANN_HTML);
    expect(editor.getText()).toBe("朝に。会う");
    const runs = markRuns(editor);
    expect(runs).toEqual([{ from: 4, text: "会う" }]);
    // 貼った先の範囲で適用できる。
    expect(
      applicable(editor.state.doc, ann("open", 4, 6, "会う")),
    ).not.toBeNull();
    editor.destroy();
  });

  it("（守り）語の真ん中で段落を分け、また合わせると、印は一つの範囲に戻って適用できる", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    editor.commands.setTextSelection(4);
    editor.commands.splitBlock();
    // 分けた後、後ろの段落の頭（位置 6）で前の段落と合わせる。
    editor.commands.setTextSelection(6);
    editor.commands.joinBackward();
    expect(editor.state.doc.childCount).toBe(1);
    applyAnnotationsToEditor(editor, [ann("open", 3, 5, "会う")]);
    expect(markRuns(editor)).toEqual([{ from: 3, text: "会う" }]);
    expect(
      applicable(editor.state.doc, ann("open", 3, 5, "会う")),
    ).not.toBeNull();
    editor.destroy();
  });

  it("赤：閉じた注釈の印を外した操作は undo の 1 手に数えず、undo で印が戻らない", () => {
    const editor = new Editor({
      extensions: [StarterKit, AnnotationMark],
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [text("朝に"), marked("会う"), text("。")],
          },
        ],
      },
    });
    const metas: Array<boolean | undefined> = [];
    editor.on("transaction", ({ transaction }) => {
      if (transaction.docChanged)
        metas.push(transaction.getMeta("addToHistory"));
    });
    applyAnnotationsToEditor(editor, [ann("resolved", 3, 5, "会う")]);
    expect(markRuns(editor)).toEqual([]);
    expect(metas).toEqual([false]);
    editor.commands.undo();
    expect(markRuns(editor)).toEqual([]);
    editor.destroy();
  });
});
