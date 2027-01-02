import {
  M4_READ_TOOL_NAMES,
  type AgentReadToolDefinition,
} from "./agentReadToolDefinitions.js";
import {
  GET_UI_STATE_TOOL,
  GET_APP_HELP_INDEX_TOOL,
  GET_APP_HELP_TOOL,
} from "./mastraUiToolDefinitions.js";

export const RESEARCH_SUBAGENT_TOOL = "run_research";
export const RESEARCH_UI_TOOL_NAMES = [
  GET_UI_STATE_TOOL,
  GET_APP_HELP_INDEX_TOOL,
  GET_APP_HELP_TOOL,
] as const;
export const RESEARCH_SUBAGENT_TOOL_NAMES = Object.freeze([
  ...M4_READ_TOOL_NAMES,
  ...RESEARCH_UI_TOOL_NAMES,
]);

export const RESEARCH_TOOL_DEFINITION: AgentReadToolDefinition = {
  name: RESEARCH_SUBAGENT_TOOL,
  description:
    "Delegate a focused, read-only research sub-task to a sub-agent that has its OWN fresh tool-call budget and context. The sub-agent investigates on its own and returns a concise written summary of its findings (not raw data), so a deep investigation costs you only ONE tool call instead of many. Use this for self-contained read-only investigations that would otherwise burn through your own budget — e.g. 'gather every appearance, trait, and relationship of character X across all scenes', 'survey all open foreshadowing and summarize what is still unresolved and where'. The sub-agent can ONLY read (search/list/get over Codex, scenes, foreshadowing, snippets); it CANNOT write, propose body text, ask the user, or spawn further sub-agents. Give it a clear, self-contained task and the entry/scene ids it should start from. Prefer this over making many read calls yourself for a single investigation; do NOT use it for trivial one-shot lookups.",
  inputSchema: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description:
          "A clear, self-contained research instruction for the sub-agent, including any starting entry/scene ids and exactly what to find and summarize.",
      },
    },
    required: ["task"],
  },
};
