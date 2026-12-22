use super::*;
use crate::narrative_extraction::author_declaration_summary::{read_only, READ_FAILED};
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use std::sync::{Arc, Mutex};

#[derive(Default, Debug)]
struct Trace {
    writes: usize,
    settings: usize,
    transactions: Vec<String>,
    denied: usize,
}

#[derive(Clone, Copy)]
enum Fault {
    None,
    Read(&'static str, &'static str),
    End(&'static str),
    Restore,
}

fn observe(db: &Database, fault: Fault) -> anyhow::Result<Arc<Mutex<Trace>>> {
    let trace = Arc::new(Mutex::new(Trace::default()));
    let seen = trace.clone();
    db.with_conn_mut(|conn| {
        conn.authorizer(Some(move |ctx: AuthContext<'_>| {
            let mut seen = seen.lock().unwrap();
            let deny = match ctx.action {
                AuthAction::Pragma {
                    pragma_name: "query_only",
                    pragma_value,
                } => {
                    if pragma_value.is_some() {
                        seen.settings += 1;
                    }
                    matches!(fault, Fault::Restore) && seen.settings == 2
                }
                AuthAction::Transaction { operation } => {
                    let name = format!("{operation:?}");
                    let deny = matches!(fault,Fault::End(end) if end==name);
                    seen.transactions.push(name);
                    deny
                }
                AuthAction::Read {
                    table_name,
                    column_name,
                } => matches!(fault,Fault::Read(t,c) if t==table_name && c==column_name),
                AuthAction::Select | AuthAction::Recursive | AuthAction::Function { .. } => false,
                _ => {
                    seen.writes += 1;
                    false
                }
            };
            if deny {
                seen.denied += 1;
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }))?;
        Ok(())
    })?;
    Ok(trace)
}

fn detach(db: &Database) -> anyhow::Result<()> {
    db.with_conn_mut(|conn| Ok(conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?))
}

fn fingerprint(db: &Database) -> anyhow::Result<Vec<u8>> {
    use sha2::{Digest, Sha256};
    db.with_conn(|conn| {
        let mut digest=Sha256::new();
        // 仮想表の中身は実体の表で比べる。
        let mut tables=conn.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type IN ('table','shadow') ORDER BY name")?;
        for name in tables.query_map([],|r|r.get::<_,String>(0))? {
            let name=name?;
            digest.update(name.as_bytes());
            let mut query=conn.prepare(&format!("SELECT * FROM \"{}\"",name.replace('"',"\"\"")))?;
            let cols=query.column_count();
            let mut rows=query.query([])?;
            while let Some(row)=rows.next()? {
                for i in 0..cols {digest.update(format!("{:?};",row.get_ref(i)?).as_bytes());}
            }
        }
        Ok(digest.finalize().to_vec())
    })
}

const PROBE: &str = "UPDATE events SET title='changed' WHERE id='E'";

fn next_operation(db: &Database, original: bool) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        assert!(conn.is_autocommit());
        assert_eq!(
            conn.pragma_query_value(None, "query_only", |r| r.get::<_, bool>(0))?,
            original
        );
        if original {
            assert_eq!(
                conn.execute(PROBE, []).unwrap_err().sqlite_error_code(),
                Some(rusqlite::ErrorCode::ReadOnly)
            );
        } else {
            assert_eq!(conn.execute(PROBE, [])?, 1);
        }
        Ok(())
    })
}

#[test]
fn one_read_transaction_and_no_write_attempts() -> anyhow::Result<()> {
    for original in [false, true] {
        let db = basic()?;
        db.with_conn(|conn| Ok(conn.pragma_update(None, "query_only", original)?))?;
        let before = fingerprint(&db)?;
        let trace = observe(&db, Fault::None)?;
        assert_eq!(
            summary(&db, PROJECT)?,
            json!({"notHandMade":0,"undeterminable":0,"notCounted":0,"fieldsUndeterminable":0,"matchedConfirmed":0,"matchedNotConfirmed":0,"candidatePending":0,"notComparable":0,"notComparableByReason":{"sceneNotInScope":0,"runNotCompleted":0,"sceneNotInSnapshot":0,"bodyVersionMismatch":0,"unknown":0,"noBoundScene":0},"declarationOnly":1})
        );
        detach(&db)?;
        let trace = trace.lock().unwrap();
        assert_eq!(trace.writes, 0);
        assert_eq!(trace.transactions, ["Begin", "Commit"]);
        assert_eq!(trace.settings, 2);
        assert_eq!(before, fingerprint(&db)?);
        next_operation(&db, original)?;
    }
    Ok(())
}

#[test]
fn query_only_refuses_an_update_of_an_existing_row() -> anyhow::Result<()> {
    let db = basic()?;
    assert!(!db.with_conn(|conn| Ok(
        conn.pragma_query_value(None, "query_only", |r| r.get::<_, bool>(0))?
    ))?);
    let before = fingerprint(&db)?;
    let trace = observe(&db, Fault::None)?;
    let err = read_only(&db, |conn| Ok(conn.execute(PROBE, [])?)).unwrap_err();
    assert_eq!(
        err.downcast_ref::<rusqlite::Error>()
            .unwrap()
            .sqlite_error_code(),
        Some(rusqlite::ErrorCode::ReadOnly)
    );
    detach(&db)?;
    let trace = trace.lock().unwrap();
    assert_eq!(trace.writes, 1);
    assert_eq!(trace.transactions, ["Begin", "Rollback"]);
    assert_eq!(before, fingerprint(&db)?);
    next_operation(&db, false)
}

#[test]
fn prepare_errors_are_fixed_and_original_settings_survive() -> anyhow::Result<()> {
    for (table, column) in [
        ("narrative_proposal_revisions", "payload_json"),
        ("narrative_semantic_epochs", "created_at"),
        ("narrative_extraction_artifacts", "payload_digest"),
        ("narrative_proposal_sets", "summary_json"),
    ] {
        for original in [false, true] {
            let db = with_p("Other", false, true)?;
            db.with_conn(|conn| Ok(conn.pragma_update(None, "query_only", original)?))?;
            let before = fingerprint(&db)?;
            let trace = observe(&db, Fault::Read(table, column))?;
            assert_eq!(
                summary(&db, PROJECT).unwrap_err().to_string(),
                READ_FAILED,
                "{table}"
            );
            detach(&db)?;
            let trace = trace.lock().unwrap();
            assert_eq!(trace.denied, 1);
            assert_eq!(trace.writes, 0);
            assert_eq!(trace.transactions, ["Begin", "Rollback"]);
            assert_eq!(trace.settings, 2);
            assert_eq!(before, fingerprint(&db)?);
            next_operation(&db, original)?;
        }
    }
    Ok(())
}

#[test]
fn a_failed_transaction_end_or_setting_restore_quarantines_the_connection() -> anyhow::Result<()> {
    for fault in [Fault::End("Commit"), Fault::End("Rollback"), Fault::Restore] {
        let db = basic()?;
        let trace = observe(&db, fault)?;
        let result = if matches!(fault, Fault::End("Rollback")) {
            read_only(&db, |_| anyhow::bail!("read error"))
        } else {
            summary(&db, PROJECT)
        };
        assert_eq!(result.unwrap_err().to_string(), READ_FAILED);
        assert!(db.with_conn(|_| Ok(())).is_err());
        let trace = trace.lock().unwrap();
        assert!(trace.denied > 0);
        assert_eq!(trace.writes, 0);
    }
    Ok(())
}
