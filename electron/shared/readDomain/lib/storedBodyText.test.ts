import { describe, expect, it } from "vitest";

import { prosemirrorToText } from "./prosemirror.js";
import {
  isStoredBodyHtml,
  storedBodyPreviewText,
  STORED_HTML_START,
} from "./storedBodyText.js";

const doc = (...paragraphs: string[]): string =>
  JSON.stringify({
    type: "doc",
    content: paragraphs.map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    })),
  });

/** ruby・hardBreak・mention・heading・list を含む doc の JSON（text node の割れ方も含む）。 */
const RICH_DOC = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "heading",
      attrs: { level: 2 },
      content: [{ type: "text", text: "見出し" }],
    },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "前" },
        { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
        { type: "text", text: "後" },
        { type: "hardBreak" },
        { type: "mention", attrs: { id: "e2", label: "人物" } },
        { type: "text", text: "太字", marks: [{ type: "bold" }] },
      ],
    },
    {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "一" }] },
          ],
        },
        {
          type: "listItem",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "二" }] },
          ],
        },
      ],
    },
  ],
});

describe("storedBodyPreviewText: a doc JSON is read exactly as before (prosemirrorToText)", () => {
  const cases: Array<[string, string]> = [
    ["a plain doc", doc("一行目", "二行目")],
    ["a doc with ruby, hardBreak, mention, heading and list", RICH_DOC],
    ["a doc with leading and trailing whitespace", `\n  ${doc("本文")}  \n`],
    ["an empty doc", JSON.stringify({ type: "doc" })],
    [
      "a doc with an empty content",
      JSON.stringify({ type: "doc", content: [] }),
    ],
    // The text of a doc is never read as HTML: its tags and entities stay as they are.
    ["a doc whose text looks like HTML", doc("<b>x</b> &amp; <p>y</p>")],
    // A doc that cannot be read still gives what it gave (the raw string).
    ["a doc with a content that is not a list", `{"type":"doc","content":"x"}`],
    ["a doc with a null child", `{"type":"doc","content":[null]}`],
  ];

  it.each(cases)("%s", (_name, raw) => {
    expect(storedBodyPreviewText(raw)).toBe(prosemirrorToText(raw));
  });

  it("gives the exact text of a plain doc and of a rich doc", () => {
    expect(storedBodyPreviewText(doc("一行目", "二行目"))).toBe(
      "一行目\n二行目\n",
    );
    // ruby, hardBreak and mention have no text in a doc JSON, so they are dropped as before.
    expect(storedBodyPreviewText(RICH_DOC)).toBe("見出し\n前後太字\n一\n二\n");
  });

  it("does not turn the text of a doc into HTML text", () => {
    expect(storedBodyPreviewText(doc("<b>x</b> &amp; <p>y</p>"))).toBe(
      "<b>x</b> &amp; <p>y</p>\n",
    );
  });
});

describe("storedBodyPreviewText: a plain text is given as it is", () => {
  it("keeps every line break, a CRLF and the blank lines", () => {
    expect(storedBodyPreviewText("一行目\n二行目")).toBe("一行目\n二行目");
    expect(storedBodyPreviewText("a\r\nb\r\n\r\nc")).toBe("a\r\nb\r\n\r\nc");
    expect(storedBodyPreviewText("[注]: 出典\n本文")).toBe("[注]: 出典\n本文");
  });

  it.each([
    "2024",
    "true",
    "null",
    "false",
    `"quoted"`,
    `{"a":1}`,
    `{"type":"paragraph"}`,
    "[1]",
    "[]",
    "{hello",
    "{{x}}",
    "  {} ",
  ])("keeps %j, which only looks like JSON, as it is", (raw) => {
    expect(storedBodyPreviewText(raw)).toBe(raw);
  });

  it.each([
    "<span>x</span>",
    "<span の書き方と mention の違い",
    "<span の書き方：mention = 言及",
    '<span class="mentioned">mention</span>',
    "<P>x</P>",
    "<p",
    "<pp>x</pp>",
    "<h7>x</h7>",
    "<hr",
    " <p>x</p>",
    "\n<p>x</p>",
    "x <p>y</p>",
  ])("does not read %j as HTML, as the renderer does not", (raw) => {
    expect(storedBodyPreviewText(raw)).toBe(raw);
  });

  it("is empty for an empty body", () => {
    expect(storedBodyPreviewText("")).toBe("");
    expect(storedBodyPreviewText(null)).toBe("");
    expect(storedBodyPreviewText(undefined)).toBe("");
    // The renderer reads "{}" as an empty body (it did give "" here before, too).
    expect(storedBodyPreviewText("{}")).toBe("");
  });

  it("does not trim a body of white space only (the caller folds it)", () => {
    expect(storedBodyPreviewText("  \n ")).toBe("  \n ");
  });
});

describe("storedBodyPreviewText: a stored HTML is read as its text", () => {
  const html = (raw: string): string => storedBodyPreviewText(raw);

  it("ends a paragraph, a heading and a list item with a line break", () => {
    expect(html("<p>一行目</p><p>二行目</p>")).toBe("一行目\n二行目\n");
    expect(html("<h2>見出し</h2><p>本文</p>")).toBe("見出し\n本文\n");
    expect(html("<ul><li><p>一</p></li><li><p>二</p></li></ul>")).toBe(
      "一\n二\n",
    );
    expect(html("<ol><li>一</li><li>二</li></ol>")).toBe("一\n二\n");
    expect(html("<blockquote><p>引用</p></blockquote><p>後</p>")).toBe(
      "引用\n後\n",
    );
    expect(html("<div>a</div><div>b</div>")).toBe("a\nb\n");
    expect(html("<p>a</p>\n<p>b</p>")).toBe("a\n\nb\n");
  });

  it("makes a line break of <br> in each of its spellings, and of <hr>", () => {
    expect(html("<p>a<br>b</p>")).toBe("a\nb\n");
    expect(html("<p>a<br/>b<br />c</p>")).toBe("a\nb\nc\n");
    // The end of a block does not add a second line break after one.
    expect(html(`<p>a<br class="ProseMirror-trailingBreak"></p>`)).toBe("a\n");
    expect(html("<p>a<br><br>b</p>")).toBe("a\n\nb\n");
    expect(html("<p>a</p><hr><p>b</p>")).toBe("a\nb\n");
    expect(html("<hr>文")).toBe("\n文");
  });

  it("separates the cells and the rows of a table", () => {
    expect(
      html(
        "<table><tbody><tr><th><p>見出し</p></th><td><p>升目</p></td></tr><tr><td>x</td><td>y</td></tr></tbody></table>",
      ),
    ).toBe("見出し\n升目\nx\ny\n");
  });

  it("keeps the base of a ruby and drops its <rt> and <rp> with their content", () => {
    expect(
      html(
        `<p>前<ruby data-base="漢字" data-annotation="かんじ">漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>後</p>`,
      ),
    ).toBe("前漢字後\n");
    // A ruby with no data-base (the editor never writes one) drops them too; the renderer's
    // reading keeps the annotation of such a ruby (snippetPreviewParity.test.ts pins the difference).
    expect(
      html("<p><ruby>漢字<rp>(</rp><rt>かん</rt><rp>)</rp></ruby></p>"),
    ).toBe("漢字\n");
    // The end tag of an <rt> is optional: the end of the ruby or of the paragraph ends it.
    expect(html(`<p><ruby data-base="a">a<rt>b</ruby>c</p>`)).toBe("ac\n");
    expect(html("<p><ruby>a<rt>b</p><p>c</p>")).toBe("a\nc\n");
    // An <rt> that is never closed drops the rest of the body, and does not throw.
    expect(html("<p>a<rt>b")).toBe("a");
  });

  it("解決した名前だけを言及の位置に置く", () => {
    expect(
      html(
        `<p><span class="mention" data-entry-id="e2" data-role="mentioned">@人物</span>が来た</p>`,
      ),
    ).toBe("が来た\n");
    const names = { codex: new Map([["e2", "現在名"]]), scene: new Map() };
    expect(
      storedBodyPreviewText(
        '<span data-label="A>B" data-type="mention" data-id="e2">旧</span>',
        names,
      ),
    ).toBe("@現在名");
    expect(
      storedBodyPreviewText('<span data-entry-id="e2" data-label="旧'),
    ).toBe("");
    for (const [span, expected] of [
      ['<span DATA-TYPE="mention" DATA-ID="e2">旧</span>', "@現在名"],
      ['<span DATA-ENTRY-ID="other">旧</span>', ""],
      [
        '<span data-type="mention" data-id="e2" data-label="x>y">旧</span>',
        "@現在名",
      ],
      ['<span data-entry-id="e2" data-kind="unknown">旧</span>', ""],
      ['<span data-entry-id="other" data-id="e2">旧</span>', ""],
      ['<span class="mention" data-label=\'data-id="e2"\'>旧</span>', ""],
      ['<span class="mention" data-entry-id="e2">旧', ""],
    ]) {
      expect(storedBodyPreviewText(`<p>${span}</p>`, names).trim()).toBe(
        expected,
      );
    }
  });

  it("平文の mention と言及のノードを区別する", () => {
    for (const raw of ["[メモ] mention の説明 ", "{メモ} mention と \\u0061"]) {
      expect(storedBodyPreviewText(raw)).toBe(raw);
    }
    for (const raw of [
      '{"type":"doc","content":[{"type":"mention","attrs":{"label":"旧"}}',
      String.raw`[{"t\u0079pe" : "m\u0065ntion","attrs":{"label":"旧"}}`,
      '[{"type":"mention","attrs":{"label":"旧"}}]',
      '\uFEFF{"type":"doc","content":[{"type":"mention","attrs":{"label":"旧"}}]}',
    ]) {
      expect(storedBodyPreviewText(raw)).toBe("");
    }
  });

  it("keeps the text inside the inline tags and drops the tags", () => {
    expect(
      html(
        `<p><strong>太</strong><em>斜</em><s>消</s><a href="https://example.com/?a=1&amp;b=2" target="_blank">リンク</a><span data-tcy="true">12</span></p>`,
      ),
    ).toBe("太斜消リンク12\n");
    expect(html(`<pre><code>line1\n  line2</code></pre>`)).toBe(
      "line1\n  line2\n",
    );
  });

  it("drops the scene break, which a doc JSON gives no text for either", () => {
    expect(html(`<p>a</p><div class="scene-break">* * *</div><p>b</p>`)).toBe(
      "a\nb\n",
    );
  });

  it("gives back the character references, once", () => {
    expect(
      html(
        "<p>A &amp; B &lt;tag&gt; &quot;q&quot; &#39;s&#39; &apos;t&apos;</p>",
      ),
    ).toBe(`A & B <tag> "q" 's' 't'\n`);
    expect(html("<p>&nbsp;x&#160;y&#xA0;z</p>")).toBe(" x y z\n");
    expect(html("<p>&#12354;&#x3042;&#X3042;&#128512;</p>")).toBe(
      "あああ\u{1f600}\n",
    );
    // A reference is not read twice: &amp;lt; is the text "&lt;".
    expect(html("<p>&amp;lt; &amp;amp; &amp;#65;</p>")).toBe(
      "&lt; &amp; &#65;\n",
    );
    // Entities in the text are given back after the tags are dropped, not the other way round.
    expect(html("<p>&lt;p&gt;x&lt;/p&gt;</p>")).toBe("<p>x</p>\n");
  });

  it("leaves what is not a reference, and gives U+FFFD for a number that is no character", () => {
    expect(html("<p>&copy; &unknown; &amp &; &#; &#x; &#xZZ; & &</p>")).toBe(
      "&copy; &unknown; &amp &; &#; &#x; &#xZZ; & &\n",
    );
    expect(html("<p>&#0;&#x110000;&#xD800;&#99999999999;</p>")).toBe(
      "���&#99999999999;\n",
    );
  });

  it("does not read a '>' inside a quoted attribute value as the end of the tag", () => {
    expect(html(`<p><span data-x="a>b" title='c>d'>x</span>y</p>`)).toBe(
      "xy\n",
    );
    expect(
      html(
        `<p><ruby data-base="a" data-annotation="x>y">a<rp>(</rp><rt>x&gt;y</rt><rp>)</rp></ruby></p>`,
      ),
    ).toBe("a\n");
  });

  it("drops a comment, a doctype and the content of a script or a style", () => {
    expect(html("<p>a<!-- x > y -->b</p>")).toBe("ab\n");
    expect(html("<p>a<!---->b<!--->c</p>")).toBe("abc\n");
    expect(html("<p>a<!DOCTYPE html>b<?xml version='1.0'?>c</p>")).toBe(
      "abc\n",
    );
    expect(
      html(`<p>a</p><script>if (a<b) { x("</p>") }</script><p>b</p>`),
    ).toBe("a\nb\n");
    expect(html("<p>a</p><style>p > b { color: red }</style><p>b</p>")).toBe(
      "a\nb\n",
    );
    expect(html("<p>a</p><SCRIPT>x</SCRIPT><p>b</p>")).toBe("a\nb\n");
  });

  it("never throws, and keeps a '<' that does not open a tag", () => {
    expect(html("<p>1 < 2 and 3 <4</p>")).toBe("1 < 2 and 3 <4\n");
    expect(html("<p>a <<b>c</b></p>")).toBe("a <c\n");
    expect(html('<p>abc<span class="')).toBe("abc");
    expect(html("<p>abc</p")).toBe("abc");
    expect(html("<p>abc<")).toBe("abc<");
    expect(html("<p>abc</")).toBe("abc");
    expect(html("<p>abc<!--")).toBe("abc");
    expect(html("<p>abc<script>x")).toBe("abc");
    expect(html("<p/>x")).toBe("x");
    expect(html("<div\n>x</div\n>")).toBe("x\n");
    expect(html("<p>x</p></p></p>y")).toBe("x\ny");
  });
});

describe("storedBodyPreviewText: a huge or hostile body is read in linear time", () => {
  // No assertion on time: the size is what a quadratic scan could not survive, and the
  // exact result shows that every input was read to its end.
  const N = 100_000;
  const html = (raw: string): string => storedBodyPreviewText(`<p>${raw}`);

  it("many '<' that open nothing are text", () => {
    expect(html("<".repeat(N))).toBe("<".repeat(N));
    expect(html("< ".repeat(N / 2))).toBe("< ".repeat(N / 2));
    expect(html("<1".repeat(N / 2))).toBe("<1".repeat(N / 2));
  });

  it("a tag that is never closed drops the rest once", () => {
    expect(html("<a ".repeat(N / 3))).toBe("");
    expect(html("<a".repeat(N / 2))).toBe("");
    expect(html(`<a b="`.repeat(N / 6))).toBe("");
    expect(html("<a b='>".repeat(N / 7))).toBe("");
  });

  it("many closing-tag openers and comments that never close", () => {
    expect(html("</".repeat(N / 2))).toBe("");
    expect(html("<!--".repeat(N / 4))).toBe("");
    expect(html("<!".repeat(N / 2))).toBe("");
    expect(html("<rt>".repeat(N / 4))).toBe("");
    expect(html("<rp>a".repeat(N / 5))).toBe("");
    expect(html("<script>".repeat(N / 8))).toBe("");
    // A scene break that is never closed drops the rest, and still ends the line.
    expect(html("<div class=scene-break>".repeat(N / 23))).toBe("\n");
  });

  it("many tags, many references and a long text", () => {
    expect(html("<b>".repeat(N / 3) + "x")).toBe("x");
    expect(html("<br>".repeat(N / 4))).toBe("\n".repeat(N / 4));
    expect(html("<p>a</p>".repeat(N / 8))).toBe("a\n".repeat(N / 8));
    expect(html("&".repeat(N))).toBe("&".repeat(N));
    expect(html("&#".repeat(N / 2))).toBe("&#".repeat(N / 2));
    expect(html("&#1".repeat(N / 3))).toBe("&#1".repeat(N / 3));
    expect(html("&amp".repeat(N / 4))).toBe("&amp".repeat(N / 4));
    expect(html("&amp;".repeat(N / 5))).toBe("&".repeat(N / 5));
    expect(html("あ".repeat(N))).toBe("あ".repeat(N));
  });

  it("a long plain text and a long doc are not slowed either", () => {
    expect(storedBodyPreviewText("あ".repeat(N))).toBe("あ".repeat(N));
    expect(storedBodyPreviewText(doc("あ".repeat(N)))).toBe(
      `${"あ".repeat(N)}\n`,
    );
  });
});

describe("the start of a stored HTML (the renderer's STORED_HTML_START)", () => {
  const NAMES = [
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
  const AFTER = [" ", "\t", "\r", "\n", "\f", "/", ">"];

  it("is a block tag followed by a space, a slash or '>'", () => {
    for (const name of NAMES) {
      for (const after of AFTER) {
        expect(
          isStoredBodyHtml(`<${name}${after}x`),
          `<${name}${JSON.stringify(after)}`,
        ).toBe(true);
      }
    }
  });

  it("is not the other tags, an upper case tag, a name that goes on, or a start that is not '<'", () => {
    const negatives = [
      "<span>x",
      "<h0>x",
      "<h7>x",
      "<P>x",
      "<DIV>x",
      "<pp>",
      "<pre2>",
      "<p",
      "<hr",
      "<br>",
      "<li>x",
      "<table2>",
      " <p>x",
      "\n<p>x",
      "x<p>",
      "<",
      "",
      "<!--<p>-->",
    ];
    for (const raw of negatives)
      expect(isStoredBodyHtml(raw), JSON.stringify(raw)).toBe(false);
  });

  it("is the source the renderer has", () => {
    expect(STORED_HTML_START.source).toBe(
      String.raw`^<(?:p|h[1-6]|blockquote|ul|ol|pre|table|div|hr)[ \t\r\n\f/>]`,
    );
  });
});
