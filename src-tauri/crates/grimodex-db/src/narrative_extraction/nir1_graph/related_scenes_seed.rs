use super::*;
use std::time::Duration;

// provisional: to be set from measurement
pub(super) const BEGIN: Duration = Duration::from_millis(40);
pub(super) const RECHECK: Duration = Duration::from_millis(100);
pub(super) const ROWS: usize = 2048;
pub(super) const CANDIDATES: usize = 8;

impl GraphRequalificationInput<'_> {
    pub fn select_seed(
        _conn: &Connection,
        _project: &str,
        _scene: &str,
        _started: Instant,
        _check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<Option<(String, &'static str)>> {
        Ok(None)
    }
}
