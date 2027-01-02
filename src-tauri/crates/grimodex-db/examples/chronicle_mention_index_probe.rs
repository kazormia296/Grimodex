//! 年表の試験用 DB の写しで、承認した出来事の照合と索引の準備を調べる。
use anyhow::{ensure, Result};
use grimodex_core::narrative_ir::CHRONICLE_EVENT_PROPOSAL_KIND;
use grimodex_db::{
    narrative_extraction::{
        nir1_chronicle_index::{prepare_chronicle_index_build, NirIndexBuildRead},
        read_revision_material_membership, MaterialMembershipRead,
    },
    state::WorkspaceAuthority,
    Database,
};
use serde_json::json;
use std::path::Path;

fn main() -> Result<()> {
    let args = std::env::args().collect::<Vec<_>>();
    ensure!(
        args.len() == 3,
        "usage: chronicle_mention_index_probe <database copy> <project-id>"
    );
    let path = Path::new(&args[1]).canonicalize()?;
    let project = &args[2];
    ensure!(path.is_file(), "database copy required");
    let directory = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("database directory required"))?;
    let authority =
        WorkspaceAuthority::from_database_for_test(Database::new(&path)?, directory.to_owned())?;
    let result = authority.db().with_read_transaction(|conn| {
        let count = match prepare_chronicle_index_build(
            conn,
            authority.nir_chronicle_index_runtime(),
            project,
        )? {
            NirIndexBuildRead::Ready { documents, .. } => documents.len(),
            NirIndexBuildRead::AlreadyUsable => anyhow::bail!("index already usable"),
            NirIndexBuildRead::Unavailable { reason } => anyhow::bail!("{reason:?}"),
        };
        let mut stmt = conn.prepare(
            "SELECT p.current_revision_id FROM narrative_proposals p
             JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id
             WHERE s.project_id = ?1 AND p.kind = ?2 AND p.status = 'approved'
             ORDER BY p.id",
        )?;
        let mut rows = stmt.query((project, CHRONICLE_EVENT_PROPOSAL_KIND))?;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            let revision: String = row.get(0)?;
            let (status, codes, has_sent_mentions) =
                match read_revision_material_membership(conn, project, &revision)? {
                    MaterialMembershipRead::Complete(m) => {
                        ("complete".to_owned(), vec![], m.has_sent_mentions())
                    }
                    MaterialMembershipRead::Unavailable { status, issues } => (
                        format!("{status:?}"),
                        issues.iter().map(|issue| issue.code).collect(),
                        false,
                    ),
                };
            let mut event = json!({"revision": revision, "status": status, "codes": codes});
            if has_sent_mentions {
                event["hasSentMentions"] = json!(true);
            }
            events.push(event);
        }
        Ok(json!({"documentCount": count, "events": events}))
    })?;
    println!("{result}");
    Ok(())
}
