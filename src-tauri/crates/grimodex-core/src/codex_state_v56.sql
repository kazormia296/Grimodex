CREATE TABLE IF NOT EXISTS codex_state_changes (
    change_id TEXT PRIMARY KEY NOT NULL,
    entry_id TEXT NOT NULL REFERENCES codex_entries(id) ON DELETE CASCADE,
    occurrence_key TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(typeof(version) = 'integer' AND version > 0),
    state_json TEXT NOT NULL,
    UNIQUE (entry_id, occurrence_key)
);

CREATE TABLE IF NOT EXISTS codex_state_captures (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    part TEXT NOT NULL,
    body_json TEXT NOT NULL,
    PRIMARY KEY (project_id, owner_kind, owner_id, part)
);
