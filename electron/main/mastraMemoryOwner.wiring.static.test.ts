import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const INDEX = readFileSync(new URL("./index.ts", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
  .replace(/\s+/g, " ");

describe("index.ts: Mastra のメモリの配線", () => {
  it("メモリの旗は閉じた定数を一度だけ宣言し、enabled に使う", () => {
    expect(
      INDEX.match(/const MASTRA_MEMORY_OWNER_ENABLED = false;/g),
    ).toHaveLength(1);
    expect(INDEX).toMatch(/\benabled: MASTRA_MEMORY_OWNER_ENABLED\b/);
  });

  it("閉じた旗の内側など起動で通らない分岐にも直接生成を書かない", () => {
    expect(INDEX).not.toMatch(/new MemoryRuntimeOwner\s*\(/);
  });
});
