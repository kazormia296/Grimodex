// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { getEditorExtensions } from "@/features/editor/extensions";
import { applyRubyToRange, removeRubyAt, rubyTargetAt } from "./rubyRange";

const entries = [
  { id: "k", name: "霧島澪", type: "character", aliases: ["霧島"] },
  { id: "j", name: "霧島神宮", type: "location" },
];

describe("rubyRange", () => {
  let editor: Editor;
  beforeEach(() => {
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: "<p>霧島は霧島神宮へ。</p>",
    });
  });
  afterEach(() => editor.destroy());
  const at = (pos: number) => rubyTargetAt(editor.state.doc, pos, entries);

  it("字の上の項目名を、本文のハイライトと同じ長い名前優先で見つける", () => {
    expect(at(1)).toEqual({ kind: "name", from: 1, to: 3, surface: "霧島" });
    expect(at(2)).toMatchObject({ from: 1, to: 3 });
    expect(at(3)).toBeNull();
    expect(at(5)).toMatchObject({ from: 4, to: 8, surface: "霧島神宮" });
  });

  it("付けると外すが 1 回ずつの取り消しになり、前後の入力と混ざらない", () => {
    editor.view.dispatch(editor.state.tr.insertText("来た", 9));
    expect(applyRubyToRange(editor.view, at(1)!, "きりしま")).toBe(true);
    const ruby = at(1)!;
    expect(ruby).toMatchObject({ kind: "ruby", surface: "霧島" });
    editor.view.dispatch(
      editor.state.tr.insertText("朝", editor.state.doc.content.size - 1),
    );

    editor.commands.undo();
    expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe("ruby");
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe("霧島は霧島神宮へ来た。");

    applyRubyToRange(editor.view, at(1)!, "きりしま");
    expect(removeRubyAt(editor.view, at(1)!)).toBe(true);
    expect(editor.state.doc.textContent).toBe("霧島は霧島神宮へ来た。");
    editor.commands.undo();
    expect(editor.state.doc.firstChild?.firstChild?.attrs).toMatchObject({
      base: "霧島",
      annotation: "きりしま",
    });
  });

  it.each([true, false])(
    "本文の変更が拒まれた時は成功を返さない（付与: %s）",
    (add) => {
      if (!add) applyRubyToRange(editor.view, at(1)!, "きりしま");
      const doc = editor.state.doc;
      editor.registerPlugin(
        new Plugin({ filterTransaction: (tr) => !tr.docChanged }),
      );
      const changed = add
        ? applyRubyToRange(editor.view, at(1)!, "きりしま")
        : removeRubyAt(editor.view, at(1)!);
      expect(editor.state.doc).toBe(doc);
      expect(changed).toBe(false);
    },
  );

  it("メニューを開いた後に本文が変わっていたら、何もしない", () => {
    const target = at(1)!;
    editor.view.dispatch(editor.state.tr.insertText("朝、", 1));
    expect(applyRubyToRange(editor.view, target, "きりしま")).toBe(false);
    expect(removeRubyAt(editor.view, { ...target, kind: "ruby" })).toBe(false);
    expect(editor.state.doc.textContent).toBe("朝、霧島は霧島神宮へ。");
  });

  it("一部にルビのある名前は、全体に付け直せる", () => {
    applyRubyToRange(
      editor.view,
      { from: 4, to: 6, surface: "霧島" },
      "きりしま",
    );
    const target = at(5)!;
    expect(target).toMatchObject({ kind: "name", surface: "霧島神宮" });
    expect(applyRubyToRange(editor.view, target, "きりしまじんぐう")).toBe(
      true,
    );
    expect(at(4)).toMatchObject({ kind: "ruby", surface: "霧島神宮" });
  });
});
