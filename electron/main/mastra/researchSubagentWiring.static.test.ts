import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function referencesLoop(source: string) {
  return (
    source.includes("researchSubagentLoop") &&
    ts
      .preProcessFile(source, true, true)
      .importedFiles.some(({ fileName }) =>
        fileName.includes("researchSubagentLoop"),
      )
  );
}

it("import・再 export・動的 import・require を検出する", () => {
  for (const statement of [
    'import "./researchSubagentLoop.js";',
    'export * from "./researchSubagentLoop.js";',
    'void import("./researchSubagentLoop.js");',
    "void import(`./researchSubagentLoop.js`);",
    'import type { Example } from "./researchSubagentLoop.js";',
    'require("./researchSubagentLoop.js");',
  ]) {
    expect(referencesLoop(statement)).toBe(true);
    expect(referencesLoop(`// ${statement}`)).toBe(false);
  }
});

it("調べ役の loop を読み込む製品のファイルは Main の調べ役の道具だけ", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const references: string[] = [];
  function scan(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "target")
          scan(file);
      } else if (
        /\.(?:ts|tsx|mts|cts)$/.test(file) &&
        !/\.(?:test|spec|stories)\.tsx?$|\.d\.ts$/.test(file) &&
        referencesLoop(fs.readFileSync(file, "utf8"))
      ) {
        references.push(path.relative(root, file));
      }
    }
  }
  for (const dir of [
    "electron/main",
    "electron/shared",
    "electron/preload",
    "src",
  ]) {
    scan(path.join(root, dir));
  }
  expect(references).toEqual([
    path.join("electron", "main", "mastraResearchTool.ts"),
  ]);
});
