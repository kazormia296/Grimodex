#![cfg(feature = "native-current-human-capture")]

use super::*;

pub(crate) fn viewpoint(shared: &Nir1ProjectReads) -> Option<&str> {
    let A3QueryOutcome::Ready(query) = shared.query().ok()? else {
        return None;
    };
    query.viewpoint.as_deref()
}

pub(crate) fn visible(
    conn: &Connection,
    project: &str,
    id: &str,
    shared: &Nir1ProjectReads,
) -> anyhow::Result<bool> {
    let (Some(authority), Ok(A3QueryOutcome::Ready(query))) = (shared.authority(), shared.query())
    else {
        return Ok(false);
    };
    let phases = load_a3_phases(conn, project, id)?;
    if !is_a3_visible_context_mode(&phases.base_context_mode) {
        return Ok(false);
    }
    let resolution = resolve_a3_phase_set(
        &phases,
        "draft",
        authority,
        &authority.mappings[query.mapping_index],
        &query.phase_resolution_mode,
        &query.effective_axis,
        shared.story_statuses(),
    );
    Ok(resolution.reason.is_none()
        && is_a3_visible_context_mode(&resolution.effective_context_mode))
}
