import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function referencesAlpha(source: string) {
  return (
    source.includes("roundTripAlphaModel") &&
    ts
      .preProcessFile(source, true, true)
      .importedFiles.some(({ fileName }) =>
        fileName.includes("roundTripAlphaModel"),
      )
  );
}

it("import・再 export・動的 import・require を検出する", () => {
  for (const statement of [
    'import "./roundTripAlphaModel.js";',
    'export * from "./roundTripAlphaModel.js";',
    'void import("./roundTripAlphaModel.js");',
    "void import(`./roundTripAlphaModel.js`);",
    'import type { Example } from "./roundTripAlphaModel.js";',
    'require("./roundTripAlphaModel.js");',
  ]) {
    expect(referencesAlpha(statement)).toBe(true);
    expect(referencesAlpha(`// ${statement}`)).toBe(false);
  }
});

it("専用の試験以外から 1 往復の model を読み込まない", () => {
  // Windows の区切り（\\）と POSIX の区切り（/）の差を、比べる前に揃える。
  const normalize = (file: string) => file.replace(/\\/g, "/");
  const root = path.resolve(import.meta.dirname, "../../..");
  const files = ts.sys.readDirectory(
    root,
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    [
      "**/node_modules/**",
      "**/target/**",
      "electron/main/mastra/roundTripAlphaModel.test.ts",
    ],
    [
      "electron/main/**/*",
      "electron/shared/**/*",
      "electron/preload/**/*",
      "src/**/*",
    ],
  ).map(normalize);
  expect(files).toContain(
    normalize(path.join(import.meta.dirname, "roundTripAlphaModel.ts")),
  );
  expect(
    files.filter(
      (file) =>
        !file.endsWith("electron/main/mastra/roundTripAlphaModel.test.ts") &&
        referencesAlpha(fs.readFileSync(file, "utf8")),
    ),
  ).toEqual([]);
});
