import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

function warning(language: string): string {
  const locale = JSON.parse(
    readFileSync(`src/locales/${language}.json`, "utf8"),
  );
  return locale.editor.sceneDetail.scopeApplyUnsetWarning;
}

it("uses the specified unset warning in both languages", () => {
  expect(warning("en")).toBe(
    "Once applied, a scene can't be set back to unset.",
  );
  expect(createHash("sha256").update(warning("ja")).digest("hex")).toBe(
    "ff4593a7c30d4325c2b054851e3cabc88403af229f06e78d4ef1e06144602736",
  );
});
