// @vitest-environment happy-dom
/**
 * 断片の本文の文字（AI への preview）の、main／共有側の読みと renderer の読みの一致。
 *
 * - 共有側：`storedBodyPreviewText`（electron/shared/readDomain/lib/storedBodyText.ts。
 *   文字列だけで動き、@tiptap も DOM も使わない）
 * - renderer：`snippetBodyText`（ごみ箱への退避・本文への挿入が使う。中央の schema で読む）
 *
 * 呼び手が空白を畳む（`\s+` → " "、trim）ので、畳んだ文字で比べる。HTML は手書きせず、
 * 断片の保存と同じ `serializeSnippet`（中央の schema の DOMSerializer）の出力を使う。
 * 一致しない形は「既知の差」に、両側の値を固定して理由を書く。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";
import { isStoredHtml } from "@/features/editor/document/readStoredBody";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { snippetBodyText } from "@/features/trash-bin/snippetBodyText";
import {
  NOTATION_DOC,
  PLAIN_BODIES,
  SINGLE_NOTATION_DOCS,
  STRING_BODIES,
} from "@/test-utils/detailNotationFixture";
import {
  isStoredBodyHtml,
  storedBodyPreviewText,
  STORED_HTML_START,
} from "@/../electron/shared/readDomain/lib/storedBodyText";

const editor = new Editor({ extensions: getEditorExtensions() });
afterAll(() => editor.destroy());

const fold = (text: string): string => text.replace(/\s+/g, " ").trim();
const names = { codex: new Map([["e2", "人物"]]), scene: new Map() };

/** 断片の詳細欄が保存する HTML（中央の schema の出力）。 */
function savedHtml(json: JSONContent): string {
  editor.commands.setContent(json, { emitUpdate: false });
  return serializeSnippet(editor.state.doc);
}

const text = (value: string, marks?: JSONContent["marks"]): JSONContent => ({
  type: "text",
  text: value,
  ...(marks && { marks }),
});
const paragraph = (...content: JSONContent[]): JSONContent => ({
  type: "paragraph",
  content,
});
const doc = (...content: JSONContent[]): JSONContent => ({
  type: "doc",
  content,
});
const RUBY: JSONContent = {
  type: "ruby",
  attrs: { base: "漢字", annotation: "かんじ" },
};
const MENTION: JSONContent = {
  type: "mention",
  attrs: { id: "e2", label: "人物" },
};

/** 両側が同じ畳んだ文字を返すこと。 */
function expectSame(raw: string | null | undefined): void {
  expect(fold(storedBodyPreviewText(raw, names)), String(raw)).toBe(
    fold(snippetBodyText(raw)),
  );
}

describe("HTML の判定は renderer の isStoredHtml と同じ", () => {
  it("renderer の STORED_HTML_START と、写した正規表現の文字が同じ", () => {
    // vitest は repo の root で走る（happy-dom の import.meta.url は file URL でない）。
    const source = readFileSync(
      path.resolve(
        process.cwd(),
        "src/features/editor/document/readStoredBody.ts",
      ),
      "utf8",
    );
    const literal = /STORED_HTML_START =\s*(\/\^[^\n]*\/);/u.exec(source)?.[1];
    expect(literal).toBeDefined();
    const unescape = (s: string): string => s.replace(/\\\//gu, "/");
    expect(unescape(String(STORED_HTML_START))).toBe(unescape(literal!));
  });

  it("全ての block 名 × 全ての終端文字、否定例で判定が一致する", () => {
    const names = [
      "p",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "blockquote",
      "ul",
      "ol",
      "pre",
      "table",
      "div",
      "hr",
    ];
    const after = [" ", "\t", "\r", "\n", "\f", "/", ">"];
    const others = [
      "span",
      "h0",
      "h7",
      "P",
      "DIV",
      "pp",
      "pre2",
      "li",
      "br",
      "table2",
      "img",
      "a",
    ];
    const samples = [
      ...names.flatMap((n) => after.map((a) => `<${n}${a}x`)),
      ...[...names, ...others].flatMap((n) => [`<${n}`, `<${n}>`, `<${n}x>`]),
      ...others.flatMap((n) => after.map((a) => `<${n}${a}x`)),
      " <p>x",
      "\n<p>x",
      "x<p>",
      "<",
      "",
      "<!--<p>-->",
    ];
    for (const sample of samples) {
      expect(isStoredBodyHtml(sample), JSON.stringify(sample)).toBe(
        isStoredHtml(sample),
      );
    }
  });
});

describe("doc の JSON（text node が 1 つの段落）", () => {
  const cases: Array<[string, JSONContent]> = [
    ["段落", doc(paragraph(text("一行目")), paragraph(text("二行目")))],
    [
      "見出しと list",
      doc(
        { type: "heading", attrs: { level: 2 }, content: [text("見出し")] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [paragraph(text("一"))] },
            { type: "listItem", content: [paragraph(text("二"))] },
          ],
        },
      ),
    ],
    [
      "空の段落を含む",
      doc(paragraph(text("前")), { type: "paragraph" }, paragraph(text("後"))),
    ],
    ["HTML に見える文字", doc(paragraph(text("<b>x</b> &amp; <p>")))],
  ];

  it.each(cases)("%s", (_name, json) => {
    expectSame(JSON.stringify(json));
    expectSame(`\n ${JSON.stringify(json)} \n`);
  });
});

describe("断片が保存する HTML（中央の schema の出力）", () => {
  it.each(SINGLE_NOTATION_DOCS)("%s", (_name, json) => {
    expectSame(savedHtml(json));
  });

  it("全記法を含む本文", () => {
    const html = savedHtml(NOTATION_DOC);
    expectSame(html);
    // 両側が空や生の HTML で一致していないことの確認。
    const shared = fold(storedBodyPreviewText(html, names));
    expect(shared).toContain(
      "大事な本文の一段落目。漢字傍点の文12@人物意味の語",
    );
    expect(shared).toContain(
      "ビートの指示 生成した本文 改行の前 改行の後 末尾の段落",
    );
    for (const gone of ["<", ">", "かんじ", "(", "* * *"]) {
      expect(shared, gone).not.toContain(gone);
    }
  });

  const cases: Array<[string, JSONContent]> = [
    [
      "段落が複数",
      doc(
        paragraph(text("一行目")),
        paragraph(text("二行目")),
        paragraph(text("三行目")),
      ),
    ],
    [
      "hardBreak",
      doc(paragraph(text("前"), { type: "hardBreak" }, text("後"))),
    ],
    ["ruby は base だけ", doc(paragraph(text("前"), RUBY, text("後")))],
    ["mention は @名", doc(paragraph(MENTION, text("が来た")))],
    [
      "見出し・list・引用",
      doc(
        { type: "heading", attrs: { level: 1 }, content: [text("大見出し")] },
        {
          type: "orderedList",
          content: [{ type: "listItem", content: [paragraph(text("一"))] }],
        },
        { type: "blockquote", content: [paragraph(text("引用"))] },
        paragraph(text("末尾")),
      ),
    ],
    [
      "code block",
      doc(
        { type: "codeBlock", content: [text("a < b\n\n  c && d")] },
        paragraph(text("後")),
      ),
    ],
    ["実体参照になる文字", doc(paragraph(text(`A & B <tag> "q" 's' \u00a0x`)))],
    [
      "mark の入れ子",
      doc(
        paragraph(
          text("太字", [{ type: "bold" }]),
          text("斜体", [{ type: "italic" }]),
          text("下線", [{ type: "underline" }]),
          text("参照", [
            {
              type: "link",
              attrs: { href: "https://example.invalid/?a=1&b=2" },
            },
          ]),
        ),
      ),
    ],
    [
      "表",
      doc(
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [paragraph(text("見出し"))] },
                { type: "tableCell", content: [paragraph(text("升目"))] },
              ],
            },
          ],
        },
        paragraph(text("表の後")),
      ),
    ],
    [
      "シーン区切り",
      doc(paragraph(text("前")), { type: "sceneBreak" }, paragraph(text("後"))),
    ],
    [
      "水平線",
      doc(
        paragraph(text("前")),
        { type: "horizontalRule" },
        paragraph(text("後")),
      ),
    ],
    ["空の本文", doc(paragraph())],
  ];

  it.each(cases)("%s", (_name, json) => {
    expectSame(savedHtml(json));
  });

  it.each(STRING_BODIES)("手書きの HTML：$name", ({ raw }) => {
    expectSame(raw);
  });

  it("ruby の annotation と括弧は、本文に出ない", () => {
    const html = savedHtml(doc(paragraph(text("前"), RUBY, text("後"))));
    expect(html).toContain("<rt>かんじ</rt>");
    expect(fold(storedBodyPreviewText(html))).toBe("前漢字後");
  });

  it("保存した言及は項目の現在名と場面の今の題を使う", () => {
    const html = savedHtml(
      doc(
        paragraph(
          MENTION,
          { type: "mention", attrs: { id: "s", kind: "scene", label: "旧題" } },
          { type: "mention", attrs: { id: "other", label: "別作品" } },
          text("が来た"),
        ),
      ),
    );
    expect(html).toBe(
      readFileSync(
        "src/features/snippets/mentionSnippet.fixture.html",
        "utf8",
      ).trimEnd(),
    );
    expect(fold(storedBodyPreviewText(html))).toBe("が来た");
    expect(
      fold(
        storedBodyPreviewText(html, {
          codex: new Map([["e2", "現在名"]]),
          scene: new Map([["s", "今の題"]]),
        }),
      ),
    ).toBe("@現在名@今の題が来た");
  });
});

describe("平文と、JSON に見える平文", () => {
  it.each(PLAIN_BODIES)("$name", ({ raw }) => {
    expectSame(raw);
  });

  it.each([
    "2024",
    "true",
    "false",
    "null",
    `"quoted"`,
    `{"a":1}`,
    "[1]",
    "{}",
    "{hello",
    "<span>x</span>",
    "<P>x</P>",
    " <p>x</p>",
    "\n<p>x</p>",
    "一行目\r\n二行目\r\n",
    "",
    "   ",
    "\n\n",
    null,
    undefined,
  ])("%j", (raw) => {
    expectSame(raw);
  });
});

describe("既知の差（JSON の doc の読みは、共有側が今までのまま）", () => {
  // renderer の JSON の読みは extractPlainText（text node を空白でつなぐ）。共有側は
  // prosemirrorToText（段落の中は詰める）。search_snippets の preview の JSON の形は
  // golden が固定していて変えない（B4）ので、割れた text node の所は差になる。
  // どちらも ruby・mention・hardBreak は文字にしない（JSON の doc には text が無い）。
  it("mark で割れた text node、ruby・hardBreak をはさむ text node は、renderer だけ空白が入る", () => {
    const split = JSON.stringify(
      doc(
        paragraph(text("前"), text("太字", [{ type: "bold" }]), text("後")),
        paragraph(text("甲"), RUBY, text("乙")),
        paragraph(text("上"), { type: "hardBreak" }, text("下")),
      ),
    );
    expect(fold(storedBodyPreviewText(split))).toBe("前太字後 甲乙 上下");
    expect(fold(snippetBodyText(split))).toBe("前 太字 後 甲 乙 上 下");
  });
});

describe("既知の差（editor が書かない HTML）", () => {
  // renderer の ruby の parse は `ruby[data-base]` だけ。data-base の無い <ruby> は
  // 普通の要素として読まれ、<rt>・<rp> の文字も本文に残る。editor の保存は必ず
  // data-base を付ける（上の「ルビ」の試験）ので、実データには出ない形。共有側は
  // 依頼どおり <rt>・<rp> を中身ごと落とす。
  it("data-base の無い <ruby> は、renderer だけ annotation と括弧が残る", () => {
    const html = "<p><ruby>漢字<rp>(</rp><rt>かん</rt><rp>)</rp></ruby></p>";
    expect(fold(storedBodyPreviewText(html))).toBe("漢字");
    expect(fold(snippetBodyText(html))).toBe("漢字(かん)");
  });
});
