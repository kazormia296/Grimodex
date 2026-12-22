use super::*;

const PLAIN: &str = "テストの概要\n一行目";

fn document_fixture() -> Connection {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "テスト作品");
    insert_project(&conn, "p2", "別作品");
    insert_codex_entry(&conn, "parent", "p1", "一行目", "lore");
    insert_codex_entry(&conn, "document", "p1", "項目", "character");
    insert_codex_entry(&conn, "foreign", "p2", "項目", "character");
    conn.execute(
        "UPDATE codex_entries SET summary = ?1 WHERE id IN ('document', 'foreign')",
        params![summary_doc_from_plain(PLAIN)],
    )
    .unwrap();
    conn.execute(
        "UPDATE codex_entries SET parent_id = 'parent' WHERE id = 'document'",
        [],
    )
    .unwrap();
    link_tag(&conn, "p1", "document", "test");
    conn
}

fn assert_document_row(rows: &[CodexEntrySummary]) {
    assert_eq!(codex_ids(rows), ["document"]);
    assert_eq!(rows[0].summary.as_deref(), Some(PLAIN));
}

#[test]
fn shared_row_flattens_list_type_and_tag_summaries() {
    let conn = document_fixture();
    let list = list_codex_entries(&conn, "p1", &CodexFilter::default()).unwrap();
    assert_eq!(codex_ids(&list), ["parent", "document"]);
    assert_eq!(list[0].summary, None);
    assert_eq!(list[1].summary.as_deref(), Some(PLAIN));
    for filter in [
        CodexFilter {
            type_slug: Some("character".into()),
            ..Default::default()
        },
        CodexFilter {
            tag: Some("test".into()),
            ..Default::default()
        },
    ] {
        assert_document_row(&list_codex_entries(&conn, "p1", &filter).unwrap());
    }
}

#[test]
fn shared_row_flattens_name_search_summaries() {
    let conn = document_fixture();
    assert_document_row(&find_codex_by_name(&conn, "p1", "項目").unwrap());
}

#[test]
fn shared_row_flattens_child_summaries() {
    let conn = document_fixture();
    let parent = get_codex_entry_full(&conn, "p1", "parent").unwrap();
    assert_document_row(&parent.children);
}

#[test]
fn detail_flattens_base_summary_and_rejects_foreign_id() {
    let conn = document_fixture();
    assert!(get_codex_entry_full(&conn, "p1", "foreign").is_err());
    let detail = get_codex_entry_full(&conn, "p1", "document").unwrap();
    assert_eq!(detail.summary.summary.as_deref(), Some(PLAIN));
}

#[test]
fn search_flattens_like_and_fts_excerpts() {
    let conn = document_fixture();
    seed_codex_fts(&conn);
    let hits = ["テス", "テスト"].map(|query| {
        search_fts(&conn, "p1", query, "codex", 20)
            .unwrap()
            .into_iter()
            .map(|hit| (hit.id, hit.excerpt))
            .collect::<Vec<_>>()
    });
    assert_eq!(
        hits,
        ["テス", "テスト"].map(|_| vec![("document".into(), PLAIN.into())])
    );
}

#[test]
fn tag_search_flattens_summary() {
    let conn = document_fixture();
    let hits = search_codex_by_tags(&conn, "p1", &["test".into()]).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, "document");
    assert_eq!(hits[0].summary, PLAIN);
}

#[test]
fn related_entries_flatten_summary() {
    let conn = document_fixture();
    let hits = find_related_entries(&conn, "p1", "parent", None).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, "document");
    assert_eq!(hits[0].summary, PLAIN);
}
