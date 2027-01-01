// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { RubyNode } from "@/features/editor/RubyNode";
import {
  replaceableBetween,
  resolveAnnotationRange,
} from "./resolveAnnotationRange";

type Ann = { rangeStart: number; rangeEnd: number; textSnapshot: string };

function makeEditor(paragraphs: JSONContent[][]) {
  return new Editor({
    extensions: [StarterKit, RubyNode],
    content: {
      type: "doc",
      content: paragraphs.map(
        (content): JSONContent => ({ type: "paragraph", content }),
      ),
    },
  });
}

const text = (t: string): JSONContent => ({ type: "text", text: t });

/** 適用の経路と同じ順：場所を解決し、置換してよいかを見る（typoFix と同じ判定）。 */
function applicable(doc: ProseMirrorNode, ann: Ann) {
  const r = resolveAnnotationRange(doc, ann);
  return r !== null && replaceableBetween(doc, r.from, r.to) ? r : null;
}

describe("適用の安全：四つの操作と段落の中の指摘は、master と同じく適用できる", () => {
  it("隣に打つ（注釈の直後）は適用できる", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    editor.commands.insertContentAt(5, "字");
    expect(
      applicable(editor.state.doc, {
        rangeStart: 3,
        rangeEnd: 5,
        textSnapshot: "会う",
      }),
    ).not.toBeNull();
    editor.destroy();
  });

  it("前に打つ（位置がずれる）でも、引用を探して適用できる", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    editor.commands.insertContentAt(1, "昨");
    expect(
      applicable(editor.state.doc, {
        rangeStart: 3,
        rangeEnd: 5,
        textSnapshot: "会う",
      }),
    ).not.toBeNull();
    editor.destroy();
  });

  it("末尾の字を消して undo すると、適用できる（消した直後は引用が無いので断る）", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    const ann = { rangeStart: 3, rangeEnd: 5, textSnapshot: "会う" };
    editor.commands.deleteRange({ from: 4, to: 5 });
    expect(applicable(editor.state.doc, ann)).toBeNull();
    editor.commands.undo();
    expect(applicable(editor.state.doc, ann)).not.toBeNull();
    editor.destroy();
  });

  it("語を丸ごと消して undo すると、適用できる", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    const ann = { rangeStart: 3, rangeEnd: 5, textSnapshot: "会う" };
    editor.commands.deleteRange({ from: 3, to: 5 });
    editor.commands.undo();
    expect(applicable(editor.state.doc, ann)).not.toBeNull();
    editor.destroy();
  });

  it("段落の中の指摘は、前の段落を編集しても適用できる", () => {
    const editor = makeEditor([[text("前の段")], [text("朝に会う。")]]);
    const ann = { rangeStart: 8, rangeEnd: 10, textSnapshot: "会う" };
    expect(applicable(editor.state.doc, ann)).not.toBeNull();
    editor.commands.insertContentAt(2, "字");
    expect(applicable(editor.state.doc, ann)).not.toBeNull();
    editor.destroy();
  });
});

describe("適用の安全：段落をまたぐ範囲とルビは断る（master では壊れる時）", () => {
  it("段落をまたぐ引用（改行なしの旧い記録）は、置換せず断る", () => {
    const editor = makeEditor([[text("ab")], [text("cd")]]);
    expect(
      applicable(editor.state.doc, {
        rangeStart: 2,
        rangeEnd: 6,
        textSnapshot: "bc",
      }),
    ).toBeNull();
    editor.destroy();
  });

  it("段落をまたぐ引用（改行入りの記録）は、置換せず断る", () => {
    const editor = makeEditor([[text("ab")], [text("cd")]]);
    expect(
      applicable(editor.state.doc, {
        rangeStart: 2,
        rangeEnd: 6,
        textSnapshot: "b\nc",
      }),
    ).toBeNull();
    editor.destroy();
  });

  it("ルビをまたぐ範囲は、置換せず断る（ルビの字が消えるため）", () => {
    const editor = makeEditor([
      [
        text("新"),
        { type: "ruby", attrs: { base: "東京", annotation: "とうきょう" } },
        text("駅"),
      ],
    ]);
    expect(
      applicable(editor.state.doc, {
        rangeStart: 1,
        rangeEnd: 4,
        textSnapshot: "新駅",
      }),
    ).toBeNull();
    expect(editor.state.doc.firstChild?.childCount).toBe(3);
    editor.destroy();
  });

  it("ルビと重ならない範囲は、断らない", () => {
    const editor = makeEditor([
      [
        text("新"),
        { type: "ruby", attrs: { base: "東京", annotation: "とうきょう" } },
        text("駅"),
      ],
    ]);
    expect(
      applicable(editor.state.doc, {
        rangeStart: 1,
        rangeEnd: 2,
        textSnapshot: "新",
      }),
    ).not.toBeNull();
    expect(
      applicable(editor.state.doc, {
        rangeStart: 3,
        rangeEnd: 4,
        textSnapshot: "駅",
      }),
    ).not.toBeNull();
    editor.destroy();
  });
});
