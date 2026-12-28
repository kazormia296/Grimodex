import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const INDEX = readFileSync(new URL("./index.ts", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
  .replace(/\s+/g, " ");

describe("index.ts: Mastra のメモリの配線", () => {
  it("メモリの旗は閉じた定数を一度だけ宣言する", () => {
    expect(
      INDEX.match(/const MASTRA_MEMORY_OWNER_ENABLED = false;/g),
    ).toHaveLength(1);
  });

  it("回の記録の直後に一度だけ組み立て、入口では直接生成しない", () => {
    expect(INDEX.match(/\bmastraMemoryOwnerWiring\s*\(/g)).toHaveLength(1);
    expect(INDEX).toContain(
      'createMastraTurnOwner({ open: mastraAgentTurnOpen, ...("recordingState" in agentRunRecording && { runRecording: agentRunRecording, }), ...mastraMemoryOwnerWiring({ enabled: MASTRA_MEMORY_OWNER_ENABLED, open: mastraAgentTurnOpen, backend, }),',
    );
    expect(INDEX).not.toMatch(/new MemoryRuntimeOwner\s*\(/);
  });
});
