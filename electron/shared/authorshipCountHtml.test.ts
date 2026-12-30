import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { AuthorshipCounts } from "./authorshipCount.js";
import { countHtml, countJsonHtmlOrPlain } from "./authorshipCountHtml.js";

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src-tauri/crates/grimodex-core/tests/fixtures/authorship_count_html_cases.json",
);
const { cases } = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  cases: { name: string; value: string; expected: AuthorshipCounts }[];
};

it.each(cases)("$name", ({ name, value, expected }) => {
  const count = name.startsWith("html:") ? countHtml : countJsonHtmlOrPlain;
  expect(count(value)).toEqual(expected);
});

it("excludes scene-beat frame text while counting ordinary prose", () => {
  expect(
    countHtml(
      '<div data-type="scene-beat"><span data-authorship="ai">枠文</span></div><p><span data-authorship="human">本文</span></p>',
    ),
  ).toMatchObject({ human: 2, ai: 0, unmarked: 0 });
});
