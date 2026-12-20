import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// D70: the session-plan bridges live outside mastra/ and are leaves. They import no
// runtime, adapter or loader from mastra/, so the product-path boundary test
// (agentLanguageModel.test.ts) needs no allowlist entry for them. This pins that.
const BRIDGE_FILES = [
  "sessionPlanRead.ts",
  "sessionPlanWrite.ts",
  "sessionPlanProposal.ts",
];

function importSpecifiers(text: string): string[] {
  return [
    ...text.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g),
  ].map((match) => match[1] ?? "");
}

describe("the session-plan bridges are leaves outside mastra/ (D70)", () => {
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
});
