#!/usr/bin/env node
import console from "node:console";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { maskRust } from "./nir1-packing/final-request/architecture.mjs";

// Closed per file: adding an agent_writes entry point requires updating this check.
const ALLOWED = {
  "server.rs": ["EventWriteExemption"],
  "tools/chronicle.rs": [
    "agent_event_create_impl",
    "AgentEventCreatePayload",
    "agent_event_update_with_request_impl",
    "AgentEventUpdatePayload",
    "agent_event_delete_with_request_impl",
    "AgentEventIdPayload",
    "agent_scene_event_mutate_impl",
    "AgentSceneEventPayload",
    "agent_event_set_participants_with_request_impl",
    "AgentEventParticipantsPayload",
    "agent_event_relation_mutate_impl",
    "AgentEventRelationPayload",
    // 保存された結果を読むだけで、書かない（同じ要求の再送の照合）。
    "agent_event_delete_replay",
    "agent_event_relation_replay",
    "agent_event_update_replay",
    "agent_event_participants_replay",
    "agent_scene_event_replay",
  ],
  "tools/foreshadow.rs": [
    "agent_foreshadow_create_with_surface_impl",
    "AgentForeshadowCreatePayload",
    "agent_foreshadow_update_with_request_impl",
    "AgentForeshadowUpdatePayload",
  ],
  "tools/snippets.rs": [
    "agent_snippet_create_with_surface_impl",
    "AgentSnippetCreatePayload",
    "AuthorshipSpanInput",
  ],
  "tools/codex.rs": [
    "agent_codex_create_with_tags_impl",
    "mcp_codex_update_impl",
    "McpCodexBodyRequest",
    "AgentCodexCreatePayload",
    "AgentCodexUpdatePayload",
    "AuthorshipSpanInput",
    "agent_undo_journal_impl",
    "AgentUndoJournalPayload",
    // Error type only: it lets the tool report a version conflict, not write.
    "CodexUpdateVersionConflict",
  ],
};

const FORBIDDEN =
  /^(?:SummaryWriter|SummaryOrigin|normalize_summary_for_storage|Unmarked|renderer_codex_.*)$/;

function checkFile(file, source) {
  const code = maskRust(source, { maskStrings: true });
  const tokens = [];
  const lines = [];
  for (const [i, line] of code.split("\n").entries()) {
    for (const text of line.match(/(?:r#)?\p{XID_Continue}+|::|\S/gu) ?? []) {
      tokens.push(text.replace(/^r#/, ""));
      lines.push(i + 1);
    }
  }
  const errors = [];
  const denied = new Set();

  // Walk use trees, checking the original item rather than its local alias.
  function checkPath(i, prefix) {
    const name = tokens[i];
    if (name === "{") {
      i++;
      while (i < tokens.length && tokens[i] !== "}") {
        i = checkPath(i, prefix);
        if (tokens[i] === "as") i += 2;
        if (tokens[i] !== ",") break;
        i++;
      }
      return i + 1;
    }
    if (prefix === "grimodex_db::agent_writes") {
      if (!ALLOWED[file]?.includes(name)) denied.add(i);
    } else if (
      prefix === "grimodex_db" &&
      name === "agent_writes" &&
      tokens[i + 1] !== "::"
    ) {
      // Importing the module itself would hide subsequent item references.
      denied.add(i);
    }
    if (tokens[i + 1] === "::") return checkPath(i + 2, `${prefix}::${name}`);
    return i + 1;
  }

  // A `use` statement rooted at `grimodex_db::` (plain or grouped).
  function inGrimodexDbUse(i) {
    for (let j = i - 1; j >= 0 && tokens[j] !== ";"; j--) {
      if (tokens[j] === "use") {
        return tokens[j + 1] === "grimodex_db" && tokens[j + 2] === "::";
      }
    }
    return false;
  }

  for (const [i, name] of tokens.entries()) {
    if (name === "grimodex_db" && tokens[i + 1] === "::") {
      checkPath(i + 2, name);
    }
    // Every `agent_writes` must be reached as `grimodex_db::agent_writes`
    // (directly or in a grimodex_db use tree). Crate aliases (`g::`), globs
    // and bare module names would otherwise bypass the table.
    if (
      name === "agent_writes" &&
      !(tokens[i - 1] === "::" && tokens[i - 2] === "grimodex_db") &&
      !inGrimodexDbUse(i)
    ) {
      denied.add(i);
    }
    if (FORBIDDEN.test(name) || denied.has(i)) {
      errors.push(`${file}:${lines[i]}: ${name}`);
    }
  }
  return errors;
}

export function validateMcpSummaryWriterBoundary({
  repoRoot = path.resolve(import.meta.dirname, "../.."),
} = {}) {
  const src = path.join(repoRoot, "src-tauri/crates/grimodex-mcp/src");
  return readdirSync(src, { recursive: true })
    .filter((file) => file.endsWith(".rs"))
    .sort()
    .flatMap((file) =>
      checkFile(
        file.split(path.sep).join("/"),
        readFileSync(path.join(src, file), "utf8"),
      ),
    );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const errors = validateMcpSummaryWriterBoundary();
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("ok");
  }
}
