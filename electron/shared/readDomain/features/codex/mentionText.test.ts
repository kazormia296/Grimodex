import { expect, it } from "vitest";
import { collectMentionIds, mentionText } from "./mentionText.js";

it("項目への言及は許可された現在名だけを返す", () => {
  const names = new Map([["target", "現在名"]]);
  const attrs = {
    id: "target",
    label: "旧名",
    summary: "概要",
    details: "詳細",
  };
  expect(mentionText(attrs, names)).toBe("@現在名");
  expect(mentionText({ kind: "codex", id: "target" }, names)).toBe("@現在名");
  for (const invalid of [
    null,
    "target",
    { label: "旧名" },
    { ...attrs, id: "missing" },
    { ...attrs, id: ["target"] },
    { ...attrs, kind: "scene" },
    { ...attrs, kind: null },
  ]) {
    expect(mentionText(invalid, names)).toBe("");
  }
});

it("深い文書でも表示順に項目の言及だけを集める", () => {
  const first = { type: "mention", attrs: { id: "first" } };
  let doc: unknown = { type: "mention", attrs: { id: "last", kind: "codex" } };
  for (let i = 0; i < 10000; i++) doc = { content: [doc] };
  expect(
    collectMentionIds({
      type: "doc",
      attrs: { ref: first },
      content: [
        first,
        null,
        { content: first },
        { type: "mention", attrs: { id: "scene-id", kind: "scene" } },
        { type: "mention", attrs: { id: 42 } },
        { type: "mention", attrs: { label: "旧名" } },
        doc,
      ],
    }),
  ).toEqual(["first", "last"]);
  expect(collectMentionIds(null)).toEqual([]);
});
