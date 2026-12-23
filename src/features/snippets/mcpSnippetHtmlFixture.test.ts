// @vitest-environment happy-dom
import { getSchema, type JSONContent } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import { storedBodyPreviewText } from "@/../electron/shared/readDomain/lib/storedBodyText";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { getEditorExtensions } from "@/features/editor/extensions";

const schema = getSchema(getEditorExtensions());
const authorship = {
  type: "authorship",
  attrs: {
    source: "ai",
    model: "MARK_MODEL",
    chatMessageId: "MARK_CHAT",
    traceId: "MARK_TRACE",
    timestamp: "MARK_TS",
  },
};
const link = { type: "link", attrs: { href: "https://example.invalid/a" } };
const markedDoc: JSONContent = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "太字", marks: [{ type: "bold" }, authorship] },
        { type: "hardBreak" },
        { type: "text", text: "斜体", marks: [{ type: "italic" }] },
      ],
    },
    {
      type: "paragraph",
      content: [{ type: "text", text: "参照", marks: [link] }],
    },
  ],
};

const text = (text: string, marks?: JSONContent["marks"]): JSONContent => ({
  type: "text",
  text,
  marks,
});
const p = (...content: JSONContent[]): JSONContent => ({
  type: "paragraph",
  content,
});
const doc = (...content: JSONContent[]): JSONContent => ({
  type: "doc",
  content,
});
const item = (value: string) => ({
  type: "listItem",
  content: [p(text(value))],
});

// 同じ 3 つ組を grimodex-mcp の reader_text.rs でも検査する。
const cases: [string, JSONContent, string, string][] = [
  [
    "出典付きの文書",
    markedDoc,
    '<p><strong><span data-authorship="ai" source="ai" timestamp="MARK_TS" model="MARK_MODEL" chatmessageid="MARK_CHAT" traceid="MARK_TRACE" manualoverride="false">太字</span></strong><br><em>斜体</em></p><p><a target="_blank" rel="noopener noreferrer" href="https://example.invalid/a">参照</a></p>',
    "太字\n斜体\n参照",
  ],
  [
    "段落と空段落",
    doc(p(text("前")), p(), p(text("後"))),
    "<p>前</p><p></p><p>後</p>",
    "前\n後",
  ],
  [
    "改行",
    doc(p(text("上"), { type: "hardBreak" }, text("下"))),
    "<p>上<br>下</p>",
    "上\n下",
  ],
  [
    "太字と斜体",
    doc(p(text("太", [{ type: "bold" }]), text("斜", [{ type: "italic" }]))),
    "<p><strong>太</strong><em>斜</em></p>",
    "太斜",
  ],
  [
    "下線と取消線",
    doc(
      p(text("下", [{ type: "underline" }]), text("消", [{ type: "strike" }])),
    ),
    "<p><u>下</u><s>消</s></p>",
    "下消",
  ],
  [
    "コード",
    doc(p(text("a & b", [{ type: "code" }]))),
    "<p><code>a &amp; b</code></p>",
    "a & b",
  ],
  [
    "リンク",
    doc(p(text("参照", [link]))),
    '<p><a target="_blank" rel="noopener noreferrer" href="https://example.invalid/a">参照</a></p>',
    "参照",
  ],
  [
    "見出し",
    doc(
      { type: "heading", attrs: { level: 2 }, content: [text("章")] },
      p(text("本文")),
    ),
    "<h2>章</h2><p>本文</p>",
    "章\n本文",
  ],
  [
    "箇条書き",
    doc({ type: "bulletList", content: [item("甲"), item("乙")] }),
    '<ul class="tight" data-tight="true"><li><p>甲</p></li><li><p>乙</p></li></ul>',
    "甲\n乙",
  ],
  [
    "番号付き",
    doc({ type: "orderedList", content: [item("一"), item("二")] }),
    '<ol class="tight" data-tight="true"><li><p>一</p></li><li><p>二</p></li></ol>',
    "一\n二",
  ],
  [
    "引用",
    doc({ type: "blockquote", content: [p(text("引用"))] }, p(text("続き"))),
    "<blockquote><p>引用</p></blockquote><p>続き</p>",
    "引用\n続き",
  ],
  [
    "ルビ",
    doc(p({ type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } })),
    '<p><ruby base="漢字" annotation="かんじ" data-base="漢字" data-annotation="かんじ">漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby></p>',
    "漢字",
  ],
  [
    "傍点",
    doc(p(text("強調", [{ type: "emphasisDots" }]))),
    '<p><span class="emphasis-dots">強調</span></p>',
    "強調",
  ],
  [
    "実体参照",
    doc(p(text("A & B < C > D\u00a0E"))),
    "<p>A &amp; B &lt; C &gt; D&nbsp;E</p>",
    "A & B < C > D\u00a0E",
  ],
  [
    "出典",
    doc(p(text("記録", [authorship]))),
    '<p><span data-authorship="ai" source="ai" timestamp="MARK_TS" model="MARK_MODEL" chatmessageid="MARK_CHAT" traceid="MARK_TRACE" manualoverride="false">記録</span></p>',
    "記録",
  ],
];

describe("MCP 断片の保存 HTML と本文の原本", () => {
  it.each(cases)("%s", (_name, input, html, body) => {
    expect(serializeSnippet(schema.nodeFromJSON(input))).toBe(html);
    expect(storedBodyPreviewText(html).trim()).toBe(body);
  });
});
