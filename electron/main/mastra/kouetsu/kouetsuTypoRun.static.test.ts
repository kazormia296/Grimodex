import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../../../");
const runnerDir = path.join(repoRoot, "electron/main/mastra/kouetsu");

function referencesRunner(source: string, fromFile: string) {
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.some(({ fileName }) => {
      const resolved = path.resolve(path.dirname(fromFile), fileName);
      return (
        resolved === runnerDir || resolved.startsWith(`${runnerDir}${path.sep}`)
      );
    });
}

it("detects imports that point into the runner directory", () => {
  const fromFile = path.join(repoRoot, "src/example.ts");
  for (const statement of [
    'import "../electron/main/mastra/kouetsu/kouetsuTypoRun.js";',
    'export * from "../electron/main/mastra/kouetsu/kouetsuTypoRun.js";',
    "void import(`../electron/main/mastra/kouetsu/kouetsuTypoRun.js`);",
    'import type { Example } from "../electron/main/mastra/kouetsu/kouetsuTypoRun.js";',
    'require("../electron/main/mastra/kouetsu/kouetsuTypoRun.js");',
  ]) {
    expect(referencesRunner(statement, fromFile)).toBe(true);
    expect(referencesRunner(`// ${statement}`, fromFile)).toBe(false);
  }
});

it("keeps the runner directory unconnected to product files", () => {
  const references: string[] = [];
  function scan(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          file !== runnerDir &&
          entry.name !== "node_modules" &&
          entry.name !== "target"
        )
          scan(file);
      } else if (
        /\.(?:ts|tsx|mts|cts)$/.test(file) &&
        !/\.(?:test|spec|stories)\.tsx?$|\.d\.ts$/.test(file) &&
        referencesRunner(fs.readFileSync(file, "utf8"), file)
      ) {
        references.push(path.relative(repoRoot, file));
      }
    }
  }
  for (const dir of [
    "src",
    "electron/shared",
    "electron/preload",
    "electron/main",
  ])
    scan(path.join(repoRoot, dir));
  expect(references).toEqual([]);
});
