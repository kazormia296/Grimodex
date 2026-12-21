import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const SESSION_WORK_DIR = __dirname;
const MAIN_DIR = path.resolve(__dirname, "..");
const SHARED_DIR = path.resolve(MAIN_DIR, "../shared");

// D70: the session-plan bridges live outside mastra/ and are leaves. They import no
// runtime, adapter or loader from mastra/, so the product-path boundary test
// (agentLanguageModel.test.ts) needs no allowlist entry for them. This pins that.
// 橋の一覧は sessionWork/ の列挙で作る（固定の列挙だと、増えた橋が検査の対象から外れる。P3-9）。
function listProductFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listProductFiles(full);
    const isProduct =
      entry.name.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(entry.name);
    return isProduct ? [full] : [];
  });
}

const BRIDGE_FILES = fs
  .readdirSync(SESSION_WORK_DIR)
  .filter((name) => name.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(name))
  .sort();

function importSpecifiers(text: string): string[] {
  return [
    ...text.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g),
  ].map((match) => match[1] ?? "");
}

describe("the session-plan bridges are leaves outside mastra/ (D70)", () => {
  it("lists at least the three plan bridges, so an empty listing cannot pass", () => {
    expect(BRIDGE_FILES).toEqual(
      expect.arrayContaining([
        "sessionPlanProposal.ts",
        "sessionPlanRead.ts",
        "sessionPlanWrite.ts",
      ]),
    );
  });

  for (const file of BRIDGE_FILES) {
    it(`${file} imports no mastra/ module (no runtime, adapter or loader)`, () => {
      const text = fs.readFileSync(path.resolve(__dirname, file), "utf8");
      const specifiers = importSpecifiers(text);
      expect(specifiers.length).toBeGreaterThan(0);
      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(
          /mastra|agentToolAdapter|agentRuntime|agentLoop|Loader/i,
        );
      }
    });
  }

  it("is imported by no module under mastra/ or shared/ (the Mastra bundle and the shared modules)", () => {
    // 橋は main の module だけが使う。mastra/ や shared/ が sessionWork/ を import すると、
    // Mastra の bundle や共有の module に橋が入る（P3-9）。
    const files = [
      ...listProductFiles(path.join(MAIN_DIR, "mastra")),
      ...listProductFiles(SHARED_DIR),
    ];
    expect(files.length).toBeGreaterThan(50);
    const importers = files.filter((file) =>
      importSpecifiers(fs.readFileSync(file, "utf8")).some((specifier) =>
        specifier.includes("sessionWork"),
      ),
    );
    expect(importers.map((file) => path.relative(MAIN_DIR, file))).toEqual([]);
  });
});
