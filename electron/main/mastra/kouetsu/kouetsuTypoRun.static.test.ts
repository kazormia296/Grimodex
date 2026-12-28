import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);
const target = "kouetsuTypoRun";

it("keeps the runner directory without production callers", () => {
  const matches: string[] = [];
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "kouetsu")
          walk(full);
      } else if (
        /\.(?:ts|tsx|mts|cts)$/.test(entry.name) &&
        !entry.name.endsWith(".test.ts")
      ) {
        if (fs.readFileSync(full, "utf8").includes(target))
          matches.push(path.relative(repoRoot, full));
      }
    }
  };
  walk(path.join(repoRoot, "electron", "main"));
  expect(matches).toEqual([]);
});
