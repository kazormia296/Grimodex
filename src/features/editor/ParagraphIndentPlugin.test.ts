import { describe, expect, it, vi } from "vitest";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { schema } from "prosemirror-schema-basic";
import {
  buildParagraphIndentDecorations,
  createParagraphIndentPlugin,
  paragraphIndentPluginKey,
} from "./ParagraphIndentPlugin";
import { shouldApplyAutomaticParagraphIndent } from "@/lib/paragraphIndentPolicy";

function makeDoc(...paragraphs: string[]): ProseMirrorNode {
  return schema.nodes.doc.create(
    {},
    paragraphs.map((text) =>
      schema.nodes.paragraph.create({}, text ? [schema.text(text)] : []),
    ),
  );
}

describe("automatic paragraph indent policy", () => {
  it("indents narrative text but excludes dialogue and author whitespace", () => {
    expect(shouldApplyAutomaticParagraphIndent("地の文")).toBe(true);
    expect(shouldApplyAutomaticParagraphIndent("「会話文」")).toBe(false);
    expect(shouldApplyAutomaticParagraphIndent("『入れ子の会話』")).toBe(false);
    expect(shouldApplyAutomaticParagraphIndent("　手動字下げ")).toBe(false);
    expect(shouldApplyAutomaticParagraphIndent("")).toBe(false);
  });
});

describe("paragraph indent editing", () => {
  const editor = (...paragraphs: string[]) =>
    EditorState.create({
      doc: makeDoc(...paragraphs),
      plugins: [createParagraphIndentPlugin()],
    });

  function expectCurrentDecorations(state: EditorState) {
    expect(paragraphIndentPluginKey.getState(state)?.find()).toEqual(
      buildParagraphIndentDecorations(state.doc).find(),
    );
  }

  it("updates just the edited paragraph and shifts following decorations", () => {
    let state = editor("「前」", "文", "『後』");
    const start = state.doc.child(0).nodeSize + 1;
    const other = vi.spyOn(state.doc.child(2), "child");
    state = state.apply(state.tr.insertText("「", start));
    expect(other).not.toHaveBeenCalled();
    other.mockRestore();
    expectCurrentDecorations(state);

    state = state.apply(state.tr.delete(start, start + 1));
    expectCurrentDecorations(state);
    state = state.apply(state.tr.delete(start, start + 1));
    expectCurrentDecorations(state);
    state = state.apply(state.tr.insertText("　", start));
    expectCurrentDecorations(state);
  });

  it("keeps decorations aligned across splits, joins and compound transactions", () => {
    let state = editor("文『続』", "「後」");
    const edits: ((tr: Transaction) => Transaction)[] = [
      (tr) => tr.split(2),
      (tr) => tr.join(3),
      (tr) => tr.insertText("「", 1).delete(7, 8),
    ];
    for (const edit of edits) {
      state = state.apply(edit(state.tr));
      expectCurrentDecorations(state);
    }
  });
});

describe("buildParagraphIndentDecorations", () => {
  it("suppresses only top-level dialogue and explicitly indented paragraphs", () => {
    const doc = makeDoc("地の文", "「会話文」", "『内声』", "　手動字下げ");
    const decorations = buildParagraphIndentDecorations(doc).find();

    expect(decorations).toHaveLength(3);
    expect(
      decorations.every(
        (decoration) =>
          (decoration.spec as { paragraphIndentSuppressed?: boolean })
            .paragraphIndentSuppressed === true,
      ),
    ).toBe(true);
  });

  it("does not decorate paragraphs nested in blockquotes", () => {
    const quotedParagraph = schema.nodes.paragraph.create(
      {},
      schema.text("「引用」"),
    );
    const doc = schema.nodes.doc.create({}, [
      schema.nodes.blockquote.create({}, [quotedParagraph]),
    ]);

    expect(buildParagraphIndentDecorations(doc).find()).toHaveLength(0);
  });
});
