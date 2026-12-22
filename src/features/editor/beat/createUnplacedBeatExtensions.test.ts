// @vitest-environment happy-dom
import { getSchema } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createUnplacedBeatExtensions } from "./createUnplacedBeatExtensions";

/**
 * 本文のビートは置き場へ戻る。欄の schema に無い inline の型が 1 つでもあると、欄は中身を何も
 * 表示せず、打つと中身が置き換わる。
 */
describe("未配置ビート欄の schema", () => {
  const body = getSchema(getEditorExtensions({ setMentionPopup: () => {} }));
  const field = getSchema(createUnplacedBeatExtensions(() => {}));

  const inlineTypes = Object.values(body.nodes).filter((type) => type.isInline);

  it.each([
    ...inlineTypes.map((type) => ["node", type.name] as const),
    ...Object.keys(body.marks).map((name) => ["mark", name] as const),
  ])("本文の inline の %s「%s」を属性ごと持つ", (kind, name) => {
    const from = kind === "node" ? body.nodes[name]! : body.marks[name]!;
    const to = kind === "node" ? field.nodes[name] : field.marks[name];

    expect(to).toBeDefined();
    expect(Object.keys(to!.spec.attrs ?? {})).toEqual(
      expect.arrayContaining(Object.keys(from.spec.attrs ?? {})),
    );
  });

  it("本文の印を重ねた中身が、欄を往復しても変わらない", () => {
    // 互いに排他でない印をすべて重ねる。順は本文の schema が決める。
    const marks = body.text("x").marks;
    const all = Object.values(body.marks).reduce(
      (set, type) =>
        type.excludes(type) || !set.some((mark) => mark.type.excludes(type))
          ? type.create().addToSet(set)
          : set,
      marks,
    );
    const paragraph = body.nodes["paragraph"]!.create(null, [
      body.text("印", all),
      body.nodes["ruby"]!.create({ base: "漢字", annotation: "かんじ" }),
    ]);
    const content = paragraph.content.toJSON();

    const read = field.nodeFromJSON({
      type: "doc",
      content: [{ type: "paragraph", content }],
    });
    read.check();

    expect(read.firstChild!.content.toJSON()).toEqual(content);
  });
});
