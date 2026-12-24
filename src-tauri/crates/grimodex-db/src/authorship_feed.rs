/// 監査の記録に書く値。呼び手が決める。
pub(crate) struct FeedAudit<'a> {
    pub(crate) domain: &'a str,
    pub(crate) op_type: &'a str,
    pub(crate) payload: &'a str,
    pub(crate) session_id: &'a str,
    pub(crate) timestamp_ms: i64,
}

/// 書き換える保存欄が載る鎖の key。
pub(crate) struct FeedTarget {
    pub(crate) object_key: serde_json::Value,
    pub(crate) change_kind: &'static str,
    pub(crate) changed_paths: Vec<String>,
}

pub(crate) fn write_and_append_feed_updates_in_tx(
    _conn: &rusqlite::Connection,
    _project_id: &str,
    _targets: &[FeedTarget],
    _audit: &FeedAudit<'_>,
    _write: impl FnOnce(&rusqlite::Connection) -> anyhow::Result<()>,
) -> anyhow::Result<usize> {
    anyhow::bail!("not implemented")
}

#[cfg(test)]
mod tests;
