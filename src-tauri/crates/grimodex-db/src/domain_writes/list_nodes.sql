select "id", "project_id", "parent_id", "node_type", "title", "synopsis", "intent",
  "sort_order", "story_time_order", "story_time_label", "pov_character_id", "location_id",
  "chronicle_start_time", "chronicle_start_minute", "chronicle_start_granularity",
  "chronicle_end_time", "chronicle_end_minute", "chronicle_end_granularity", "chronicle_precision",
  "status", "char_count", "unplaced_beat_preview", "placed_beat_preview", "source_uri",
  "source_mtime", "archived_at", "context_mode", "aliases", "excluded_aliases", "created_at",
  "updated_at", "version" from "tree_nodes"
where ("tree_nodes"."project_id" = ? and "tree_nodes"."archived_at" is null)
