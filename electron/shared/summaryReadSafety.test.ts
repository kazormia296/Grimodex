import { readFileSync } from "node:fs";
import { assert, it } from "vitest";
import { isReadableStoredSummary } from "./summaryReadSafety.js";

const fixture = new URL(
  "../../src-tauri/crates/grimodex-core/tests/fixtures/summary_read_safety.json",
  import.meta.url,
);
const { cases } = JSON.parse(readFileSync(fixture, "utf8")) as {
  cases: { name: string; stored: string | null; readable: boolean }[];
};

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
