import type { AGENT_RUN_TOOL_EXPOSURE } from "../shared/agentRunToolExposure.js";
import type { ApprovalLedgerInput } from "./agentRunReconcileApproval.js";

type ToolKind = ApprovalLedgerInput["kind"];

export const AGENT_RUN_TOOL_KIND = Object.freeze({
  search_codex: "read",
  search_events: "read",
  list_codex_by_type: "read",
  get_codex_entry: "read",
  list_codex_tags: "read",
  search_codex_by_tags: "read",
  find_related_entries: "read",
  create_codex_entry: "write",
  update_codex_entry: "write",
  create_foreshadow: "write",
  update_foreshadow: "write",
  create_snippet: "write",
  apply_ai_tree_plan: "write",
  propose_scene_body: "write",
  list_chapters: "read",
  get_scene: "read",
  search_scenes: "read",
  list_plot_threads: "read",
  get_thread_scenes: "read",
  search_snippets: "read",
  get_chapter_summaries: "read",
  list_open_foreshadows: "read",
  get_foreshadow_detail: "read",
  get_scene_timeline_neighbors: "read",
  list_events: "read",
  get_event_detail: "read",
  get_character_timeline: "read",
  get_chronicle_state: "read",
  create_event: "write",
  update_event: "write",
  delete_event: "write",
  stamp_scene_event: "write",
  unstamp_scene_event: "write",
  set_event_participants: "write",
  add_event_relation: "write",
  remove_event_relation: "write",
  get_app_help_index: "read",
  get_app_help: "read",
  get_ui_state: "read",
  run_research: "read",
  ask_user: "ask_user",
  run_app_command: "ui_state",
  apply_layout_preset: "ui_state",
  propose_setting_change: "ui_state",
} satisfies Record<keyof typeof AGENT_RUN_TOOL_EXPOSURE, ToolKind>);

/** 場面やノートの題を含む読み取り結果は、再開時に読み直す。 */
export function hasTreeTitleBasis(
  basis: readonly { sourceKind: string }[],
): boolean {
  return basis.some(({ sourceKind }) => sourceKind === "tree_node");
}

export function agentRunToolKind(name: string): ToolKind | undefined {
  return Object.hasOwn(AGENT_RUN_TOOL_KIND, name)
    ? AGENT_RUN_TOOL_KIND[name as keyof typeof AGENT_RUN_TOOL_KIND]
    : undefined;
}
