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
    Ready { object_key: serde_json::Value },
    AlreadyApplied { object_key: serde_json::Value },
    Changed,
    NotInProject,
    UnsupportedNode,
}

pub(crate) fn read_projected_field(
    _conn: &rusqlite::Connection,
    _project_id: &str,
    _field: &ProjectedField<'_>,
    _expected: &str,
    _next: &str,
) -> anyhow::Result<FieldState> {
    anyhow::bail!("not implemented")
}

#[cfg(test)]
mod tests;
