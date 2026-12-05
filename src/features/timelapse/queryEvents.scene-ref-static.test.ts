import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return ["node_modules", "target", "dist"].includes(entry.name)
        ? []
        : sourceFiles(path);
    }
    // Rust is left out: `scene_ref` is an ordinary field name in other crates.
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [path] : [];
  });
}

describe("scene_ref source boundary", () => {
  it("keeps runtime references in the hash projection and BrowserMock migration", () => {
    const root = process.cwd();
    const name = (file: string) => relative(root, file).split(sep).join("/");
    const references = ["src", "electron"]
      .flatMap((directory) => sourceFiles(join(root, directory)))
      .filter((file) => !/\.test\.tsx?$/.test(file))
      .filter((file) => readFileSync(file, "utf8").includes("scene_ref"))
      .map(name)
      .sort();

    expect(references).toEqual([
      "src/features/ai-audit/legacyEvidence.ts",
      "src/features/timelapse/queryEvents.ts",
      "src/lib/browser-mock.ts",
    ]);
  });

  it("reads the hash input with the same expression in both readers", () => {
    const expression =
      /`coalesce\(\$\{changeEvents\.sceneId\}, change_events\.scene_ref\)`/;
    for (const file of [
      "src/features/ai-audit/legacyEvidence.ts",
      "src/features/timelapse/queryEvents.ts",
    ]) {
      expect(readFileSync(join(process.cwd(), file), "utf8")).toMatch(
        expression,
      );
    }
  });
});
