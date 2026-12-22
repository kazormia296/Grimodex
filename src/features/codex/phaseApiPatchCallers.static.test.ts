import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("patchPhaseAggregate の呼び手は、基準の 3 か所だけ（増えたら落ちる）", () => {
  const calls: string[] = [];
  function scan(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) scan(path);
      else if (
        entry.isFile() &&
        /\.tsx?$/.test(path) &&
        !/\.(test|spec)\./.test(entry.name)
      ) {
        const matches = readFileSync(path, "utf8").match(
          /\bphaseApi\.patchPhaseAggregate\s*\(/g,
        );
        for (const _ of matches ?? []) calls.push(path);
      }
    }
  }
  scan("src");
  scan("electron");
  expect(calls).toEqual(Array(3).fill("src/features/codex/phaseStore.ts"));
});
