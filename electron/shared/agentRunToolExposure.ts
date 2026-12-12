// legacy 再開で照合する記録の正本。basis は省略可、Codex 露出は既知の空集合も配列で記録する。
const read = { kind: "read", basis: "none", exposure: "none" } as const;
const write = { ...read, kind: "write" } as const;
const ui = { ...read, kind: "ui_state" } as const;
const entries = { ...read, exposure: "returned_entries" } as const;
const nodes = { ...read, basis: "returned_nodes" } as const;

export const AGENT_RUN_TOOL_RECORDS = Object.freeze({
  search_codex: { ...entries, nonemptyInput: "query" },
  search_events: { ...read, omitContent: true },
  list_codex_by_type: entries,
  get_codex_entry: {
    ...read,
    basis: "entry_and_details",
    exposure: "entry_children_refs",
  },
  list_codex_tags: read,
  search_codex_by_tags: { ...entries, nonemptyInput: "tags" },
  find_related_entries: { ...read, exposure: "source_and_results" },
  create_codex_entry: { ...write, exposure: "empty_receipt" },
  update_codex_entry: { ...write, exposure: "unsupported" },
  create_foreshadow: write,
  update_foreshadow: write,
  create_snippet: write,
  apply_ai_tree_plan: write,
  propose_scene_body: write,
  list_chapters: nodes,
  get_scene: { ...read, basis: "scene_id" },
  search_scenes: { ...nodes, nonemptyInput: "query" },
  list_plot_threads: read,
  get_thread_scenes: read,
  search_snippets: read,
  get_chapter_summaries: { ...read, basis: "chapters_and_scenes" },
  list_open_foreshadows: read,
  get_foreshadow_detail: read,
  get_scene_timeline_neighbors: read,
  // DR-A3R-29: 一覧は予算適用後の主役、詳細は主役・場所・参加者、年表は見出しだけ。
  list_events: { ...read, exposure: "event_primaries" },
  get_event_detail: { ...read, exposure: "event_references" },
  get_character_timeline: { ...read, exposure: "character_id" },
  get_chronicle_state: { ...read, exposure: "unsupported" },
  create_event: write,
  update_event: write,
  delete_event: write,
  stamp_scene_event: write,
  unstamp_scene_event: write,
  set_event_participants: write,
  add_event_relation: write,
  remove_event_relation: write,
  get_app_help_index: read,
  get_app_help: read,
  get_ui_state: read,
  run_research: { ...read, exposure: "unsupported" },
  ask_user: { ...read, kind: "ask_user" },
  run_app_command: ui,
  apply_layout_preset: ui,
  propose_setting_change: ui,
} as const);

export type AgentRunToolRecord =
  (typeof AGENT_RUN_TOOL_RECORDS)[keyof typeof AGENT_RUN_TOOL_RECORDS];

export function agentRunToolRecord(
  name: string,
): AgentRunToolRecord | undefined {
  return Object.hasOwn(AGENT_RUN_TOOL_RECORDS, name)
    ? AGENT_RUN_TOOL_RECORDS[name as keyof typeof AGENT_RUN_TOOL_RECORDS]
    : undefined;
}
