// @vitest-environment happy-dom
import { appendFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { RubyNode } from "@/features/editor/RubyNode";
import {
  replaceableBetween,
  resolveAnnotationRange,
} from "./resolveAnnotationRange";

type Ann = { rangeStart: number; rangeEnd: number; textSnapshot: string };

function makeEditor(paragraphs: unknown[][]) {
  return new Editor({
    extensions: [StarterKit, RubyNode],
    content: {
      type: "doc",
      content: paragraphs.map((content) => ({ type: "paragraph", content })),
    },
  });
}

const text = (t: string) => ({ type: "text", text: t });

/** 適用の経路と同じ順：場所を解決し、置換してよいかを見る。 */
function applicable(editor: Editor, ann: Ann) {
  const doc = editor.state.doc;
  const r = resolveAnnotationRange(doc, ann);
  return r !== null && replaceableBetween(doc, r.from, r.to) ? r : null;
}

/** 基準の表を取るための記録（OPS_OUT が指すファイルに一行ずつ書く）。 */
function record(
  row: string,
  applied: boolean,
  extra: Record<string, unknown> = {},
) {
  const out = process.env.OPS_OUT;
  if (out)
    appendFileSync(out, JSON.stringify({ row, applied, ...extra }) + "\n");
}

describe("適用の安全：四つの操作は、master と同じく適用できる", () => {
  it("R1 注釈の直後に字を打つ（隣）", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    const ann = { rangeStart: 3, rangeEnd: 5, textSnapshot: "会う" };
    editor.commands.insertContentAt(5, "字");
    const r = applicable(editor, ann);
    record("R1 隣に打つ", r !== null);
    expect(r).not.toBeNull();
    editor.destroy();
  });

  it("R2 注釈より前に字を打つ（位置がずれる）", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    const ann = { rangeStart: 3, rangeEnd: 5, textSnapshot: "会う" };
    editor.commands.insertContentAt(1, "昨");
    const r = applicable(editor, ann);
    record("R2 前に打つ", r !== null);
    expect(r).not.toBeNull();
    editor.destroy();
  });

  it("R3 末尾の字を消して undo", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    const ann = { rangeStart: 3, rangeEnd: 5, textSnapshot: "会う" };
    editor.commands.deleteRange({ from: 4, to: 5 });
    record("R3 末尾を消した直後", applicable(editor, ann) !== null);
    editor.commands.undo();
    const r = applicable(editor, ann);
    record("R3 末尾を消して undo", r !== null);
    expect(r).not.toBeNull();
    editor.destroy();
  });

  it("R4 語を丸ごと消して undo", () => {
    const editor = makeEditor([[text("朝に会う。")]]);
    const ann = { rangeStart: 3, rangeEnd: 5, textSnapshot: "会う" };
    editor.commands.deleteRange({ from: 3, to: 5 });
    record("R4 丸ごと消した直後", applicable(editor, ann) !== null);
    editor.commands.undo();
    const r = applicable(editor, ann);
    record("R4 丸ごと消して undo", r !== null);
    expect(r).not.toBeNull();
    editor.destroy();
  });

  it("R5 段落の中だけの普通の指摘（前の段落を編集しても）", () => {
    const editor = makeEditor([[text("前の段")], [text("朝に会う。")]]);
    const ann = { rangeStart: 8, rangeEnd: 10, textSnapshot: "会う" };
    const before = applicable(editor, ann);
    record("R5 段落の中", before !== null);
    expect(before).not.toBeNull();
    editor.commands.insertContentAt(2, "字");
    const after = applicable(editor, ann);
    record("R5 前の段落に字を打った後", after !== null);
    expect(after).not.toBeNull();
    editor.destroy();
  });
});

describe("適用の安全：改行とルビは断る（master で壊れる時だけ）", () => {
  it("R6 段落をまたぐ引用（改行なしの旧い記録）は、置換せず断る", () => {
    const editor = makeEditor([[text("ab")], [text("cd")]]);
    const ann = { rangeStart: 2, rangeEnd: 6, textSnapshot: "bc" };
    const r = applicable(editor, ann);
    const before = editor.state.doc.childCount;
    if (r) editor.commands.insertContentAt(r, "X");
    record("R6 段落をまたぐ（旧い記録）", r !== null, {
      paragraphsBefore: before,
      paragraphsAfter: editor.state.doc.childCount,
    });
    expect(r).toBeNull();
    editor.destroy();
  });

  it("R6b 段落をまたぐ引用（改行入りの記録）は、置換せず断る", () => {
    const editor = makeEditor([[text("ab")], [text("cd")]]);
    const ann = { rangeStart: 2, rangeEnd: 6, textSnapshot: "b\nc" };
    const r = applicable(editor, ann);
    record("R6b 段落をまたぐ（改行入り）", r !== null);
    expect(r).toBeNull();
    editor.destroy();
  });

  it("R7 ルビをまたぐ範囲は、置換せず断る", () => {
    const editor = makeEditor([
      [
        text("新"),
        { type: "ruby", attrs: { base: "東京", annotation: "とうきょう" } },
        text("駅"),
      ],
    ]);
    const ann = { rangeStart: 1, rangeEnd: 4, textSnapshot: "新駅" };
    const r = applicable(editor, ann);
    if (r) editor.commands.insertContentAt(r, "X");
    record("R7 ルビをまたぐ", r !== null, {
      childrenAfter: editor.state.doc.firstChild?.childCount,
    });
    expect(r).toBeNull();
    expect(editor.state.doc.firstChild?.childCount).toBe(3);
    editor.destroy();
  });

  it("R8 ルビと重ならない範囲は、断らない", () => {
    const editor = makeEditor([
      [
        text("新"),
        { type: "ruby", attrs: { base: "東京", annotation: "とうきょう" } },
        text("駅"),
      ],
    ]);
    const first = applicable(editor, {
      rangeStart: 1,
      rangeEnd: 2,
      textSnapshot: "新",
    });
    const last = applicable(editor, {
      rangeStart: 3,
      rangeEnd: 4,
      textSnapshot: "駅",
    });
    record("R8 ルビの前だけ", first !== null);
    record("R8 ルビの後だけ", last !== null);
    expect(first).not.toBeNull();
    expect(last).not.toBeNull();
    editor.destroy();
  });
});
