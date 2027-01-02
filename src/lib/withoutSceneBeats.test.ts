import { expect, it } from "vitest";
import { prosemirrorToSceneText } from "./prosemirror";
import { withoutSceneBeats } from "./withoutSceneBeats";

const text = (value: string) => ({ type: "text", text: value });
const paragraph = (value: string) => ({
  type: "paragraph",
  content: [text(value)],
});
const beat = (value: string) => ({ type: "sceneBeat", content: [text(value)] });
const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });

it("入れ子のビートも外し、ビートから生成した本文と残りの節は変えない", () => {
  const generated = (...content: unknown[]) => ({
    type: "generatedProseBlock",
    attrs: { beatId: "b" },
    content,
  });
  const result = withoutSceneBeats(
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

it("ビートだけの本文は空になる", () => {
  expect(prosemirrorToSceneText(withoutSceneBeats(doc(beat("メモ"))))).toBe("");
});

it.each([
  "",
  "{}",
  doc(paragraph("本文")),
  "sceneBeat と書いた平文",
  "{壊れた sceneBeat",
])("ビートの節が無い本文はそのまま返す: %s", (content) => {
  expect(withoutSceneBeats(content)).toBe(content);
});

it("本文に sceneBeat と書いてあっても文を消さない", () => {
  const content = doc(paragraph("sceneBeat"));
  expect(withoutSceneBeats(content)).toBe(content);
});
