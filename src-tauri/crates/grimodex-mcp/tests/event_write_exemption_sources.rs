use std::fs;
use std::path::{Path, PathBuf};

fn rust_sources(dir: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            rust_sources(&path, files);
        } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "rs") {
            files.push(path);
        }
    }
}

#[test]
fn event_write_exemption_construction_is_limited_to_startup_and_the_update_writer() {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let server_path = workspace.join("src-tauri/crates/grimodex-mcp/src/server.rs");
    let writer_path = workspace.join("src-tauri/crates/grimodex-db/src/agent_writes.rs");
    let mut files = Vec::new();
    for path in ["src-tauri/src", "electron/native/grimodex-node/src"] {
        rust_sources(&workspace.join(path), &mut files);
    }
    for entry in fs::read_dir(workspace.join("src-tauri/crates")).unwrap() {
        let src = entry.unwrap().path().join("src");
        if src.is_dir() {
            rust_sources(&src, &mut files);
        }
    }

    let mcp_constructor = concat!("EventWriteExemption", "::McpNoApproval{");
    let approved_variant = concat!("EventWriteExemption", "::Approved(");
    let mut mcp_sites = Vec::new();
    let mut approved_sites = Vec::new();
    for file in &files {
        let source = fs::read_to_string(file)
            .unwrap()
            .split_whitespace()
            .collect::<String>();
        mcp_sites.extend(source.matches(mcp_constructor).map(|_| file.clone()));
        approved_sites.extend(source.matches(approved_variant).map(|_| file.clone()));
    }
    assert_eq!(mcp_sites, std::slice::from_ref(&server_path));
    // One construction in the writer and one pattern match in the field check.
    assert_eq!(approved_sites, [writer_path.clone(), writer_path.clone()]);

    let server = fs::read_to_string(server_path).unwrap();
    let (_, startup) = server.split_once("pub fn new_with_license_file(").unwrap();
    let (startup, _) = startup
        .split_once("pub(crate) fn event_write_exemption(")
        .unwrap();
    assert!(startup
        .split_whitespace()
        .collect::<String>()
        .contains(mcp_constructor));

    let writer = fs::read_to_string(writer_path).unwrap();
    let (_, update) = writer
        .split_once("fn agent_event_update_with_request_and_authority_impl(")
        .unwrap();
    let (update, _) = update
        .split_once("pub fn agent_event_delete_impl(")
        .unwrap();
    assert!(update
        .split_whitespace()
        .collect::<String>()
        .contains(&format!("{approved_variant}approval)")));
    assert_eq!(
        writer
            .matches("mcp_exemption: Option<&EventWriteExemption")
            .count(),
        2
    );
    let native = writer.split_whitespace().collect::<String>();
    assert!(native.contains("agent_event_update_with_request_impl(db,payload,None,None)"));
    assert!(native.contains("Some(context),None,AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED,"));

    // The public preview and both writer entry points pass the same flag as their last argument.
    let section = |source: &str, start: &str, end: &str| {
        let (_, after) = source.split_once(start).unwrap();
        let (section, _) = after.split_once(end).unwrap();
        section.split_whitespace().collect::<String>()
    };
    let preview = fs::read_to_string(
        workspace.join("src-tauri/crates/grimodex-db/src/agent_event_update_preview.rs"),
    )
    .unwrap();
    let approval_flag = "AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED";
    for entry in [
        section(
            &preview,
            "pub fn agent_event_update_preview(",
            "fn agent_event_update_preview_gated(",
        ),
        section(
            &writer,
            "pub fn agent_event_update_with_request_impl(",
            "pub fn agent_event_update_with_authority_impl(",
        ),
        section(
            &writer,
            "pub fn agent_event_update_with_authority_impl(",
            "struct CurrentChronicleRange {",
        ),
    ] {
        assert_eq!(entry.matches(approval_flag).count(), 1, "{entry}");
        assert!(entry.contains(&format!("{approval_flag},)")), "{entry}");
    }

    let chronicle =
        fs::read_to_string(workspace.join("src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs"))
            .unwrap();
    let (production, _) = chronicle.split_once("#[cfg(test)]").unwrap();
    let (_, update_tool) = production.split_once("pub async fn update_event(").unwrap();
    let (update_tool, _) = update_tool
        .split_once("pub async fn delete_event(")
        .unwrap();
    let borrow = "server.event_write_exemption()";
    assert_eq!(production.matches(borrow).count(), 1);
    assert!(update_tool.contains(borrow));
}
