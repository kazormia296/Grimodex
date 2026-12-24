#[derive(Debug, Clone, Copy)]
pub(crate) enum ProjectedField<'a> {
    CodexEntryContent { entry_id: &'a str },
    CodexEntrySummary { entry_id: &'a str },
    CodexDetailValue { value_id: &'a str },
    PhaseContent { phase_id: &'a str },
    PhaseSummary { phase_id: &'a str },
    SnippetContent { snippet_id: &'a str },
    NodeContent { node_id: &'a str },
}

#[derive(Debug, PartialEq)]
pub(crate) enum FieldState {
    /// 今の値が元の値と同じ。
    Ready { object_key: serde_json::Value },
    /// 今の値がもう新しい値と同じ。
    AlreadyApplied { object_key: serde_json::Value },
    /// どちらでもない（NULL を含む）。
    Changed,
    /// 行が無い、または別の作品。
    NotInProject,
    /// tree node が場面でもノートでもない。
    UnsupportedNode,
}

pub(crate) fn read_projected_field(
    conn: &rusqlite::Connection,
    project_id: &str,
    field: &ProjectedField<'_>,
    expected: &str,
    next: &str,
) -> anyhow::Result<FieldState> {
    use rusqlite::types::ValueRef;
    use rusqlite::OptionalExtension;

    let (sql, id, key, is_node) = match field {
        ProjectedField::CodexEntryContent { entry_id } => (
            "SELECT content FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            *entry_id,
            serde_json::json!({"kind":"codex-entry","entryId":entry_id}),
            false,
        ),
        ProjectedField::CodexEntrySummary { entry_id } => (
            "SELECT summary FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            *entry_id,
            serde_json::json!({"kind":"codex-entry","entryId":entry_id}),
            false,
        ),
        ProjectedField::CodexDetailValue { value_id } => (
            "SELECT v.value FROM codex_detail_values v
             JOIN codex_entries e ON e.id = v.entry_id
             JOIN codex_detail_definitions d ON d.id = v.definition_id
             WHERE v.id = ?1 AND e.project_id = ?2 AND d.project_id = ?2",
            *value_id,
            serde_json::json!({"kind":"codex-detail-value","valueId":value_id}),
            false,
        ),
        ProjectedField::PhaseContent { phase_id } => (
            "SELECT p.content_override FROM codex_entry_phases p
             JOIN codex_entries e ON e.id = p.entry_id
             WHERE p.id = ?1 AND e.project_id = ?2",
            *phase_id,
            serde_json::json!({"kind":"codex-phase","phaseId":phase_id}),
            false,
        ),
        ProjectedField::PhaseSummary { phase_id } => (
            "SELECT p.summary_override FROM codex_entry_phases p
             JOIN codex_entries e ON e.id = p.entry_id
             WHERE p.id = ?1 AND e.project_id = ?2",
            *phase_id,
            serde_json::json!({"kind":"codex-phase","phaseId":phase_id}),
            false,
        ),
        ProjectedField::SnippetContent { snippet_id } => (
            "SELECT content FROM snippets WHERE id = ?1 AND project_id = ?2",
            *snippet_id,
            serde_json::json!({"kind":"component","componentId":format!("snippet:{snippet_id}")}),
            false,
        ),
        ProjectedField::NodeContent { node_id } => (
            "SELECT content, node_type FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
            *node_id,
            serde_json::Value::Null,
            true,
        ),
    };

    let row = conn
        .query_row(sql, rusqlite::params![id, project_id], |row| {
            let value = match row.get_ref(0)? {
                ValueRef::Text(bytes) => Some(bytes.to_vec()),
                _ => None,
            };
            let node_type = if is_node {
                Some(row.get::<_, String>(1)?)
            } else {
                None
            };
            Ok((value, node_type))
        })
        .optional()?;
    let Some((value, node_type)) = row else {
        return Ok(FieldState::NotInProject);
    };

    let object_key = if let Some(node_type) = node_type {
        match node_type.as_str() {
            "scene" => serde_json::json!({"kind":"scene","sceneId":id}),
            "note" => {
                serde_json::json!({"kind":"component","componentId":format!("tree-node:{id}")})
            }
            _ => return Ok(FieldState::UnsupportedNode),
        }
    } else {
        key
    };
    let Some(value) = value else {
        return Ok(FieldState::Changed);
    };
    if value == next.as_bytes() {
        Ok(FieldState::AlreadyApplied { object_key })
    } else if value == expected.as_bytes() {
        Ok(FieldState::Ready { object_key })
    } else {
        Ok(FieldState::Changed)
    }
}

#[cfg(test)]
mod tests;
