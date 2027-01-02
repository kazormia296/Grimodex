import { describe, it, expect } from "vitest";
import { AGENT_RUN_TOOL_EXPOSURE } from "@/../electron/shared/agentRunToolExposure";
import { SESSION_PLAN_TOOL_NAMES } from "@/../electron/shared/sessionPlanTools";
import {
  AGENT_TOOLS,
  getDeterministicAgentTools,
  getResearchSubagentTools,
  snapshotAgentTools,
  READ_ONLY_TOOL_NAMES,
  RESEARCH_SUBAGENT_TOOL,
} from "./toolDefinitions";
import { CHAT_AGENT_IR_ENABLED } from "./chatAgentIrAvailability";
import {
  AGENT_TOOL_MANIFEST,
  HERMES_ALLOWED_TOOL_NAMES,
  MANIFEST_TOOL_NAMES,
  MUTATING_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES as MANIFEST_READ_ONLY_TOOL_NAMES,
} from "./toolManifest";

describe("toolDefinitions", () => {
  it("legacy の全 tool が再開時の露出の分類表に載っている", () => {
    expect(Object.keys(AGENT_RUN_TOOL_EXPOSURE).sort()).toEqual(
      [
        ...AGENT_TOOLS.map(({ name }) => name),
        "show_figure",
        "show_page",
      ].sort(),
    );
  });

  it("Codex 書き込みの再開照合は作成・更新を対象にする", () => {
    expect(AGENT_RUN_TOOL_EXPOSURE.create_codex_entry).toBe("codex");
    expect(AGENT_RUN_TOOL_EXPOSURE.update_codex_entry).toBe("codex");
  });

  it("原稿由来 IR を返す旗を開ける時は search_events の露出の分類を見直す", () => {
    expect([
      CHAT_AGENT_IR_ENABLED,
      AGENT_RUN_TOOL_EXPOSURE.search_events,
    ]).toEqual([false, "none"]);
  });

  it("allows undated creates and documents precision for dated events", () => {
    const tools = new Map(AGENT_TOOLS.map((tool) => [tool.name, tool]));
    const create = tools.get("create_event")!;
    const update = tools.get("update_event")!;
    expect(create.inputSchema.required).toEqual(["title"]);
    expect(create.inputSchema.properties.startGranularity.enum).toContain(
      "none",
    );
    expect(create.inputSchema.properties.precision.enum).toEqual([
      "exact",
      "approx",
      "unknown",
    ]);
    expect(create.description).toContain("undated event in the holding area");
    expect(create.description).toContain("supply startTime and precision");
    expect(update.inputSchema.properties.startGranularity.enum).not.toContain(
      "none",
    );
    expect(update.inputSchema.properties.precision.enum).toEqual([
      "exact",
      "approx",
      "unknown",
    ]);
    expect(update.description).toContain("startTime cannot be cleared to null");
  });
  it("retires secret from event and foreshadow write tools while keeping disclosure metadata", () => {
    const tools = new Map(AGENT_TOOLS.map((tool) => [tool.name, tool]));
    const disclosurePrefix =
      "Optional scene id where readers learn of this event; chronicle read tools mark it so earlier scenes aren't written as if readers knew. It does not hide the event.";
    const disclosureDescriptions: Record<string, string> = {
      create_event: `${disclosurePrefix} Omit or pass empty for none.`,
      update_event: `${disclosurePrefix} Omit to leave unchanged; pass an empty string to clear.`,
    };

    for (const name of ["create_event", "update_event"]) {
      const tool = tools.get(name)!;
      expect(tool.inputSchema.properties).not.toHaveProperty("secret");
      const description =
        tool.inputSchema.properties.revealSceneId?.description ?? "";
      expect(description).toBe(disclosureDescriptions[name]);
      expect(
        description.replace("does not hide the event", "").toLowerCase(),
      ).not.toMatch(/\b(?:hide|invisible)\b/u);
    }

    const createForeshadow = tools.get("create_foreshadow")!;
    const updateForeshadow = tools.get("update_foreshadow")!;
    expect(createForeshadow.inputSchema.properties).not.toHaveProperty(
      "secret",
    );
    expect(updateForeshadow.inputSchema.properties).not.toHaveProperty(
      "secret",
    );
    expect(createForeshadow.description).toBe(
      "Create a new foreshadowing (plant/payoff) item. Requires knowledgeWrite policy.",
    );
    expect(createForeshadow.description).not.toContain(
      "hidden from list_open_foreshadows",
    );
  });

  it("sorts tools by name deterministically", () => {
    const tools = getDeterministicAgentTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual([...names].sort());
  });

  it("pins the chat tool names without identity-correction commands", () => {
    expect(AGENT_TOOLS.map((tool) => tool.name).sort()).toEqual([
      "add_event_relation",
      "apply_ai_tree_plan",
      "apply_layout_preset",
      "ask_user",
      "create_codex_entry",
      "create_event",
      "create_foreshadow",
      "create_snippet",
      "delete_event",
      "find_related_entries",
      "get_app_help",
      "get_app_help_index",
      "get_chapter_summaries",
      "get_character_timeline",
      "get_chronicle_state",
      "get_codex_entry",
      "get_event_detail",
      "get_foreshadow_detail",
      "get_scene",
      "get_scene_timeline_neighbors",
      "get_thread_scenes",
      "get_ui_state",
      "list_chapters",
      "list_codex_by_type",
      "list_codex_tags",
      "list_events",
      "list_open_foreshadows",
      "list_plot_threads",
      "propose_scene_body",
      "propose_setting_change",
      "remove_event_relation",
      "run_app_command",
      "run_research",
      "search_codex",
      "search_codex_by_tags",
      "search_events",
      "search_scenes",
      "search_snippets",
      "set_event_participants",
      "stamp_scene_event",
      "unstamp_scene_event",
      "update_codex_entry",
      "update_event",
      "update_foreshadow",
    ]);
    expect(AGENT_TOOLS.map((tool) => tool.name)).not.toContain(
      "identity_correction_extraction_apply",
    );
    expect(AGENT_TOOLS.map((tool) => tool.name)).not.toContain(
      "identity_correction_rule_reapply",
    );
  });

  it("snapshotAgentTools returns deep clone independent of source", () => {
    const snap = snapshotAgentTools();
    snap[0]!.description = "mutated";
    const again = snapshotAgentTools();
    expect(again[0]!.description).not.toBe("mutated");
  });

  it("preserves ask_user's nested questions[] schema after sort + clone", () => {
    const askUser = snapshotAgentTools().find((t) => t.name === "ask_user");
    expect(askUser).toBeDefined();
    const questions = askUser!.inputSchema.properties.questions;
    expect(questions.type).toBe("array");
    const itemProps = questions.items?.properties;
    expect(itemProps).toBeDefined();
    expect(itemProps!.question.type).toBe("string");
    expect(itemProps!.kind.enum).toEqual(["single", "multi", "text"]);
    expect(itemProps!.options.items?.type).toBe("string");
    expect(questions.items?.required).toEqual(["question", "kind"]);
  });

  it("exposes run_research to the main agent with a required task param", () => {
    const tool = getDeterministicAgentTools().find(
      (t) => t.name === RESEARCH_SUBAGENT_TOOL,
    );
    expect(tool).toBeDefined();
    expect(tool!.inputSchema.properties.task?.type).toBe("string");
    expect(tool!.inputSchema.required).toEqual(["task"]);
  });

  it("外部フォルダの解除を道具・画面操作・設定提案に公開しない", () => {
    expect(MANIFEST_TOOL_NAMES).not.toContain("tree_node_patch");
    for (const { inputSchema } of AGENT_TOOLS) {
      expect(JSON.stringify(inputSchema)).not.toMatch(
        /"(sourceUri|source_uri|external\.roots|tree_node_patch|removeExternalMount)"/,
      );
    }
  });

  it("keeps the tool definitions and security manifest in exact parity", () => {
    // 手順の道具は manifest にだけ入り、legacy の定義には入らない（DR-RB-4、受入れ 10）。
    // 除外は名前の定数の 2 本だけで、その集合は sessionPlanTools の試験が固定する。
    const legacyNames = [...new Set(AGENT_TOOLS.map((tool) => tool.name))];
    for (const name of SESSION_PLAN_TOOL_NAMES) {
      expect(legacyNames).not.toContain(name);
    }
    expect(legacyNames).not.toContain("show_figure");
    expect(legacyNames).not.toContain("show_page");
    expect([...legacyNames, "show_figure", "show_page"].sort()).toEqual(
      MANIFEST_TOOL_NAMES.filter(
        (name) => !SESSION_PLAN_TOOL_NAMES.includes(name),
      ).sort(),
    );
    expect([...READ_ONLY_TOOL_NAMES].sort()).toEqual(
      [...MANIFEST_READ_ONLY_TOOL_NAMES].sort(),
    );
    expect([...HERMES_ALLOWED_TOOL_NAMES].sort()).toEqual(
      [...MANIFEST_TOOL_NAMES]
        .filter((name) => !MUTATING_TOOL_NAMES.has(name))
        .sort(),
    );
    expect(
      [...MANIFEST_TOOL_NAMES]
        .filter((name) => MUTATING_TOOL_NAMES.has(name))
        .sort(),
    ).toEqual(
      [...MANIFEST_TOOL_NAMES]
        .filter((name) => !HERMES_ALLOWED_TOOL_NAMES.includes(name))
        .sort(),
    );
  });

  it("declares write-tool bodies as Markdown and aliases as string arrays", () => {
    for (const name of ["create_codex_entry", "update_codex_entry"]) {
      const tool = AGENT_TOOLS.find((candidate) => candidate.name === name);
      expect(tool).toBeDefined();
      expect(tool!.inputSchema.properties.content).toMatchObject({
        type: "string",
        description: expect.stringContaining("Markdown"),
      });
      expect(tool!.inputSchema.properties.aliases).toMatchObject({
        type: "array",
        items: { type: "string" },
      });
    }

    const snippet = AGENT_TOOLS.find(
      (candidate) => candidate.name === "create_snippet",
    );
    expect(snippet).toBeDefined();
    expect(snippet!.inputSchema.properties.content).toMatchObject({
      type: "string",
      description: expect.stringContaining("Markdown"),
    });
  });
});

const APP_HELP_TOOL_NAMES = [
  "get_app_help_index",
  "get_app_help",
  "get_ui_state",
] as const;

describe("app help read tools", () => {
  it("manifest では read・policy なし・全 channel・確認なし（他の read のツールと同じ）", () => {
    for (const name of APP_HELP_TOOL_NAMES) {
      expect(AGENT_TOOL_MANIFEST.find((tool) => tool.name === name)).toEqual({
        name,
        capability: "read",
        effect: "read",
        approvalMode: "none",
        requiredPolicy: null,
        allowedChannels: ["agent", "hermes", "native"],
        requiresUserConfirmation: false,
      });
    }
  });

  it("Hermes／native の low-trust parser と research sub-agent に、read のツールとして届く", () => {
    const research = getResearchSubagentTools().map((t) => t.name);
    for (const name of APP_HELP_TOOL_NAMES) {
      expect(HERMES_ALLOWED_TOOL_NAMES).toContain(name);
      expect(READ_ONLY_TOOL_NAMES).toContain(name);
      expect(MUTATING_TOOL_NAMES.has(name)).toBe(false);
      expect(research).toContain(name);
    }
  });

  it("入力 schema が設計どおり（index は query／kind、help は id 必須、ui_state は引数なし）", () => {
    const tools = new Map(AGENT_TOOLS.map((tool) => [tool.name, tool]));
    const index = tools.get("get_app_help_index")!.inputSchema;
    expect(Object.keys(index.properties).sort()).toEqual(["kind", "query"]);
    expect(index.required).toEqual([]);
    expect(index.properties.kind?.enum).toEqual([
      "command",
      "panel",
      "settingsCategory",
      "topic",
    ]);
    expect(tools.get("get_app_help")!.inputSchema.required).toEqual(["id"]);
    expect(tools.get("get_ui_state")!.inputSchema.properties).toEqual({});
  });

  it("ツールの説明は短く、設定の値・本文を返さないと書いている", () => {
    for (const name of APP_HELP_TOOL_NAMES) {
      const tool = AGENT_TOOLS.find((candidate) => candidate.name === name)!;
      expect(tool.description.length).toBeLessThan(500);
    }
    const help = AGENT_TOOLS.find((t) => t.name === "get_app_help")!;
    expect(help.description).toContain("Never returns setting values");
    const state = AGENT_TOOLS.find((t) => t.name === "get_ui_state")!;
    expect(state.description).toContain("Never returns scene text");
  });
});

describe("getResearchSubagentTools — read-only subset (depth=1)", () => {
  it("contains exactly the read-only tool names", () => {
    const names = getResearchSubagentTools()
      .map((t) => t.name)
      .sort();
    expect(names).toEqual([...READ_ONLY_TOOL_NAMES].sort());
  });

  it("excludes run_research itself so a sub-agent cannot recurse", () => {
    const names = getResearchSubagentTools().map((t) => t.name);
    expect(names).not.toContain(RESEARCH_SUBAGENT_TOOL);
  });

  it("excludes ask_user and all write tools", () => {
    const names = new Set(getResearchSubagentTools().map((t) => t.name));
    for (const blocked of [
      "ask_user",
      "create_codex_entry",
      "update_codex_entry",
      "create_foreshadow",
      "update_foreshadow",
      "create_snippet",
      "apply_ai_tree_plan",
      "propose_scene_body",
    ]) {
      expect(names.has(blocked)).toBe(false);
    }
  });

  it("returns a deep clone independent of the canonical tools", () => {
    const sub = getResearchSubagentTools();
    sub[0]!.description = "mutated";
    expect(getResearchSubagentTools()[0]!.description).not.toBe("mutated");
  });
});
