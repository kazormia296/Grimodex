// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { JSONContent } from "@tiptap/core";
import { readDetailContent } from "@/features/editor/detailEditorExtensions";
import {
  centralSchema,
  readCheckedStoredBody,
} from "@/features/editor/document/readStoredBody";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { snippetBodyText } from "@/features/trash-bin/snippetBodyText";
import {
  NOTATION_DOC,
  STRING_BODIES,
  UNREADABLE_DOC,
} from "@/test-utils/detailNotationFixture";
import {
  docJsonText,
  snippetInsertText,
  snippetOneLine,
} from "./snippetInsertText";

const para = (text: string): JSONContent =>
  text
    ? { type: "paragraph", content: [{ type: "text", text }] }
    : { type: "paragraph" };
const docOf = (...lines: string[]): JSONContent => ({
  type: "doc",
  content: lines.map(para),
});

/** schema 越しの正本。leaf の規則は snippetBodyText（storedBodyText）と同じ。 */
function textBetweenReference(json: JSONContent): string {
  const doc = centralSchema().nodeFromJSON(json);
  return doc.textBetween(0, doc.content.size, "\n", (leaf) => {
    switch (leaf.type.name) {
      case "hardBreak":
        return "\n";
      case "ruby":
        return leaf.attrs.base as string;
      case "mention":
        return `@${leaf.attrs.label ?? leaf.attrs.id}`;
      default:
        return "";
    }
  });
}

describe("docJsonText: schema に頼らない読みが、schema 越しの読みとずれない", () => {
  it("全記法の本文（表・リスト・引用・ruby・mention・hardBreak・ビート）で一致する", () => {
    expect(docJsonText(NOTATION_DOC)).toBe(textBetweenReference(NOTATION_DOC));
  });

  it("段落・空の段落・hardBreak・ruby・mention", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        para("一"),
        para(""),
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前" },
            { type: "hardBreak" },
            { type: "text", text: "後" },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
            { type: "mention", attrs: { id: "e1" } },
            { type: "mention", attrs: { id: "e2", label: "人物" } },
          ],
        },
        { type: "horizontalRule" },
        para("末"),
      ],
    };

    expect(docJsonText(doc)).toBe("一\n\n前\n後\n漢字@e1@人物\n末");
    expect(docJsonText(doc)).toBe(textBetweenReference(doc));
  });

  it("schema に無い node／mark・壊れた子があっても例外にならず、文字は拾う", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "futureBlock",
          content: [
            {
              type: "text",
              text: "未来の文",
              marks: [{ type: "futureMark", attrs: { x: 1 } }],
            },
          ],
        },
        { type: "futureLeaf" },
        { type: "paragraph", content: null },
        { type: "paragraph", content: [{ type: "text" }, null, 3] },
        para("後ろ"),
      ],
    } as unknown as JSONContent;

    expect(() => docJsonText(doc)).not.toThrow();
    expect(docJsonText(doc)).toBe("未来の文\n\n\n後ろ");
  });
});

describe("snippetInsertText: 保存形式 3 つを同じ文字にする", () => {
  const lines = ["一段落目", "", "三段落目"];
  const json = JSON.stringify(docOf(...lines));
  const plain = lines.join("\n");
  const html = serializeSnippet(centralSchema().nodeFromJSON(docOf(...lines)));

  it("JSON・平文・HTML のどれも、行を \\n で結んだ同じ文字になる", () => {
    expect(snippetInsertText(json)).toBe("一段落目\n\n三段落目");
    expect(snippetInsertText(plain)).toBe("一段落目\n\n三段落目");
    expect(snippetInsertText(html)).toBe("一段落目\n\n三段落目");
  });

  it("JSON は空白を畳まず、複数段落のまま（snippetBodyText の 1 行にしない）", () => {
    const text = snippetInsertText(JSON.stringify(docOf("一", "二", "三")));

    expect(text).toBe("一\n二\n三");
    expect(snippetBodyText(JSON.stringify(docOf("一", "二", "三")))).not.toBe(
      text,
    );
  });

  it("平文と HTML は snippetBodyText（ごみ箱・戻す側）と同じ読み", () => {
    for (const { raw } of STRING_BODIES) {
      const expected = snippetBodyText(raw);
      if (!expected) continue;
      expect(snippetInsertText(raw)).toBe(expected);
    }
  });

  it("平文は文字をそのまま持つ（Markdown として読まない）", () => {
    expect(snippetInsertText("[注]: 本文\n\n* 点\n  字下げ")).toBe(
      "[注]: 本文\n\n* 点\n  字下げ",
    );
  });

  it("空の本文は空文字", () => {
    expect(snippetInsertText("")).toBe("");
    expect(snippetInsertText(null)).toBe("");
    expect(snippetInsertText(undefined)).toBe("");
  });

  it("読めない本文（詳細欄の schema に無い node）は null", () => {
    expect(snippetInsertText(JSON.stringify(UNREADABLE_DOC))).toBeNull();
  });

  it("「{」で始まっても doc でない JSON は平文として読む", () => {
    expect(snippetInsertText('{"a":1}')).toBe('{"a":1}');
  });
});

describe("snippetInsertText: 「読めない」の判定は、詳細欄の readDetailContent と一致する", () => {
  const json = (value: unknown) => JSON.stringify(value);
  // 第 2 要素が期待（読める）。表が一方向に偏っていないことも固定する。
  const CASES: Array<[string, string | null | undefined, boolean]> = [
    ["読める doc", json(docOf("一", "", "三")), true],
    ["全記法の doc", json(NOTATION_DOC), true],
    ["空の doc（content なし）", json({ type: "doc" }), true],
    ["空の doc（content: []）", json({ type: "doc", content: [] }), true],
    ["schema に無い node を含む doc", json(UNREADABLE_DOC), false],
    [
      "schema に無い mark を含む doc",
      json({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "未来", marks: [{ type: "futureMark" }] },
            ],
          },
        ],
      }),
      false,
    ],
    [
      "型は既知だが並びが不正な doc（doc 直下に text）",
      json({ type: "doc", content: [{ type: "text", text: "裸" }] }),
      false,
    ],
    [
      "型は既知だが並びが不正な doc（段落の中に段落）",
      json({
        type: "doc",
        content: [{ type: "paragraph", content: [para("入れ子")] }],
      }),
      false,
    ],
    ["doc でない JSON（別の type）", json({ type: "paragraph" }), true],
    ["doc でない JSON オブジェクト", '{"a":1}', true],
    ["空の JSON オブジェクト", "{}", true],
    ["壊れた JSON", '{"type":"doc","content":[', true],
    ["平文", "一行目\n二行目", true],
    [
      "HTML",
      serializeSnippet(centralSchema().nodeFromJSON(docOf("一", "二"))),
      true,
    ],
    ["空文字列", "", true],
    ["null", null, true],
    ["undefined", undefined, true],
  ];

  for (const [name, raw, readable] of CASES) {
    it(`${name}: 読める＝${readable}（詳細欄と同じ）`, () => {
      expect(readDetailContent(raw).readable).toBe(readable);
      expect(snippetInsertText(raw) === null).toBe(!readable);
      // 判定だけでなく、読んだ本文も詳細欄と同じ。
      expect(readCheckedStoredBody(raw)).toEqual(readDetailContent(raw));
    });
  }
});

describe("snippetOneLine: picker の preview と検索の文字", () => {
  it("行を空白 1 つで結んだ 1 行", () => {
    expect(snippetOneLine(JSON.stringify(docOf("一", "二")))).toBe("一 二");
    expect(snippetOneLine("一\n二")).toBe("一 二");
  });

  it("読めない本文は空", () => {
    expect(snippetOneLine(JSON.stringify(UNREADABLE_DOC))).toBe("");
  });
});
