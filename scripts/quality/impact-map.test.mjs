import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import yaml from "js-yaml";

import {
  DOCS_READER_VITEST_FILES,
  LIGHT_SUITE_DEFINITIONS,
  collectChangedPaths,
  docsMarkdownOnlyCommands,
  formatImpactSummary,
  isDocsMarkdownOnlyChange,
  parseImpactMap,
  runSelectedSuites,
  selectImpact,
  validateAcceptanceGateRegistration,
} from "./impact-map.mjs";
import { planImpactCommands } from "../local-ci-impact-parts.mjs";
import {
  C2ZC_RUST_ACCEPTANCE_GATES,
  C2ZC_RUST_ACCEPTANCE_RUNNER_COMMAND,
} from "../c2zc-rust-acceptance-receipt.mjs";

test("the AI routing light suite executes browser transport contracts", () => {
  const commandText = JSON.stringify(
    LIGHT_SUITE_DEFINITIONS["ai-routing"].commands,
  );
  assert.match(commandText, /src\/lib\/browser-ai\.test\.ts/);
  assert.match(commandText, /src\/lib\/browser-mock\.ai-runtime\.test\.ts/);
  assert.match(commandText, /test:cloudflare-editor-deploy/);
  assert.match(commandText, /electron\/preload\/index\.test\.ts/);
});

test("the current Human capture preload test selects the AI routing contract", async () => {
  const [impactMapSource, qualityManifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(
      new URL("../../evals/quality-manifest.yaml", import.meta.url),
      "utf8",
    ),
  ]);
  const selection = selectImpact(parseImpactMap(impactMapSource), [
    "electron/preload/index.test.ts",
  ]);
  const manifest = yaml.load(qualityManifestSource);

  assert.deepEqual(selection.unmatchedPaths, []);
  assert.ok(selection.matchedRuleIds.includes("ai-routing"));
  assert.ok(selection.suiteIds.includes("ai-routing"));
  assert.ok(selection.requirementIds.includes("GDX-ROUTE-001"));
  assert.equal(selection.fallback, false);
  assert.ok(
    manifest.requirements
      .find((requirement) => requirement.id === "GDX-ROUTE-001")
      .lightTests.includes("electron/preload/index.test.ts"),
  );
});

test("agent tool input digest edits retain the IPC authority evaluation coverage", async () => {
  const source = await readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8");
  const map = parseImpactMap(source);
  const ipc = selectImpact(map, ["electron/main/ipc.ts"]);
  const digest = selectImpact(map, ["electron/main/agentToolInputDigest.ts"]);

  assert.equal(digest.fallback, false);
  for (const id of ipc.suiteIds) assert.ok(digest.suiteIds.includes(id), id);
  for (const id of ipc.requirementIds) assert.ok(digest.requirementIds.includes(id), id);
  const runsIpcTests = digest.suiteIds.some((id) =>
    LIGHT_SUITE_DEFINITIONS[id].commands.some((command) =>
      command.includes("electron/main/ipc.test.ts"),
    ),
  );
  assert.ok(runsIpcTests, "run the capability and digest integration tests");
});

test("Windows command runners invoke pnpm shims directly", async () => {
  const [impactSource, evaluationRuntimeSource, certifySource] =
    await Promise.all([
      readFile(new URL("./impact-map.mjs", import.meta.url), "utf8"),
      readFile(
        new URL("./quality-evaluation-runtime.mjs", import.meta.url),
        "utf8",
      ),
      readFile(new URL("./certify-gate-b2.mjs", import.meta.url), "utf8"),
    ]);
  assert.match(impactSource, /pnpm\.cmd/);
  assert.match(evaluationRuntimeSource, /pnpm\.cmd/);
  assert.doesNotMatch(impactSource, /process\.env\.ComSpec/);
  assert.doesNotMatch(evaluationRuntimeSource, /process\.env\.ComSpec/);
  assert.doesNotMatch(certifySource, /process\.env\.ComSpec/);
  assert.doesNotMatch(impactSource, /\["\/d", "\/s", "\/c"/);
  assert.doesNotMatch(evaluationRuntimeSource, /\["\/d", "\/s", "\/c"/);
  assert.doesNotMatch(certifySource, /\["\/d", "\/s", "\/c"/);
});

test("the Narrative Extraction suite executes the deterministic Human Gold gate", () => {
  const commandText = JSON.stringify(
    LIGHT_SUITE_DEFINITIONS["narrative-extraction"].commands,
  );
  assert.match(commandText, /eval:narrative/);
});

test("the Narrative runtime suite executes incremental Freshness integration", () => {
  const commands = LIGHT_SUITE_DEFINITIONS["narrative-runtime"].commands;
  const commandLines = commands.map((command) => command.join(" "));
  const commandText = JSON.stringify(commands);
  assert.match(commandText, /test:narrative:run-kind-policy/);
  assert.match(commandText, /test:narrative:execution-state/);
  assert.match(commandText, /electron\/main\/narrativeFreshness\.test\.ts/);
  assert.match(commandText, /electron\/tsconfig\.json/);
  assert.match(commandText, /narrative_runtime_authority/);
  assert.match(commandText, /narrative_incremental_freshness_runtime/);
  assert.match(commandText, /narrative_change_feed/);
  assert.ok(
    commandLines.includes(
      "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --test narrative_change_feed fresh_schema_22_contains_the_canonical_writer_origin_contract -- --exact --test-threads=1",
    ),
  );
  assert.match(commandText, /electron\/native\/grimodex-node\/Cargo\.toml/);
  assert.ok(
    commandLines.includes(
      "pnpm test:electron --run electron/main/narrativeFreshness.test.ts",
    ),
  );
  assert.ok(
    commandLines.includes("pnpm exec tsc -p electron/tsconfig.json --noEmit"),
  );
  assert.ok(
    commandLines.includes(
      "cargo check --manifest-path electron/native/grimodex-node/Cargo.toml",
    ),
  );
  assert.ok(
    commandLines.includes(
      "node --test scripts/product-journey-phase1.test.mjs scripts/c2-5b-product-journeys.test.mjs scripts/c2zc-product-journeys.test.mjs",
    ),
  );
});

test("the Narrative semantic suite executes terminal timestamp and projection gates", () => {
  const commandText = JSON.stringify(
    LIGHT_SUITE_DEFINITIONS["narrative-semantic-contract"].commands,
  );
  assert.match(
    commandText,
    /narrative_extraction::execution_state::tests::run_transition_persists_millisecond_rfc3339_timestamps/,
  );
  assert.match(
    commandText,
    /narrative_extraction::repository::unit_tests::every_generic_public_task_api_rejects_runtime_owned_automatic_runs/,
  );
  assert.match(
    commandText,
    /narrative_extraction::repository::unit_tests::list_resumable_runs_orders_mixed_legacy_and_rfc3339_instants/,
  );
  assert.match(
    commandText,
    /narrative_extraction::legacy_backfill::tests::backfill_owner_finalizer_survives_generic_cancel_phase_gap/,
  );
  assert.match(commandText, /narrative_scope_authority_runtime/);
  assert.match(commandText, /narrative_scope_authority_basis/);
  assert.match(commandText, /scopeAuthorityBasisV2\.contract\.test\.ts/);
  assert.match(commandText, /projectSnapshotAdapter\.test\.ts/);
  assert.match(commandText, /extractionCoordinator\.test\.ts/);
  assert.match(commandText, /electron\/shared\/ipcContract\.test\.ts/);
  assert.match(
    commandText,
    /narrative_extraction::restore_rebuild::tests::rebuild_finalization_after_epoch_rotation_is_failed_and_returns_error/,
  );
  assert.match(commandText, /narrative_terminal_failure_projection/);
});

test("the NIR-1 Entity/Relation suite covers the typed review seam and its contracts", () => {
  const commandText = JSON.stringify(
    LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands,
  );
  for (const expected of [
    "CodexEntityRelationReviewDialog.integration.test.tsx",
    "useCodexEntityRelationReview.test.tsx",
    "nir1PhaseParity.test.ts",
    "nir1RevealParity.test.ts",
    "finalizeTurnPayload.test.ts",
    "nir1_prepared_request::tests",
    "nir1EntityRelationRevisionApi.test.ts",
    "tauri.electron.test.ts",
    "electron/main/ipc.test.ts",
    "electron/main/profileEgress.test.ts",
    "electron/shared/nir1EntityRelationIpcContract.test.ts",
    "narrative_nir1",
    "narrative_extraction::nir1_entity_relation",
    "release_schema_migration",
    "workspace_migration_supervisor",
    "scripts/chronicle-extraction-product-journey.test.mjs",
    "scripts/chronicle-edited-apply-product-journey.test.mjs",
    "scripts/chronicle-current-scene-product-journey.test.mjs",
    "scripts/codex-entity-relation-product-journey.test.mjs",
    "scripts/nir1-scene-scope-projection-product-journey.test.mjs",
    "product-journey-shards.test.mjs",
  ]) {
    assert.match(commandText, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("NIR-1 Entity/Relation paths select their dedicated suite without losing shared overlap", async () => {
  const [source, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(
      new URL("../../evals/quality-manifest.yaml", import.meta.url),
      "utf8",
    ),
  ]);
  const map = parseImpactMap(source);
  const manifest = yaml.load(manifestSource);
  const dedicatedPaths = [
    "src/features/codex/CodexEntityRelationReviewDialog.tsx",
    "src/features/codex/useCodexEntityRelationReview.ts",
    "src/features/narrative-semantic-core/nir1EntityRelationRevisionApi.ts",
    "src/lib/tauri.ts",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_entity_relation.rs",
    "src/features/related-scenes/nir1RelatedScenesFusion.ts",
    "src/features/related-scenes/nir1RelatedScenesFusion.test.ts",
    "src/features/ai-context/finalizeTurnPayload.test.ts",
    "test-fixtures/nir1-df06-plain-chat.json",
    "src/prompts/ja/chatSystem.ts",
    "src/prompts/ja/chatSystemBase.txt",
    "src/prompts/ja/chatSystemDataBoundaryReminder.txt",
    "electron/native/grimodex-node/src/nir1_prepared_request.rs",
    "scripts/chronicle-extraction-product-journey.test.mjs",
    "scripts/chronicle-edited-apply-product-journey.test.mjs",
    "scripts/chronicle-current-scene-product-journey.test.mjs",
    "scripts/codex-entity-relation-product-journey.test.mjs",
    "scripts/nir1-scene-scope-projection-product-journey.test.mjs",
    "electron/scripts/nir1-scene-scope-projection-product-journey.mjs",
    // CP-4 S1e A-2: a PR that only adds the evaluation feature to `default`
    // or `licensing`, or a build script that reads it, runs the Native
    // architecture check.
    "electron/native/grimodex-node/Cargo.toml",
    "electron/native/grimodex-node/build.rs",
  ];
  for (const changedPath of dedicatedPaths) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.matchedRuleIds.includes("nir1-entity-relation-review"));
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"));
    for (const requirementId of [
      "GDX-NARR-SEMANTIC-CONTRACT-001",
      "GDX-GROUND-001",
      "GDX-ARTIFACT-001",
      "GDX-TRACE-001",
      "GDX-POLICY-001",
    ]) {
      assert.ok(selection.requirementIds.includes(requirementId), changedPath);
    }
    assert.equal(selection.fallback, false);
  }
  for (const requirementId of ["GDX-GROUND-001", "GDX-ARTIFACT-001"]) {
    const requirement = manifest.requirements.find(
      (candidate) => candidate.id === requirementId,
    );
    assert.ok(requirement, requirementId);
    for (const implementation of [
      "electron/native/grimodex-node/src/nir1_prepared_request.rs",
      "src/prompts/ja/chatSystem.ts",
      "src/prompts/ja/chatSystemBase.txt",
      "src/prompts/ja/chatSystemDataBoundaryReminder.txt",
      "test-fixtures/nir1-df06-plain-chat.json",
    ]) {
      assert.ok(
        requirement.implementedBy.includes(implementation),
        `${requirementId}: ${implementation}`,
      );
    }
    for (const lightTest of [
      "electron/native/grimodex-node/src/nir1_prepared_request.rs",
      "src/features/ai-context/finalizeTurnPayload.test.ts",
      "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_packing_tests.rs",
    ]) {
      assert.ok(
        requirement.lightTests.includes(lightTest),
        `${requirementId}: ${lightTest}`,
      );
    }
  }
  const promptSelection = selectImpact(map, [
    "src/prompts/ja/chatSystem.ts",
    "src/prompts/ja/chatSystemBase.txt",
    "src/prompts/ja/chatSystemDataBoundaryReminder.txt",
  ]);
  assert.deepEqual(promptSelection.unmatchedPaths, []);
  assert.ok(promptSelection.matchedRuleIds.includes("localized-prompts"));
  assert.ok(promptSelection.suiteIds.includes("prompt-contract"));
  assert.ok(promptSelection.suiteIds.includes("nir1-entity-relation-review"));
  assert.equal(promptSelection.fallback, false);

  const sharedFixtureSelection = selectImpact(map, [
    "test-fixtures/nir1-df06-plain-chat.json",
  ]);
  assert.deepEqual(sharedFixtureSelection.unmatchedPaths, []);
  assert.ok(
    sharedFixtureSelection.matchedRuleIds.includes("localized-prompts"),
  );
  assert.ok(
    sharedFixtureSelection.matchedRuleIds.includes(
      "nir1-entity-relation-review",
    ),
  );
  assert.deepEqual(
    [...sharedFixtureSelection.suiteIds].sort(),
    ["nir1-entity-relation-review", "prompt-contract"].sort(),
  );
  assert.equal(sharedFixtureSelection.fallback, false);
  assert.equal(sharedFixtureSelection.allSelected, false);

  const contextBuilderTestPath = "src/features/chat/contextBuilder.test.ts";
  const promptContractCommand = LIGHT_SUITE_DEFINITIONS[
    "prompt-contract"
  ].commands.map((command) => command.join(" "));
  assert.ok(
    promptContractCommand.some((command) =>
      command.includes(contextBuilderTestPath),
    ),
  );
  for (const changedPath of [
    "src/features/chat/contextBuilder.ts",
    contextBuilderTestPath,
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.deepEqual(selection.unmatchedPaths, [], changedPath);
    assert.ok(
      selection.matchedRuleIds.includes("localized-prompts"),
      changedPath,
    );
    assert.deepEqual(selection.suiteIds, ["prompt-contract"], changedPath);
    for (const requirementId of ["GDX-GROUND-001", "GDX-ARTIFACT-001"]) {
      assert.ok(selection.requirementIds.includes(requirementId), changedPath);
    }
    assert.equal(selection.fallback, false, changedPath);
    assert.equal(selection.allSelected, false, changedPath);
  }
  for (const requirementId of ["GDX-GROUND-001", "GDX-ARTIFACT-001"]) {
    const requirement = manifest.requirements.find(
      (candidate) => candidate.id === requirementId,
    );
    assert.ok(
      requirement?.lightTests.includes(contextBuilderTestPath),
      requirementId,
    );
  }

  const sharedSelection = selectImpact(map, ["electron/shared/ipcContract.ts"]);
  assert.ok(sharedSelection.matchedRuleIds.includes("nir1-entity-relation-review"));
  assert.ok(sharedSelection.matchedRuleIds.includes("narrative-semantic-contract"));
  assert.ok(sharedSelection.suiteIds.includes("narrative-semantic-contract"));
  assert.equal(sharedSelection.fallback, false);

  const sharedBoundaryExpectations = [
    ["electron/main/ipc.ts", "narrative-semantic-contract"],
    ["electron/main/profileEgress.ts", "narrative-runtime-authority"],
    ["src/lib/tauri.ts", "narrative-semantic-contract"],
    [
      "src/features/related-scenes/nir1RelatedScenesFusion.ts",
      "retrieval-grounding",
    ],
    [
      "src/features/related-scenes/nir1RelatedScenesFusion.test.ts",
      "retrieval-grounding",
    ],
    [
      "electron/scripts/product-journey-catalog.mjs",
      "narrative-maintenance-product-journeys",
    ],
    [
      "electron/scripts/product-journey-impact.mjs",
      "narrative-maintenance-product-journeys",
    ],
    [
      "scripts/electron-product-journeys.test.mjs",
      "narrative-maintenance-product-journeys",
    ],
    [
      "scripts/product-journey-backlog.test.mjs",
      "narrative-maintenance-product-journeys",
    ],
    [
      "scripts/product-journey-impact.test.mjs",
      "narrative-maintenance-product-journeys",
    ],
  ];
  for (const [changedPath, overlappingRuleId] of sharedBoundaryExpectations) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.matchedRuleIds.includes("nir1-entity-relation-review"));
    assert.ok(selection.matchedRuleIds.includes(overlappingRuleId), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }

  const unknownSelection = selectImpact(map, ["tmp/unclassified-a2-path.ts"]);
  assert.equal(unknownSelection.fallback, true);
  assert.deepEqual(unknownSelection.suiteIds, map.allSuites);
  const emptySelection = selectImpact(map, []);
  assert.equal(emptySelection.fallback, true);
  assert.deepEqual(emptySelection.suiteIds, map.allSuites);
  const unavailableSelection = selectImpact(map, ["src/features/codex/useCodexEntityRelationReview.ts"], {
    forceAllReason: "changed range unavailable",
  });
  assert.equal(unavailableSelection.fallback, true);
  assert.deepEqual(unavailableSelection.suiteIds, map.allSuites);

  const qualityDefinitionSelection = selectImpact(map, ["evals/quality-manifest.yaml"]);
  assert.deepEqual(qualityDefinitionSelection.suiteIds, map.allSuites);
  assert.equal(qualityDefinitionSelection.fallback, false);
});

test("Change Feed writer policy-only edits run the quality workflow alongside runtime policy gates", async () => {
  const [source, packageSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../package.json", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(source);
  const packageJson = JSON.parse(packageSource);
  const selection = selectImpact(map, [
    "policies/narrative/change-feed-writers.json",
  ]);

  assert.ok(
    selection.matchedRuleIds.includes("narrative-change-feed-policy-quality"),
  );
  assert.ok(selection.matchedRuleIds.includes("narrative-runtime-authority"));
  assert.ok(selection.matchedRuleIds.includes("narrative-semantic-contract"));
  assert.ok(selection.suiteIds.includes("quality-workflow"));
  assert.ok(selection.suiteIds.includes("narrative-runtime"));
  assert.ok(selection.suiteIds.includes("tool-policy"));
  assert.ok(selection.suiteIds.includes("narrative-semantic-contract"));
  assert.match(
    packageJson.scripts["test:quality"],
    /scripts\/quality\/validate-change-feed-writers\.test\.mjs/,
  );
  assert.equal(selection.fallback, false);
  assert.equal(selection.allSelected, false);
});

test("D-final current-Human acceptance and schema-v40 authority have executable Light coverage", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(
      new URL("../../evals/quality-manifest.yaml", import.meta.url),
      "utf8",
    ),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const action = "src/application/chat/chatTurnStoreActions.ts";
  const coordinator = "src/features/chat/turn/turnCoordinator.ts";
  const acceptanceTest = "src/features/chat/chatStore.test.ts";

  for (const changedPath of [action, coordinator]) {
    const selection = selectImpact(map, [changedPath]);
    assert.deepEqual(selection.unmatchedPaths, [], changedPath);
    assert.ok(selection.matchedRuleIds.includes("ai-routing"), changedPath);
    assert.ok(selection.suiteIds.includes("ai-routing"), changedPath);
    for (const requirement of ["GDX-ROUTE-001", "GDX-PRECHECK-001"]) {
      assert.ok(selection.requirementIds.includes(requirement), changedPath);
      const entry = manifest.requirements.find(
        (item) => item.id === requirement,
      );
      assert.ok(
        entry.implementedBy.includes(changedPath),
        `${requirement}: ${changedPath}`,
      );
    }
  }

  const route = manifest.requirements.find(
    (item) => item.id === "GDX-ROUTE-001",
  );
  const precheck = manifest.requirements.find(
    (item) => item.id === "GDX-PRECHECK-001",
  );
  assert.ok(route.lightTests.includes(acceptanceTest));
  assert.ok(precheck.lightTests.includes(acceptanceTest));
  assert.ok(
    LIGHT_SUITE_DEFINITIONS["ai-routing"].commands.some((command) =>
      command.includes(acceptanceTest),
    ),
  );

  const migration = "src-tauri/crates/grimodex-db/src/migrate.rs";
  const generatedContract = "src/db/generated/schema-contract.json";
  const contractTest = "src/db/schema.contract.test.ts";
  for (const changedPath of [migration, generatedContract, contractTest]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(
      selection.matchedRuleIds.includes("narrative-semantic-contract"),
      changedPath,
    );
    assert.ok(
      selection.suiteIds.includes("narrative-semantic-contract"),
      changedPath,
    );
    assert.equal(selection.fallback, false, changedPath);
  }

  const semantic = manifest.requirements.find(
    (item) => item.id === "GDX-NARR-SEMANTIC-CONTRACT-001",
  );
  assert.ok(semantic.implementedBy.includes(migration));
  assert.ok(semantic.implementedBy.includes(generatedContract));
  assert.ok(semantic.lightTests.includes(migration));
  assert.ok(semantic.lightTests.includes(contractTest));
  const artifact = manifest.requirements.find(
    (item) => item.id === "GDX-ARTIFACT-001",
  );
  assert.ok(artifact.implementedBy.includes(generatedContract));
  assert.ok(artifact.lightTests.includes(contractTest));

  const semanticCommands = LIGHT_SUITE_DEFINITIONS[
    "narrative-semantic-contract"
  ].commands.map((command) => command.join(" "));
  assert.ok(semanticCommands.some((command) => command.includes(contractTest)));
  assert.ok(
    semanticCommands.includes(
      "cargo test --manifest-path src-tauri/crates/grimodex-db/Cargo.toml --lib migrate::tests::schema_40_adds_session_scoped_human_capture_retirement_without_backfill -- --exact --test-threads=1",
    ),
  );
  assert.ok(
    semanticCommands.includes(
      "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --lib migrate::tests::schema_41_migrates_v39_and_v40_capture_rows_without_losing_tombstones -- --exact --test-threads=1",
    ),
  );

  const releaseMigration =
    "src-tauri/crates/grimodex-db/tests/release_schema_migration.rs";
  const workspaceMigration =
    "src-tauri/crates/grimodex-db/tests/workspace_migration_supervisor.rs";
  for (const changedPath of [releaseMigration, workspaceMigration]) {
    const selection = selectImpact(map, [changedPath]);
    assert.deepEqual(selection.unmatchedPaths, [], changedPath);
    assert.ok(
      selection.matchedRuleIds.includes("nir1-entity-relation-review"),
      changedPath,
    );
    assert.ok(
      selection.suiteIds.includes("nir1-entity-relation-review"),
      changedPath,
    );
    assert.ok(
      selection.requirementIds.includes("GDX-NARR-SEMANTIC-CONTRACT-001"),
      changedPath,
    );
    assert.ok(semantic.lightTests.includes(changedPath));
    assert.equal(selection.fallback, false, changedPath);
  }
  const nir1Commands = LIGHT_SUITE_DEFINITIONS[
    "nir1-entity-relation-review"
  ].commands.map((command) => command.join(" "));
  assert.ok(
    nir1Commands.includes(
      "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --test release_schema_migration",
    ),
  );
  assert.ok(
    nir1Commands.includes(
      "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --test workspace_migration_supervisor",
    ),
  );

  const changeFeed = "src-tauri/crates/grimodex-db/tests/narrative_change_feed.rs";
  const changeFeedSelection = selectImpact(map, [changeFeed]);
  assert.deepEqual(changeFeedSelection.unmatchedPaths, []);
  assert.ok(
    changeFeedSelection.matchedRuleIds.includes(
      "narrative-maintenance-product-journeys",
    ),
  );
  assert.ok(changeFeedSelection.suiteIds.includes("narrative-runtime"));
  assert.ok(changeFeedSelection.requirementIds.includes("GDX-POLICY-001"));
  assert.ok(
    manifest.requirements
      .find((item) => item.id === "GDX-POLICY-001")
      .lightTests.includes(changeFeed),
  );
  assert.equal(changeFeedSelection.fallback, false);
  assert.ok(
    LIGHT_SUITE_DEFINITIONS["narrative-runtime"].commands.some((command) =>
      command.includes("fresh_schema_22_contains_the_canonical_writer_origin_contract"),
    ),
  );

  const rendererSql = "src-tauri/crates/grimodex-db/src/execute.rs";
  const rendererSqlTest =
    "execute::tests::renderer_v40_chat_insert_allows_only_canonical_capture_state_retirement";
  const rendererDeleteTest =
    "execute::tests::renderer_parent_deletes_cleanup_captures_through_native_triggers";
  const rendererSqlSelection = selectImpact(map, [rendererSql]);
  assert.deepEqual(rendererSqlSelection.unmatchedPaths, []);
  assert.ok(
    rendererSqlSelection.matchedRuleIds.includes("narrative-runtime-authority"),
  );
  assert.ok(rendererSqlSelection.suiteIds.includes("narrative-runtime"));
  assert.ok(rendererSqlSelection.requirementIds.includes("GDX-POLICY-001"));
  assert.equal(rendererSqlSelection.fallback, false);
  const policy = manifest.requirements.find(
    (item) => item.id === "GDX-POLICY-001",
  );
  assert.ok(policy.implementedBy.includes(rendererSql));
  assert.ok(policy.lightTests.includes(rendererSql));
  assert.ok(
    LIGHT_SUITE_DEFINITIONS["narrative-runtime"].commands.some((command) =>
      command.includes(rendererSqlTest),
    ),
  );
  assert.ok(
    LIGHT_SUITE_DEFINITIONS["narrative-runtime"].commands.some((command) =>
      command.includes(rendererDeleteTest),
    ),
  );
});

test("NIR-1 post-B paths select executable core/DB checks and retain separate Native acceptance", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const implementations = [
    "src-tauri/crates/grimodex-core/src/narrative_nir1_receipt.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation/history_context.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation/history_reads.rs",
    "electron/native/grimodex-node/src/nir1_generation.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation_history.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation_history/generation_storage_adapter/session_run.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/candidates.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/input.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/scenes.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/memory.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_packing.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_context.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_requalification.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_budget.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_adoption.rs",
  ];
  const tests = [
    "src-tauri/crates/grimodex-core/tests/narrative_nir1_receipt.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation/tests.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation/history_context.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation/history_reads.rs",
    "electron/native/grimodex-node/src/nir1_generation.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation_history.rs",
    "src-tauri/crates/grimodex-db/src/nir1_generation_history/generation_storage_adapter/session_run.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/tests.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/oracle_tests.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_packing_tests.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_packing_session_tests.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_context.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_requalification.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_budget.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_adoption.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_budget_tests.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_adoption_tests.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_adoption_session_tests.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_history_packing_session_tests.rs",
    "electron/native/grimodex-node/src/nir1_history_turns_tests.rs",
  ];
  const nativeAcceptance = "electron/native/grimodex-node/src/nir1_graph_activation_tests.rs";
  const g01Assets = ["evals/nir1-g01/fixture.v1.json", "src/features/related-scenes/nir1G01Feasibility.test.ts"];
  const graphCaseAssets = [
    "evals/nir1-graph/manifest.v1.json",
    "evals/nir1-graph/g05-current-revision-freshness.v1.json",
    "scripts/quality/nir1-graph/contract.mjs",
    "scripts/quality/nir1-graph/contract.test.mjs",
  ];
  const postBCandidatePaths = [
    "docs/plans/nir1-c-scene-connection-candidate.md",
    "docs/plans/nir1-d1-snapshot-candidate.md",
    "docs/plans/nir1-d2b-dispatch-candidate.md",
    "docs/plans/nir1-d2b-history-gap-candidate.md",
    "docs/plans/nir1-d2b-storage-candidate.md",
    "docs/plans/nir1-post-b-candidate.md",
    "src-tauri/crates/grimodex-db/Cargo.toml",
    "src-tauri/crates/grimodex-db/src/lib.rs",
    "src-tauri/crates/grimodex-db/src/profile_egress_policy.rs",
    "src-tauri/crates/grimodex-db/tests/release_schema_migration.rs",
    "src-tauri/crates/grimodex-db/tests/workspace_migration_supervisor.rs",
    "src/db/narrativeChangeFeedSchema.test.ts",
  ];
  for (const changedPath of [
    ...implementations,
    ...tests,
    nativeAcceptance,
    ...g01Assets,
    ...graphCaseAssets,
    ...postBCandidatePaths,
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.matchedRuleIds.includes("nir1-entity-relation-review"), changedPath);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  const postBSelection = selectImpact(map, postBCandidatePaths);
  assert.deepEqual(postBSelection.unmatchedPaths, []);
  assert.equal(postBSelection.fallback, false);
  assert.equal(postBSelection.allSelected, false);
  assert.deepEqual(postBSelection.suiteIds, [
    "tool-policy",
    "narrative-runtime",
    "nir1-entity-relation-review",
  ]);
  assert.ok(
    postBSelection.matchedRuleIds.includes("narrative-runtime-authority"),
  );
  assert.ok(postBSelection.suiteIds.includes("narrative-runtime"));
  assert.ok(postBSelection.suiteIds.includes("tool-policy"));
  for (const requirementId of ["GDX-ARTIFACT-001", "GDX-NARR-SEMANTIC-CONTRACT-001"]) {
    const requirement = manifest.requirements.find((candidate) => candidate.id === requirementId);
    assert.ok(requirement, requirementId);
    for (const implementation of implementations) {
      assert.ok(requirement.implementedBy.includes(implementation), `${requirementId}: ${implementation}`);
    }
    for (const testPath of tests) {
      assert.ok(requirement.lightTests.includes(testPath), `${requirementId}: ${testPath}`);
    }
  }
  const commandLines = LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands
    .map((command) => command.join(" "));
  const ground = manifest.requirements.find((candidate) => candidate.id === "GDX-GROUND-001");
  assert.ok(ground.implementedBy.includes(g01Assets[0]));
  assert.ok(ground.lightTests.includes(g01Assets[1]));
  assert.ok(commandLines.some((command) => command.includes(g01Assets[1])));
  assert.ok(ground.implementedBy.includes(graphCaseAssets[0]));
  assert.ok(ground.lightTests.includes(graphCaseAssets[3]));
  assert.ok(commandLines.some((command) => command.includes(graphCaseAssets[3])));
  for (const command of [
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-core --test narrative_nir1_receipt",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --lib narrative_extraction::nir1_graph -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --lib narrative_extraction::nir1_packing -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --lib nir1_generation::tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --lib nir1_generation::history_context::tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::nir1_history_context::tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::nir1_history_requalification::tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::nir1_history_budget -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::nir1_history_adoption -- --test-threads=1",
    "cargo test --manifest-path electron/native/grimodex-node/Cargo.toml --lib nir1_prepared_request::history_turns_tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib nir1_generation::tests::hc1_reads -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::nir1_packing -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::nir1_graph::scene_disclosure -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::nir1_graph::related_scenes_requalification -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --lib narrative_extraction::scene_body_declaration -- --test-threads=1",
    "cargo test --manifest-path electron/native/grimodex-node/Cargo.toml --lib nir1_generation::tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --lib nir1_generation_history::tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --lib nir1_generation_history::generation_storage_adapter::adapter_tests -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --test release_schema_migration",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --test workspace_migration_supervisor",
    // DA-2b typed writers (DR-DA2-57): feature-gated, so named here.
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features native-current-human-capture --test chat_typed_writers --test d2a_m_t_typed_writers --test d2a_restricted_generic_sql_shapes",
    "cargo test --manifest-path electron/native/grimodex-node/Cargo.toml --lib typed_writers::tests -- --test-threads=1",
    // The license crate runs in both configurations; distribution leaves
    // `licensing` off.
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-license",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-license --features licensing",
  ]) {
    assert.ok(commandLines.includes(command), command);
  }
  const semantic = manifest.requirements.find((candidate) => candidate.id === "GDX-NARR-SEMANTIC-CONTRACT-001");
  assert.ok(semantic.heavyTests.includes(nativeAcceptance));
  assert.equal(semantic.lightTests.includes(nativeAcceptance), false);
});

test("final NIR drafts and workspace authority select narrow quality suites", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  const nirDrafts = [
    "docs/plans/nir1-c-memory-capacity-delta-draft.md",
    "docs/plans/nir1-c-scene-body-disclosure-delta-draft.md",
    "docs/plans/nir1-c-target-scene-body-authority-proposal-draft.md",
    "docs/plans/nir1-d2b-history-authority-proposal-draft.md",
  ];
  const workspaceAuthority =
    "src-tauri/crates/grimodex-db/src/state.rs";

  for (const changedPath of nirDrafts) {
    const selection = selectImpact(map, [changedPath]);
    assert.deepEqual(selection.unmatchedPaths, [], changedPath);
    assert.ok(
      selection.matchedRuleIds.includes("nir1-entity-relation-review"),
      changedPath,
    );
    assert.deepEqual(selection.suiteIds, ["nir1-entity-relation-review"], changedPath);
    assert.equal(selection.fallback, false, changedPath);
    assert.equal(selection.allSelected, false, changedPath);
  }

  const authoritySelection = selectImpact(map, [workspaceAuthority]);
  assert.deepEqual(authoritySelection.unmatchedPaths, []);
  for (const ruleId of [
    "narrative-semantic-contract",
    "nir1-entity-relation-review",
    "narrative-maintenance-product-journeys",
    "narrative-runtime-authority",
  ]) {
    assert.ok(authoritySelection.matchedRuleIds.includes(ruleId), ruleId);
  }
  assert.deepEqual(
    [...authoritySelection.suiteIds].sort(),
    [
      "narrative-runtime",
      "narrative-semantic-contract",
      "nir1-entity-relation-review",
      "tool-policy",
    ].sort(),
  );
  assert.equal(authoritySelection.fallback, false);
  assert.equal(authoritySelection.allSelected, false);

  const combinedSelection = selectImpact(map, [
    ...nirDrafts,
    workspaceAuthority,
  ]);
  assert.deepEqual(combinedSelection.unmatchedPaths, []);
  assert.equal(combinedSelection.fallback, false);
  assert.equal(combinedSelection.allSelected, false);
  assert.deepEqual(
    [...combinedSelection.suiteIds].sort(),
    [...authoritySelection.suiteIds].sort(),
  );
});

test("incremental Freshness runtime changes select the Narrative runtime gate", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);

  for (const changedPath of [
    "policies/narrative/narrative-run-kind-policy.json",
    "policies/narrative/schemas/narrative-run-kind-policy.schema.json",
    "scripts/quality/validate-run-kind-policy.mjs",
    "scripts/quality/validate-run-kind-policy.test.mjs",
    "scripts/quality/validate-execution-state-authority.mjs",
    "scripts/quality/validate-execution-state-authority.test.mjs",
    "policies/narrative/narrative-failure-policy.json",
    "electron/main/index.ts",
    "electron/main/narrativeFreshness.ts",
    "electron/main/narrativeFreshness.test.ts",
    "electron/shared/ipcContract.ts",
    "electron/shared/ipcContract.test.ts",
    "electron/native/grimodex-node/Cargo.toml",
    "electron/native/grimodex-node/index.d.ts",
    "electron/native/grimodex-node/src/lib.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/incremental_freshness.rs",
    "src-tauri/crates/grimodex-db/tests/narrative_incremental_freshness_runtime.rs",
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(
      selection.matchedRuleIds.includes("narrative-runtime-authority"),
      changedPath,
    );
    assert.ok(selection.requirementIds.includes("GDX-POLICY-001"));
    assert.ok(selection.requirementIds.includes("GDX-TRACE-001"));
    assert.ok(selection.suiteIds.includes("narrative-runtime"));
    assert.equal(selection.fallback, false);
  }
});

test("the Narrative Extraction command includes deterministic Detail contracts", async () => {
  const packageJson = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const command = packageJson.scripts["eval:narrative"];

  assert.match(command, /src\/features\/codex\/details/);
  assert.match(command, /detailPresets\.test\.ts/);
  assert.match(command, /detailPresets\.semantic\.test\.ts/);
});

test("the Narrative Extraction command includes deterministic Temporal contracts", async () => {
  const packageJson = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const command = packageJson.scripts["eval:narrative"];

  assert.match(command, /narrative-extraction\/temporal/);
  assert.match(command, /application\/narrative-extraction\/temporal/);
  assert.match(command, /chronicle\/calendar/);
  assert.match(command, /ChronicleCalendarEditor\.test\.tsx/);
  assert.match(command, /ChronicleCalendarPopover\.test\.tsx/);
  assert.match(command, /ChronicleToolbar\.test\.tsx/);
  assert.match(command, /projectCalendarSchema\.test\.ts/);
  assert.match(command, /projectSnapshotApi\.test\.ts/);
});

test("Narrative Extraction changes select every Narrative semantic requirement", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  const selection = selectImpact(map, [
    "src/features/narrative-extraction/eval/scorer.ts",
  ]);

  assert.ok(selection.matchedRuleIds.includes("narrative-extraction"));
  assert.ok(selection.suiteIds.includes("narrative-extraction"));
  for (const requirementId of [
    "GDX-NARR-EVAL-001",
    "GDX-NARR-EVIDENCE-001",
    "GDX-NARR-SEMANTIC-001",
    "GDX-NARR-COVERAGE-001",
    "GDX-NARR-DETAIL-001",
    "GDX-NARR-TEMPORAL-001",
  ]) {
    assert.ok(selection.requirementIds.includes(requirementId));
  }
  assert.equal(selection.fallback, false);
});

test("Narrative diagnostic fixtures route through the conservative quality gate", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  const selection = selectImpact(map, [
    "evals/narrative/cases/chronicle-motif-boundary-v1.yaml",
  ]);

  assert.ok(selection.matchedRuleIds.includes("quality-foundation"));
  assert.ok(selection.matchedRuleIds.includes("narrative-extraction"));
  for (const requirementId of [
    "GDX-NARR-EVAL-001",
    "GDX-NARR-EVIDENCE-001",
    "GDX-NARR-SEMANTIC-001",
  ]) {
    assert.ok(selection.requirementIds.includes(requirementId));
  }
  assert.equal(selection.requirementIds.includes("GDX-NARR-MOTIF-001"), false);
  assert.deepEqual(selection.suiteIds, map.allSuites);
  assert.equal(selection.fallback, false);
});

test("shared agent instructions and Claude adapters select all Light suites explicitly", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  for (const instructionPath of [
    "AGENTS.md",
    "CLAUDE.md",
    "GLOBAL_CLAUDE.md",
    "src-CLAUDE.md",
    "src-tauri-CLAUDE.md",
    "README.md",
    ".agents/skills/implement-feature/SKILL.md",
    ".claude/skills/implement-feature/SKILL.md",
    ".claude/skills/update-licenses/SKILL.md",
    "policies/quality/iron-laws.md",
  ]) {
    const selection = selectImpact(map, [instructionPath]);
    assert.ok(selection.matchedRuleIds.includes("quality-foundation"), instructionPath);
    assert.deepEqual(selection.suiteIds, map.allSuites, instructionPath);
    assert.ok(selection.requirementIds.includes("GDX-PRECHECK-001"), instructionPath);
    assert.ok(selection.requirementIds.includes("GDX-TRACE-001"), instructionPath);
    assert.equal(selection.fallback, false, instructionPath);
  }
});

test("NIR-0 Wave 1 contracts remain traceable to the semantic Light gate", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(
      new URL("../../evals/quality-manifest.yaml", import.meta.url),
      "utf8",
    ),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const requirement = manifest.requirements.find(
    (candidate) => candidate.id === "GDX-NARR-SEMANTIC-CONTRACT-001",
  );
  assert.ok(requirement, "semantic contract requirement must exist");
  const artifactRequirement = manifest.requirements.find(
    (candidate) => candidate.id === "GDX-ARTIFACT-001",
  );
  assert.ok(artifactRequirement, "artifact requirement must exist");
  for (const relativePath of [
    "policies/narrative/narrative-artifact-authority.json",
    "policies/narrative/schemas/narrative-artifact-authority.schema.json",
  ]) {
    assert.ok(
      artifactRequirement.implementedBy.includes(relativePath),
      `${relativePath} must be listed in artifact requirement implementedBy`,
    );
  }

  const implementations = [
    "policies/narrative/fixtures/canonical-json-number-parity.json",
    "src/features/narrative-semantic-core/contracts/scopeV2.ts",
    "src/features/narrative-semantic-core/contracts/narrativeIr.ts",
    "src/features/narrative-semantic-core/contracts/scopeRelation.ts",
    "src/features/narrative-extraction/source/digest.ts",
    "src/features/narrative-extraction/source/scopeAuthorityBasisV2.ts",
    "src/features/narrative-extraction/source/types.ts",
    "src/features/tree/api.ts",
    "src/application/narrative-extraction/nativeApi.ts",
    "src/application/narrative-extraction/projectSnapshotAdapter.ts",
    "electron/shared/ipcContract.ts",
    "src-tauri/crates/grimodex-core/src/canonical_json.rs",
    "src-tauri/crates/grimodex-core/src/narrative_ir.rs",
    "src-tauri/crates/grimodex-core/src/narrative_scope_authority_basis.rs",
    "src/features/narrative-extraction/reconciler/stageExecution.ts",
    "src/features/narrative-extraction/reconciler/types.ts",
    "src/features/narrative-extraction/reconciler/v2Adapter.ts",
    "src/features/narrative-extraction/reconciler/chroniclePromptBuilder.ts",
    "src/application/narrative-extraction/aiTasks/chronicleStageAudit.ts",
    "src/application/narrative-extraction/aiTasks/runObservationExtractionTask.ts",
    "src/application/narrative-extraction/aiTasks/runEventSynthesisTask.ts",
    "src/application/narrative-extraction/aiTasks/runStructuredRepairTask.ts",
    "src/application/narrative-extraction/extractionCoordinator.ts",
    "src/features/narrative-extraction/proposals/chronicleSceneEventAdapter.ts",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/execution_state.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/repository.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/scope_authority_runtime.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/task_leases.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/legacy_backfill.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/restore_rebuild.rs",
  ];
  const tests = [
    "src/features/narrative-semantic-core/contracts/scopeV2.test.ts",
    "src/features/narrative-semantic-core/contracts/narrativeIr.test.ts",
    "src/features/narrative-semantic-core/contracts/scopeRelation.test.ts",
    "src/features/narrative-extraction/source/canonicalJsonNumberParity.test.ts",
    "src/features/narrative-extraction/source/scopeAuthorityBasisV2.contract.test.ts",
    "src/features/tree/api.listProjection.test.ts",
    "src/application/narrative-extraction/projectSnapshotAdapter.test.ts",
    "src/application/narrative-extraction/extractionCoordinator.test.ts",
    "electron/shared/ipcContract.test.ts",
    "src-tauri/crates/grimodex-core/tests/canonical_json.rs",
    "src-tauri/crates/grimodex-core/tests/narrative_ir.rs",
    "src-tauri/crates/grimodex-core/tests/narrative_scope_authority_basis.rs",
    "src/features/narrative-extraction/reconciler/stageExecution.test.ts",
    "src/features/narrative-extraction/reconciler/v2Adapter.test.ts",
    "src/features/narrative-extraction/reconciler/chroniclePromptBuilder.test.ts",
    "src/application/narrative-extraction/aiTasks/chronicleStageAudit.test.ts",
    "src/application/narrative-extraction/aiTasks/runStructuredRepairTask.test.ts",
    "src/features/narrative-extraction/proposals/chronicleSceneEventAdapter.test.ts",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/execution_state.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/repository.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/task_leases.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/legacy_backfill.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/restore_rebuild.rs",
    "src-tauri/crates/grimodex-db/tests/narrative_terminal_failure_projection.rs",
    "src-tauri/crates/grimodex-db/tests/narrative_scope_authority_runtime.rs",
    "scripts/quality/impact-map.test.mjs",
  ];

  for (const relativePath of implementations) {
    assert.ok(
      requirement.implementedBy.includes(relativePath),
      `${relativePath} must be listed in semantic contract implementedBy`,
    );
  }
  for (const relativePath of tests) {
    assert.ok(
      requirement.lightTests.includes(relativePath),
      `${relativePath} must be listed in semantic contract lightTests`,
    );
  }

  for (const relativePath of [
    ...implementations,
    ...tests.filter(
      (relativePath) => relativePath !== "scripts/quality/impact-map.test.mjs",
    ),
  ]) {
    const selection = selectImpact(map, [relativePath]);
    assert.ok(
      selection.matchedRuleIds.includes("narrative-semantic-contract"),
      `${relativePath} must select the semantic contract rule`,
    );
    assert.ok(
      selection.requirementIds.includes("GDX-NARR-SEMANTIC-CONTRACT-001"),
      `${relativePath} must select the semantic contract requirement`,
    );
    assert.ok(
      selection.suiteIds.includes("narrative-semantic-contract"),
      `${relativePath} must select the semantic Light suite`,
    );
    assert.equal(selection.fallback, false, relativePath);
  }

  for (const relativePath of [
    "policies/narrative/narrative-artifact-authority.json",
    "policies/narrative/schemas/narrative-artifact-authority.schema.json",
  ]) {
    const selection = selectImpact(map, [relativePath]);
    assert.ok(
      selection.matchedRuleIds.includes("narrative-semantic-contract"),
      `${relativePath} must select the semantic contract rule`,
    );
    assert.ok(
      selection.requirementIds.includes("GDX-NARR-SEMANTIC-CONTRACT-001"),
      `${relativePath} must retain the semantic contract requirement`,
    );
    assert.ok(
      selection.requirementIds.includes("GDX-ARTIFACT-001"),
      `${relativePath} must select the artifact requirement`,
    );
    assert.ok(
      selection.suiteIds.includes("narrative-semantic-contract"),
      `${relativePath} must select the semantic Light suite`,
    );
    assert.equal(selection.fallback, false, relativePath);
  }
});

test("isolated Chronicle stage provenance changes select semantic and AI audit/routing gates", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  for (const changedPath of [
    "src/features/narrative-extraction/reconciler/stageProvenance.ts",
    "src/features/narrative-extraction/reconciler/stageProvenance.test.ts",
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.matchedRuleIds.includes("narrative-semantic-contract"));
    assert.ok(selection.matchedRuleIds.includes("ai-audit-runtime"));
    assert.ok(selection.matchedRuleIds.includes("ai-routing"));
    assert.ok(
      selection.requirementIds.includes("GDX-NARR-SEMANTIC-CONTRACT-001"),
    );
    assert.ok(selection.requirementIds.includes("GDX-AI-AUDIT-001"));
    assert.ok(selection.requirementIds.includes("GDX-ROUTE-001"));
    assert.ok(selection.suiteIds.includes("narrative-semantic-contract"));
    assert.ok(selection.suiteIds.includes("ai-routing"));
    assert.equal(selection.fallback, false);
  }
  const transportSelection = selectImpact(map, [
    "src/features/ai-audit/transportContext.ts",
  ]);
  assert.ok(transportSelection.matchedRuleIds.includes("ai-routing"));
  assert.ok(transportSelection.matchedRuleIds.includes("ai-audit-runtime"));
  assert.ok(transportSelection.requirementIds.includes("GDX-AI-AUDIT-001"));
});

test("Temporal IR, adapter, and Calendar changes select the Temporal requirement", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);

  for (const changedPath of [
    "src/features/narrative-extraction/temporal/graph.ts",
    "src/application/narrative-extraction/temporal/sceneTemporalAdapter.ts",
    "src/features/chronicle/calendar/extractionCalendarSnapshot.ts",
    "src/features/chronicle/ChronicleCalendarEditor.tsx",
    "src/features/chronicle/ChronicleCalendarPopover.tsx",
    "src/features/chronicle/ChronicleCalendarPopover.test.tsx",
    "src/features/revision/projectSnapshotApi.ts",
    "src/db/schema.ts",
    "electron/shared/readDomain/db/schema.ts",
    "src/db/generated/schema-contract.json",
    "src/db/projectCalendarSchema.test.ts",
    "src/lib/browser-mock.ts",
    "scripts/schema-seed-ja.sql",
    "src-tauri/crates/grimodex-core/src/workspace_schema.rs",
    "src-tauri/crates/grimodex-db/src/migrate.rs",
    "src-tauri/crates/grimodex-db/src/project_snapshots.rs",
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.requirementIds.includes("GDX-NARR-TEMPORAL-001"));
    assert.ok(selection.suiteIds.includes("narrative-extraction"));
    assert.equal(selection.fallback, false);
  }
});

test("the Drizzle schema moved to electron/shared keeps its narrative selection and joins the read-tool policy", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  const legacy = selectImpact(map, ["src/db/schema.ts"]);
  const canonical = selectImpact(map, [
    "electron/shared/readDomain/db/schema.ts",
  ]);

  assert.equal(canonical.fallback, false);
  assert.ok(canonical.matchedRuleIds.includes("narrative-extraction"));
  assert.ok(canonical.matchedRuleIds.includes("tool-policy"));
  assert.ok(canonical.requirementIds.includes("GDX-NARR-DETAIL-001"));
  assert.ok(canonical.requirementIds.includes("GDX-NARR-TEMPORAL-001"));
  // Moving the file must never select less than editing it at the old path did.
  for (const id of legacy.suiteIds) assert.ok(canonical.suiteIds.includes(id), id);
  for (const id of legacy.requirementIds)
    assert.ok(canonical.requirementIds.includes(id), id);
  // time.ts and temporal.ts matched no rule before the move and still fall back to all suites.
  for (const moved of [
    "electron/shared/readDomain/lib/time.ts",
    "electron/shared/readDomain/lib/temporal.ts",
  ]) {
    assert.equal(selectImpact(map, [moved]).fallback, true, moved);
  }
});

test("the pure modules moved to electron/shared/readDomain (MP-4b PR-3b-2) never select less than editing them at the old path", async () => {
  const source = await readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8");
  const map = parseImpactMap(source);
  // 22 files moved from src/ (the old path is now a one-line re-export) and 3 modules split out of
  // api.ts, nodes.ts, resolveStoryRanks.ts and semanticRecall.ts. None of them is added to a rule on purpose
  // (DR-MP4-3e): adding one would narrow the selection from every suite to a few, so they stay fail-open.
  const moved = [
    "lib/fts",
    "lib/prosemirror",
    "lib/createResultMetadata",
    "lib/nativeMutationMetadata",
    "features/tree/fractionalIndex",
    "features/tree/treeReadingOrder",
    "features/tree/types",
    "features/chronicle/chronicleSecrecy",
    "features/chronicle/chronicleSnapshot",
    "features/chronicle/chronicleTime",
    "features/chronicle/chronicleReform",
    "features/chronicle/resolveSceneAnchor",
    "features/codex/context/codexVisibilityPolicy",
    "features/codex/context/resolvedCodexContext",
    "features/codex/context/resolveApplicablePhases",
    "features/codex/context/sceneTimeIndex",
    "features/codex/phaseResolver",
    "features/codex/prosemirrorTextExtractor",
    "features/foreshadow/deriveLabel",
    "features/foreshadow/normalizeForeshadowRow",
    "features/foreshadow/types",
    // MP-4b PR-8b: the dense+sparse fusion of search_codex (one file moved from src/features/chat/agent/
    // codexHybridSearch.ts, the old path now a one-line re-export). Not listed in a rule on purpose: the
    // canonical path matches no rule (every suite), which is never narrower than the old tool-policy selection.
    "features/chat/agent/codexHybridSearch",
  ];
  const created = [
    "features/chronicle/eventRows",
    "features/narrative-extraction/temporal/types",
    "features/chat/rrfK",
    // MP-4b PR-5b: the read side of the foreshadow rows, split out of src/features/foreshadow/api.ts
    // (and the coercions shared with normalizeForeshadowRow). Not listed in a rule on purpose: api.ts
    // matches no rule (every suite), so a rule here would narrow the selection below what editing api.ts gave.
    "features/foreshadow/readRows",
    "features/foreshadow/coerce",
    // MP-4b PR-7a: the read side of the chronicle rows (event, participant, scene-event, relation and
    // calendar normalizers, plus main's fail-closed event normalizer), split out of
    // src/features/chronicle/api.ts. Not listed in a rule on purpose, for the same reason as above.
    "features/chronicle/readRows",
    // MP-4b PR-8a: the pure Codex visibility decision (the body of the renderer's resolveCodexForAi),
    // split out of src/features/codex/context/codexHiddenFromAi.ts. Not listed in a rule on purpose:
    // codexHiddenFromAi.ts matches no rule (every suite), so a rule here would narrow the selection.
    "features/codex/context/codexAiVisibility",
  ];
  const splitFrom = [
    "src/features/chronicle/api.ts",
    "src/features/narrative-extraction/temporal/nodes.ts",
    "src/features/narrative-extraction/temporal/solver/resolveStoryRanks.ts",
    "src/features/chat/semanticRecall.ts",
    "src/features/foreshadow/api.ts",
    "src/features/codex/context/codexHiddenFromAi.ts",
  ];
  assert.equal(moved.length, 22);
  for (const name of moved) {
    const legacy = selectImpact(map, [`src/${name}.ts`]);
    const canonical = selectImpact(map, [`electron/shared/readDomain/${name}.ts`]);
    if (canonical.fallback) continue; // all suites is never narrower than the old selection
    assert.equal(legacy.fallback, false, name);
    for (const id of legacy.suiteIds)
      assert.ok(canonical.suiteIds.includes(id), `${name}: ${id}`);
    for (const id of legacy.requirementIds)
      assert.ok(canonical.requirementIds.includes(id), `${name}: ${id}`);
  }
  // A new module must select at least what editing the file it was split out of selected. A path that
  // matches no rule falls back to every suite (suiteIds and requirementIds both become the full set).
  const sourceSelections = splitFrom.map((path) => selectImpact(map, [path]));
  assert.ok(sourceSelections.every((selection) => selection.suiteIds.length > 0));
  for (const name of created) {
    const canonical = selectImpact(map, [`electron/shared/readDomain/${name}.ts`]);
    for (const selection of sourceSelections) {
      for (const id of selection.suiteIds)
        assert.ok(canonical.suiteIds.includes(id), `${name}: ${id}`);
      for (const id of selection.requirementIds)
        assert.ok(canonical.requirementIds.includes(id), `${name}: ${id}`);
    }
  }
});

test("the shared read core (MP-4b PR-4) selects at least what editing the file it was moved from selected", async () => {
  const source = await readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8");
  const map = parseImpactMap(source);
  // A path that matches no rule falls back to every suite (suiteIds and requirementIds become the full
  // set), so "at least" is a plain superset check and a fallback is never narrower than its source.
  const covers = (canonical, legacy, label) => {
    for (const id of legacy.suiteIds)
      assert.ok(canonical.suiteIds.includes(id), `${label}: ${id}`);
    for (const id of legacy.requirementIds)
      assert.ok(canonical.requirementIds.includes(id), `${label}: ${id}`);
  };
  // (1) The code moved out of src/features/chat/agent/toolExecutors.ts, whose edits select the tool-policy
  // suite. Those files are listed one by one in the tool-policy rule (DR-MP4-32h); a directory glob would
  // also have caught the two main-only files below and narrowed them.
  const legacy = selectImpact(map, ["src/features/chat/agent/toolExecutors.ts"]);
  assert.equal(legacy.fallback, false);
  assert.ok(legacy.suiteIds.includes("tool-policy"));
  for (const name of [
    "readExecutors",
    "treeReadTools",
    "plotThreadTools",
    "codexTagTools",
    "searchTools",
    "searchHelpers",
    "foreshadowTools",
    "chronicleTools",
    "chronicleSearchTools",
    "chronicleReadExecutors",
    // MP-4b PR-8b/10b で移設した Codex tool は、他の core file と同様に1本ずつ列挙する。
    "codexTools",
    "codexReadExecutors",
    "codexEntryTools",
    "codexEntryExecutors",
    "sharedLoader",
    "readContext",
    "toolResult",
  ]) {
    const canonical = selectImpact(map, [`electron/shared/readDomain/core/${name}.ts`]);
    assert.equal(canonical.fallback, false, name);
    covers(canonical, legacy, name);
  }
  // (2) The two files that are not code moved out of toolExecutors.ts are the main-side counterparts of
  // files that select more than tool-policy, so each must select at least what its counterpart selects.
  // sceneBody.ts is main's body reader, the counterpart of the renderer's loadSceneContent(s) in
  // src/features/tree/api.ts; readDb.ts is main's Drizzle wrapper, the counterpart of src/db/client.ts
  // and electron/main/mastraRead/db.ts. They match no rule, so they fall back to every suite.
  const treeApi = selectImpact(map, ["src/features/tree/api.ts"]);
  const sceneBody = selectImpact(map, ["electron/shared/readDomain/core/sceneBody.ts"]);
  assert.equal(sceneBody.fallback, true, "sceneBody.ts stays fail-open (every suite)");
  covers(sceneBody, treeApi, "sceneBody vs tree/api.ts");
  const readDb = selectImpact(map, ["electron/shared/readDomain/core/readDb.ts"]);
  assert.equal(readDb.fallback, true, "readDb.ts stays fail-open (every suite)");
  for (const counterpart of ["src/db/client.ts", "electron/main/mastraRead/db.ts"])
    covers(readDb, selectImpact(map, [counterpart]), `readDb vs ${counterpart}`);
  // chronicleReaders.ts holds the Drizzle selects moved out of the renderer's src/features/chronicle/api.ts,
  // and chronicleMainContext.ts is main's context of the chronicle tools (the counterpart of the renderer's
  // chronicle store loaders). Neither is listed on a rule, so each falls back to every suite.
  const chronicleApi = selectImpact(map, ["src/features/chronicle/api.ts"]);
  for (const name of ["chronicleReaders", "chronicleMainContext"]) {
    const selected = selectImpact(map, [`electron/shared/readDomain/core/${name}.ts`]);
    assert.equal(selected.fallback, true, `${name}.ts stays fail-open (every suite)`);
    covers(selected, chronicleApi, `${name} vs chronicle/api.ts`);
  }
  // PR-8a/10a: the Codex visibility decision and its detail readers. codexVisibility.ts and codexReaders.ts are
  // the asynchronous entry and Drizzle selects of the renderer's resolveCodexForAi / listPhasesByEntryIds /
  // detail readers (src/features/codex/context/codexHiddenFromAi.ts, src/features/codex/phaseApi.ts and
  // src/features/codex/detailApi.ts), and codexMainContext.ts is main's counterpart of the renderer's live
  // phase store. None is listed on a rule, so each falls back to every suite; the pure
  // features/codex/context/codexAiVisibility.ts does too.
  const hiddenFromAi = selectImpact(map, ["src/features/codex/context/codexHiddenFromAi.ts"]);
  const phaseApi = selectImpact(map, ["src/features/codex/phaseApi.ts"]);
  assert.equal(hiddenFromAi.fallback, true, "codexHiddenFromAi.ts matches no rule (every suite)");
  for (const file of [
    "electron/shared/readDomain/core/codexVisibility.ts",
    "electron/shared/readDomain/core/codexReaders.ts",
    "electron/shared/readDomain/core/codexMainContext.ts",
    "electron/shared/readDomain/features/codex/context/codexAiVisibility.ts",
  ]) {
    const selected = selectImpact(map, [file]);
    assert.equal(selected.fallback, true, `${file} stays fail-open (every suite)`);
    covers(selected, hiddenFromAi, `${file} vs codexHiddenFromAi.ts`);
    covers(selected, phaseApi, `${file} vs phaseApi.ts`);
  }
  // PR-10a also changes the shared read ports and Main's table allowlist. They intentionally stay out of
  // tool-policy paths: the default selects every suite, while a rule here would narrow those edits.
  for (const file of [
    "electron/shared/mastraRead/ports.ts",
    "electron/shared/mastraRead/tables.ts",
  ]) {
    const selected = selectImpact(map, [file]);
    assert.equal(selected.fallback, true, `${file} stays fail-open (every suite)`);
    covers(selected, hiddenFromAi, `${file} vs codexHiddenFromAi.ts`);
    covers(selected, phaseApi, `${file} vs phaseApi.ts`);
  }
  // (3) A file a later PR adds to the core matches no rule either, so it selects every suite (safe by
  // default) until someone lists it on purpose.
  const later = selectImpact(map, ["electron/shared/readDomain/core/somethingNew.ts"]);
  assert.equal(later.fallback, true);
});

test("the tool-policy light suite runs the executors' golden and the shared core's tests", () => {
  const commandText = JSON.stringify(LIGHT_SUITE_DEFINITIONS["tool-policy"].commands);
  for (const test of [
    "src/features/chat/agent/toolExecutors.legacyGolden.test.ts",
    "src/features/chat/agent/toolExecutors.legacyNativePort.test.ts",
    "src/features/chat/agent/toolExecutors.searchScenesArchived.test.ts",
    "src/features/chat/agent/readCore.mainAdapter.test.ts",
    "src/features/chat/agent/readOpenForeshadowWire.test.ts",
    "src/features/chat/agent/toolExecutors.chronicleCharacterization.test.ts",
    "src/features/chat/agent/toolExecutors.searchEventsCharacterization.test.ts",
    "src/features/chat/agent/chronicleSearchPort.test.ts",
    "src/features/chat/agent/toolExecutors.codexHidden.test.ts",
    "src/features/chat/agent/toolExecutors.codexCharacterization.test.ts",
    "src/features/chat/agent/toolExecutors.codexEntryCharacterization.test.ts",
    "src/features/chat/agent/toolExecutors.codexCalls.test.ts",
    "src/features/chat/agent/codexEntryReadContext.test.ts",
    "src/features/codex/context/codexHiddenFromAi.test.ts",
    "src/features/codex/context/codexHiddenFromAi.characterization.test.ts",
    "src/features/codex/context/codexHiddenFromAi.coreParity.test.ts",
    "electron/shared/readDomain/core/core.static.test.ts",
    "electron/shared/readDomain/core/readExecutors.test.ts",
    "electron/shared/readDomain/core/searchTools.test.ts",
    "electron/shared/readDomain/core/foreshadowTools.test.ts",
    "electron/shared/readDomain/features/foreshadow/readRows.test.ts",
    "electron/shared/readDomain/core/chronicleTools.test.ts",
    "electron/shared/readDomain/core/chronicleSearchTools.test.ts",
    "electron/shared/readDomain/core/codexTools.test.ts",
    "electron/shared/readDomain/core/codexEntryTools.test.ts",
    "electron/shared/readDomain/core/chronicleReaders.test.ts",
    "electron/shared/readDomain/core/chronicleMainContext.test.ts",
    "electron/shared/readDomain/features/chronicle/readRows.test.ts",
    "electron/shared/readDomain/core/codexVisibility.test.ts",
    "electron/shared/readDomain/core/codexMainContext.test.ts",
    "electron/shared/readDomain/features/codex/context/codexAiVisibility.test.ts",
    "electron/shared/mastraRead/tables.test.ts",
    "electron/main/mastraRead/db.test.ts",
    "electron/main/mastraRead/irClosure.static.test.ts",
  ]) {
    assert.ok(commandText.includes(test), test);
  }
});

test("Detail codec and preset changes select the Narrative Detail requirement", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);

  for (const changedPath of [
    "src/features/codex/details/detailValueCodec.ts",
    "src/features/codex/detailPresets.ts",
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.matchedRuleIds.includes("narrative-extraction"));
    assert.ok(selection.requirementIds.includes("GDX-NARR-DETAIL-001"));
    assert.ok(selection.suiteIds.includes("narrative-extraction"));
    assert.equal(selection.fallback, false);
  }
});

test("the extracted chat stream transport preserves audit and Web Editor impact coverage", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  const selection = selectImpact(map, [
    "src/features/chat/chatStreamTransport.ts",
  ]);

  assert.ok(selection.matchedRuleIds.includes("ai-audit-runtime"));
  assert.ok(selection.matchedRuleIds.includes("web-editor-ai"));
  assert.ok(selection.requirementIds.includes("GDX-AI-AUDIT-001"));
  assert.ok(selection.requirementIds.includes("GDX-AI-CONSENT-001"));
  assert.ok(selection.suiteIds.includes("quality-workflow"));
  assert.ok(selection.suiteIds.includes("ai-routing"));
  assert.ok(selection.suiteIds.includes("tool-policy"));
  assert.equal(selection.fallback, false);
});

test("standard-build producer selects provenance and lifecycle fixture coverage", async () => {
  const map = parseImpactMap(await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  ));
  for (const changedPath of [
    "scripts/quality/run-nir1-retrieval.mjs",
    "scripts/quality/nir1-retrieval/standard-build.mjs",
    "scripts/quality/nir1-retrieval/standard-build.test.mjs",
    "docs/plans/nir1-standard-build-producer.md",
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.equal(selection.fallback, false, changedPath);
    assert.ok(selection.matchedRuleIds.includes("nir1-standard-build"));
    for (const requirement of ["GDX-PRECHECK-001", "GDX-ARTIFACT-001", "GDX-TRACE-001"])
      assert.ok(selection.requirementIds.includes(requirement), changedPath);
    assert.ok(selection.suiteIds.includes("quality-workflow"), changedPath);
    assert.ok(selection.suiteIds.includes("retrieval-grounding"), changedPath);
  }
  assert.ok(LIGHT_SUITE_DEFINITIONS["retrieval-grounding"].commands.some(
    (command) => command[0] === "node" && command[1] === "--test"
      && command.includes("scripts/quality/nir1-retrieval/standard-build.test.mjs"),
  ));
});

test("semantic recall and reranker runtimes preserve audit impact coverage", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  const runtimePaths = [
    "src/features/chat/semanticRecall.ts",
    "src/features/chat/semanticRerankerApply.ts",
    "src/features/chat/semanticRerankerShadow.ts",
  ];

  for (const runtimePath of runtimePaths) {
    const selection = selectImpact(map, [runtimePath]);

    assert.ok(
      selection.matchedRuleIds.includes("ai-audit-runtime"),
      runtimePath,
    );
    assert.ok(
      selection.matchedRuleIds.includes("retrieval-grounding"),
      runtimePath,
    );
    assert.ok(
      selection.requirementIds.includes("GDX-AI-AUDIT-001"),
      runtimePath,
    );
    assert.ok(selection.suiteIds.includes("ai-routing"), runtimePath);
    assert.ok(selection.suiteIds.includes("retrieval-grounding"), runtimePath);
    assert.equal(selection.fallback, false, runtimePath);
  }
});

test("NIR-1 capacity paths select their feature-gated diagnostic suite", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  for (const changedPath of [
    "evals/nir1-capacity/manifest.v1.json",
    "scripts/nir1-material-capacity-probe.test.mjs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_capacity_diagnostics.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_capacity_fixtures.rs",
    "src-tauri/crates/grimodex-db/src/bin/nir1-material-capacity.rs",
    "src-tauri/crates/grimodex-db/tests/nir1_capacity_binary.rs",
  ]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.matchedRuleIds.includes("nir1-capacity-diagnostics"), changedPath);
    assert.ok(selection.suiteIds.includes("nir1-capacity-diagnostics"), changedPath);
    assert.ok(selection.requirementIds.includes("GDX-ISOLATION-001"), changedPath);
    assert.ok(selection.requirementIds.includes("GDX-TRACE-001"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  const suiteCommands = JSON.stringify(LIGHT_SUITE_DEFINITIONS["nir1-capacity-diagnostics"].commands);
  assert.match(suiteCommands, /nir1-material-capacity-probe\.test\.mjs/);
  assert.match(suiteCommands, /nir1-material-diagnostics/);
  assert.match(suiteCommands, /narrative_extraction::nir1_capacity/);
  assert.ok(
    LIGHT_SUITE_DEFINITIONS["nir1-capacity-diagnostics"].commands.some(
      (command) =>
        command.includes("nir1-material-diagnostics") &&
        command.includes("--test") &&
        command.includes("nir1_capacity_binary"),
    ),
    "capacity diagnostics must run the feature-gated binary integration target",
  );
});

test("NIR-1 C-query worker, diagnostics, CI harness and continuation records stay classified", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const requirement = (id) => {
    const found = manifest.requirements.find((candidate) => candidate.id === id);
    assert.ok(found, id);
    return found;
  };
  const expectRules = (changedPath, ruleIds) => {
    const selection = selectImpact(map, [changedPath]);
    assert.deepEqual(selection.unmatchedPaths, [], changedPath);
    assert.equal(selection.fallback, false, changedPath);
    for (const ruleId of ruleIds) {
      assert.ok(selection.matchedRuleIds.includes(ruleId), `${changedPath}: ${ruleId}`);
    }
    return selection;
  };

  const worker = [
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/c_query_worker.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph/worker_frame.rs",
    "src-tauri/crates/grimodex-db/src/bin/nir1-c-query-worker.rs",
    "src-tauri/crates/grimodex-db/src/bin/support/c_query_fixed_allocator.rs",
  ];
  for (const changedPath of worker) {
    const selection = expectRules(changedPath, ["nir1-entity-relation-review"]);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    for (const id of ["GDX-ARTIFACT-001", "GDX-NARR-SEMANTIC-CONTRACT-001"]) {
      assert.ok(requirement(id).implementedBy.includes(changedPath), `${id}: ${changedPath}`);
    }
  }

  const diagnostics = [
    "src-tauri/crates/grimodex-db/src/bin/nir1-c-query-memory.rs",
    "src-tauri/crates/grimodex-db/src/bin/nir1-c-query-linux-probe.rs",
    "src-tauri/crates/grimodex-db/src/bin/support/c_query_allocation_cases.rs",
    "src-tauri/crates/grimodex-db/src/bin/support/c_query_allocator.rs",
    "src-tauri/crates/grimodex-db/src/bin/support/c_query_probe_frame.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph_memory_diagnostics.rs",
    "scripts/quality/nir1-c-query-linux-host-smoke.py",
  ];
  for (const changedPath of diagnostics) {
    const selection = expectRules(changedPath, ["nir1-capacity-diagnostics"]);
    assert.ok(selection.suiteIds.includes("nir1-capacity-diagnostics"), changedPath);
    assert.ok(requirement("GDX-ISOLATION-001").implementedBy.includes(changedPath), changedPath);
  }

  const ciHarness = "scripts/nir1-c-query-worker-ci.sh";
  const ciSelection = expectRules(ciHarness, ["workflow-runtime", "nir1-entity-relation-review"]);
  assert.equal(ciSelection.allSelected, true, "the dataset-bound C-query CI harness selects every suite");
  assert.ok(requirement("GDX-TRACE-001").implementedBy.includes(ciHarness));

  const lifecycle = "src/application/chat/chatTurnLifecycle.ts";
  const lifecycleSelection = expectRules(lifecycle, ["ai-routing", "nir1-entity-relation-review"]);
  assert.ok(lifecycleSelection.suiteIds.includes("ai-routing"));
  for (const id of ["GDX-ROUTE-001", "GDX-PRECHECK-001"]) {
    assert.ok(requirement(id).implementedBy.includes(lifecycle), `${id}: ${lifecycle}`);
  }

  const matrix = "docs/plans/maintenance-transient-recovery-matrix.md";
  const matrixSelection = expectRules(matrix, ["narrative-maintenance-product-journeys"]);
  assert.ok(matrixSelection.suiteIds.includes("narrative-runtime"));
  assert.ok(requirement("GDX-PRECHECK-001").implementedBy.includes(matrix));

  const record = "docs/plans/nir1-continuation-2026-10.md";
  const recordSelection = expectRules(record, ["quality-foundation"]);
  assert.equal(recordSelection.allSelected, true, "the delegation record selects every suite");
  assert.ok(requirement("GDX-PRECHECK-001").implementedBy.includes(record));

  const postB = "docs/plans/nir1-post-b-execution-plan.md";
  expectRules(postB, ["narrative-semantic-contract", "nir1-entity-relation-review"]);
  assert.ok(requirement("GDX-NARR-SEMANTIC-CONTRACT-001").implementedBy.includes(postB));

  // Receptacle globs: modules and records added by later NIR-1 lanes select
  // the NIR-1 suite instead of falling back to every suite.
  for (const futurePath of [
    "src-tauri/crates/grimodex-db/src/nir1_startup_barrier.rs",
    "src-tauri/crates/grimodex-db/src/nir1_history/turn_context.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_scene_body.rs",
    "src-tauri/crates/grimodex-db/tests/nir1_c_query_lifecycle.rs",
    "src-tauri/crates/grimodex-db/src/bin/nir1-future-probe.rs",
    "src-tauri/crates/grimodex-core/src/narrative_nir1_history.rs",
    "electron/native/grimodex-node/src/nir1_c_query_owner.rs",
    "electron/main/nir1GraphWire.ts",
    "electron/shared/nir1GraphWire.ts",
    "src/features/related-scenes/nir1GraphSeed.ts",
    "docs/plans/nir1-c-query-acceptance-2026-10.md",
  ]) {
    const selection = expectRules(futurePath, ["nir1-entity-relation-review"]);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), futurePath);
  }
});

const execFileAsync = promisify(execFile);
const ALLOWED_SUITES = ["quality-workflow", "ai-routing", "tool-policy"];

const VALID_MAP = `
version: 1
allSuites:
  - quality-workflow
  - ai-routing
  - tool-policy
rules:
  - id: global-workflow
    reason: Global workflow rules affect every AI behavior surface.
    paths:
      - AGENTS.md
      - .agents/skills/**
    requirements:
      - GDX-TRACE-001
    suites:
      - all
  - id: prompts
    reason: Prompt changes affect routing and output contracts.
    paths:
      - src/prompts/**
    requirements:
      - GDX-ROUTE-001
    suites:
      - ai-routing
  - id: source-policy
    reason: Source policy changes require the policy lane.
    paths:
      - src/**
    requirements:
      - GDX-POLICY-001
    suites:
      - tool-policy
default: all
`;

test("matching rules are unioned and normalized deterministically", () => {
  const map = parseImpactMap(VALID_MAP, { allowedSuites: ALLOWED_SUITES });
  const selection = selectImpact(map, [
    "src\\prompts\\ja\\chatSystem.ts",
    "src/prompts/ja/chatSystem.ts",
  ]);

  assert.deepEqual(selection.changedPaths, ["src/prompts/ja/chatSystem.ts"]);
  assert.deepEqual(selection.matchedRuleIds, ["prompts", "source-policy"]);
  assert.deepEqual(selection.requirementIds, [
    "GDX-ROUTE-001",
    "GDX-POLICY-001",
  ]);
  assert.deepEqual(selection.suiteIds, ["ai-routing", "tool-policy"]);
  assert.equal(selection.fallback, false);
});

test("a global rule expands all suites", () => {
  const map = parseImpactMap(VALID_MAP, { allowedSuites: ALLOWED_SUITES });
  const selection = selectImpact(map, ["AGENTS.md"]);

  assert.deepEqual(selection.suiteIds, ALLOWED_SUITES);
  assert.equal(selection.fallback, false);
  assert.equal(selection.allSelected, true);
});

test("any unclassified path forces the safe all-suite fallback", () => {
  const map = parseImpactMap(VALID_MAP, { allowedSuites: ALLOWED_SUITES });
  const selection = selectImpact(map, [
    "src/prompts/en/chatSystem.ts",
    "docs/unclassified-note.md",
  ]);

  assert.deepEqual(selection.suiteIds, ALLOWED_SUITES);
  assert.equal(selection.fallback, true);
  assert.deepEqual(selection.unmatchedPaths, ["docs/unclassified-note.md"]);
  assert.match(selection.reason, /unclassified/i);
});

test("an empty or unavailable diff also fails safe to all suites", () => {
  const map = parseImpactMap(VALID_MAP, { allowedSuites: ALLOWED_SUITES });

  const empty = selectImpact(map, []);
  assert.deepEqual(empty.suiteIds, ALLOWED_SUITES);
  assert.equal(empty.fallback, true);

  const unavailable = selectImpact(map, ["src/prompts/en/chatSystem.ts"], {
    forceAllReason: "git diff unavailable",
  });
  assert.deepEqual(unavailable.suiteIds, ALLOWED_SUITES);
  assert.equal(unavailable.fallback, true);
  assert.match(unavailable.reason, /git diff unavailable/);
});

test("map parsing rejects ambiguous rules and unsupported glob syntax", () => {
  assert.throws(
    () =>
      parseImpactMap(
        VALID_MAP.replace("src/prompts/**", "src/prompts/[a-z]/**"),
        { allowedSuites: ALLOWED_SUITES },
      ),
    /unsupported glob/i,
  );

  assert.throws(
    () =>
      parseImpactMap(
        VALID_MAP.replace("  - id: source-policy", "  - id: prompts"),
        { allowedSuites: ALLOWED_SUITES },
      ),
    /duplicate rule id/i,
  );

  assert.throws(
    () =>
      parseImpactMap(VALID_MAP.replace("tool-policy", "unknown-suite"), {
        allowedSuites: ALLOWED_SUITES,
      }),
    /unknown suite/i,
  );
});

test("the Markdown summary exposes change, requirement, suite, and fallback evidence", () => {
  const map = parseImpactMap(VALID_MAP, { allowedSuites: ALLOWED_SUITES });
  const summary = formatImpactSummary(
    selectImpact(map, ["docs/unclassified-note.md"]),
  );

  assert.match(summary, /Changed files/);
  assert.match(summary, /Affected requirements/);
  assert.match(summary, /Selected light suites/);
  assert.match(summary, /Fallback/);
  assert.match(summary, /docs\/unclassified-note\.md/);
});

test("working-tree collection includes rename endpoints, unstaged edits, and untracked files", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "grimodex-impact-"));
  await execFileAsync("git", ["init", "-q"], { cwd: repoRoot });
  await execFileAsync("git", ["config", "user.name", "Quality Test"], {
    cwd: repoRoot,
  });
  await execFileAsync("git", ["config", "user.email", "quality@example.test"], {
    cwd: repoRoot,
  });
  await writeFile(path.join(repoRoot, "old.txt"), "old\n");
  await writeFile(path.join(repoRoot, "tracked.txt"), "before\n");
  await execFileAsync("git", ["add", "old.txt", "tracked.txt"], {
    cwd: repoRoot,
  });
  await execFileAsync("git", ["commit", "-qm", "base"], { cwd: repoRoot });
  const { stdout: baseStdout } = await execFileAsync(
    "git",
    ["rev-parse", "HEAD"],
    { cwd: repoRoot },
  );
  const base = baseStdout.trim();

  await execFileAsync("git", ["mv", "old.txt", "new.txt"], { cwd: repoRoot });
  await writeFile(path.join(repoRoot, "tracked.txt"), "after\n");
  await writeFile(path.join(repoRoot, "untracked.txt"), "new\n");

  const changed = await collectChangedPaths({
    repoRoot,
    base,
    head: "HEAD",
  });

  assert.equal(changed.complete, true);
  assert.deepEqual(changed.paths, [
    "new.txt",
    "old.txt",
    "tracked.txt",
    "untracked.txt",
  ]);
});

test("an invalid comparison base is reported instead of silently trusting a partial diff", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "grimodex-impact-"));
  await execFileAsync("git", ["init", "-q"], { cwd: repoRoot });

  const changed = await collectChangedPaths({
    repoRoot,
    base: "missing-base",
    head: "HEAD",
  });

  assert.equal(changed.complete, false);
  assert.match(changed.reason, /diff/i);
});

test("C2-ZC impact registration is structured and rejects gate command/test/receipt/order mutations", async () => {
  const source = await readFile(
    new URL("../../evals/impact-map.yaml", import.meta.url),
    "utf8",
  );
  const map = parseImpactMap(source);
  const rule = map.rules.find(
    (candidate) => candidate.id === "narrative-maintenance-product-journeys",
  );
  assert.ok(rule?.acceptanceGates);
  assert.deepEqual(
    rule.acceptanceGates.map((gate) => gate.id),
    C2ZC_RUST_ACCEPTANCE_GATES.map((gate) => gate.id),
  );
  assert.deepEqual(rule.acceptanceGates[2], {
    id: "c2-zc-readiness-corruption-fail-closed",
    argv: {
      command: "cargo",
      args: [
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::c2z_preparation::tests::rebuild_outcome_tamper_and_missing_evidence_fail_closed",
        "--",
        "--exact",
      ],
      cwd: ".",
    },
    contract: {
      source:
        "src-tauri/crates/grimodex-db/src/narrative_extraction/c2z_preparation.rs",
      test: "rebuild_outcome_tamper_and_missing_evidence_fail_closed",
      fullTestName:
        "narrative_extraction::c2z_preparation::tests::rebuild_outcome_tamper_and_missing_evidence_fail_closed",
      proof: "direct persisted Rebuild evidence corruption blocks readiness",
    },
    source:
      "src-tauri/crates/grimodex-db/src/narrative_extraction/c2z_preparation.rs",
    test: "rebuild_outcome_tamper_and_missing_evidence_fail_closed",
    fullTestName:
      "narrative_extraction::c2z_preparation::tests::rebuild_outcome_tamper_and_missing_evidence_fail_closed",
    requiresReceipt: true,
  });
  assert.deepEqual(rule.acceptanceGates[5], {
    id: "c2-zc-production-verify-coverage",
    argv: {
      command: "cargo",
      args: [
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::restore_rebuild::tests::a_verify_run_records_its_report_under_a_completed_run",
        "--",
        "--exact",
        "--nocapture",
      ],
      cwd: ".",
    },
    contract: {
      source:
        "src-tauri/crates/grimodex-db/src/narrative_extraction/restore_rebuild.rs",
      test: "a_verify_run_records_its_report_under_a_completed_run",
      fullTestName:
        "narrative_extraction::restore_rebuild::tests::a_verify_run_records_its_report_under_a_completed_run",
      proof:
        "production Verify persists and validates exact 13/13 check coverage",
    },
    source:
      "src-tauri/crates/grimodex-db/src/narrative_extraction/restore_rebuild.rs",
    test: "a_verify_run_records_its_report_under_a_completed_run",
    fullTestName:
      "narrative_extraction::restore_rebuild::tests::a_verify_run_records_its_report_under_a_completed_run",
    requiresReceipt: true,
  });
  assert.doesNotThrow(() => validateAcceptanceGateRegistration({ map }));

  for (const mutate of [
    (gates) => {
      gates[0].argv.args[0] = "run";
    },
    (gates) => {
      gates[0].contract.test = "other_test";
    },
    (gates) => {
      gates[0].requiresReceipt = false;
    },
    (gates) => gates.reverse(),
  ]) {
    const mutatedMap = structuredClone(map);
    const mutatedRule = mutatedMap.rules.find(
      (candidate) => candidate.id === rule.id,
    );
    mutate(mutatedRule.acceptanceGates);
    assert.throws(
      () => validateAcceptanceGateRegistration({ map: mutatedMap }),
      /acceptance|gate|command|test|receipt|order/i,
    );
  }

  const mutatedRegistry = {
    stages: {
      "c2-zc-rust-acceptance-gate": {
        commands: [
          {
            command: C2ZC_RUST_ACCEPTANCE_RUNNER_COMMAND.command,
            args: ["scripts/changed-receipt-runner.mjs"],
          },
        ],
      },
    },
  };
  assert.throws(
    () =>
      validateAcceptanceGateRegistration({
        map,
        localCiRegistry: mutatedRegistry,
      }),
    /registry|runner|command|receipt/i,
  );
});

test("NIR-1 final-request (DP-H) assets are registered, selected and executed by the nir1 suite", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const implementations = [
    "evals/nir1-packing/final-request.v1.json",
    "evals/nir1-packing/final-request.freeze.v1.json",
    "evals/nir1-packing/final-request.expectation-review.v1.json",
    "evals/nir1-packing/final-request.v2.json",
    "evals/nir1-packing/final-request.freeze.v2.json",
    "evals/nir1-packing/final-request.expectation-review.v2.json",
    "scripts/quality/nir1-packing/final-request/fixture-derive.v2.mjs",
    "evals/nir1-packing/final-request-baseline-parity.v1.json",
    "evals/nir1-packing/final-request-create-session-statement.v1.json",
    "scripts/quality/nir1-packing/final-request/contract.mjs",
    "scripts/quality/nir1-packing/final-request/scorer.mjs",
    "scripts/quality/nir1-packing/final-request/runner.mjs",
    "electron/native/grimodex-node/src/nir1_final_request_eval/mod.rs",
    "electron/native/grimodex-node/src/nir1_final_request_eval/harness/run.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_packing/final_request_eval.rs",
    "electron/scripts/verify-release-native.mjs",
  ];
  const tests = [
    "scripts/quality/nir1-packing/final-request/contract.test.mjs",
    "scripts/quality/nir1-packing/final-request/scorer.test.mjs",
    "scripts/quality/nir1-packing/final-request/architecture.test.mjs",
    "scripts/quality/nir1-packing/final-request/runner.test.mjs",
    "scripts/quality/nir1-packing/final-request/fixture.v2.test.mjs",
    "src/features/ai-context/nir1PackingBaselineParity.test.ts",
    "src/features/chat/chatApi.createSessionStatement.test.ts",
    "electron/native/grimodex-node/src/nir1_final_request_eval/tests.rs",
    "electron/native/grimodex-node/src/nir1_final_request_eval/harness/tests.rs",
  ];
  for (const changedPath of [...implementations, ...tests]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.matchedRuleIds.includes("nir1-entity-relation-review"), changedPath);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  for (const requirementId of ["GDX-GROUND-001", "GDX-ISOLATION-001", "GDX-TRACE-001"]) {
    const requirement = manifest.requirements.find((candidate) => candidate.id === requirementId);
    assert.ok(requirement, requirementId);
    for (const implementation of implementations) {
      assert.ok(requirement.implementedBy.includes(implementation), `${requirementId}: ${implementation}`);
    }
    for (const testPath of tests) {
      assert.ok(requirement.lightTests.includes(testPath), `${requirementId}: ${testPath}`);
    }
  }
  // Every test the manifest lists is a command argument of the suite, and the
  // Rust evaluation tests run with the evaluation feature.
  const commandLines = LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands.map(
    (command) => command.join(" "),
  );
  for (const testPath of tests.filter((candidate) => !candidate.endsWith(".rs"))) {
    assert.ok(commandLines.some((command) => command.includes(testPath)), testPath);
  }
  for (const command of [
    "cargo test --manifest-path electron/native/grimodex-node/Cargo.toml --features nir1-final-request-eval --lib nir1_final_request_eval -- --test-threads=1",
    "cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-db --features nir1-final-request-eval,native-current-human-capture --lib narrative_extraction::nir1_packing -- --test-threads=1",
  ]) {
    assert.ok(commandLines.includes(command), command);
  }
});

test("CP-4 S1c-2 setup driver and runner assets are registered, selected and executed by the nir1 suite", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const implementations = [
    "scripts/quality/nir1-graph-eval/dev-fixture.mjs",
    "scripts/quality/nir1-graph-eval/workspace-db.mjs",
    "scripts/quality/nir1-graph-eval/window.mjs",
    "scripts/quality/nir1-graph-eval/session.mjs",
    "scripts/quality/nir1-graph-eval/run-sample.mjs",
    "scripts/quality/nir1-graph-eval/renderer/cp4-harness.ts",
    "scripts/quality/nir1-graph-eval/renderer/nir1RelatedScenesApi.timing.ts",
  ];
  const tests = [
    "scripts/quality/nir1-graph-eval/run-sample.test.mjs",
    "scripts/quality/nir1-graph-eval/window.test.mjs",
    "scripts/quality/nir1-graph-eval/dev-fixture.test.mjs",
  ];
  for (const changedPath of [...implementations, ...tests]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  // As S1b and S1c-1, the harness files belong to GDX-ISOLATION-001.
  for (const requirementId of ["GDX-ISOLATION-001"]) {
    const requirement = manifest.requirements.find((candidate) => candidate.id === requirementId);
    assert.ok(requirement, requirementId);
    for (const implementation of implementations)
      assert.ok(requirement.implementedBy.includes(implementation), `${requirementId}: ${implementation}`);
    for (const testPath of tests)
      assert.ok(requirement.lightTests.includes(testPath), `${requirementId}: ${testPath}`);
  }
  const commandLines = LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands.map(
    (command) => command.join(" "),
  );
  for (const testPath of tests)
    assert.ok(commandLines.some((command) => command.includes(testPath)), testPath);
});

test("CP-4 S1a evaluation-only Graph assets are registered, selected and executed by the nir1 suite", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const implementations = [
    "electron/native/grimodex-node/src/nir1_graph_eval/mod.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_graph_eval.rs",
    "scripts/quality/nir1-graph-eval/native-architecture.mjs",
    "scripts/quality/nir1-graph-eval/eval-native-build.mjs",
  ];
  const tests = [
    "electron/native/grimodex-node/src/nir1_graph_eval/tests.rs",
    "scripts/quality/nir1-graph-eval/native-architecture.test.mjs",
    "scripts/quality/nir1-graph-eval/eval-native-build.test.mjs",
  ];
  for (const changedPath of [...implementations, ...tests]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  for (const requirementId of ["GDX-ISOLATION-001", "GDX-TRACE-001"]) {
    const requirement = manifest.requirements.find((candidate) => candidate.id === requirementId);
    assert.ok(requirement, requirementId);
    for (const implementation of implementations) {
      assert.ok(requirement.implementedBy.includes(implementation), `${requirementId}: ${implementation}`);
    }
    for (const testPath of tests) {
      assert.ok(requirement.lightTests.includes(testPath), `${requirementId}: ${testPath}`);
    }
  }
  const commandLines = LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands.map(
    (command) => command.join(" "),
  );
  for (const testPath of tests.filter((candidate) => !candidate.endsWith(".rs"))) {
    assert.ok(commandLines.some((command) => command.includes(testPath)), testPath);
  }
  assert.ok(
    commandLines.includes(
      "cargo test --manifest-path electron/native/grimodex-node/Cargo.toml --features nir1-graph-eval --lib nir1_graph",
    ),
  );
});

test("CP-4 TR trace runner and build receipt check assets are registered, selected and executed by the nir1 suite", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const implementations = [
    "scripts/quality/nir1-graph-eval/trace-record.mjs",
    "scripts/quality/nir1-graph-eval/trace-runner.mjs",
    "scripts/quality/nir1-graph-eval/build-receipt-check.mjs",
    "scripts/quality/nir1-graph-eval/trace-seal.mjs",
    "scripts/quality/nir1-graph-eval/renderer/trace-cycle.ts",
    "scripts/quality/nir1-graph-eval/renderer/cp4-trace-probe.tsx",
  ];
  const tests = [
    "scripts/quality/nir1-graph-eval/trace-record.test.mjs",
    "scripts/quality/nir1-graph-eval/trace-runner.test.mjs",
    "scripts/quality/nir1-graph-eval/build-receipt-check.test.mjs",
    "scripts/quality/nir1-graph-eval/trace-seal.test.mjs",
    "scripts/quality/nir1-graph-eval/trace-cycle.test.mjs",
  ];
  for (const changedPath of [...implementations, ...tests]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  const requirement = manifest.requirements.find((candidate) => candidate.id === "GDX-ISOLATION-001");
  assert.ok(requirement, "GDX-ISOLATION-001");
  for (const implementation of implementations)
    assert.ok(requirement.implementedBy.includes(implementation), implementation);
  for (const testPath of tests) assert.ok(requirement.lightTests.includes(testPath), testPath);
  const commandLines = LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands.map(
    (command) => command.join(" "),
  );
  for (const testPath of tests)
    assert.ok(commandLines.some((command) => command.includes(testPath)), testPath);
});

test("CP-4 S5-A formal Graph arm runner assets are registered, selected and executed by the nir1 suite", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const implementations = [
    "scripts/quality/nir1-graph-eval/frozen-k64-admission.mjs",
    "scripts/quality/nir1-graph-eval/frozen-k64-plan.mjs",
    "scripts/quality/nir1-graph-eval/frozen-k64-run.mjs",
    "scripts/quality/nir1-graph-eval/material-revision.mjs",
  ];
  const tests = [
    "scripts/quality/nir1-graph-eval/frozen-k64-plan.test.mjs",
    "scripts/quality/nir1-graph-eval/frozen-k64-admission.test.mjs",
    "scripts/quality/nir1-graph-eval/frozen-k64-run.test.mjs",
  ];
  for (const changedPath of [...implementations, ...tests]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  const requirement = manifest.requirements.find((candidate) => candidate.id === "GDX-ISOLATION-001");
  assert.ok(requirement, "GDX-ISOLATION-001");
  for (const implementation of implementations)
    assert.ok(requirement.implementedBy.includes(implementation), implementation);
  for (const testPath of tests) assert.ok(requirement.lightTests.includes(testPath), testPath);
  const commandLines = LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands.map(
    (command) => command.join(" "),
  );
  for (const testPath of tests)
    assert.ok(commandLines.some((command) => command.includes(testPath)), testPath);
});

test("CP-4 S5-B diagnostics and frozen trace assets are registered, selected and executed by the nir1 suite", async () => {
  const [impactSource, manifestSource] = await Promise.all([
    readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../evals/quality-manifest.yaml", import.meta.url), "utf8"),
  ]);
  const map = parseImpactMap(impactSource);
  const manifest = yaml.load(manifestSource);
  const implementations = [
    "scripts/quality/nir1-graph-eval/frozen-diagnostics.mjs",
    "scripts/quality/nir1-graph-eval/trace-frozen.mjs",
    "scripts/quality/nir1-graph-eval/diagnostic-runner.mjs",
    "scripts/quality/nir1-graph-eval/g01-negatives.mjs",
    "scripts/quality/nir1-graph-eval/renderer/cp4-diagnostic-probe.ts",
    "scripts/quality/nir1-graph-eval/g01-negative-preview.mjs",
    "scripts/quality/nir1-graph-eval/g01-negative-run.mjs",
  ];
  const tests = [
    "scripts/quality/nir1-graph-eval/frozen-diagnostics.test.mjs",
    "scripts/quality/nir1-graph-eval/trace-frozen.test.mjs",
    "scripts/quality/nir1-graph-eval/sp-p4-branch.test.mjs",
    "scripts/quality/nir1-graph-eval/diagnostic-runner.test.mjs",
    "scripts/quality/nir1-graph-eval/g01-negatives.test.mjs",
    "scripts/quality/nir1-graph-eval/g01-negative-run.test.mjs",
  ];
  for (const changedPath of [...implementations, ...tests]) {
    const selection = selectImpact(map, [changedPath]);
    assert.ok(selection.suiteIds.includes("nir1-entity-relation-review"), changedPath);
    assert.equal(selection.fallback, false, changedPath);
  }
  const requirement = manifest.requirements.find((candidate) => candidate.id === "GDX-ISOLATION-001");
  assert.ok(requirement, "GDX-ISOLATION-001");
  for (const implementation of implementations)
    assert.ok(requirement.implementedBy.includes(implementation), implementation);
  for (const testPath of tests) assert.ok(requirement.lightTests.includes(testPath), testPath);
  const commandLines = LIGHT_SUITE_DEFINITIONS["nir1-entity-relation-review"].commands.map(
    (command) => command.join(" "),
  );
  for (const testPath of tests)
    assert.ok(commandLines.some((command) => command.includes(testPath)), testPath);
});

// B1 (2026-11-15): a docs-markdown-only selection runs no cargo command and only the
// commands that can read docs/.
async function loadImpactMap() {
  return parseImpactMap(
    await readFile(new URL("../../evals/impact-map.yaml", import.meta.url), "utf8"),
  );
}

const keptDocsMarkdownOnlyCommands = () =>
  Object.values(LIGHT_SUITE_DEFINITIONS).flatMap((definition) =>
    docsMarkdownOnlyCommands(definition.commands),
  );

test("a docs-markdown-only selection keeps the suite selection but drops every cargo command", async () => {
  const map = await loadImpactMap();
  for (const changed of [
    ["docs/plans/nir1-continuation-2026-10.md"],
    ["docs/some-new-note.md", "docs/plans/nir1-c-scene-connection-candidate.md"],
    ["docs/adr/005-narrative-semantic-core-boundary.md"],
  ]) {
    const selection = selectImpact(map, changed);
    assert.equal(selection.docsMarkdownOnly, true, changed.join(","));
    // The suite, requirement, heavy and blocked reporting is not narrowed.
    assert.ok(selection.suiteIds.length > 0, "suites stay selected as before");
    assert.match(selection.reason, /Docs-markdown-only selection/);
  }
  const allSelection = selectImpact(map, ["docs/some-new-note.md"]);
  assert.deepEqual(allSelection.suiteIds, [...map.allSuites]);

  const cargoBefore = Object.values(LIGHT_SUITE_DEFINITIONS)
    .flatMap((definition) => definition.commands)
    .filter(([executable]) => executable === "cargo");
  assert.ok(cargoBefore.length > 0, "the full suites do contain cargo commands");
  const kept = keptDocsMarkdownOnlyCommands();
  assert.deepEqual(
    kept.filter(([executable]) => executable === "cargo"),
    [],
  );
  // No kept pnpm script reaches cargo through package.json either.
  const packageJson = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  for (const [executable, script] of kept) {
    if (executable !== "pnpm") continue;
    assert.doesNotMatch(
      packageJson.scripts[script] ?? "",
      /cargo/,
      `${script} must not run cargo`,
    );
  }
});

test("observation prep runs last in its hosted Quick part for full and partial selections", async () => {
  const map = await loadImpactMap();
  const suiteId = "nir1-entity-relation-review";
  const definitions = LIGHT_SUITE_DEFINITIONS;
  const observationCommand = definitions[suiteId].commands.findIndex((command) =>
    command.includes("scripts/quality/nir1-graph/observation-prep.test.mjs"),
  );
  assert.notEqual(observationCommand, -1);

  const assertObservationLastInPart = (selection) => {
    const plan = planImpactCommands(selection, definitions);
    const observation = plan.find(
      (entry) => entry.suiteId === suiteId && entry.stepIndex === observationCommand,
    );
    assert.ok(observation, "selection includes the observation prep command");
    const samePart = plan.filter((entry) => entry.part === observation.part);
    assert.equal(samePart.at(-1), observation);
  };

  const full = selectImpact(map, ["docs/some-new-note.md"]);
  assert.equal(full.allSelected, true);
  assertObservationLastInPart(full);

  const partialRules = map.rules.filter(
    (candidate) => candidate.suites.includes(suiteId) && !candidate.suites.includes("all"),
  );
  assert.ok(partialRules.length > 0);
  for (const rule of partialRules) {
    const matchingPath = rule.paths
      .map((pattern) => pattern.replace(/\*\*/gu, "sample").replace(/\*/gu, "sample"))
      .find((changedPath) =>
        selectImpact(map, [changedPath]).matchedRuleIds.includes(rule.id),
      );
    assert.ok(matchingPath, `a representative path matches ${rule.id}`);
    const selection = selectImpact(map, [matchingPath]);
    assert.equal(selection.allSelected, false, rule.id);
    assertObservationLastInPart(selection);
  }
});

test("a docs-markdown-only selection still runs the Node tests that read docs/", () => {
  const kept = keptDocsMarkdownOnlyCommands().map((command) => command.join(" "));
  const keptText = kept.join("\n");
  assert.ok(kept.includes("pnpm test:quality"));
  assert.ok(kept.includes("pnpm test:narrative:execution-state"));
  assert.ok(kept.includes("pnpm test:narrative:semantic-contract"));
  assert.match(keptText, /scripts\/quality\/nir1-graph\/observation-prep\.test\.mjs/);
  assert.match(keptText, /electron\/scripts\/webrtc-block-probe-nc1\.test\.mjs/);
  assert.match(keptText, /scripts\/quality\/nir1-graph-eval\/admission\.test\.mjs/);
  assert.match(keptText, /scripts\/quality\/nir1-graph\/contract\.test\.mjs/);
  assert.ok(
    kept.includes(
      "pnpm test:electron --run electron/main/rendererContainmentGOpenRecord.test.ts",
    ),
    "the electron vitest run is narrowed to the test that reads docs/",
  );
  assert.equal(
    kept.filter((command) => command.startsWith("pnpm test:electron")).length,
    1,
  );
});

test("the vitest files that read docs/ are all accounted for", async () => {
  const { readdir } = await import("node:fs/promises");
  const root = new URL("../../", import.meta.url);
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(new URL(directory, root), {
      withFileTypes: true,
    })) {
      if (entry.name === "node_modules" || entry.name === "target") continue;
      const relative = `${directory}${entry.name}`;
      if (entry.isDirectory()) await walk(`${relative}/`);
      else if (/\.(?:test|spec)\.tsx?$/u.test(entry.name)) {
        const text = await readFile(new URL(relative, root), "utf8");
        const code = text
          .split("\n")
          .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/u.test(line));
        if (code.some((line) => /["'`/]docs(?:[/"'`])/u.test(line))) {
          found.push(relative);
        }
      }
    }
  };
  await walk("src/");
  await walk("electron/");
  // Files that name docs/ but do not read Markdown under it (a fake mount
  // root, a user's own folder, the LP page and screenshot directory).
  const notMarkdownReaders = [
    "electron/main/stateFileReach.integration.test.ts",
    "src/lib/importFile.electron.test.ts",
    "src/screenshot-scenes/captureManifest.test.ts",
    "src/screenshot-scenes/lpFonts.test.ts",
    "src/screenshot-scenes/lpPublicLinks.test.ts",
    "src/screenshot-scenes/lpScreenshotContract.test.ts",
  ];
  const unaccounted = found.filter(
    (file) =>
      !DOCS_READER_VITEST_FILES.includes(file) &&
      !notMarkdownReaders.includes(file),
  );
  assert.deepEqual(
    unaccounted,
    [],
    "a vitest file that reads docs/*.md must be added to DOCS_READER_VITEST_FILES, or here if it only names a path",
  );
  for (const file of DOCS_READER_VITEST_FILES) {
    assert.ok(found.includes(file), `${file} still reads docs/`);
  }
});

test("no Rust source embeds a file under docs/ (cargo is dropped for docs-markdown-only)", async () => {
  // P2 guard: the docs-markdown-only selection drops every cargo command, which
  // is only safe while no Rust code compiles in a document through
  // include_str!/include_bytes!. If one starts to, either keep cargo for it or
  // add the crate to the selection rule. (A runtime fs read of docs/ is not
  // visible to this scan; it is guarded by review of DOCS_READER_VITEST_FILES.)
  const { readdir } = await import("node:fs/promises");
  const root = new URL("../../", import.meta.url);
  const offenders = [];
  const walk = async (directory) => {
    for (const entry of await readdir(new URL(directory, root), {
      withFileTypes: true,
    })) {
      if (
        entry.name === "node_modules" ||
        entry.name === "target" ||
        entry.name === ".git"
      )
        continue;
      const relative = `${directory}${entry.name}`;
      if (entry.isDirectory()) await walk(`${relative}/`);
      else if (entry.name.endsWith(".rs")) {
        const text = await readFile(new URL(relative, root), "utf8");
        if (/include_(?:str|bytes)!\s*\([^)]*docs\//u.test(text)) {
          offenders.push(relative);
        }
      }
    }
  };
  await walk("src-tauri/");
  await walk("electron/native/");
  assert.deepEqual(
    offenders,
    [],
    "a Rust file embeds docs/ through include_str!/include_bytes!; cargo must not be dropped for a docs-markdown-only selection",
  );
});

test("a change that is not only Markdown under docs/ keeps every command", async () => {
  const map = await loadImpactMap();
  for (const changed of [
    ["docs/some-new-note.md", "src-tauri/crates/grimodex-db/src/lib.rs"],
    ["docs/some-new-note.md", "AGENTS.md"],
    ["docs/some-new-note.md", "README.md"],
    ["docs/lp/lp-variant-h.jsx"],
    ["docs/screenshots/generated/a.png"],
    ["docsx/a.md"],
    ["scripts/quality/impact-map.mjs"],
    [],
  ]) {
    assert.equal(isDocsMarkdownOnlyChange(changed), false, changed.join(","));
    assert.equal(selectImpact(map, changed).docsMarkdownOnly, false, changed.join(","));
  }
  // An incomplete diff is never a docs-markdown-only selection, whatever its paths.
  assert.equal(
    selectImpact(map, ["docs/a.md"], { forceAllReason: "diff incomplete" })
      .docsMarkdownOnly,
    false,
  );
});

test("docs-markdown-only execution reports a suite with nothing to run as skipped, not passed", async () => {
  const map = await loadImpactMap();
  const selection = selectImpact(map, ["docs/some-new-note.md"]);
  const results = await runSelectedSuites({
    ...selection,
    suiteIds: ["ai-routing", "tool-policy", "prompt-contract", "narrative-extraction"],
  });
  assert.deepEqual(
    results.map((entry) => [entry.suiteId, entry.status, entry.steps.length]),
    [
      ["ai-routing", "skipped", 0],
      ["tool-policy", "skipped", 0],
      ["prompt-contract", "skipped", 0],
      ["narrative-extraction", "skipped", 0],
    ],
  );
  assert.match(formatImpactSummary(selection, results), /ai-routing: skipped/);
});

