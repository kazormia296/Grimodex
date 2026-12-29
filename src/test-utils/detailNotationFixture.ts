/**
 * 詳細欄（Codex・年表・Phase・断片の小さい編集欄）の試験が使う、中央のエディタの
 * 全記法を含む本文。
 */
import { getSchema } from "@tiptap/core";
import type { Editor, JSONContent } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";

/** 本文の先頭の文。試験はこの直前（位置 1）に打つ。 */
export const FIRST_TEXT = "大事な本文の一段落目。";
export const TYPED = "追";

const text = (value: string, marks?: JSONContent["marks"]): JSONContent => ({
  type: "text",
  text: value,
  ...(marks && { marks }),
});
const paragraph = (
  content: JSONContent[],
  attrs?: Record<string, unknown>,
): JSONContent => ({ type: "paragraph", ...(attrs && { attrs }), content });
const doc = (...content: JSONContent[]): JSONContent => ({
  type: "doc",
  content,
});
const lead = paragraph([text(FIRST_TEXT)]);

export const RUBY_NODE: JSONContent = {
  type: "ruby",
  attrs: { base: "漢字", annotation: "かんじ" },
};

const table: JSONContent = {
  type: "table",
  content: [
    {
      type: "tableRow",
      content: [
        { type: "tableHeader", content: [paragraph([text("見出し")])] },
        {
          type: "tableCell",
          attrs: { lintDisabled: ["*"] },
          content: [paragraph([text("升目")])],
        },
      ],
    },
  ],
};

export const SINGLE_NOTATION_DOCS: ReadonlyArray<[string, JSONContent]> = [
  ["ルビ", doc(lead, paragraph([RUBY_NODE, text("の段落")]))],
  [
    "傍点",
    doc(lead, paragraph([text("傍点の文", [{ type: "emphasisDots" }])])),
  ],
  ["縦中横", doc(lead, paragraph([text("12", [{ type: "tcy" }])]))],
  // StarterKit は段落でない末尾に空の段落を足すので、どの本文も段落で終える。
  ["表", doc(lead, table, paragraph([text("表の後")]))],
  [
    "Codex への言及",
    doc(
      lead,
      paragraph([{ type: "mention", attrs: { id: "e2", label: "人物" } }]),
    ),
  ],
];

export const NOTATION_DOC: JSONContent = doc(
  paragraph([
    text(FIRST_TEXT),
    RUBY_NODE,
    text("傍点の文", [{ type: "emphasisDots" }]),
    text("12", [{ type: "tcy" }]),
    { type: "mention", attrs: { id: "e2", label: "人物" } },
    text("意味の語", [
      {
        type: "codexSemanticLink",
        attrs: { entryId: "e2", label: "人物" },
      },
    ]),
    text("覚え書きの箇所", [
      {
        type: "comment",
        attrs: { text: "覚え書き", createdAt: "2026-01-01T00:00:00.000Z" },
      },
    ]),
    text("lint を外した語", [{ type: "lintDisable", attrs: { rules: ["*"] } }]),
    text("伏線", [
      {
        type: "foreshadowSetup",
        attrs: { setupId: "s1", foreshadowId: "f1", baseVersion: 1 },
      },
    ]),
    text("回収", [
      {
        type: "foreshadowPayoff",
        attrs: { foreshadowId: "f1", baseVersion: 2 },
      },
    ]),
    text("校閲の箇所", [
      { type: "peAnnotation", attrs: { annotationId: "a1" } },
    ]),
    text("AI の語", [{ type: "authorship", attrs: { source: "ai" } }]),
    text("参照", [
      { type: "link", attrs: { href: "https://example.invalid/page" } },
    ]),
  ]),
  paragraph([text("lint を外した段落")], {
    lintDisabled: ["ja-no-doubled-joshi"],
  }),
  {
    type: "heading",
    attrs: { level: 2, lintDisabled: ["*"] },
    content: [text("小見出し")],
  },
  {
    type: "blockquote",
    attrs: { lintDisabled: ["*"] },
    content: [paragraph([text("引用")])],
  },
  {
    type: "bulletList",
    attrs: { tight: true },
    content: [
      {
        type: "listItem",
        attrs: { lintDisabled: ["*"] },
        content: [paragraph([text("詰めた項目")])],
      },
    ],
  },
  {
    type: "orderedList",
    attrs: { tight: false },
    content: [
      { type: "listItem", content: [paragraph([text("詰めない項目")])] },
    ],
  },
  {
    type: "codeBlock",
    content: [text("一行目\n二行目")],
  },
  table,
  { type: "sceneBreak" },
  {
    type: "sceneBeat",
    attrs: { id: "beat-1", beatType: "dialogue" },
    content: [text("ビートの指示")],
  },
  {
    type: "generatedProseBlock",
    attrs: { beatId: "beat-1" },
    content: [paragraph([text("生成した本文")])],
  },
  paragraph([text("改行の前"), { type: "hardBreak" }, text("改行の後")]),
  { type: "horizontalRule" },
  paragraph([text("末尾の段落")]),
);

/** 詳細欄の schema に無い node を含む本文（読めない）。 */
export const UNREADABLE_DOC: JSONContent = doc(
  paragraph([text("未来の版で書いた大事な本文")]),
  { type: "futureBlock" },
);

export function centralSchema() {
  return getSchema(getEditorExtensions({ scene: false }));
}

/** 中央の schema で正規化する。schema に合わない本文は例外になる。 */
export function normalizeDoc(json: JSONContent): JSONContent {
  const node = centralSchema().nodeFromJSON(json);
  node.check();
  return node.toJSON() as JSONContent;
}

/** 試験が打った文字を除く（帰属の mark で別の text node になる分も消える）。 */
export function withoutTyped(json: JSONContent): JSONContent {
  const strip = (node: JSONContent): JSONContent | null => {
    if (node.type === "text") {
      const value = (node.text ?? "").split(TYPED).join("");
      return value ? { ...node, text: value } : null;
    }
    if (!node.content) return node;
    return {
      ...node,
      content: node.content
        .map(strip)
        .filter((child): child is JSONContent => child !== null),
    };
  };
  return strip(json)!;
}

/** 保存された JSON 文字列を、打った文字を除いて正規化する。 */
export function savedDoc(saved: string): JSONContent {
  return normalizeDoc(withoutTyped(JSON.parse(saved) as JSONContent));
}

/** 青空記法の変換は handleTextInput で走るので、1 文字ずつ打つ。 */
export function typeText(editor: Editor, value: string): void {
  for (const ch of value) {
    const view = editor.view;
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (handler) =>
      handler(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

/**
 * JSON でない本文のうち、Markdown として解釈すると崩れるか消えるもの。
 * `kept` は詳細欄で読んだ本文の JSON、`html` は断片が保存する HTML に残る部分。
 */
export const STRING_BODIES: ReadonlyArray<{
  name: string;
  raw: string;
  kept: string;
  html: string;
}> = [
  {
    name: "空行入りの code block を含む HTML",
    raw: "<p>前の段落</p><pre><code>一行目\n\n三行目</code></pre><p>後の段落</p>",
    kept: JSON.stringify("一行目\n\n三行目"),
    html: "<pre><code>一行目\n\n三行目</code></pre>",
  },
  {
    name: "平文の「[注]:」の行",
    raw: "前の行\n\n[注]: これは注です\n\n後の行",
    kept: "[注]: これは注です",
    html: "[注]: これは注です",
  },
  {
    name: "表を含む HTML",
    raw: "<p>前の段落</p><table><tbody><tr><td><p>升目</p></td></tr></tbody></table><p>後の段落</p>",
    kept: '"type":"tableCell"',
    html: '<td colspan="1" rowspan="1"><p>升目</p></td>',
  },
];

/** 編集欄の dom に、実際の keydown として Mod-z／Mod-y を送る。 */
export function pressHistoryKey(editor: Editor, key: "z" | "y"): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

/** 平文の本文と、その行（空の行は空の段落）。 */
export const PLAIN_BODIES: ReadonlyArray<{
  name: string;
  raw: string;
  lines: string[];
}> = [
  {
    name: "単独の改行の地の文",
    raw: "案は二つ。\n一つ目は雨の場面。\n二つ目は夜の場面。",
    lines: ["案は二つ。", "一つ目は雨の場面。", "二つ目は夜の場面。"],
  },
  {
    name: "空行区切り",
    raw: "一段目\n\n二段目\n\n\n三段目",
    lines: ["一段目", "", "二段目", "", "", "三段目"],
  },
  {
    name: "Markdown の記号",
    raw: "# 見出し\n- 項目\n\n**強調**",
    lines: ["# 見出し", "- 項目", "", "**強調**"],
  },
  {
    name: "独立した「[注]:」の行",
    raw: "前の行\n\n[注]: これは注です\n\n後の行",
    lines: ["前の行", "", "[注]: これは注です", "", "後の行"],
  },
  {
    name: "「<英字」を含む行",
    raw: "HP<MPの時は注意。\n<主人公>は逃げた。",
    lines: ["HP<MPの時は注意。", "<主人公>は逃げた。"],
  },
  {
    name: "字下げと連続する空白",
    raw: "　全角の字下げ\n  半角の字下げ\n\tタブ  二つの空白  \n   ",
    lines: ["　全角の字下げ", "  半角の字下げ", "\tタブ  二つの空白  ", "   "],
  },
  {
    name: "CRLF と CR",
    raw: "一行目\r\n二行目\r三行目\r\n",
    lines: ["一行目", "二行目", "三行目", ""],
  },
  {
    name: "{ で始まる壊れた JSON",
    raw: "{壊れた本文",
    lines: ["{壊れた本文"],
  },
  { name: "JSON の配列", raw: "[1]", lines: ["[1]"] },
  {
    name: "本文の doc でない JSON の object",
    raw: '{"名前":"灯","役割":"主人公"}',
    lines: ['{"名前":"灯","役割":"主人公"}'],
  },
  { name: "JSON として読める数", raw: "2026", lines: ["2026"] },
  { name: "JSON として読める真偽値", raw: "true", lines: ["true"] },
  {
    name: "block でない開きタグ",
    raw: "<pro>の話\n<br>改行",
    lines: ["<pro>の話", "<br>改行"],
  },
];

/** 本文の最上位の並び。段落は text node の列、段落でなければ node の名前。 */
export function lineShape(json: JSONContent): Array<string[] | string> {
  return (json.content ?? []).map((node) =>
    node.type === "paragraph"
      ? (node.content ?? []).map((child) => child.text ?? `(${child.type})`)
      : (node.type ?? ""),
  );
}

export const expectedShape = (lines: string[]): string[][] =>
  lines.map((line) => (line ? [line] : []));
