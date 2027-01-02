// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import {
  getDocText,
  RubyNode,
  textBetweenWithRubyBase,
  inheritedAuthorshipInRange,
} from "./RubyNode";

function createTestEditor(content = "") {
  return new Editor({
    extensions: [StarterKit, RubyNode],
    content,
  });
}

describe("RubyNode", () => {
  it("registers as an inline node extension", () => {
    const editor = createTestEditor();
    const nodeType = editor.schema.nodes["ruby"];
    expect(nodeType).toBeDefined();
    expect(nodeType.isInline).toBe(true);
    editor.destroy();
  });

  it("has base and annotation attributes", () => {
    const editor = createTestEditor();
    const nodeType = editor.schema.nodes["ruby"];
    expect(nodeType.spec.attrs).toHaveProperty("base");
    expect(nodeType.spec.attrs).toHaveProperty("annotation");
    editor.destroy();
  });

  it("parses <ruby> HTML correctly", () => {
    const editor = createTestEditor(
      '<p>テスト<ruby data-base="漢字" data-annotation="かんじ">漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>です</p>',
    );

    let foundRuby = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") {
        foundRuby = true;
        expect(node.attrs.base).toBe("漢字");
        expect(node.attrs.annotation).toBe("かんじ");
      }
    });
    expect(foundRuby).toBe(true);
    editor.destroy();
  });

  it("renders as <ruby> HTML element", () => {
    const editor = createTestEditor();
    editor
      .chain()
      .focus()
      .insertContent({
        type: "ruby",
        attrs: { base: "太郎", annotation: "たろう" },
      })
      .run();

    const html = editor.getHTML();
    expect(html).toContain("<ruby");
    expect(html).toContain("太郎");
    expect(html).toContain("<rt>たろう</rt>");
    editor.destroy();
  });

  it("can insert ruby node via command", () => {
    const editor = createTestEditor("<p>テスト文章</p>");
    editor
      .chain()
      .focus()
      .insertContent({
        type: "ruby",
        attrs: { base: "世界", annotation: "せかい" },
      })
      .run();

    let rubyCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubyCount++;
    });
    expect(rubyCount).toBe(1);
    editor.destroy();
  });

  it("inserts ruby via setRuby command", () => {
    const editor = createTestEditor("<p>テスト</p>");
    editor.chain().focus().setRuby("東京", "とうきょう").run();

    let found = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") {
        found = true;
        expect(node.attrs.base).toBe("東京");
        expect(node.attrs.annotation).toBe("とうきょう");
      }
    });
    expect(found).toBe(true);
    editor.destroy();
  });

  it("getDocText separates blocks with newline so codex boundary check works", () => {
    // Reproduces the bug: <p>a</p><p>hoge</p> used to flatten to "ahoge",
    // which fails the latin-latin char-class boundary in the codex matcher.
    const editor = createTestEditor("<p>a</p><p>hoge</p><p>あああああ</p>");
    expect(getDocText(editor.state.doc)).toBe("a\nhoge\nあああああ");
    editor.destroy();
  });

  it("getDocText emits no leading newline for the first block", () => {
    const editor = createTestEditor("<p>太郎</p>");
    expect(getDocText(editor.state.doc)).toBe("太郎");
    editor.destroy();
  });

  it("getDocText preserves ruby base across block boundaries", () => {
    const editor = createTestEditor(
      '<p><ruby data-base="太郎" data-annotation="たろう">太郎<rp>(</rp><rt>たろう</rt><rp>)</rp></ruby></p><p>走った</p>',
    );
    expect(getDocText(editor.state.doc)).toBe("太郎\n走った");
    editor.destroy();
  });

  it("coexists with other inline content", () => {
    const editor = createTestEditor("<p>前文</p>");
    editor
      .chain()
      .focus()
      .insertContent([
        { type: "text", text: "彼の名前は" },
        {
          type: "ruby",
          attrs: { base: "太郎", annotation: "たろう" },
        },
        { type: "text", text: "です" },
      ])
      .run();

    // Verify ruby node exists alongside text
    let hasRuby = false;
    let fullText = "";
    editor.state.doc.descendants((node) => {
      if (node.isText) fullText += node.text;
      if (node.type.name === "ruby") {
        hasRuby = true;
        expect(node.attrs.base).toBe("太郎");
      }
    });
    expect(hasRuby).toBe(true);
    expect(fullText).toContain("彼の名前は");
    editor.destroy();
  });

  it("textBetweenWithRubyBase は範囲の親文字を含め、ルビの外の文字はそのまま返す", () => {
    const editor = createTestEditor("<p>新</p>");
    editor.commands.setTextSelection(2);
    editor.commands.setRuby("東京", "とうきょう");
    editor.commands.insertContent("駅");
    const end = editor.state.doc.content.size - 1;
    expect(textBetweenWithRubyBase(editor.state.doc, 1, end)).toBe("新東京駅");
    expect(editor.state.doc.textBetween(1, end)).toBe("新駅");
    editor.destroy();
  });

  describe("振り直す範囲の出どころ（混在する範囲）", () => {
    // 文字ごとに出どころを置いた段落を作る。null は印の無い文字。
    const docWith = (parts: [string, AuthorshipSource | null][]) => {
      const editor = new Editor({
        extensions: [StarterKit, RubyNode, AuthorshipMark],
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: parts.map(([text, source]) => ({
                type: "text",
                text,
                ...(source
                  ? { marks: [{ type: "authorship", attrs: { source } }] }
                  : {}),
              })),
            },
          ],
        },
      });
      return editor;
    };

    it("ai と human が混ざる範囲は、ai の印を継ぐ", () => {
      const editor = docWith([
        ["新", "ai"],
        ["東", "human"],
      ]);
      const mark = inheritedAuthorshipInRange(editor.state.doc, 1, 3, "新東");
      expect(mark?.attrs.source).toBe("ai");
      editor.destroy();
    });

    it("unknown と human が混ざる範囲は、unknown の印を継ぐ", () => {
      const editor = docWith([
        ["新", "human"],
        ["東", "unknown"],
      ]);
      const mark = inheritedAuthorshipInRange(editor.state.doc, 1, 3, "新東");
      expect(mark?.attrs.source).toBe("unknown");
      editor.destroy();
    });

    it("印の無い文字と human が混ざる範囲は、human の印を継ぐ", () => {
      const editor = docWith([
        ["新", null],
        ["東", "human"],
      ]);
      const mark = inheritedAuthorshipInRange(editor.state.doc, 1, 3, "新東");
      expect(mark?.attrs.source).toBe("human");
      editor.destroy();
    });

    it("文字にならない改行の印は数えず、人の文字の出どころを継ぐ", () => {
      const editor = new Editor({
        extensions: [StarterKit, RubyNode, AuthorshipMark],
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "新",
                  marks: [{ type: "authorship", attrs: { source: "human" } }],
                },
                {
                  type: "hardBreak",
                  marks: [{ type: "authorship", attrs: { source: "ai" } }],
                },
                {
                  type: "text",
                  text: "東",
                  marks: [{ type: "authorship", attrs: { source: "human" } }],
                },
              ],
            },
          ],
        },
      });
      const doc = editor.state.doc;
      const base = textBetweenWithRubyBase(doc, 1, doc.content.size - 1);
      expect(base).toBe("新東");
      expect(
        inheritedAuthorshipInRange(doc, 1, doc.content.size - 1, base)?.attrs
          .source,
      ).toBe("human");
      editor.destroy();
    });

    it("印の無い文字だけの範囲は null（印なし）", () => {
      const editor = docWith([
        ["新", null],
        ["東", null],
      ]);
      expect(
        inheritedAuthorshipInRange(editor.state.doc, 1, 3, "新東"),
      ).toBeNull();
      editor.destroy();
    });

    it("親文字が範囲の平文と違えば、混在の有無によらず null", () => {
      const editor = docWith([
        ["新", "ai"],
        ["東", "human"],
      ]);
      expect(
        inheritedAuthorshipInRange(editor.state.doc, 1, 3, "西東"),
      ).toBeNull();
      editor.destroy();
    });

    it("ルビを含む混在する範囲でも、ai が一つでもあれば ai の印を継ぐ", () => {
      const editor = new Editor({
        extensions: [StarterKit, RubyNode, AuthorshipMark],
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "新",
                  marks: [{ type: "authorship", attrs: { source: "human" } }],
                },
                {
                  type: "ruby",
                  attrs: { base: "東京", annotation: "とうきょう" },
                  marks: [{ type: "authorship", attrs: { source: "ai" } }],
                },
              ],
            },
          ],
        },
      });
      const doc = editor.state.doc;
      const base = textBetweenWithRubyBase(doc, 1, doc.content.size - 1);
      expect(base).toBe("新東京");
      expect(
        inheritedAuthorshipInRange(doc, 1, doc.content.size - 1, base)?.attrs
          .source,
      ).toBe("ai");
      editor.destroy();
    });

    it("混在する範囲を振り直すと、結果のルビは ai の印を継ぐ", () => {
      const editor = docWith([
        ["新", "human"],
        ["東", "ai"],
      ]);
      editor.commands.setTextSelection({ from: 1, to: 3 });
      editor.commands.setRuby("新東", "しんとう");
      const ruby = editor.state.doc.firstChild?.firstChild;
      expect(ruby?.type.name).toBe("ruby");
      expect(
        ruby?.marks.find((m) => m.type.name === "authorship")?.attrs.source,
      ).toBe("ai");
      editor.destroy();
    });
  });

  describe("文字ごとの印の控え（baseAuthorship）", () => {
    const AI = { source: "ai", model: "m1", traceId: "t1" };
    const mixed = () =>
      new Editor({
        extensions: [StarterKit, RubyNode, AuthorshipMark],
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "霧",
                  marks: [{ type: "bold" }, { type: "authorship", attrs: AI }],
                },
                { type: "text", text: "島", marks: [{ type: "bold" }] },
                { type: "text", text: "は" },
              ],
            },
          ],
        },
      });
    const runs = (editor: Editor) => {
      const out: [string, unknown, unknown][] = [];
      editor.state.doc.descendants((node) => {
        if (!node.isText) return;
        const mark = node.marks.find((m) => m.type.name === "authorship");
        out.push([
          node.text ?? "",
          mark?.attrs.source ?? null,
          mark?.attrs.traceId ?? null,
        ]);
      });
      return out;
    };

    it("混ざる名前は、付けて外すと文字ごとの印に戻る", () => {
      const editor = mixed();
      const before = runs(editor);
      editor.commands.setTextSelection({ from: 1, to: 3 });
      editor.commands.setRuby("霧島", "きりしま");
      expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe("ruby");

      editor.commands.unsetRuby({ from: 1, to: 2 });

      expect(editor.state.doc.textContent).toBe("霧島は");
      expect(runs(editor)).toEqual(before);
      editor.destroy();
    });

    it("保存した JSON と HTML を通っても、控えが残る", () => {
      const editor = mixed();
      const before = runs(editor);
      editor.commands.setTextSelection({ from: 1, to: 3 });
      editor.commands.setRuby("霧島", "きりしま");
      const json = editor.getJSON();
      const html = editor.getHTML();
      for (const content of [json, html]) {
        editor.commands.setContent(content);
        editor.commands.unsetRuby({ from: 1, to: 2 });
        expect(runs(editor)).toEqual(before);
      }
      editor.destroy();
    });

    it("付けた後に帰属を変えたら、控えではなく変えた帰属に従う", () => {
      const editor = mixed();
      editor.commands.setTextSelection({ from: 1, to: 3 });
      editor.commands.setRuby("霧島", "きりしま");
      const type = editor.schema.marks.authorship!;
      editor.view.dispatch(
        editor.state.tr.addMark(
          1,
          2,
          type.create({ source: "human", manualOverride: true }),
        ),
      );
      editor.commands.unsetRuby({ from: 1, to: 2 });
      expect(runs(editor)[0]).toEqual(["霧島", "human", null]);
      editor.destroy();
    });

    it("印が混ざらない名前には、控えを持たせない", () => {
      const editor = new Editor({
        extensions: [StarterKit, RubyNode, AuthorshipMark],
        content: "<p>霧島は</p>",
      });
      editor.commands.setTextSelection({ from: 1, to: 3 });
      editor.commands.setRuby("霧島", "きりしま");
      expect(
        editor.state.doc.firstChild?.firstChild?.attrs.baseAuthorship,
      ).toBeNull();
      editor.destroy();
    });
  });
});
