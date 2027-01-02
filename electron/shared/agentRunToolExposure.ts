// legacy の tool が返す Codex の内容を、再開時に照合できるかの分類。
export type AgentRunToolExposure = "codex" | "none" | "unsupported";

const toolExposure = {
  // 融合後の候補が現行 DB と一致する場合だけ版を記録する（DR-A3R-28）。
  search_codex: "codex",
  // 原稿由来 IR の旗（CHAT_AGENT_IR_ENABLED）が閉じている間の分類。
  search_events: "none",
  list_codex_by_type: "codex",
  get_codex_entry: "codex",
  list_codex_tags: "none",
  search_codex_by_tags: "codex",
  find_related_entries: "codex",
  create_codex_entry: "codex",
  update_codex_entry: "codex",
  create_foreshadow: "none",
  update_foreshadow: "none",
  create_snippet: "none",
  apply_ai_tree_plan: "none",
  propose_scene_body: "none",
  list_chapters: "none",
  get_scene: "none",
  search_scenes: "none",
  list_plot_threads: "none",
  get_thread_scenes: "none",
  search_snippets: "none",
  get_chapter_summaries: "none",
  list_open_foreshadows: "none",
  get_foreshadow_detail: "none",
  get_scene_timeline_neighbors: "none",
  // 出力に残った Codex 参照だけを記録する（DR-A3R-29、PR 1・2）。
  list_events: "codex",
  get_event_detail: "codex",
  get_character_timeline: "codex",
  get_chronicle_state: "codex",
  create_event: "none",
  update_event: "none",
  delete_event: "none",
  stamp_scene_event: "none",
  unstamp_scene_event: "none",
  set_event_participants: "none",
  add_event_relation: "none",
  remove_event_relation: "none",
  get_app_help_index: "none",
  get_app_help: "none",
  get_ui_state: "none",
  // 子の読み取り結果にある Codex 露出の和集合を記録する（DR-A3R-32）。
  run_research: "codex",
  ask_user: "none",
  run_app_command: "none",
  apply_layout_preset: "none",
  propose_setting_change: "none",
  show_figure: "none",
  show_page: "none",
} satisfies Record<string, AgentRunToolExposure>;

// 未対応の道具が 0 件でも、再開判定には unsupported を残す。
export const AGENT_RUN_TOOL_EXPOSURE: Readonly<
  Record<keyof typeof toolExposure, AgentRunToolExposure>
> = Object.freeze(toolExposure);
