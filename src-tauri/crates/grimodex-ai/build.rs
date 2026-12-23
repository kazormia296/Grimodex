use serde::Deserialize;
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

// 一件ごとの検査は、この crate の試験と共有する（src/lib.rs の #[path] も同じファイルを読む）。
#[path = "tool_manifest_rules.rs"]
mod tool_manifest_rules;
use tool_manifest_rules::{check_tool, Tool};

#[derive(Debug, Deserialize)]
struct Manifest {
    version: u32,
    tools: Vec<Tool>,
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../agent-tool-manifest.json");
    println!("cargo:rerun-if-changed={}", manifest_path.display());

    let manifest: Manifest = serde_json::from_str(&fs::read_to_string(&manifest_path)?)?;
    if manifest.version != 1 {
        return Err(format!(
            "unsupported agent tool manifest version {}",
            manifest.version
        )
        .into());
    }

    let mut names = HashSet::new();
    let mut read_only = Vec::new();
    let mut mutating = Vec::new();
    for tool in &manifest.tools {
        check_tool(tool)?;
        if !names.insert(tool.name.clone()) {
            return Err(format!("duplicate tool in manifest: {}", tool.name).into());
        }
        if tool.capability == "read" {
            read_only.push(tool.name.as_str());
        } else {
            mutating.push(tool.name.as_str());
        }
    }

    let generated = format!(
        "// @generated from agent-tool-manifest.json\n\
         pub(crate) const HERMES_READ_ONLY_TOOL_NAMES: &[&str] = &{read_only:?};\n\
         #[allow(dead_code)]\n\
         pub(crate) const HERMES_BLOCKED_TOOL_NAMES: &[&str] = &{mutating:?};\n"
    );
    let out_path = PathBuf::from(std::env::var("OUT_DIR")?).join("agent_tool_manifest.rs");
    fs::write(out_path, generated)?;
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("agent tool manifest validation failed: {error}");
        std::process::exit(1);
    }
}
