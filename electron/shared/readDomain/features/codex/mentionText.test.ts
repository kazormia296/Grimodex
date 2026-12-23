import { expect, it } from "vitest";
import {
  collectMentionIds,
  collectMentionRefs,
  mentionText,
  type MentionNames,
} from "./mentionText.js";

it("項目への言及は許可された現在名だけを返す", () => {
  const names: MentionNames = {
    codex: new Map([["target", "現在名"]]),
    scene: new Map(),
  };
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
    // 場面の表が空なので、項目の名前は場面の言及に流用しない。
    { ...attrs, kind: "scene" },
    { ...attrs, kind: null },
    { ...attrs, kind: "項目の種類" },
  ]) {
    expect(mentionText(invalid, names)).toBe("");
  }
});

it("場面への言及は場面の今の題だけを返し、項目の名前を流用しない", () => {
  const names: MentionNames = {
    codex: new Map([["target", "項目名"]]),
    scene: new Map([
      ["scene", "今の題"],
      ["blank", ""],
    ]),
  };
  expect(
    mentionText({ kind: "scene", id: "scene", label: "旧題" }, names),
  ).toBe("@今の題");
  for (const invalid of [
    { kind: "scene", id: "target", label: "旧題" },
    { kind: "scene", id: "missing", label: "旧題" },
    { kind: "scene", id: "blank", label: "旧題" },
    { kind: "scene", id: "" },
    { kind: "scene", id: 42 },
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

it("項目と場面の言及を種類ごとに分けて集める", () => {
  expect(
    collectMentionRefs({
      type: "doc",
      content: [
        { type: "mention", attrs: { id: "c1" } },
        { type: "mention", attrs: { id: "s1", kind: "scene" } },
        { type: "mention", attrs: { id: "s1", kind: "scene" } },
        { type: "mention", attrs: { id: "x", kind: "未知" } },
        { type: "mention", attrs: { id: "c2", kind: "codex" } },
      ],
    }),
  ).toEqual({ codex: ["c1", "c2"], scene: ["s1"] });
});
