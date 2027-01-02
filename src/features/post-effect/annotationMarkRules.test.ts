// @vitest-environment happy-dom
/**
 * 注釈の印を正本にする作り直しの規則の試験（設計 annotation-mark-design-20270101.md の 2 章・4 章）。
 * ドラッグは、ProseMirror の drop と同じ一つの変更（移動は元の削除と挿入を同じ変更で、uiEvent は drop）で再現する。
 */
import { describe, it, expect } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import {
  Fragment,
  type Node as ProseMirrorNode,
  type Slice,
} from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { RubyNode } from "@/features/editor/RubyNode";
import { AnnotationMark } from "./AnnotationMark";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { appliedSpanFor, markedInlineNodes } from "./annotationSpans";
import { replaceableBetween } from "./resolveAnnotationRange";
import type { PostEffectAnnotation } from "./types";
import { extractAnnotationMarks } from "./syncAnnotations";
import { createAnnotationPlugin } from "./AnnotationPlugin";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";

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

function makeEditor(content: JSONContent[], ruby = false) {
  return new Editor({
    extensions: ruby
      ? [StarterKit, AnnotationMark, RubyNode]
      : [StarterKit, AnnotationMark],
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

/** id の印が付いた inline の節の数（文字とルビの両方）。 */
function countMarkedNodes(editor: Editor, id: string): number {
  return markedInlineNodes(editor.state.doc, id).length;
}

/**
 * ProseMirror の drop と同じ順：移動なら元を消し、挿入位置を写してから挿入する。
 * uiEvent は drop。move の判定は ProseMirror がドロップの時に決める（ここでは引数で与える）。
 */
function dropSlice(
  editor: Editor,
  slice: Slice,
  insertAt: number,
  move: boolean,
) {
  const tr = editor.state.tr;
  if (move) tr.delete(3, 5);
  const pos = tr.mapping.map(insertAt);
  tr.replaceRange(pos, pos, slice);
  tr.setMeta("uiEvent", "drop");
  editor.view.dispatch(tr);
}

describe("ドラッグ：動かす・コピーする（ProseMirror の drop と同じ変更で再現）", () => {
  it("動かす（ドラッグ、move）では、印ごと移り、適用できる", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    const slice = editor.state.doc.slice(3, 5);
    dropSlice(editor, slice, editor.state.doc.content.size - 1, true);
    expect(editor.getText()).toBe("朝に。会う");
    expect(runsOf(editor, "a1")).toEqual([{ from: 4, text: "会う" }]);
    expect(
      applicable(editor.state.doc, annOf("a1", "open", 4, 6, "会う")),
    ).not.toBeNull();
    editor.destroy();
  });

  it("コピーのドラッグ（修飾キー付き、copy）は、貼り付けと同じく同じ id の印を落とす", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    const slice = editor.state.doc.slice(3, 5);
    dropSlice(editor, slice, editor.state.doc.content.size - 1, false);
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

describe("規則：離れた二か所・一度付けた id・段落・入れ子・ルビ・更新", () => {
  it("同じ id が離れて二か所にあれば、印で決めず、下線を出さない", () => {
    const editor = makeEditor([marked("会う"), text("。"), marked("会う")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 3, "会う")]);
    expect(runsOf(editor, "a1")).toEqual([]);
    editor.destroy();
  });

  it("二か所になった後の適用でも、引用が二つある間は印を戻さない", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    const a = annOf("a1", "open", 3, 5, "会う");
    applyAnnotationsToEditor(editor, [a]);
    // 同じ語をもう一か所に入れる（印ごと）。
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, [
      {
        type: "text",
        text: "会う",
        marks: [{ type: "peAnnotation", attrs: attrs("a1") }],
      },
    ]);
    applyAnnotationsToEditor(editor, [a]);
    expect(runsOf(editor, "a1")).toEqual([]);
    applyAnnotationsToEditor(editor, [a]);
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

  it("段落の境をまたぐ印は、適用のたびに消えず、一つの範囲として残る", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        { type: "paragraph", content: [text("朝に"), marked("会")] },
        { type: "paragraph", content: [marked("う"), text("。")] },
      ],
    };
    const editor = new Editor({
      extensions: [StarterKit, AnnotationMark],
      content: doc,
    });
    const a = annOf("a1", "open", 3, 7, "会う");
    applyAnnotationsToEditor(editor, [a]);
    expect(runsOf(editor, "a1")).toEqual([
      { from: 3, text: "会" },
      { from: 6, text: "う" },
    ]);
    applyAnnotationsToEditor(editor, [a]);
    expect(runsOf(editor, "a1")).toEqual([
      { from: 3, text: "会" },
      { from: 6, text: "う" },
    ]);
    editor.destroy();
  });

  it("入れ子の注釈は、互いの印を割らずに両方残る", () => {
    const editor = makeEditor([text("朝に会う。")]);
    applyAnnotationsToEditor(editor, [
      annOf("a1", "open", 1, 5, "朝に会う"),
      annOf("a2", "open", 3, 5, "会う"),
    ]);
    expect(runsOf(editor, "a1")).toEqual([{ from: 1, text: "朝に会う" }]);
    expect(runsOf(editor, "a2")).toEqual([{ from: 3, text: "会う" }]);
    editor.destroy();
  });

  it("閉じた注釈の印は、ルビに付いたものも外す", () => {
    const editor = makeEditor(
      [
        text("朝に"),
        {
          type: "ruby",
          attrs: { base: "会う", annotation: "あう" },
          marks: [{ type: "peAnnotation", attrs: attrs("a1") }],
        },
      ],
      true,
    );
    expect(countMarkedNodes(editor, "a1")).toBe(1);
    applyAnnotationsToEditor(editor, [annOf("a1", "resolved", 3, 5, "会う")]);
    expect(countMarkedNodes(editor, "a1")).toBe(0);
    editor.destroy();
  });

  it("閉じた注釈の印を外しても、編集の更新（未保存・オートセーブ）は起きない", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    let updates = 0;
    editor.on("update", () => {
      updates += 1;
    });
    applyAnnotationsToEditor(editor, [annOf("a1", "resolved", 3, 5, "会う")]);
    expect(runsOf(editor, "a1")).toEqual([]);
    expect(updates).toBe(0);
    editor.destroy();
  });

  it("印が一つあって引用と合わない時は、印を残す（適用は断る）", () => {
    const editor = makeEditor([text("朝に会。")]);
    // 打ち直しで「う」が消え、「会」だけに印が残った状態。
    editor.commands.setTextSelection({ from: 3, to: 4 });
    editor.commands.setMark("peAnnotation", attrs("a1"));
    const a = annOf("a1", "open", 3, 5, "会う");
    applyAnnotationsToEditor(editor, [a]);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会" }]);
    expect(applicable(editor.state.doc, a)).toBeNull();
    editor.destroy();
  });
});

describe("再点検の指摘：入れ子の読み手、自動リンク、隣の貼り付け、開き直し", () => {
  const nestedOrders = [
    ["a1", "a2"],
    ["a2", "a1"],
  ] as const;

  it.each(nestedOrders)(
    "入れ子の注釈（順 %s→%s）は、保存の読み手と下線の両方で、両方の範囲と引用が取れる",
    (first, second) => {
      const list = {
        a1: annOf("a1", "open", 1, 5, "朝に会う"),
        a2: annOf("a2", "open", 3, 5, "会う"),
      };
      const editor = makeEditor([text("朝に会う。")]);
      editor.registerPlugin(createAnnotationPlugin());
      applyAnnotationsToEditor(editor, [list[first], list[second]]);
      const anchors = extractAnnotationMarks("scene", editor.state.doc);
      expect(anchors.find((x) => x.id === "a1")?.textSnapshot).toBe("朝に会う");
      expect(anchors.find((x) => x.id === "a2")?.textSnapshot).toBe("会う");
      const snapshot = deriveSceneBodySnapshot(editor.state.doc, []);
      const byId = new Map(snapshot.annotationAnchors.map((x) => [x.id, x]));
      expect(byId.get("a1")?.textSnapshot).toBe("朝に会う");
      expect(byId.get("a2")?.textSnapshot).toBe("会う");
      // 下線は二つの注釈のぶんだけ出る（朝に・会う）。data-pe-ann-id は同じ範囲では一つの値に上書きされる
      // （ProseMirror の属性の合わせ方）。ホバーが読む id の扱いは別に報告する。
      const underlined = editor.view.dom.querySelectorAll(".pe-annotation");
      expect(underlined.length).toBe(2);
      editor.destroy();
    },
  );

  it("URL と空白を含む貼り付け（自動リンクが後から変更を足す）でも、貼った側の同じ id の印は残らない", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    const copied = editor.state.doc.slice(3, 5).content;
    const tail = editor.state.schema.text(" https://a.example ");
    const pos = editor.state.doc.content.size - 1;
    const tr = editor.state.tr.replaceWith(
      pos,
      pos,
      copied.append(Fragment.from(tail)),
    );
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会う" }]);
    editor.destroy();
  });

  it("元の文の直後に同じ語を貼っても、貼った側の印だけを外し、元の印は残る", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    const copied = editor.state.doc.slice(3, 5).content;
    const tr = editor.state.tr.replaceWith(5, 5, copied);
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会う" }]);
    editor.destroy();
  });

  it("語の中に印の付いた文字を貼ると、打鍵と同じく印は貼った文字まで続き、適用は断る", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    const schema = editor.state.schema;
    const injected = schema.text("X", [
      schema.marks.peAnnotation!.create(attrs("a1")),
    ]);
    const tr = editor.state.tr.replaceWith(4, 4, Fragment.from(injected));
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会Xう" }]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会Xう" }]);
    editor.destroy();
  });
  it("閉じた注釈を開き直すと、引用が本文に二つあっても、保存位置が合えば印が戻る", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "resolved", 3, 5, "会う")]);
    expect(runsOf(editor, "a1")).toEqual([]);
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "会う");
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会う" }]);
    editor.destroy();
  });
});

describe("再点検 2 回目：切って同じ場所に戻す、入れ子の写し", () => {
  it("印の中の「う」を切って同じ場所に貼り戻しても、印と引用は朝に会う全体のまま", () => {
    const editor = makeEditor([marked("朝に会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 5, "朝に会う")]);
    const copied = editor.state.doc.slice(4, 5).content;
    editor.view.dispatch(editor.state.tr.delete(4, 5));
    const tr = editor.state.tr.replaceWith(4, 4, copied);
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(editor.getText()).toBe("朝に会う。");
    expect(runsOf(editor, "a1")).toEqual([{ from: 1, text: "朝に会う" }]);
    editor.destroy();
  });

  it("印の中の「に会」を切って同じ場所に貼り戻しても、印は朝に会う全体のまま", () => {
    const editor = makeEditor([marked("朝に会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 5, "朝に会う")]);
    const copied = editor.state.doc.slice(2, 4).content;
    editor.view.dispatch(editor.state.tr.delete(2, 4));
    const tr = editor.state.tr.replaceWith(2, 2, copied);
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(editor.getText()).toBe("朝に会う。");
    expect(runsOf(editor, "a1")).toEqual([{ from: 1, text: "朝に会う" }]);
    editor.destroy();
  });

  it.each([
    ["a1", "a2"],
    ["a2", "a1"],
  ] as const)(
    "入れ子の内側の語を隣に写すと、写した側の両方の印が外れる（順 %s→%s）",
    (first, second) => {
      const list = {
        a1: annOf("a1", "open", 1, 5, "朝に会う"),
        a2: annOf("a2", "open", 3, 5, "会う"),
      };
      const editor = makeEditor([text("朝に会う。")]);
      applyAnnotationsToEditor(editor, [list[first], list[second]]);
      const copied = editor.state.doc.slice(3, 5).content;
      const tr = editor.state.tr.replaceWith(5, 5, copied);
      tr.setMeta("uiEvent", "paste");
      tr.setMeta("paste", true);
      editor.view.dispatch(tr);
      applyAnnotationsToEditor(editor, [list[first], list[second]]);
      expect(runsOf(editor, "a1")).toEqual([{ from: 1, text: "朝に会う" }]);
      expect(runsOf(editor, "a2")).toEqual([{ from: 3, text: "会う" }]);
      editor.destroy();
    },
  );
});

describe("再点検 3 回目：同じ字が何度も出る引用の切り戻し", () => {
  it("「夏の日の夢」の二つ目の「の」を切って同じ場所に貼り戻しても、印は一続きのまま", () => {
    const editor = makeEditor([marked("夏の日の夢"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 6, "夏の日の夢")]);
    const copied = editor.state.doc.slice(4, 5).content;
    editor.view.dispatch(editor.state.tr.delete(4, 5));
    const tr = editor.state.tr.replaceWith(4, 4, copied);
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(editor.getText()).toBe("夏の日の夢。");
    expect(runsOf(editor, "a1")).toEqual([{ from: 1, text: "夏の日の夢" }]);
    editor.destroy();
  });
});

describe("再点検 4 回目：部分の写し", () => {
  it("引用の一部（会）を離れた所へ貼ると、貼った側の印は外れ、元の引用は一続きのまま", () => {
    const editor = makeEditor([marked("朝に会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 5, "朝に会う")]);
    const copied = editor.state.doc.slice(3, 4).content;
    const tr = editor.state.tr.replaceWith(6, 6, copied);
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(editor.getText()).toBe("朝に会う。会");
    expect(runsOf(editor, "a1")).toEqual([{ from: 1, text: "朝に会う" }]);
    editor.destroy();
  });
});

describe("最後の点検の軽：語の中の全体の貼り付け、ルビだけの切り戻し、全体の切り取り", () => {
  it("引用を含む文字を語の中へ貼ると、印は続き、適用は広げずに断る", () => {
    const editor = makeEditor([text("朝に"), marked("会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    const copied = editor.state.doc.slice(3, 5).content;
    const tr = editor.state.tr.replaceWith(4, 4, copied);
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 3, 5, "会う")]);
    expect(runsOf(editor, "a1")).toEqual([{ from: 3, text: "会会うう" }]);
    expect(
      applicable(editor.state.doc, annOf("a1", "open", 3, 7, "会う")),
    ).toBeNull();
    editor.destroy();
  });

  it("ルビだけを切って同じ場所に貼り戻すと、ルビの印は残る", () => {
    const editor = makeEditor(
      [
        text("朝に"),
        {
          type: "ruby",
          attrs: { base: "会", annotation: "あ" },
          marks: [{ type: "peAnnotation", attrs: attrs("a1") }],
        },
        marked("う"),
      ],
      true,
    );
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 5, "朝にう")]);
    const before = countMarkedNodes(editor, "a1");
    const copied = editor.state.doc.slice(3, 4).content;
    editor.view.dispatch(editor.state.tr.delete(3, 4));
    const tr = editor.state.tr.replaceWith(3, 3, copied);
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    expect(countMarkedNodes(editor, "a1")).toBe(before);
    expect(appliedSpanFor(editor.state.doc, "a1", "朝にう")).toEqual({
      from: 1,
      to: 5,
    });
    editor.destroy();
  });

  it("全体を切り取った後も、引用の記録は残り、同じ語の写しは二つ目の印を外す", () => {
    const editor = makeEditor([marked("朝に会う"), text("。")]);
    applyAnnotationsToEditor(editor, [annOf("a1", "open", 1, 5, "朝に会う")]);
    const whole = editor.state.doc.slice(1, 5).content;
    const schema = editor.state.schema;
    const cut = editor.state.tr.replaceWith(
      0,
      editor.state.doc.content.size,
      schema.nodes.paragraph!.create(),
    );
    cut.setMeta("uiEvent", "cut");
    editor.view.dispatch(cut);
    const first = editor.state.tr.replaceWith(1, 1, whole);
    first.setMeta("uiEvent", "paste");
    editor.view.dispatch(first);
    const second = editor.state.tr.replaceWith(5, 5, whole);
    second.setMeta("uiEvent", "paste");
    editor.view.dispatch(second);
    expect(runsOf(editor, "a1")).toEqual([{ from: 1, text: "朝に会う" }]);
    editor.destroy();
  });
});
