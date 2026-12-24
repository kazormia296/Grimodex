import { readFileSync } from "node:fs";
import { assert, expect, it } from "vitest";
import { summaryPlain } from "./summaryDocument.js";
import { isReadableStoredSummary, summaryForAi } from "./summaryReadSafety.js";

const fixture = new URL(
  "../../src-tauri/crates/grimodex-core/tests/fixtures/summary_read_safety.json",
  import.meta.url,
);
const { cases } = JSON.parse(readFileSync(fixture, "utf8")) as {
  cases: { name: string; stored: string | null; readable: boolean }[];
};

const aiCases = (
  JSON.parse(
    readFileSync(new URL("summary_for_ai_cases.json", fixture), "utf8"),
  ) as { cases: typeof cases }
).cases;

it.each(aiCases)(
  "保存値を平文化した文字列: $name",
  ({ name, stored, readable }) => {
    const expected: Record<string, string> = {
      "text-high": "\ud800",
      "text-low": "\udfff",
      "text-reverse": "\udc00\udbff",
      "duplicate-number": "",
      "duplicate-depth": "",
      pair: "😀",
      emoji: "😀",
      escaped: "\\ud800",
    };
    expect(summaryPlain(stored!)).toBe(
      expected[name] ??
        (readable ? stored : name.startsWith("timestamp") ? "ok" : ""),
    );
    expect(isReadableStoredSummary(stored)).toBe(!name.startsWith("key"));
  },
);

it.each([
  ["1e308", true],
  ["1e309", false],
  ["[".repeat(126) + "]".repeat(126), true],
  ["[".repeat(127) + "]".repeat(127), false],
  [JSON.stringify('"\\1e309' + "[".repeat(127)), true],
] as const)("重複キーの数値と深さの境界: %s", (value, readable) => {
  const doc = `{"type":"doc","content":${value},"content":[]}`;
  expect(summaryPlain(doc)).toBe("");
  expect(isReadableStoredSummary(doc)).toBe(true);
  expect(summaryForAi(doc)).toEqual({
    text: readable ? "" : null,
    unreadable: !readable,
  });
});

it.each([...aiCases, ...cases])(
  "AI へ渡す概要と可読性: $name",
  ({ stored, readable }) => {
    expect(summaryForAi(stored)).toStrictEqual({
      text: readable && stored !== null ? summaryPlain(stored) : null,
      unreadable: !readable,
    });
  },
);

it.each(cases)(
  "保存済みの概要の可読性を判定する: $name",
  ({ name, stored, readable }) => {
    assert(isReadableStoredSummary(stored) === readable, name);
  },
);

it("深い配列を持つ doc と末尾が欠けた JSON を区別する", () => {
  const nested = "[".repeat(10_000) + "]".repeat(10_000);
  const doc = `{"content": ${nested}, "type": "doc"}`;
  assert(!isReadableStoredSummary(doc));
  assert(isReadableStoredSummary(doc.slice(0, -1)));
});

it("未設定の概要は読める", () => {
  assert(isReadableStoredSummary(undefined));
});

it("共通の例に読める概要が10件以上と読めない概要の必須例がそろう", () => {
  assert(cases.filter((c) => c.readable).length >= 10);
  for (let i = 1; i <= 23; i++) {
    const name = `U${i}`;
    assert(
      cases.some((c) => c.name === name && !c.readable),
      name,
    );
  }
});

it("長い text の文書も走査できる", () => {
  const stored = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "あ".repeat(12_000_000) }],
      },
    ],
  });
  expect(summaryForAi(stored).unreadable).toBe(false);
});
