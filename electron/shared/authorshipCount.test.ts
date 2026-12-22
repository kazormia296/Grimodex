import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  authorshipTotal,
  countJsonOrPlain,
  type AuthorshipCounts,
} from "./authorshipCount.js";

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src-tauri/crates/grimodex-core/tests/fixtures/authorship_count_cases.json",
);
const { cases } = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  cases: { name: string; value: string; expected: AuthorshipCounts }[];
};

it.each(cases)("$name", ({ value, expected }) => {
  const counts = countJsonOrPlain(value);
  expect(counts).toEqual(expected);
  const { human, ai, unknown, unmarked } = expected;
  expect(authorshipTotal(counts)).toBe(human + ai + unknown + unmarked);
});
