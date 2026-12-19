import { describe, expect, it } from "vitest";
import { M4_READ_TOOL_NAMES } from "../../../../electron/shared/agentReadToolDefinitions";
import {
  AGENT_TOOLS,
  getDeterministicAgentTools,
  getResearchSubagentTools,
} from "./toolDefinitions";

const toolLists = [
  ["AGENT_TOOLS", AGENT_TOOLS.map((tool) => tool.name)],
  [
    "getDeterministicAgentTools",
    getDeterministicAgentTools().map((tool) => tool.name),
  ],
  [
    "getResearchSubagentTools",
    getResearchSubagentTools().map((tool) => tool.name),
  ],
  ["M4_READ_TOOL_NAMES", [...M4_READ_TOOL_NAMES]],
] as const;

const forbiddenFragments = [
  "structure_health",
  "structureHealth",
  "narrative_structure_health",
  // 判断の口（5b）。人の画面からだけ呼ぶ。AI の道具には入れない。
  "narrative_structure_health_decide",
];

describe("構造健全性は AI agent tool ではない", () => {
  it("各 tool 一覧が空でなく、健全性の命令名を含まない", () => {
    for (const [listName, names] of toolLists) {
      expect(names.length, `${listName} must not be empty`).toBeGreaterThan(0);
      for (const name of names) {
        for (const fragment of forbiddenFragments) {
          expect(name, `${listName}: ${name}`).not.toContain(fragment);
        }
      }
    }
  });
});
