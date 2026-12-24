CREATE TABLE IF NOT EXISTS narrative_author_orders (
    order_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    before_kind TEXT NOT NULL CHECK (before_kind IN ('scene','event')),
    before_id TEXT NOT NULL,
    after_kind TEXT NOT NULL CHECK (after_kind IN ('scene','event')),
    after_id TEXT NOT NULL,
    relation TEXT NOT NULL DEFAULT 'before' CHECK (relation = 'before'),
    semantic_key TEXT NOT NULL,
    saved_mark TEXT NOT NULL DEFAULT 'undetermined' CHECK (saved_mark = 'undetermined'),
    row_version INTEGER NOT NULL DEFAULT 0 CHECK (row_version >= 0),
    created_at TEXT NOT NULL,
    CHECK (NOT (before_kind = after_kind AND before_id = after_id))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_narrative_author_orders_semantic_key ON narrative_author_orders(project_id, semantic_key);
CREATE INDEX IF NOT EXISTS idx_narrative_author_orders_project ON narrative_author_orders(project_id);
