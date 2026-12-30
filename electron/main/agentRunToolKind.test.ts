import { expect, it } from "vitest";
import { AGENT_APPROVAL_PROTECTED_TOOL_NAMES } from "../shared/agentApprovalChannel.js";
import { AGENT_RUN_TOOL_EXPOSURE } from "../shared/agentRunToolExposure.js";
import { AGENT_RUN_TOOL_KIND, agentRunToolKind } from "./agentRunToolKind.js";

const toolNames = Object.keys(AGENT_RUN_TOOL_EXPOSURE).sort();
const writes = [...AGENT_APPROVAL_PROTECTED_TOOL_NAMES, "propose_scene_body"];
const ask = ["ask_user"];
const ui = [
  "run_app_command",
  "apply_layout_preset",
  "propose_setting_change",
  "show_figure",
  "show_page",
];
const reads = toolNames.filter(
  (name) => ![...writes, ...ask, ...ui].includes(name),
);

it("種別表と露出表の道具名が一致する", () => {
  expect(Object.keys(AGENT_RUN_TOOL_KIND).sort()).toEqual(toolNames);
});

it.each([
  ...writes.map((name) => ({ name, kind: "write" })),
  ...ask.map((name) => ({ name, kind: "ask_user" })),
  ...ui.map((name) => ({ name, kind: "ui_state" })),
  ...reads.map((name) => ({ name, kind: "read" })),
  ...["unknown_tool", "constructor", "__proto__"].map((name) => ({
    name,
    kind: undefined,
  })),
])("$name の種別は $kind", ({ name, kind }) => {
  expect(agentRunToolKind(name)).toBe(kind);
});
