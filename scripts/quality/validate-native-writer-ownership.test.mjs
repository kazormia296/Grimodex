import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  extractDmlMutations,
  isAllowedForWriter,
  validateNativeWriterOwnership,
} from "./validate-native-writer-ownership.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const REGISTRY_PATH = path.join(
  REPO_ROOT,
  "policies/narrative/protected-writers.json",
);

const EXPECTED_C2A_WRITERS = new Map([
  ["narrative_extraction_tasks", "narrative.extraction-task"],
  ["narrative_extraction_attempts", "narrative.extraction-attempt"],
  ["narrative_extraction_artifacts", "narrative.extraction-artifact"],
  ["narrative_extraction_stage_model_bindings", "narrative.stage-provenance"],
  ["narrative_extraction_stage_receipts", "narrative.stage-provenance"],
]);

test("NIR-1 cache ownership is scoped to its exact module and table", () => {
  const directory =
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_chronicle_index/";
  const owns = (file, table) =>
    isAllowedForWriter(file, "narrative.authority", table);
  assert.equal(
    owns(`${directory}publish.rs`, "narrative_nir1_chronicle_vectors"),
    true,
  );
  assert.equal(
    owns(`${directory}publish.rs`, "narrative_semantic_index_metadata"),
    true,
  );
  assert.equal(
    owns(`${directory}invalidate.rs`, "narrative_semantic_index_metadata"),
    true,
  );
  assert.equal(
    owns(`${directory}invalidate.rs`, "narrative_nir1_chronicle_vectors"),
    false,
  );
  assert.equal(
    owns(`${directory}publish.rs`, "narrative_consumer_freshness"),
    false,
  );
  assert.equal(
    owns(
      "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_entity_relation_index.rs",
      "narrative_semantic_index_metadata",
    ),
    true,
  );
  assert.equal(
    owns(
      "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_entity_relation_index.rs",
      "narrative_consumer_freshness",
    ),
    false,
  );
  assert.equal(
    owns(`${directory}query.rs`, "narrative_nir1_chronicle_vectors"),
    false,
  );
  assert.equal(
    owns(
      "electron/native/grimodex-node/src/publish.rs",
      "narrative_nir1_chronicle_vectors",
    ),
    false,
  );
});

test("UPDATE detection accepts OR, quoted identifiers, newlines, and aliases", () => {
  assert.deepEqual(
    extractDmlMutations(
      'UPDATE OR REPLACE\n`narrative_extraction_runs` AS "run"\nSET status = ?;',
    ),
    [
      {
        table: "narrative_extraction_runs",
        snippet:
          'UPDATE OR REPLACE `narrative_extraction_runs` AS "run" SET',
      },
    ],
  );
  assert.deepEqual(
    extractDmlMutations('UPDATE "codex_entries" e SET version = version + 1;'),
    [{ table: "codex_entries", snippet: 'UPDATE "codex_entries" e SET' }],
  );
});

test("UPDATE detection ignores prose and still flags an unregistered file", () => {
  assert.deepEqual(
    extractDmlMutations("update events before and after must match"),
    [],
  );
  const [mutation] = extractDmlMutations(
    "UPDATE narrative_proposals SET status = 'ready'",
  );
  assert.equal(mutation.table, "narrative_proposals");
  assert.equal(
    isAllowedForWriter(
      "src-tauri/crates/grimodex-db/src/unregistered_writer.rs",
      "narrative.authority",
      mutation.table,
    ),
    false,
  );
});

test("C2A protected tables use the exact Native writer registry and pass ownership", () => {
  const registry = JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
  const actual = new Map(
    registry
      .filter((entry) => EXPECTED_C2A_WRITERS.has(entry.table))
      .map((entry) => [entry.table, entry]),
  );

  assert.deepEqual(
    [...actual.keys()].sort(),
    [...EXPECTED_C2A_WRITERS.keys()].sort(),
  );
  for (const [table, writer] of EXPECTED_C2A_WRITERS) {
    assert.equal(actual.get(table).enforcement, "active");
    assert.equal(actual.get(table).writer, writer);
  }

  const result = validateNativeWriterOwnership({
    repoRoot: REPO_ROOT,
    registryPath: REGISTRY_PATH,
  });
  assert.deepEqual(result.violations, []);
});

test("UPDATE の追加の許可は、表ごとの完全一致の path だけ", () => {
  const dir = "src-tauri/crates/grimodex-db/src/narrative_extraction/";
  assert.ok(
    isAllowedForWriter(
      dir + "task_leases.rs",
      "narrative.authority",
      "narrative_extraction_runs",
    ),
  );
  // 同名の別の場所の file と、別の表には広がらない。
  assert.ok(
    !isAllowedForWriter(
      "src-tauri/crates/grimodex-core/src/writer.rs",
      "narrative.authority",
      "narrative_scene_scope_bindings",
    ),
  );
  assert.ok(
    !isAllowedForWriter(
      "src-tauri/crates/grimodex-core/src/integrity.rs",
      "codex.entry",
      "codex_entries",
    ),
  );
  assert.ok(
    !isAllowedForWriter(
      dir + "task_leases.rs",
      "narrative.authority",
      "narrative_proposals",
    ),
  );
});

test("場面の本文の投影値はツリーの表と指定の path にだけ書ける", () => {
  const src = "src-tauri/crates/grimodex-db/src/";
  const scene = src + "authorship_feed/scene.rs";
  const allowed = (path) => isAllowedForWriter(path, "tree.node", "tree_nodes");
  assert.ok(allowed(scene));
  assert.ok(!isAllowedForWriter(scene, "codex.entry", "codex_entries"));
  assert.ok(!allowed(src + "scene.rs"));
  assert.ok(allowed(src + "scene_body.rs"));
  assert.ok(allowed(src + "domain_writes.rs"));
});

test("Codex の投影値の書込みは本体の表と指定の path だけ", () => {
  const src = "src-tauri/crates/grimodex-db/src/";
  const entry = src + "authorship_feed/codex_entry.rs";
  assert.ok(isAllowedForWriter(entry, "codex.entry", "codex_entries"));
  assert.ok(!isAllowedForWriter(entry, "codex.phase", "codex_entry_phases"));
  assert.ok(
    !isAllowedForWriter(src + "codex_entry.rs", "codex.entry", "codex_entries"),
  );
});

test("詳細の投影値の書込みは値の表と指定の path だけ", () => {
  const src = "src-tauri/crates/grimodex-db/src/";
  const detail = src + "authorship_feed/base_detail.rs";
  const allowed = (path) =>
    isAllowedForWriter(path, "codex.detail", "codex_detail_values");
  assert.ok(allowed(detail));
  assert.ok(!allowed(src + "base_detail.rs"));
  assert.ok(!isAllowedForWriter(detail, "codex.entry", "codex_entries"));
  assert.ok(
    !isAllowedForWriter(detail, "codex.phase", "codex_phase_detail_overrides"),
  );
  assert.ok(allowed(src + "codex_writes.rs"));
  assert.ok(allowed(src + "agent_writes.rs"));
  assert.ok(allowed(src + "domain_writes.rs"));
});

test("段階の投影値の書込みは段階の表と指定の path だけ", () => {
  const src = "src-tauri/crates/grimodex-db/src/";
  const phase = src + "authorship_feed/phase.rs";
  assert.ok(isAllowedForWriter(phase, "codex.phase", "codex_entry_phases"));
  assert.ok(!isAllowedForWriter(phase, "codex.entry", "codex_entries"));
  assert.ok(
    !isAllowedForWriter(phase, "codex.phase", "codex_phase_detail_overrides"),
  );
  assert.ok(
    !isAllowedForWriter(src + "phase.rs", "codex.phase", "codex_entry_phases"),
  );
});

test("断片の投影値の書込みは断片の表と指定の path だけ", () => {
  const src = "src-tauri/crates/grimodex-db/src/";
  const snippet = src + "authorship_feed/snippet.rs";
  const allowed = (path) => isAllowedForWriter(path, "snippet.entry", "snippets");
  assert.ok(allowed(snippet));
  assert.ok(!allowed(src + "snippet.rs"));
  assert.ok(!isAllowedForWriter(snippet, "codex.entry", "codex_entries"));
  assert.ok(allowed(src + "snippet_writes.rs"));
});

test("サンプルの作成の許可は、Phase の表の 1 path だけ", () => {
  const seed = "src-tauri/crates/grimodex-db/src/sample_seed.rs";
  assert.ok(isAllowedForWriter(seed, "codex.phase", "codex_entry_phases"));
  assert.ok(
    !isAllowedForWriter(seed, "codex.phase", "codex_phase_detail_overrides"),
  );
  assert.ok(
    !isAllowedForWriter(
      "src-tauri/crates/grimodex-core/src/sample_seed.rs",
      "codex.phase",
      "codex_entry_phases",
    ),
  );
});

test("行の継続で分かれた UPDATE も拾う", () => {
  const source = [
    'conn.execute("UPDATE codex_entries \\',
    '   SET version = 1", [])',
  ].join("\n");
  assert.deepEqual(
    extractDmlMutations(source).map((m) => m.table),
    ["codex_entries"],
  );
});
