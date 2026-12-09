CREATE VIRTUAL TABLE codex_fts USING fts5(
    name, aliases, summary, tags_cache, content, entry_id UNINDEXED, tokenize='trigram'
);

CREATE VIRTUAL TABLE codex_fts_en USING fts5(
    name, aliases, summary, tags_cache, content, entry_id UNINDEXED, tokenize='porter unicode61'
);

CREATE TABLE codex_fts_dirty (entry_id TEXT PRIMARY KEY) WITHOUT ROWID;

CREATE TRIGGER codex_fts_dirty_ai AFTER INSERT ON codex_entries BEGIN
    INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT NEW.id
    WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = NEW.id);
END;

CREATE TRIGGER codex_fts_dirty_au AFTER UPDATE ON codex_entries
WHEN OLD.name IS NOT NEW.name OR OLD.aliases IS NOT NEW.aliases
  OR OLD.summary IS NOT NEW.summary OR OLD.tags_cache IS NOT NEW.tags_cache
  OR OLD.content IS NOT NEW.content OR OLD.project_id IS NOT NEW.project_id
BEGIN
    INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT OLD.id
    WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = OLD.id);
    INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT NEW.id
    WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = NEW.id);
END;

CREATE TRIGGER codex_fts_dirty_ad AFTER DELETE ON codex_entries BEGIN
    INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT OLD.id
    WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = OLD.id);
END;

CREATE TRIGGER codex_fts_dirty_project_language AFTER UPDATE OF language ON projects
WHEN OLD.language IS NOT NEW.language
BEGIN
    INSERT OR IGNORE INTO codex_fts_dirty(entry_id)
    SELECT e.id FROM codex_entries e WHERE e.project_id = NEW.id
      AND NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = e.id);
END;
