use super::{
    ensure_event_delete_allowed, removed_via_for_authority_route,
    validate_agent_field_authority_for_entity, EVENT_AUTHORITY_FIELDS,
};

/// 削除の承認カードを作る前に、書込みと同じ二つの検査を読み取りで行う。
pub fn agent_event_delete_check_impl(
    db: &crate::Database,
    project_id: &str,
    event_id: &str,
) -> &'static str {
    if project_id.trim().is_empty() || event_id.trim().is_empty() {
        return "refused";
    }
    let via = removed_via_for_authority_route("interactive-agent-command");
    let checked = db.with_read_transaction(|conn| {
        ensure_event_delete_allowed(conn, project_id, event_id, via)?;
        let paths = EVENT_AUTHORITY_FIELDS
            .iter()
            .map(|path| (*path).to_string())
            .collect::<Vec<_>>();
        let now = chrono::Utc::now().to_rfc3339();
        validate_agent_field_authority_for_entity(conn, project_id, "event", event_id, &paths, &now)
    });
    if checked.is_ok() {
        "deletable"
    } else {
        "refused"
    }
}
