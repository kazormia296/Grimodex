//! Standalone `grimodex-mcp` binary.
//!
//! Thin shim over the library entry point. The real logic lives in
//! `lib.rs` (`run`/`run_blocking`) so the main Grimodex app binary can call
//! the same code via its `mcp` subcommand without shelling out to a separate
//! executable. This `[[bin]]` is kept for dev/CI and headless servers (no
//! webkit/ort load-time deps), per the unification plan.

use clap::Parser;
use std::io::Write;

fn main() -> anyhow::Result<()> {
    let fixed_stderr = grimodex_mcp::fixed_stderr_enabled();
    let cli = if fixed_stderr {
        match grimodex_mcp::Cli::try_parse() {
            Ok(cli) => cli,
            Err(error) if error.use_stderr() => {
                // 仮の文。この target からは lib の helper を呼べないので、同じ書き方を直接使う。
                let _ = writeln!(std::io::stderr(), "grimodex-mcp: invalid command line");
                std::process::exit(2);
            }
            Err(error) => error.exit(),
        }
    } else {
        grimodex_mcp::Cli::parse()
    };
    #[cfg(debug_assertions)]
    if fixed_stderr {
        std::panic::set_hook(Box::new(|info| {
            if let Some(location) = info.location() {
                tracing::error!(file = location.file(), line = location.line(), "MCP panic");
            } else {
                tracing::error!("MCP panic");
            }
            // 仮の文。この target からは lib の helper を呼べないので、同じ書き方を直接使う。
            let _ = writeln!(std::io::stderr(), "grimodex-mcp: internal failure");
        }));
    }
    grimodex_mcp::run_blocking(cli)
}
