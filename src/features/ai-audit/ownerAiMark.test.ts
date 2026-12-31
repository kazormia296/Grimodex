import { describe, expect, it } from "vitest";
import type { UnplacedBeat } from "../editor/beat/unplacedBeatsStore";
import { ownerRowHasAiMark, type AiMarkOwnerTable } from "./ownerAiMark";

const ai = {
  type: "text",
  text: "合",
  marks: [{ type: "authorship", attrs: { source: "ai" } }],
};
const markedDoc = (text: object, type = "paragraph") =>
  JSON.stringify({ type: "doc", content: [{ type, content: [text] }] });
const cases: readonly [AiMarkOwnerTable, string][] = [
  ["tree_nodes", "content"],
  ["tree_nodes", "unplacedBeatsDoc"],
  ["codex_entries", "content"],
  ["codex_entries", "notes"],
  ["codex_entries", "summary"],
  ["codex_detail_values", "value"],
  ["codex_entry_phases", "contentOverride"],
  ["codex_entry_phases", "summaryOverride"],
  ["snippets", "content"],
  ["map_stickies", "body"],
];

describe("ownerRowHasAiMark", () => {
  it.each(cases)(
    "表の欄にある JSON の AI の印を見つける (%s.%s)",
    (table, field) => {
      expect(ownerRowHasAiMark(table, { [field]: markedDoc(ai) })).toBe(true);
    },
  );

  it("人と不明の印、印なし、平文、壊れた JSON、空の値は false", () => {
    const values = [
      markedDoc({
        ...ai,
        marks: [{ type: "authorship", attrs: { source: "human" } }],
      }),
      markedDoc({
        ...ai,
        marks: [{ type: "authorship", attrs: { source: "unknown" } }],
      }),
      markedDoc({ type: "text", text: "合" }),
      "合成",
      "{",
      "{}",
      "",
      undefined,
    ];
    for (const content of values) {
      expect(ownerRowHasAiMark("codex_entries", { content })).toBe(false);
    }
    expect(ownerRowHasAiMark("codex_entries", {})).toBe(false);
  });

  it("文字列にしていないオブジェクトと配列の AI の印を見つける", () => {
    expect(ownerRowHasAiMark("codex_entries", { content: ai })).toBe(true);
    expect(ownerRowHasAiMark("codex_entries", { content: [ai] })).toBe(true);
  });

  it.each([42, null])("数値と null は AI の印ではない (%s)", (content) => {
    expect(ownerRowHasAiMark("codex_entries", { content })).toBe(false);
  });

  it.each([
    '<div data-type="scene-beat"><span data-authorship="ai">改行<br>後</span></div>',
    '<div data-type="scene-beat"><span data-authorship=ai><span>傍点</span></span></div>',
  ])("scene-beat 内の HTML の AI 印も行選択に使う: %s", (content) => {
    expect(ownerRowHasAiMark("snippets", { content })).toBe(true);
  });

  it("HTML の AI の印は断片と付箋で読む", () => {
    const html = '<p><span data-authorship="ai">合成</span></p>';
    expect(ownerRowHasAiMark("snippets", { content: html })).toBe(true);
    expect(ownerRowHasAiMark("map_stickies", { body: html })).toBe(true);
    expect(ownerRowHasAiMark("tree_nodes", { content: html })).toBe(false);
    expect(ownerRowHasAiMark("codex_entries", { content: html })).toBe(false);
  });

  it("human の span と文字の無い ai の span は false", () => {
    expect(
      ownerRowHasAiMark("snippets", {
        content: '<span data-authorship="human">人</span>',
      }),
    ).toBe(false);
    expect(
      ownerRowHasAiMark("snippets", {
        content: '<span data-authorship="ai"></span>',
      }),
    ).toBe(false);
  });

  it("未配置ビートの配列と sceneBeat の中の印を見つける", () => {
    const beats: UnplacedBeat[] = [
      { id: "b", beatType: "free", pov: null, collapsed: false, content: [ai] },
    ];
    expect(
      ownerRowHasAiMark("tree_nodes", {
        unplacedBeatsDoc: JSON.stringify(beats),
      }),
    ).toBe(true);
    expect(
      ownerRowHasAiMark("tree_nodes", {
        content: JSON.stringify({
          type: "doc",
          content: [
            {
              type: "sceneBeat",
              content: [{ type: "paragraph", content: [ai] }],
            },
          ],
        }),
      }),
    ).toBe(true);
  });

  it("表に無い欄の印は数えない", () => {
    expect(ownerRowHasAiMark("tree_nodes", { title: markedDoc(ai) })).toBe(
      false,
    );
    expect(ownerRowHasAiMark("snippets", { contentSource: "ai" })).toBe(false);
  });
});
