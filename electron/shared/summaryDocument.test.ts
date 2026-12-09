import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import {
  isSummaryDocument,
  summaryDocFromPlain,
  summaryPlain,
  summaryPlainOrNull,
} from "./summaryDocument.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(
  here,
  "../../src-tauri/crates/grimodex-core/tests/fixtures/summary_document_cases.json",
);
const cases = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  plainToDoc: { name: string; plain: string; doc: string }[];
  docToPlain: { name: string; value: string; plain: string }[];
  isDocument: { name: string; value: string; expected: boolean }[];
};

it.each(cases.plainToDoc)("plainToDoc: $name", ({ plain, doc }) => {
  const actual = summaryDocFromPlain(plain);
  expect(actual).toBe(doc);
  expect(summaryPlain(actual)).toBe(plain);
});

it.each(cases.docToPlain)("docToPlain: $name", ({ value, plain }) => {
  expect(summaryPlain(value)).toBe(plain);
});

it.each(cases.isDocument)("isDocument: $name", ({ value, expected }) => {
  expect(isSummaryDocument(value)).toBe(expected);
  if (!expected) expect(summaryPlain(value)).toBe(value);
});

it("keeps null distinct from empty text", () => {
  expect(summaryPlainOrNull(null)).toBeNull();
  expect(summaryPlainOrNull("")).toBe("");
  expect(summaryPlainOrNull(summaryDocFromPlain(""))).toBe("");
  expect(summaryPlainOrNull(summaryDocFromPlain("テストの本文"))).toBe(
    "テストの本文",
  );
});
