import { expect, it } from "vitest";
import { prosemirrorToSceneText } from "./prosemirror";
import {
  UnreadableSceneBodyError,
  withoutSceneBeats,
} from "./withoutSceneBeats";

const text = (value: string) => ({ type: "text", text: value });
const paragraph = (value: string) => ({
  type: "paragraph",
  content: [text(value)],
});
const beat = (value: string) => ({ type: "sceneBeat", content: [text(value)] });
const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });

it("入れ子のビートも外し、ビートから生成した本文と残りの節は変えない", async () => {
  const generated = (...content: unknown[]) => ({
    type: "generatedProseBlock",
    attrs: { beatId: "b" },
    content,
  });
  const result = await withoutSceneBeats(
    doc(
      beat("メモ1"),
      paragraph("前"),
      generated(beat("メモ2"), paragraph("生成文")),
      { type: "blockquote", content: [beat("メモ3"), paragraph("引用")] },
    ),
  );
  expect(JSON.parse(result)).toEqual(
    JSON.parse(
      doc(paragraph("前"), generated(paragraph("生成文")), {
        type: "blockquote",
        content: [paragraph("引用")],
      }),
    ),
  );
  expect(prosemirrorToSceneText(result)).toBe("前\n生成文\n引用\n");
});

it("ビートだけの本文は空になる", async () => {
  expect(
    prosemirrorToSceneText(await withoutSceneBeats(doc(beat("メモ")))),
  ).toBe("");
});

it.each([
  "",
  "{}",
  doc(paragraph("本文")),
  "sceneBeat と書いた平文",
  "{壊れた sceneBeat",
  "scene-beat と書いた平文",
  "<p>scene-beat と書いた本文</p>",
  '<div><p data-type="scene-beat">ビートでない段落</p></div>',
])("ビートの節が無い本文はそのまま返す: %s", async (content) => {
  expect(await withoutSceneBeats(content)).toBe(content);
});

it("本文に sceneBeat と書いてあっても文を消さない", async () => {
  const content = doc(paragraph("sceneBeat"));
  expect(await withoutSceneBeats(content)).toBe(content);
});

const htmlBeat = (content: string) =>
  `<div data-type="scene-beat" class="scene-beat">${content}</div>`;

it.each([
  ["前後の本文", `<p>前</p>${htmlBeat("メモ")}<p>後</p>`, "前\n後\n"],
  ["先頭", `${htmlBeat("メモ")}\n<p>後</p>`, "後\n"],
  ["先頭の後が文字", `${htmlBeat("メモ")}<b>後</b>`, "後\n"],
  ["ビートだけ", htmlBeat("メモ") + htmlBeat("メモ"), ""],
  [
    "入れ子のビートと div",
    `<p>前</p>${htmlBeat(`メモ<div>メモ</div>${htmlBeat("メモ")}メモ`)}<p>後</p>`,
    "前\n後\n",
  ],
  [
    "属性の順・引用符・大文字",
    `<p>前</p><DIV data-pov="a>b" class='scene-beat' DATA-TYPE = 'scene-beat' data-collapsed>メモ</DIV ><p>後</p>`,
    "前\n後\n",
  ],
  [
    "引用符の無い属性",
    "<p>前</p><div data-type=scene-beat>メモ</div><p>後</p>",
    "前\n後\n",
  ],
  [
    "生成した本文の中",
    `<div data-type="generated-prose-block">${htmlBeat("メモ")}<p>生成文</p></div>`,
    "生成文\n",
  ],
  [
    "コメントと script の中の閉じ",
    `<p>前</p>${htmlBeat("メモ<!-- > </div> -->メモ<script>'</div>'</script>メモ")}<p>後</p>`,
    "前\n後\n",
  ],
  [
    "HTML として読まない本文",
    `前\n\n${htmlBeat("メモ")}\n\n後`,
    "前\n\n\n\n後",
  ],
  [
    "ビートに関わらない閉じ忘れ",
    `${htmlBeat("メモ")}<p>後</p><div>末尾`,
    "後\n末尾",
  ],
])("HTML の本文からもビートを外す: %s", async (_, html, expected) => {
  expect(prosemirrorToSceneText(await withoutSceneBeats(html))).toBe(expected);
});

it.each([
  ["閉じ忘れ", '<p>前</p><div data-type="scene-beat">メモ<p>後</p>'],
  [
    "中の div の閉じ忘れ",
    '<div data-type="scene-beat">メモ<div>メモ</div><p>後</p>',
  ],
  [
    "外側の div の閉じで終わる",
    '<div data-type="generated-prose-block"><div data-type="scene-beat">メモ<p>生成文</p></div>',
  ],
  [
    "何段も外側の div の閉じで終わる",
    '<div><div><div data-type="scene-beat">メモ<p>後</p></div></div>',
  ],
  [
    "中の引用符が後ろの本文を飲む",
    '<p>前</p><div data-type="scene-beat">メモ<span title="a></span></div><p>本文</p><div class="scene-break">* * *</div><p>後</p>',
  ],
  [
    "data-type の引用符が壊れている",
    `<p>前</p><div data-type='"scene-beat" class="scene-beat">メモ</div><p>後</p>`,
  ],
  ["場面区切りの中", `<div class="scene-break">${htmlBeat("メモ")}</div>`],
  [
    "閉じタグに余分な字がある",
    '<p>前</p><div data-type="scene-beat">メモ</div x><p>後</p>',
  ],
  ["早い閉じ", `${htmlBeat("メモ")}メモ</div><p>後</p>`],
  ["閉じタグが途中で切れる", '<div data-type="scene-beat">メモ</div'],
  ["コメントが閉じない", `<div data-type="scene-beat">メモ<!-- </div>`],
  [
    "開きタグが前の引用符に飲まれる",
    `<p>前<span title="a>b</span></p>${htmlBeat("メモ")}`,
  ],
])("ビートの終わりを決められない HTML は断る: %s", async (_, html) => {
  await expect(withoutSceneBeats(html)).rejects.toBeInstanceOf(
    UnreadableSceneBodyError,
  );
});
