// @vitest-environment happy-dom
/**
 * 注釈の印を正本にする作り直しの規則の試験（設計 annotation-mark-design-20270101.md の 2 章・4 章）。
 * ドラッグは、ProseMirror の drop と同じく transformPasted を view.dragging を立てて呼ぶ。
 * （happy-dom は座標を計算しないため、drop の入口そのものは通らない。）
 */
import { describe, it, expect } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { AnnotationMark } from "./AnnotationMark";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { appliedSpanFor } from "./annotationSpans";
import { replaceableBetween } from "./resolveAnnotationRange";
import type { PostEffectAnnotation } from "./types";

const attrs = (id: string) => ({
  annotationId: id,
  category: "consistency_anchor",
  severity: "warning",
  status: "open",
  live: false,
});

const text = (t: string): JSONContent => ({ type: "text", text: t });
const marked = (t: string, id = "a1"): JSONContent => ({
  type: "text",
  text: t,
  marks: [{ type: "peAnnotation", attrs: attrs(id) }],
});

function makeEditor(content: JSONContent[]) {
  return new Editor({
    extensions: [StarterKit, AnnotationMark],
    content: { type: "doc", content: [{ type: "paragraph", content }] },
  });
}

function annOf(
  id: string,
  status: "open" | "resolved",
  rangeStart: number,
  rangeEnd: number,
  textSnapshot: string,
): PostEffectAnnotation {
  return {
    id,
    category: "consistency_anchor",
    severity: "warning",
    status,
    rangeStart,
    rangeEnd,
    textSnapshot,
  } as unknown as PostEffectAnnotation;
}

/** 適用の経路と同じ判定：印から範囲を決め、置換してよいかを見る。 */
function applicable(doc: ProseMirrorNode, a: PostEffectAnnotation) {
  const r = appliedSpanFor(doc, a.id, a.textSnapshot);
  return r !== null && replaceableBetween(doc, r.from, r.to) ? r : null;
}

/** id の印の連続した範囲（開始位置と文字）。 */
function runsOf(
  editor: Editor,
  id: string,
): Array<{ from: number; text: string }> {
  const runs: Array<{ from: number; to: number; text: string }> = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const hit = node.marks.some(
      (m) => m.type.name === "peAnnotation" && m.attrs.annotationId === id,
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

/**
 * ドラッグの drop と同じく、view.dragging を立てて transformPasted を通す。
 * move は、ドラッグの開始時の判定（修飾キーが無ければ move）と同じ意味。
 */
function transformDropped(editor: Editor, slice: Slice, move: boolean): Slice {
  editor.view.dragging = { slice, move };
  try {
    const out = editor.view.someProp("transformPasted", (f) =>
      f(slice, editor.view, false),
    ) as Slice | undefined;
    return out ?? slice;
  } finally {
    editor.view.dragging = null;
  }
}

describe("ドラッグ：動かす・コピーする（drop は transformPasted を通る）", () => {
  it("動かす（ドラッグ、move）では、印ごと移り、適用できる", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    const slice = editor.state.doc.slice(3, 5);
    const moved = transformDropped(editor, slice, true);
    const end = editor.state.doc.content.size - 1;
    // 動かす：貼った先に入れて、元の文を消す（drop の後の処理と同じ）。
    const tr = editor.state.tr.replaceRange(end, end, moved);
    tr.delete(3, 5);
    editor.view.dispatch(tr);
    expect(editor.getText()).toBe("朝に。会う");
    expect(runsOf(editor, "a1")).toEqual([{ from: 4, text: "会う" }]);
    expect(
      applicable(editor.state.doc, annOf("a1", "open", 4, 6, "会う")),
    ).not.toBeNull();
    editor.destroy();
  });

  it("コピーのドラッグ（修飾キー付き、copy）は、貼り付けと同じく同じ id の印を落とす", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    const slice = editor.state.doc.slice(3, 5);
    const copied = transformDropped(editor, slice, false);
    const end = editor.state.doc.content.size - 1;
    editor.view.dispatch(editor.state.tr.replaceRange(end, end, copied));
    expect(editor.getText()).toBe("朝に会う。会う");
    // 貼った側には下線が出ず、元の側だけに印が残る。
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会う" }]);
    expect(
      applicable(editor.state.doc, annOf("a1", "open", 3, 5, "会う")),
    ).not.toBeNull();
    editor.destroy();
  });
});

describe("別の場面：一覧に無い id と、一覧の読み込み前", () => {
  it("切り取って別の場面へ貼った印は、一覧が完全に読み込まれた後に外れる", () => {
    // 別の場面の本文に、a1 の印が入った状態（一覧は a2 だけ）。
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a2", "open", 0, 0, "雨")], {
      listComplete: true,
    });
    expect(runsOf(editor, "a1")).toEqual([]);
    editor.destroy();
  });

  it("一覧をまだ読み込んでいない間は、保存済みの印を外さない", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, []);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会う" }]);
    editor.destroy();
  });
});

describe("規則：離れた二か所・一度付けた id は探さない", () => {
  it("同じ id が離れて二か所にあれば、印で決めず、下線を出さない", () => {
    const editor = makeEditor([marked("会う"), text("。"), marked("会う")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 3, "会う")]);
    expect(runsOf(editor, "a1")).toEqual([]);
    editor.destroy();
  });

  it("一度付けた注釈は、語を消して同じ語を別の場所へ打っても、別の場所へ移らない", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    const a = annOf("a1", "open", 3, 5, "会う");
    applyAnnotationsToEditor(editor, [a]);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会う" }]);
    editor.commands.deleteRange({ from: 3, to: 5 });
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "会う");
    applyAnnotationsToEditor(editor, [a]);
    expect(runsOf(editor, "a1")).toEqual([]);
    editor.destroy();
  });
});
