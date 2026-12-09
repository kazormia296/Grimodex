CREATE TABLE IF NOT EXISTS narrative_structure_health_findings (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    finding_id BLOB NOT NULL CHECK(typeof(finding_id) = 'blob' AND length(finding_id) = 32),
    kind TEXT NOT NULL,
    subject_kind TEXT NOT NULL,
    subject_id TEXT,
    other_rule_id TEXT,
    surface_digest BLOB CHECK(surface_digest IS NULL OR
        (typeof(surface_digest) = 'blob' AND length(surface_digest) = 32)),
    basis_digest BLOB NOT NULL CHECK(typeof(basis_digest) = 'blob' AND length(basis_digest) = 32),
    state TEXT NOT NULL CHECK(state IN ('active', 'resolved')),
    version INTEGER NOT NULL CHECK(typeof(version) = 'integer' AND version > 0),
    disposition TEXT CHECK(disposition IN ('snoozed', 'confirmed', 'dismissed')),
    snoozed_until_ms INTEGER CHECK(snoozed_until_ms IS NULL OR typeof(snoozed_until_ms) = 'integer'),
    PRIMARY KEY (project_id, finding_id),
    CHECK (
        (kind IN ('entry-unmentioned-without-evidence', 'generic-surface') AND subject_kind = 'entry'
            AND subject_id IS NOT NULL AND other_rule_id IS NULL AND surface_digest IS NULL)
        OR (kind = 'ambiguous-identity' AND subject_kind = 'entry-surface'
            AND subject_id IS NULL AND other_rule_id IS NULL AND surface_digest IS NOT NULL)
        OR (kind = 'unsupported-relation' AND subject_kind = 'relation'
            AND subject_id IS NOT NULL AND other_rule_id IS NULL AND surface_digest IS NULL)
        OR (kind = 'correction-conflict' AND subject_kind = 'correction-rule-pair'
            AND subject_id IS NOT NULL AND other_rule_id IS NOT NULL AND subject_id < other_rule_id
            AND surface_digest IS NULL)
    ),
    CHECK ((disposition IS 'snoozed') = (snoozed_until_ms IS NOT NULL)),
    CHECK (state = 'active' OR disposition IS NULL)
);

CREATE TABLE IF NOT EXISTS narrative_structure_health_changes (
    project_id TEXT NOT NULL,
    finding_id BLOB NOT NULL CHECK(typeof(finding_id) = 'blob' AND length(finding_id) = 32),
    version INTEGER NOT NULL CHECK(typeof(version) = 'integer' AND version > 0),
    change_kind TEXT NOT NULL CHECK(change_kind IN ('opened', 'changed', 'resolved', 'recurred')),
    changed_at_ms INTEGER NOT NULL CHECK(typeof(changed_at_ms) = 'integer'),
    PRIMARY KEY (project_id, finding_id, version),
    FOREIGN KEY (project_id, finding_id)
        REFERENCES narrative_structure_health_findings(project_id, finding_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_narrative_structure_health_findings_state
    ON narrative_structure_health_findings(project_id, state, finding_id);
