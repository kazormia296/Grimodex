CREATE TABLE IF NOT EXISTS identity_correction_rule_revisions (
    id                       TEXT PRIMARY KEY NOT NULL,
    project_id               TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    rule_id                  TEXT NOT NULL,
    revision_no              INTEGER NOT NULL CHECK(revision_no >= 1),
    supersedes_revision_id   TEXT UNIQUE,
    state                    TEXT NOT NULL CHECK(state IN ('active', 'retired')),
    kind                     TEXT NOT NULL CHECK(kind IN (
        'must-link-surface',
        'cannot-link-surface',
        'cannot-link-entries',
        'preferred-binding',
        'preferred-canonical-name',
        'suppressed-merge-candidate'
    )),
    scope_kind               TEXT NOT NULL CHECK(scope_kind IN ('any', 'exact')),
    scope_scene_id           TEXT,
    surface_text             TEXT,
    entry_id                 TEXT,
    other_entry_id           TEXT,
    canonical_name           TEXT,
    keep_previous_as_alias  INTEGER CHECK(keep_previous_as_alias IN (0, 1)),
    reason                   TEXT,
    provenance_kind          TEXT NOT NULL,
    provenance_ref           TEXT,
    actor_id                 TEXT NOT NULL,
    created_at               TEXT NOT NULL,
    request_id               TEXT NOT NULL,
    UNIQUE(rule_id, revision_no),
    UNIQUE(project_id, request_id),
    UNIQUE(project_id, id),
    FOREIGN KEY(project_id, supersedes_revision_id)
        REFERENCES identity_correction_rule_revisions(project_id, id) ON DELETE CASCADE,
    CHECK((revision_no = 1 AND supersedes_revision_id IS NULL)
       OR (revision_no > 1 AND supersedes_revision_id IS NOT NULL)),
    CHECK((scope_kind = 'any' AND scope_scene_id IS NULL)
       OR (scope_kind = 'exact' AND scope_scene_id IS NOT NULL)),
    CHECK(
        (kind IN ('must-link-surface', 'preferred-binding', 'cannot-link-surface')
         AND surface_text IS NOT NULL AND entry_id IS NOT NULL
         AND other_entry_id IS NULL AND canonical_name IS NULL
         AND keep_previous_as_alias IS NULL
         AND (kind <> 'cannot-link-surface' OR scope_kind = 'any'))
        OR
        (kind IN ('cannot-link-entries', 'suppressed-merge-candidate')
         AND entry_id IS NOT NULL AND other_entry_id IS NOT NULL
         AND entry_id < other_entry_id AND surface_text IS NULL
         AND canonical_name IS NULL AND keep_previous_as_alias IS NULL)
        OR
        (kind = 'preferred-canonical-name'
         AND entry_id IS NOT NULL AND canonical_name IS NOT NULL
         AND keep_previous_as_alias IS NOT NULL
         AND keep_previous_as_alias IN (0, 1)
         AND surface_text IS NULL AND other_entry_id IS NULL)
    )
)
