// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { getEditorExtensions } from "@/features/editor/extensions";
import { flattenDocForCodex } from "@/features/editor/codexDocFlatten";
import {
  applyReplacementsToDoc,
  applyReplacementsToString,
  type FlatSpan,
} from "./applyReplacementsToDoc";

function editorWith(content: object): Editor {
  const editor = new Editor({
    extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
  });
  editor.commands.setContent(content);
  return editor;
}

/** All flat spans of `needle` in the doc's flattened text. */
function spansOf(doc: ProseMirrorNode, needle: string): FlatSpan[] {
  const { text } = flattenDocForCodex(doc);
  const spans: FlatSpan[] = [];
  let i = text.indexOf(needle);
  while (i !== -1) {
    spans.push({ from: i, to: i + needle.length });
    i = text.indexOf(needle, i + needle.length);
  }
  return spans;
}

function textOf(doc: ProseMirrorNode): string {
  return flattenDocForCodex(doc).text;
}

describe("applyReplacementsToDoc", () => {
  describe("旧名の全部がルビの時", () => {
    const ai = { type: "authorship", attrs: { source: "ai", model: "m1" } };
    const withRuby = (base: string) =>
      editorWith({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "ruby",
                attrs: { base, annotation: "きりしま" },
                marks: [ai],
              },
              { type: "text", text: "は走った" },
            ],
          },
        ],
      });

    it("読みを指定し直さない改名では、それぞれの読みを残す", () => {
      const readings = ["きりしま", "あいつ"];
      const editor = editorWith({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: readings.map((annotation) => ({
              type: "ruby",
              attrs: { base: "霧島", annotation },
            })),
          },
        ],
      });
      const doc = editor.state.doc;
      const spans = spansOf(doc, "霧島").map((span, i) => ({
        ...span,
        rubyReading: readings[i],
      }));
      const res = applyReplacementsToDoc(doc, spans, "榛名");
      expect(res.doc.firstChild!.child(1).attrs).toMatchObject({
        base: "榛名",
        annotation: "あいつ",
      });
      expect(res.applied).toBe(2);
      editor.destroy();
    });

    it("親文字とふりがなを書き換え、作者の印を継ぐ", () => {
      const editor = withRuby("霧島");
      const doc = editor.state.doc;
      const res = applyReplacementsToDoc(
        doc,
        spansOf(doc, "霧島"),
        "榛名",
        "はるな",
      );
      expect(res).toMatchObject({ applied: 1, skipped: 0 });
      const node = res.doc.firstChild!.firstChild!;
      expect(node.attrs).toMatchObject({
        base: "榛名",
        annotation: "はるな",
        baseAuthorship: null,
      });
      expect(node.marks[0]?.attrs).toMatchObject({ source: "ai", model: "m1" });
      editor.destroy();
    });

    it("ふりがなが空なら、ルビを外して新しい名前だけにする", () => {
      const editor = withRuby("霧島");
      const doc = editor.state.doc;
      const res = applyReplacementsToDoc(
        doc,
        spansOf(doc, "霧島"),
        "ハルナ",
        " ",
      );
      const node = res.doc.firstChild!.firstChild!;
      expect(node.text).toBe("ハルナ");
      expect(node.marks[0]?.attrs).toMatchObject({ source: "ai" });
      editor.destroy();
    });

    it("名前の一部だけのルビは書き換えない", () => {
      const editor = withRuby("霧島澪");
      const doc = editor.state.doc;
      const res = applyReplacementsToDoc(
        doc,
        spansOf(doc, "霧島"),
        "榛名",
        "はるな",
      );
      expect(res).toMatchObject({ applied: 0, skipped: 1 });
      expect(textOf(res.doc)).toBe("霧島澪は走った");
      editor.destroy();
    });
  });

  it("単一の旧名を新名に置換", () => {
    const editor = editorWith({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "アキラは走った" }],
        },
      ],
    });
    const doc = editor.state.doc;
    const res = applyReplacementsToDoc(doc, spansOf(doc, "アキラ"), "アキト");
    expect(res.applied).toBe(1);
    expect(textOf(res.doc)).toBe("アキトは走った");
    editor.destroy();
  });

  it("複数出現を back-to-front で置換 (新名が長くてもズレない)", () => {
    const editor = editorWith({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "太郎と太郎と太郎" }],
        },
      ],
    });
    const doc = editor.state.doc;
    const res = applyReplacementsToDoc(doc, spansOf(doc, "太郎"), "次郎丸");
    expect(res.applied).toBe(3);
    expect(textOf(res.doc)).toBe("次郎丸と次郎丸と次郎丸");
    editor.destroy();
  });

  it("新名が短くてもズレない", () => {
    const editor = editorWith({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "ロビンとロビン" }],
        },
      ],
    });
    const doc = editor.state.doc;
    const res = applyReplacementsToDoc(doc, spansOf(doc, "ロビン"), "葵");
    expect(textOf(res.doc)).toBe("葵と葵");
    editor.destroy();
  });

  it("置換テキストは元スパンの mark を継承する", () => {
    const editor = editorWith({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "アキラ", marks: [{ type: "bold" }] },
          ],
        },
      ],
    });
    const doc = editor.state.doc;
    const res = applyReplacementsToDoc(doc, spansOf(doc, "アキラ"), "アキト");
    let bolded: string | null = null;
    res.doc.descendants((node) => {
      if (node.isText && node.marks.some((m) => m.type.name === "bold")) {
        bolded = node.text ?? null;
      }
    });
    expect(bolded).toBe("アキト");
    editor.destroy();
  });

  it("ruby base に重なるスパンは skip", () => {
    const editor = editorWith({
      type: "doc",
      content: [{ type: "paragraph" }],
    });
    editor.commands.setRuby("金", "きん");
    const doc = editor.state.doc;
    const spans = spansOf(doc, "金");
    expect(spans.length).toBe(1); // ruby base に「金」
    const res = applyReplacementsToDoc(doc, spans, "ゴールド");
    expect(res.applied).toBe(0);
    expect(res.skipped).toBe(1);
    // ruby は無傷
    expect(textOf(res.doc)).toBe("金");
    editor.destroy();
  });

  it("mention は構造的に不可侵 (flat offset を持たないので置換対象にならない)", () => {
    const editor = editorWith({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "アキラと" },
            { type: "mention", attrs: { id: "1", label: "アキラ" } },
            { type: "text", text: "。" },
          ],
        },
      ],
    });
    const doc = editor.state.doc;
    // flat text は地の文「アキラと。」のみ(mention label は含まれない)
    const res = applyReplacementsToDoc(doc, spansOf(doc, "アキラ"), "アキト");
    expect(res.applied).toBe(1);
    // 地の文だけ置換、mention ノードは残る
    let mentionLabel: string | null = null;
    let mentionCount = 0;
    res.doc.descendants((node) => {
      if (node.type.name === "mention") {
        mentionCount++;
        mentionLabel = node.attrs.label as string;
      }
    });
    expect(mentionCount).toBe(1);
    expect(mentionLabel).toBe("アキラ");
    expect(textOf(res.doc)).toBe("アキトと。");
    editor.destroy();
  });

  it("空 spans / 空 newName は no-op", () => {
    const editor = editorWith({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "アキラ" }] },
      ],
    });
    const doc = editor.state.doc;
    expect(applyReplacementsToDoc(doc, [], "X").applied).toBe(0);
    expect(
      applyReplacementsToDoc(doc, spansOf(doc, "アキラ"), "").applied,
    ).toBe(0);
    editor.destroy();
  });

  it("チェック項目の中の名前は置換し、画像をまたぐ一致は飛ばして画像を残す", () => {
    const image = {
      src: "data:image/png;base64,AAAA",
      alt: "地図",
      title: "港の地図",
    };
    const editor = editorWith({
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: true },
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "アキラの荷物" }],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "アキ" },
            { type: "image", attrs: image },
            { type: "text", text: "ラ" },
          ],
        },
      ],
    });
    const doc = editor.state.doc;
    const spans = spansOf(doc, "アキラ");
    expect(spans).toHaveLength(2);

    const res = applyReplacementsToDoc(doc, spans, "アキト");

    expect(res.applied).toBe(1);
    expect(res.skipped).toBe(1);
    expect(() => res.doc.check()).not.toThrow();
    const taskItem = res.doc.firstChild?.firstChild;
    expect(taskItem?.type.name).toBe("taskItem");
    expect(taskItem?.attrs.checked).toBe(true);
    expect(taskItem?.textContent).toBe("アキトの荷物");
    const split = res.doc.child(1);
    expect(split.childCount).toBe(3);
    expect(split.child(0).text).toBe("アキ");
    expect(split.child(1).type.name).toBe("image");
    expect(split.child(1).attrs).toMatchObject(image);
    expect(split.child(2).text).toBe("ラ");
    editor.destroy();
  });
});

describe("applyReplacementsToString", () => {
  it("プレーン文字列をオフセット置換 (back-to-front)", () => {
    const text = "太郎の友、太郎。";
    const spans: FlatSpan[] = [];
    let i = text.indexOf("太郎");
    while (i !== -1) {
      spans.push({ from: i, to: i + 2 });
      i = text.indexOf("太郎", i + 2);
    }
    expect(applyReplacementsToString(text, spans, "次郎丸")).toBe(
      "次郎丸の友、次郎丸。",
    );
  });
});
