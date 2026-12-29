import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function referencesModel(source: string) {
  return (
    source.includes("roundTripModel") &&
    ts
      .preProcessFile(source, true, true)
      .importedFiles.some(({ fileName }) => fileName.includes("roundTripModel"))
  );
}

it("detects static, dynamic, type-only, and require imports", () => {
  for (const statement of [
    'import "./roundTripModel.js";',
    'export * from "./roundTripModel.js";',
    'void import("./roundTripModel.js");',
    "void import(`./roundTripModel.js`);",
    'import type { Example } from "./roundTripModel.js";',
    'require("./roundTripModel.js");',
  ]) {
    expect(referencesModel(statement)).toBe(true);
    expect(referencesModel(`// ${statement}`)).toBe(false);
  }
});

it("keeps the model unconnected to product files", () => {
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
        referencesModel(fs.readFileSync(file, "utf8"))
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
  ])
    scan(path.join(root, dir));
  expect(references).toEqual([]);
});
