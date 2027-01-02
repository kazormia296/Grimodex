export const ja =
  "AI からは変えられない項目があるため、この書き換えは反映していません。";
export const en =
  "This change was not applied because it includes an item that AI cannot change.";

const denied = "NEX_FIELD_AUTHORITY_DENIED:";
const field = (path: string, target = "event 'e1'") =>
  `${denied} '/${path}' on ${target} is human-owned or locked`;
export const refusals = {
  update_codex_entry: field("name", "codex-entry 'c'"),
  update_foreshadow: `agent_foreshadow_update: ${field("title", "foreshadow 'h'")}`,
  update_event: `${denied} event update touches a human-owned field`,
  stamp_scene_event: field("sceneIds"),
  unstamp_scene_event: field("sceneIds"),
  set_event_participants: field("participants"),
  add_event_relation: field("relations"),
  remove_event_relation: field("relations"),
  apply_ai_tree_plan: field("title", "tree_node 's'"),
};
export const otherFailures = [
  "event 'e1' version conflict: expected 1, found 2",
  "AGENT_EVENT_RELATION_IDEMPOTENCY_CONFLICT: association state changed after original request",
  "request timed out",
  "entry not found",
  "disk full",
];
