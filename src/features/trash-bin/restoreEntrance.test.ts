import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("構造の復元はゴミ箱の画面から専用の API を通す", () => {
  const root = join(process.cwd(), "src");
  const callers: string[] = [];
  for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(path) || /\.(test|spec|stories)\./.test(path)) continue;
    const text = readFileSync(join(root, path), "utf8");
    if (/\b(?:restoreStructuralTrashItem|trash_bin_restore)\b/.test(text)) {
      callers.push(path.replaceAll("\\", "/"));
    }
  }
  expect(callers.sort()).toEqual([
    "features/trash-bin/api.ts",
    "features/trash-bin/pickupHandlers.ts",
  ]);
});
