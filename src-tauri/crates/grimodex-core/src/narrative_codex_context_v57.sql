CREATE TABLE IF NOT EXISTS narrative_codex_context_texts (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES narrative_extraction_runs(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES narrative_extraction_tasks(id) ON DELETE CASCADE,
    call_ordinal INTEGER NOT NULL,
    item_ordinal INTEGER NOT NULL,
    field_name TEXT NOT NULL,
    extraction_kind TEXT NOT NULL,
    text_kind TEXT NOT NULL,
    codex_entry_id TEXT NOT NULL,
    field_text TEXT,
    field_digest TEXT,
    cleared_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, run_id, task_id, call_ordinal, item_ordinal, field_name)
);
CREATE TABLE IF NOT EXISTS narrative_codex_context_clear_marks (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope_kind TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    clear_seq INTEGER NOT NULL,
    cleared_at TEXT NOT NULL,
    PRIMARY KEY (project_id, scope_kind, scope_id)
);
CREATE INDEX IF NOT EXISTS idx_narrative_codex_context_texts_entry
    ON narrative_codex_context_texts(project_id, codex_entry_id);
CREATE INDEX IF NOT EXISTS idx_narrative_codex_context_texts_run
    ON narrative_codex_context_texts(project_id, run_id);
