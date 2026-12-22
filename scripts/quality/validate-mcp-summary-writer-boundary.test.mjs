import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { validateMcpSummaryWriterBoundary } from "./validate-mcp-summary-writer-boundary.mjs";

function validateFixture(t, file, source) {
  const scratchpad = path.resolve(import.meta.dirname, "../../scratchpad");
  mkdirSync(scratchpad, { recursive: true });
  const repoRoot = mkdtempSync(path.join(scratchpad, "mcp-writer-"));
  t.after(() => {
    rmSync(repoRoot, { recursive: true, force: true });
    // Remove the shared fixture parent only when this test left it empty.
    try {
      rmdirSync(scratchpad);
    } catch {
      // Not empty: another fixture or the caller still owns it.
    }
  });
  const target = path.join(repoRoot, "src-tauri/crates/grimodex-mcp/src", file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, source);
  return validateMcpSummaryWriterBoundary({ repoRoot });
}

describe("validate-mcp-summary-writer-boundary", () => {
  it("accepts the checked-in MCP crate", () => {
    assert.deepEqual(validateMcpSummaryWriterBoundary(), []);
  });

  for (const name of [
    "SummaryWriter",
    "SummaryOrigin",
    "Unmarked",
    "renderer_codex_x_wire_impl",
    "renderer_codex_create_impl",
    "normalize_summary_for_storage",
  ]) {
    it(`rejects ${name} even in mod tests`, (t) => {
      const source = `#[cfg(test)]\nmod tests {\n    use crate::${name};\n}`;
      assert.deepEqual(validateFixture(t, "tools/nested/mod.rs", source), [
        `tools/nested/mod.rs:3: ${name}`,
      ]);
    });
  }

  it("ignores comments, literals and partial identifier matches", (t) => {
    const source = String.raw`
      // SummaryWriter
      /* SummaryOrigin /* nested */ Unmarked */
      let s = "\"renderer_codex_create_impl\"";
      let raw = r##"a " grimodex_db::agent_writes::unknown
        normalize_summary_for_storage"##;
      use crate::{SummaryWriterExtra, NotUnmarked, my_renderer_codex_x};
    `;
    assert.deepEqual(validateFixture(t, "lib.rs", source), []);
  });

  it("permits a listed name only in its listed file", (t) => {
    const source = "use grimodex_db::agent_writes::AgentCodexCreatePayload;";
    assert.deepEqual(validateFixture(t, "tools/codex.rs", source), []);
    assert.deepEqual(validateFixture(t, "tools/scene.rs", source), [
      "tools/scene.rs:1: AgentCodexCreatePayload",
    ]);
  });

  it("checks each original name in a grouped import", (t) => {
    const source = `use grimodex_db::agent_writes::{
      AgentCodexCreatePayload as Payload,
      /* not for codex */ AgentEventIdPayload,
    };`;
    assert.deepEqual(validateFixture(t, "tools/codex.rs", source), [
      "tools/codex.rs:3: AgentEventIdPayload",
    ]);
  });

  it("rejects an unlisted qualified call", (t) => {
    const source = "fn f() { grimodex_db::agent_writes::unknown_impl(); }";
    assert.deepEqual(validateFixture(t, "tools/codex.rs", source), [
      "tools/codex.rs:1: unknown_impl",
    ]);
  });

  it("rejects crate aliases, globs and bare module paths to agent_writes", (t) => {
    const cases = [
      "use grimodex_db as g;\nfn f() { g::agent_writes::evil_impl(); }",
      "use grimodex_db::*;\nfn f() { agent_writes::evil_impl(); }",
      "use grimodex_db::{self as g};\nfn f() { g::agent_writes::evil_impl(); }",
      "extern crate grimodex_db as g;\nfn f() { g::agent_writes::evil_impl(); }",
    ];
    for (const source of cases) {
      const errors = validateFixture(t, "tools/codex.rs", source);
      assert.ok(
        errors.some((line) => line.endsWith(": agent_writes")),
        `expected an agent_writes violation for: ${source}`,
      );
    }
  });

  it("rejects wildcard and module imports that bypass the list", (t) => {
    const source = `use grimodex_db::{agent_writes::{*}};
      use grimodex_db::agent_writes as writes;`;
    assert.deepEqual(validateFixture(t, "server.rs", source), [
      "server.rs:1: *",
      "server.rs:2: agent_writes",
    ]);
  });
});
