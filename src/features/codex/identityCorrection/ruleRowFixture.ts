import type { IdentityCorrectionRuleRevisionRow } from "../identityCorrectionApi";

/** 試験用の規則の行（今の版・作品全体・「この表記はこの項目」）。 */
export function ruleRow(
  overrides: Partial<IdentityCorrectionRuleRevisionRow> = {},
): IdentityCorrectionRuleRevisionRow {
  return {
    id: "rev-1",
    project_id: "project-1",
    rule_id: "rule-1",
    revision_no: 1,
    supersedes_revision_id: null,
    state: "active",
    kind: "must-link-surface",
    scope_kind: "any",
    scope_scene_id: null,
    surface_text: "ミラ",
    entry_id: "entry-1",
    other_entry_id: null,
    canonical_name: null,
    keep_previous_as_alias: null,
    reason: null,
    provenance_kind: "human-ui",
    provenance_ref: null,
    actor_id: "actor-1",
    created_at: "2026-12-06T00:00:00.000Z",
    request_id: "request-1",
    ...overrides,
  };
}
