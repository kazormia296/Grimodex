use std::collections::HashSet;

use rusqlite::{params, Connection};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

pub(super) const DUPLICATE_REVIEW_REQUIRED: &str = "NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED:";

/// Normalized live titles read before any Prepare, Apply, or Redo writes.
#[derive(Default)]
pub(super) struct LiveChronicleTitles(HashSet<String>);

impl LiveChronicleTitles {
    pub(super) fn load(conn: &Connection, project_id: &str) -> anyhow::Result<Self> {
        let mut statement = conn.prepare("SELECT title FROM events WHERE project_id = ?1")?;
        let titles = statement
            .query_map([project_id], |row| row.get::<_, String>(0))?
            .map(|row| row.map(|title| normalize_title(&title)))
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self(titles))
    }

    pub(super) fn insert(&mut self, title: &str) {
        self.0.insert(normalize_title(title));
    }

    pub(super) fn contains(&self, title: &str) -> bool {
        self.0.contains(&normalize_title(title))
    }

    pub(super) fn validate_duplicate_review(
        &self,
        conn: &Connection,
        proposal_id: &str,
        revision_id: &str,
        human_chose_create_as_new: bool,
    ) -> anyhow::Result<()> {
        if self.0.is_empty() {
            return Ok(());
        }
        let payload: String = conn.query_row(
            "SELECT payload_json FROM narrative_proposal_revisions
              WHERE id = ?1 AND proposal_id = ?2",
            params![revision_id, proposal_id],
            |row| row.get(0),
        )?;
        let payload: Value = serde_json::from_str(&payload)?;
        let title = payload.get("title").and_then(Value::as_str).ok_or_else(|| {
            anyhow::anyhow!(
                "NEX_PROPOSAL_PAYLOAD_MISMATCH: Proposal '{proposal_id}' revision '{revision_id}' has no title"
            )
        })?;
        anyhow::ensure!(
            !self.contains(title) || human_chose_create_as_new,
            "{DUPLICATE_REVIEW_REQUIRED} Proposal '{proposal_id}' revision '{revision_id}' requires create-as-new approval"
        );
        Ok(())
    }
}

// The three stages are separate so that the parity test can say which one drifted.
// The renderer runs the same stages in the same order (existingEventMatcher.ts).

/// Edge space: Rust `char::is_whitespace` plus U+FEFF, which only ECMAScript trims.
/// The renderer adds U+0085, which only Rust trims, so both sides use the same set.
fn trim_title_edges(title: &str) -> &str {
    title.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
}

fn nfc_title(title: &str) -> String {
    title.nfc().collect()
}

/// `str::to_lowercase` handles the final sigma, which depends on its neighbors.
fn lowercase_title(title: &str) -> String {
    title.to_lowercase()
}

pub(super) fn normalize_title(title: &str) -> String {
    lowercase_title(&nfc_title(trim_title_edges(title)))
}

#[cfg(test)]
mod parity;

#[cfg(test)]
mod tests {
    use super::normalize_title;
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TitleExample {
        left: String,
        right: String,
        renderer_match: bool,
    }

    #[test]
    fn native_chronicle_titles_match_the_shared_renderer_examples() {
        let examples: Vec<TitleExample> = serde_json::from_str(include_str!(
            "../../tests/fixtures/chronicle_title_match_examples.json"
        ))
        .expect("shared Chronicle title match examples");
        for example in examples {
            assert_eq!(
                normalize_title(&example.left) == normalize_title(&example.right),
                example.renderer_match,
                "{:?} vs {:?}",
                example.left,
                example.right
            );
        }
    }
}
