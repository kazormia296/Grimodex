import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";
import yaml from "js-yaml";

import {
  C2ZC_RUST_ACCEPTANCE_GATES,
  C2ZC_RUST_ACCEPTANCE_LOCAL_CI_STAGE_ID,
  C2ZC_RUST_ACCEPTANCE_RUNNER_COMMAND,
} from "../c2zc-rust-acceptance-receipt.mjs";

import {
  classifyChangedPaths,
  collectChangedPaths,
  compileGlob,
  formatImpactMarkdown,
  resolveSafeAll,
} from "../impact/core.mjs";
import {
  impactCommandKey,
  parseImpactPart,
  partitionImpactCommands,
  planImpactCommands,
} from "../local-ci-impact-parts.mjs";

export {
  classifyChangedPaths,
  collectChangedPaths,
  compileGlob,
  formatImpactMarkdown,
  resolveSafeAll,
};
export { compilePathRules } from "../impact/core.mjs";

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DEFAULT_LOCAL_CI_REGISTRY_PATH = path.join(
  DEFAULT_REPO_ROOT,
  "scripts/local-ci-registry.json",
);

export const LIGHT_SUITE_DEFINITIONS = Object.freeze({
  "quality-workflow": {
    failureClasses: ["quality"],
    commands: [["pnpm", "test:quality"]],
  },
  "ai-routing": {
    failureClasses: ["routing", "precheck"],
    commands: [
      [
        "pnpm",
        "test:node",
        "--run",
        "src/features/ai-verification/aiPathRegistry.test.ts",
        "src/features/ai-verification/aiPathRegistry.webEditor.test.ts",
        "src/features/ai-audit/api.test.ts",
        "src/features/ai-audit/orderedStreamAudit.test.ts",
        "src/features/ai-audit/transportContext.test.ts",
        "src/features/ai-audit/legacyEvidence.test.ts",
        "src/features/ai-audit/reportCoverage.test.ts",
        "src/features/ai-audit/exportBundle.test.ts",
        "src/features/attribution/AttributionProjectView.ai-audit.test.tsx",
        "src/features/chat/singleShotTransport.audit.test.ts",
        "src/features/chat/chatApi.audit.test.ts",
        "src/features/chat/externalRuntimeAudit.test.ts",
        "src/features/editor/inlineAi/inlineAiStreaming.audit.test.ts",
        "src/features/ab-test/abHarness.test.ts",
        "src/lib/browser-mock.ai-audit.test.ts",
        "src/lib/browser-ai.test.ts",
        "src/lib/browser-mock.ai-runtime.test.ts",
        "src/lib/browserRuntime.test.ts",
        "src/features/chat/browserProviderPolicy.test.ts",
        "src/features/chat/chatApi.test.ts",
        "src/features/chat/chatStore.test.ts",
        "src/features/ab-test/abConfig.test.ts",
        "src/features/chat/modelRouting.test.ts",
        "src/features/chat/turn/renderAgentPayload.test.ts",
        "src/features/chat/turn/resolveTurnRoute.test.ts",
      ],
      ["pnpm", "test:cloudflare-editor-deploy"],
      ["pnpm", "test:electron", "--run", "electron/preload/index.test.ts"],
    ],
  },
  "tool-policy": {
    failureClasses: ["precheck", "tool", "policy"],
    commands: [
      [
        "pnpm",
        "test:node",
        "--run",
        "src/features/ai-policy",
        "src/features/chat/agent/agentLoop.test.ts",
        "src/features/chat/agent/agentPrivacy.test.ts",
        "src/features/chat/agent/agentReadToolDefinitions.drift.test.ts",
        "src/features/chat/agent/agentTextBatcher.test.ts",
        "src/features/chat/agent/aiLiveHarness.test.ts",
        "src/features/chat/agent/appHelpTools.test.ts",
        "src/features/chat/agent/appUiTools.test.ts",
        "src/features/chat/agent/askUser.test.ts",
        "src/features/chat/agent/chronicleReadTools.test.ts",
        "src/features/chat/agent/chronicleToolCache.test.ts",
        "src/features/chat/agent/chronicleWriteTools.test.ts",
        "src/features/chat/agent/codexHybridSearch.test.ts",
        "src/features/chat/agent/dynamicModelCaps.test.ts",
        "src/features/chat/agent/modelLimits.test.ts",
        "src/features/chat/agent/settingProposalTools.test.ts",
        "src/features/chat/agent/toolDefinitions.chatIr.test.ts",
        "src/features/chat/agent/toolDefinitions.legacyGolden.test.ts",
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
        "src/features/chat/agent/toolDefinitions.test.ts",
        "src/features/chat/agent/toolExecutors.legacyGolden.test.ts",
        "src/features/chat/agent/toolExecutors.legacyNativePort.test.ts",
        "src/features/chat/agent/toolExecutors.searchScenesArchived.test.ts",
        "src/features/chat/agent/toolExecutors.test.ts",
        "src/features/chat/agent/toolTurnCache.test.ts",
        "src/features/chat/components/SettingProposalCard.test.tsx",
        "src/features/chat/toolProtocolParse.test.ts",
        "src/features/commands/appCommandRegistry.test.ts",
        "src/features/settings/agentSettingCatalog.test.ts",
        "src/help/helpIndex.test.ts",
        "src/help/uiState.test.ts",
      ],
      [
        "pnpm",
        "test:electron",
        "--run",
        "electron/shared/agentReadToolDefinitions.static.test.ts",
        "electron/shared/agentSettingGlobalSettingsIpc.test.ts",
        "electron/shared/mastraRead/tables.test.ts",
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
        "electron/main/mastraRead/db.test.ts",
        "electron/main/mastraRead/irClosure.static.test.ts",
      ],
      [
        "cargo",
        "check",
        "--manifest-path",
        "src-tauri/crates/grimodex-ai/Cargo.toml",
      ],
    ],
  },
  "prompt-contract": {
    failureClasses: ["routing", "quality", "artifact"],
    commands: [
      [
        "pnpm",
        "test:node",
        "--run",
        "src/prompts",
        "src/features/post-effect",
        "src/features/chat/contextBuilder.test.ts",
      ],
    ],
  },
  "retrieval-grounding": {
    failureClasses: ["quality"],
    commands: [
      [
        "pnpm",
        "test:node",
        "--run",
        "src/features/chat/chatRecall.test.ts",
        "src/features/chat/chatRecallPromote.test.ts",
        "src/features/chat/citationVerify.test.ts",
        "src/features/chat/context/chatContextPlanner.test.ts",
        "src/features/chat/context/legacyPromptAdapter.test.ts",
        "src/features/chat/context/nonSceneContextPlanner.test.ts",
        "src/features/chat/context/sources/nonSceneContextSource.test.ts",
        "src/features/chat/context/sources/sceneContextSource.test.ts",
        "src/features/chat/context/turnContextRequest.test.ts",
        "src/features/chat/context/types.test.ts",
        "src/features/chat/contextBuilder.chatRecall.test.ts",
        "src/features/related-scenes/RelatedScenesSection.test.tsx",
        "src/features/related-scenes/fetchRelatedScenes.test.ts",
        "src/features/related-scenes/seedTerms.test.ts",
        "src/features/related-scenes/selectRelatedScenes.test.ts",
      ],
      ["node", "scripts/quality/validate-retrieval-fixtures.mjs"],
      [
        "node",
        "--test",
        "scripts/quality/nir1-retrieval/contract.test.mjs",
        "scripts/quality/nir1-retrieval/standard-build.test.mjs",
        "scripts/quality/nir1-retrieval/d2a-mode.test.mjs",
      ],
      [
        "node",
        "scripts/quality/validate-nir1-retrieval.mjs",
        "--require-freeze",
      ],
    ],
  },
  "narrative-runtime": {
    failureClasses: ["policy", "quality"],
    commands: [
      ["pnpm", "test:narrative:run-kind-policy"],
      ["pnpm", "test:narrative:execution-state"],
      ["pnpm", "test:narrative:writers"],
      [
        "pnpm",
        "test:electron",
        "--run",
        "electron/main/narrativeFreshness.test.ts",
      ],
      ["pnpm", "exec", "tsc", "-p", "electron/tsconfig.json", "--noEmit"],
      [
        "pnpm",
        "test:node",
        "--run",
        "src/features/narrative-extraction/runtime",
        "src/features/narrative-extraction/maintenance",
      ],
      [
        "node",
        "--test",
        "scripts/product-journey-phase1.test.mjs",
        "scripts/c2-5b-product-journeys.test.mjs",
        "scripts/c2zc-product-journeys.test.mjs",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "narrative_runtime_authority",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "narrative_incremental_freshness_runtime",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "narrative_change_feed",
        "fresh_schema_22_contains_the_canonical_writer_origin_contract",
        "--",
        "--exact",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "execute::tests::renderer_v40_chat_insert_allows_only_canonical_capture_state_retirement",
        "--",
        "--exact",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "execute::tests::renderer_parent_deletes_cleanup_captures_through_native_triggers",
        "--",
        "--exact",
        "--test-threads=1",
      ],
      [
        "cargo",
        "check",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
      ],
    ],
  },
  "narrative-semantic-contract": {
    failureClasses: ["policy", "quality", "artifact"],
    commands: [
      ["pnpm", "test:narrative:semantic-contract"],
      [
        "pnpm",
        "test",
        "--run",
        "src/features/narrative-extraction/source/scopeAuthorityBasisV2.contract.test.ts",
        "src/features/tree/api.listProjection.test.ts",
        "src/application/narrative-extraction/projectSnapshotAdapter.test.ts",
        "src/application/narrative-extraction/extractionCoordinator.test.ts",
        "src/db/schema.contract.test.ts",
      ],
      ["pnpm", "test:electron", "--run", "electron/shared/ipcContract.test.ts"],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-core",
        "--test",
        "narrative_scope_authority_basis",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::execution_state::tests::run_transition_persists_millisecond_rfc3339_timestamps",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::repository::unit_tests::every_generic_public_task_api_rejects_runtime_owned_automatic_runs",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::repository::unit_tests::list_resumable_runs_orders_mixed_legacy_and_rfc3339_instants",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::legacy_backfill::tests::backfill_owner_finalizer_survives_generic_cancel_phase_gap",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::restore_rebuild::tests::rebuild_finalization_after_epoch_rotation_is_failed_and_returns_error",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "narrative_terminal_failure_projection",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "narrative_scope_authority_runtime",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/crates/grimodex-db/Cargo.toml",
        "--lib",
        "migrate::tests::schema_40_adds_session_scoped_human_capture_retirement_without_backfill",
        "--",
        "--exact",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "migrate::tests::schema_41_migrates_v39_and_v40_capture_rows_without_losing_tombstones",
        "--",
        "--exact",
        "--test-threads=1",
      ],
    ],
  },
  "nir1-entity-relation-review": {
    failureClasses: ["policy", "quality", "artifact"],
    commands: [
      [
        "pnpm",
        "test:node",
        "--run",
        "src/features/codex/CodexEntityRelationReviewDialog.test.tsx",
        "src/features/codex/CodexEntityRelationReviewDialog.integration.test.tsx",
        "src/features/codex/CodexEntityRelationRevisionReviewPanel.test.tsx",
        "src/features/codex/codexEntityRelationReviewApi.test.ts",
        "src/features/codex/useCodexEntityRelationReview.test.tsx",
        "src/features/codex/components/CodexTypedRelationsSection.test.tsx",
        "src/features/codex/context/nir1PhaseParity.test.ts",
        "src/features/codex/context/nir1RevealParity.test.ts",
        "src/features/narrative-semantic-core/nir1EntityRelationRevisionApi.test.ts",
        "src/features/narrative-semantic-core/nir1PackingApi.test.ts",
        "src/features/ai-context/nir1Packing.test.ts",
        "src/features/ai-context/nir1PackingBaselineParity.test.ts",
        "src/features/chat/chatApi.createSessionStatement.test.ts",
        "src/features/ai-context/finalizeTurnPayload.test.ts",
        "src/features/related-scenes/nir1G01Feasibility.test.ts",
        "src/features/related-scenes/nir1RelatedScenesFusion.test.ts",
        "src/lib/tauri.electron.test.ts",
        // DA-2b renderer (ST4-B, DR-DA2B-R1..R8; ST5-B): the typed-writer
        // switch, the D2a refusal displays and the restricted import.
        "src/application/chat/chatOllamaPreflight.test.ts",
        "src/application/chat/chatPersistenceStoreActions.test.ts",
        "src/application/chat/chatStoreSupport.turnErrorText.test.ts",
        "src/features/chat/chatApi.cw.test.ts",
        "src/features/chat/components/ChatInput.editClosed.test.tsx",
        "src/features/chat/useChatMessageActions.editClosed.test.tsx",
        // DA-2b の PUB-G 前の必須 1（DR-DA2B-R17）：非場面の会話の編集の閉鎖。
        "src/features/chat/chatEgressClosure.test.ts",
        "src/features/chat/components/ChatInput.nonSceneEdit.test.tsx",
        "src/features/chat/useChatMessageActions.nonSceneEdit.test.tsx",
        // DA-2b の PUB-G 前の必須 5（DR-DA2B-R29）：route が capture の外の場面の会話の編集。
        "src/features/chat/chatEgressClosure.captureRoute.test.ts",
        // DA-2b の PUB-G 前の必須 3・4（DR-DA2B-R22〜R24）：AI の入口の UI の閉鎖。
        "src/application/chat/chatEntrances.egressClosure.test.ts",
        "src/features/ai-policy/useAiGate.egressClosure.test.tsx",
        "src/features/chat/ChatPanel.egressScope.test.tsx",
        "src/features/chat/chatEgressScope.test.ts",
        "src/features/chat/useChatPinsController.test.tsx",
        "src/features/layout/adaptive/MobileWorkspaceSurfaces.egress.test.tsx",
        "src/features/profile-egress/ProfileEgressStatusIndicator.test.tsx",
        "src/features/profile-egress/profileEgressClosure.test.ts",
        "src/features/profile-egress/ProfileEgressStatusIndicator.closure.test.tsx",
        "src/lib/tauri.egressClosure.test.ts",
        // DD-1c（DR-DD1C-1〜11）：local 生成の renderer（wrapper、状態機械、閉じた UI、開示）。
        "src/application/chat/nir1LocalGenerationTurn.test.ts",
        "src/features/chat/ChatPanel.nir1Local.test.tsx",
        "src/features/chat/nir1/Nir1LocalDisclosure.test.tsx",
        "src/features/chat/nir1/Nir1LocalGenerationPanel.test.tsx",
        "src/features/chat/nir1/nir1LocalDisclosure.test.ts",
        "src/features/chat/nir1/nir1LocalGenerationApi.test.ts",
        "src/features/chat/nir1/nir1LocalGenerationHosts.test.tsx",
        "src/features/chat/nir1/nir1LocalGenerationMountPoints.static.test.ts",
        "src/features/chat/nir1/nir1LocalGenerationStore.test.ts",
        "src/features/chat/nir1/nir1LocalGenerationApi.held.test.ts",
        "src/features/chat/nir1/nir1LocalPolicyGate.test.ts",
        "src/features/chat/nir1/nir1LocalRoutePreview.test.ts",
        "src/features/chat/useChatMessageActions.record.test.ts",
        "src/features/concurrency/externalWriteFeed.test.ts",
        "src/features/editor/document/sceneSidecars.test.ts",
        "src/features/editor/editorStore.test.ts",
        "src/features/foreshadow/foreshadowStore.revisionRefusal.test.ts",
        "src/features/foreshadow/foreshadowStore.test.ts",
        "src/features/import/chatImportNotice.enabled.test.ts",
        "src/features/import/importChat.restricted.test.ts",
        "src/features/map/hooks/useMapPositionPersistence.test.ts",
        "src/features/map/mapApi.test.ts",
        "src/features/map/restrictedGenericSqlT.test.ts",
        "src/features/post-effect/lensStore.d2a.test.ts",
        "src/features/profile-egress/ProfileEgressChatClosureProbe.test.tsx",
        "src/features/profile-egress/profileActivationMountPoints.static.test.ts",
        "src/features/profile-egress/profileEgressAiStop.test.ts",
        "src/features/prompt-library/api.test.ts",
        "src/features/revision/api.createRevision.test.ts",
        "src/features/revision/autoRevisionScheduler.test.ts",
        "src/features/revision/projectSnapshotApi.revisionRefusal.test.ts",
        "src/features/settings/categories/OpenaiCompatibleEndpointsManager.test.tsx",
        "src/features/sticky/stickyDraftController.w1.test.ts",
        "src/features/trash-bin/trashBinStore.idempotency.test.ts",
        "src/features/vivliostyle/VivliostyleExportSection.test.tsx",
        "src/lib/d2aFailureText.test.ts",
        "src/lib/debugLog.test.ts",
        "src/lib/typedWriters.test.ts",
      ],
      [
        "pnpm",
        "test:electron",
        "--run",
        "electron/main/ipc.test.ts",
        "electron/main/profileEgress.test.ts",
        // D2a restricted-profile gate (K3/2): route classes, NIR publication,
        // own-data-read, renderer isolation, state-file protection, E-3.
        "electron/main/d2aRouteClasses.test.ts",
        "electron/main/d2aNirPublication.test.ts",
        // DA-2b typed writers: Main's re-validation (DR-DA2-53).
        "electron/main/d2bTypedWriters.test.ts",
        "electron/main/devRendererUrl.test.ts",
        "electron/main/downloadGuard.test.ts",
        "electron/main/externalMount.test.ts",
        "electron/main/externalMount.integration.test.ts",
        "electron/main/licenseValidation.test.ts",
        "electron/main/profileDataGuard.test.ts",
        "electron/main/protocol.test.ts",
        "electron/main/rendererIsolation.static.test.ts",
        "electron/main/rendererIsolationProbeRecord.test.ts",
        "electron/main/rendererContainment.test.ts",
        "electron/main/rendererContainmentListener.test.ts",
        "electron/main/rendererContainmentStartup.test.ts",
        "electron/main/rendererContainment.startupOrder.test.ts",
        "electron/main/rendererContainmentGOpenRecord.test.ts",
        "electron/main/security.test.ts",
        "electron/main/shellCommands.test.ts",
        "electron/main/stateFileReach.integration.test.ts",
        "electron/main/suggestedName.test.ts",
        "electron/main/vivliostyle.test.ts",
        "electron/main/windows.test.ts",
        "electron/main/windows.panel.test.ts",
        "electron/shared/ipcContract.test.ts",
        "electron/shared/nir1GraphIpcContract.test.ts",
        "electron/shared/nir1EntityRelationIpcContract.test.ts",
      ],
      ["pnpm", "exec", "tsc", "-p", "electron/tsconfig.json", "--noEmit"],
      [
        "node",
        "--test",
        // NC-1 の G-open の判定の道具（実機の harness は CI に入れない。H3）。
        "electron/scripts/webrtc-block-probe-verdict.test.mjs",
        "electron/scripts/webrtc-block-probe-nc1.test.mjs",
      ],
      [
        "node",
        "--test",
        "scripts/quality/nir1-packing/contract.test.mjs",
        "scripts/quality/nir1-packing/runner.test.mjs",
        "scripts/quality/nir1-packing/scorer.test.mjs",
        "scripts/quality/nir1-packing/final-request/contract.test.mjs",
        "scripts/quality/nir1-packing/final-request/receipt.test.mjs",
        "scripts/quality/nir1-packing/final-request/payload.test.mjs",
        "scripts/quality/nir1-packing/final-request/fixture.test.mjs",
        "scripts/quality/nir1-packing/final-request/fixture.v2.test.mjs",
        "scripts/quality/nir1-packing/final-request/scorer.test.mjs",
        "scripts/quality/nir1-packing/final-request/architecture.test.mjs",
        "scripts/quality/nir1-packing/final-request/runner.test.mjs",
        "scripts/quality/nir1-graph/contract.test.mjs",
        "scripts/quality/nir1-graph-eval/availability.test.mjs",
        // CP-4 S1d: the K6/4 follow-up classifier (K6/4-N1〜N40).
        "scripts/quality/nir1-graph-eval/followup.test.mjs",
        // K6/6 (a dev prototype, unconfirmed): K6/6-P1〜P5, K6/6-N, the rehearsal.
        "scripts/quality/nir1-graph-eval/followup.k66.test.mjs",
        "scripts/quality/nir1-graph-eval/k66-rehearsal.test.mjs",
        "scripts/quality/nir1-graph-eval/receipt.test.mjs",
        "scripts/quality/nir1-graph-eval/outcome.test.mjs",
        "scripts/quality/nir1-graph-eval/admission.test.mjs",
        // CP-4 S1c-1: the Electron launch side (pure parts only).
        "scripts/quality/nir1-graph-eval/native-sample.test.mjs",
        "scripts/quality/nir1-graph-eval/egress.test.mjs",
        "scripts/quality/nir1-graph-eval/renderer-build.test.mjs",
        "scripts/quality/nir1-graph-eval/observer-core.test.mjs",
        "scripts/quality/nir1-graph-eval/launcher.test.mjs",
        // CP-4 S1c-2: setup driver and runner (pure parts only).
        "scripts/quality/nir1-graph-eval/run-sample.test.mjs",
        "scripts/quality/nir1-graph-eval/window.test.mjs",
        "scripts/quality/nir1-graph-eval/dev-fixture.test.mjs",
        "scripts/quality/nir1-graph-eval/session.test.mjs",
        // CP-4 S1f: the K6/4 procedure file and the R7 record producer.
        "scripts/quality/nir1-graph-eval/procedure-file.test.mjs",
        "scripts/quality/nir1-graph-eval/k64-record.test.mjs",
        // CP-4 S1f: the R5 seed pin check and the keep test (b) of ratification 5.
        "scripts/quality/nir1-graph-eval/seed-pin.test.mjs",
        "scripts/quality/nir1-graph-eval/keep-test.test.mjs",
        // CP-4 S1i: the frozen G-case setup driver and the R5 check run
        // (fixture-derived plans, a fake product page and a scratch SQLite).
        "scripts/quality/nir1-graph-eval/frozen-setup-plan.test.mjs",
        "scripts/quality/nir1-graph-eval/frozen-setup-driver.test.mjs",
        "scripts/quality/nir1-graph-eval/r5-check-runner.test.mjs",
        // CP-4 S1j-2: the complete setup (setup-only Main, IR, the G-02 type
        // edit, the G-08 index-state sessions) on the same fakes.
        "scripts/quality/nir1-graph-eval/frozen-setup-complete.test.mjs",
        "scripts/quality/nir1-graph-eval/setup-main-build.test.mjs",
        "scripts/quality/nir1-graph-eval/dev-shape-fixture.test.mjs",
        // CP-4 TR: the (b) trace records and runner, and the build receipts' head.
        "scripts/quality/nir1-graph-eval/trace-record.test.mjs",
        "scripts/quality/nir1-graph-eval/trace-runner.test.mjs",
        "scripts/quality/nir1-graph-eval/build-receipt-check.test.mjs",
        "scripts/quality/nir1-graph-eval/trace-seal.test.mjs",
        "scripts/quality/nir1-graph-eval/trace-cycle.test.mjs",
        // CP-4 S5-B: the diagnostics (SP-P4, K24-G01-N2〜N4) and the frozen trace.
        "scripts/quality/nir1-graph-eval/frozen-diagnostics.test.mjs",
        "scripts/quality/nir1-graph-eval/trace-frozen.test.mjs",
        "scripts/quality/nir1-graph-eval/sp-p4-branch.test.mjs",
        "scripts/quality/nir1-graph-eval/diagnostic-runner.test.mjs",
        "scripts/quality/nir1-graph-eval/g01-negatives.test.mjs",
        "scripts/quality/nir1-graph-eval/g01-negative-run.test.mjs",
        // CP-4 S5-A: the formal Graph arm runner (admission, run specs,
        // F6 on the materials' Revisions, the measurement processes on fakes).
        "scripts/quality/nir1-graph-eval/frozen-k64-plan.test.mjs",
        "scripts/quality/nir1-graph-eval/frozen-k64-admission.test.mjs",
        "scripts/quality/nir1-graph-eval/frozen-k64-run.test.mjs",
        // CP-4 QV: the quality verdict applied to recorded receipts (DR-CP4-QV-1).
        "scripts/quality/nir1-graph-eval/quality-verdict.test.mjs",
      ],
      [
        "node",
        "--test",
        // CP-4 S1a: the evaluation-only Graph arm of the Native.
        "scripts/quality/nir1-graph-eval/native-architecture.test.mjs",
        "scripts/quality/nir1-graph-eval/eval-native-build.test.mjs",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-core",
        "--test",
        "narrative_nir1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-core",
        "--test",
        "narrative_nir1_receipt",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::nir1_entity_relation",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::nir1_graph",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--lib",
        "nir1_generation::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--lib",
        "nir1_prepared_request::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--lib",
        "nir1_prepared_request::history_turns_tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "profile_egress",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-license",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-license",
        "--features",
        "licensing",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--features",
        "licensing",
        "--lib",
        "profile_egress",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--features",
        "licensing",
        "--lib",
        "license_mode",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "narrative_extraction::nir1_packing",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--features",
        "nir1-final-request-eval",
        "--lib",
        "nir1_final_request_eval",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--features",
        "nir1-graph-eval",
        "--lib",
        // The whole Graph owner set: the evaluation hooks sit in the product
        // owner, so its own tests run with the feature too. The evaluation
        // tests serialize themselves on one mutex.
        "nir1_graph",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "nir1-final-request-eval,native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_packing",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "nir1_generation::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "nir1_generation::history_context::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_history_context::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_history_requalification::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_history_budget",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_history_adoption",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "nir1_generation::tests::hc1_reads",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_packing",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_graph::scene_disclosure",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::nir1_graph::related_scenes_requalification",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--lib",
        "narrative_extraction::scene_body_declaration",
        "--",
        "--test-threads=1",
      ],
      // DA-2b typed writers (DR-DA2-57): the CW tests compile only with the
      // feature, so the default `--test '*'` runs an empty binary.
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "native-current-human-capture",
        "--test",
        "chat_typed_writers",
        "--test",
        "d2a_m_t_typed_writers",
        "--test",
        "d2a_restricted_generic_sql_shapes",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "electron/native/grimodex-node/Cargo.toml",
        "--lib",
        "typed_writers::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "nir1_generation_history::tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--lib",
        "nir1_generation_history::generation_storage_adapter::adapter_tests",
        "--",
        "--test-threads=1",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "narrative_nir1_retrieval_admission",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "release_schema_migration",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--test",
        "workspace_migration_supervisor",
      ],
      [
        "node",
        "--test",
        "scripts/chronicle-extraction-product-journey.test.mjs",
        "scripts/chronicle-edited-apply-product-journey.test.mjs",
        "scripts/chronicle-current-scene-product-journey.test.mjs",
        "scripts/codex-entity-relation-product-journey.test.mjs",
        "scripts/nir1-scene-scope-projection-product-journey.test.mjs",
        "scripts/product-journey-backlog.test.mjs",
        "scripts/product-journey-impact.test.mjs",
        "electron/scripts/product-journey-shards.test.mjs",
      ],
      [
        "node",
        "--test",
        // Keep this command last, and keep this suite last in allSuites: the
        // ancestor check below fails whenever master has moved past the head,
        // and the runner skips every command after a failed one.
        // CP-4 S2: the documents fixed before the first Graph observation
        // (K2/4 addenda, observation prep, (b) traces, K6/4 procedure draft).
        "scripts/quality/nir1-graph/observation-prep.test.mjs",
        // CP-4 S1g-B: the SP/1 seed pin addendum.
        "scripts/quality/nir1-graph/seed-pin-addendum.test.mjs",
      ],
    ],
  },
  "nir1-capacity-diagnostics": {
    failureClasses: ["quality", "artifact"],
    commands: [
      [
        "node",
        "--test",
        "scripts/nir1-material-capacity-probe.test.mjs",
        "scripts/nir1-material-capacity-probe.review-fixes.test.mjs",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "nir1-material-diagnostics",
        "--lib",
        "narrative_extraction::nir1_capacity",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "nir1-material-diagnostics",
        "--lib",
        "capacity_boundaries",
      ],
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "-p",
        "grimodex-db",
        "--features",
        "nir1-material-diagnostics",
        "--test",
        "nir1_capacity_binary",
      ],
    ],
  },
  "narrative-extraction": {
    failureClasses: ["quality", "artifact"],
    commands: [["pnpm", "eval:narrative"]],
  },
});

function unique(values) {
  return [...new Set(values)];
}

function assertString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function normalizeAcceptanceGate(gate) {
  return {
    id: gate?.id,
    argv: gate?.argv,
    contract: gate?.contract,
    source: gate?.source,
    test: gate?.test,
    fullTestName: gate?.fullTestName,
    requiresReceipt: gate?.requiresReceipt,
  };
}

function assertStructuredAcceptanceGates(rawGates, ruleId) {
  if (!Array.isArray(rawGates)) {
    throw new Error(`rule ${ruleId} acceptanceGates must be an array`);
  }
  if (rawGates.length !== C2ZC_RUST_ACCEPTANCE_GATES.length) {
    throw new Error(
      `rule ${ruleId} acceptanceGates must contain the ${C2ZC_RUST_ACCEPTANCE_GATES.length} ordered Rust gates`,
    );
  }
  for (const [index, rawGate] of rawGates.entries()) {
    const expectedKeys = Object.keys(
      normalizeAcceptanceGate(C2ZC_RUST_ACCEPTANCE_GATES[index]),
    ).sort();
    const observedKeys = Object.keys(rawGate ?? {}).sort();
    if (canonicalJson(observedKeys) !== canonicalJson(expectedKeys)) {
      throw new Error(
        `rule ${ruleId} acceptanceGates[${index}] has an invalid structured shape`,
      );
    }
    if (
      canonicalJson(normalizeAcceptanceGate(rawGate)) !==
      canonicalJson(normalizeAcceptanceGate(C2ZC_RUST_ACCEPTANCE_GATES[index]))
    ) {
      throw new Error(
        `rule ${ruleId} acceptanceGates[${index}] does not match the exported Rust gate definition`,
      );
    }
  }
  return rawGates.map((gate) => ({
    id: gate.id,
    argv: {
      command: gate.argv.command,
      args: [...gate.argv.args],
      cwd: gate.argv.cwd,
    },
    contract: { ...gate.contract },
    source: gate.source,
    test: gate.test,
    fullTestName: gate.fullTestName,
    requiresReceipt: gate.requiresReceipt,
  }));
}

function readDefaultLocalCiRegistry() {
  return JSON.parse(readFileSync(DEFAULT_LOCAL_CI_REGISTRY_PATH, "utf8"));
}

export function validateAcceptanceGateRegistration({
  map,
  localCiRegistry = readDefaultLocalCiRegistry(),
} = {}) {
  if (!map || !Array.isArray(map.rules)) {
    throw new Error("Impact map is required for acceptance gate validation");
  }
  const acceptanceRules = map.rules.filter((rule) =>
    Object.hasOwn(rule, "acceptanceGates"),
  );
  if (acceptanceRules.length !== 1) {
    throw new Error(
      "Impact map must contain exactly one structured C2-ZC acceptance gate rule",
    );
  }
  const [rule] = acceptanceRules;
  assertStructuredAcceptanceGates(rule.acceptanceGates, rule.id);
  if (Object.hasOwn(rule, "acceptanceGate")) {
    throw new Error("Legacy free-text acceptanceGate is not allowed");
  }
  const stage =
    localCiRegistry?.stages?.[C2ZC_RUST_ACCEPTANCE_LOCAL_CI_STAGE_ID];
  if (!stage || !Array.isArray(stage.commands) || stage.commands.length !== 1) {
    throw new Error(
      "Local-CI Rust acceptance registry must expose one exact runner command",
    );
  }
  const registeredCommand = stage.commands[0];
  const normalizedRegisteredCommand = {
    command: registeredCommand.command,
    args: registeredCommand.args,
    cwd: registeredCommand.cwd ?? ".",
  };
  if (
    canonicalJson(normalizedRegisteredCommand) !==
    canonicalJson(C2ZC_RUST_ACCEPTANCE_RUNNER_COMMAND)
  ) {
    throw new Error(
      "Local-CI Rust acceptance registry runner command does not match the exported receipt runner",
    );
  }
  return true;
}

export function parseImpactMap(source, options = {}) {
  const allowedSuites =
    options.allowedSuites ?? Object.keys(LIGHT_SUITE_DEFINITIONS);
  const allowedSet = new Set(allowedSuites);
  const allowedRequirements = options.allowedRequirements ?? null;
  const allowedRequirementSet = allowedRequirements
    ? new Set(allowedRequirements)
    : null;
  const parsed = yaml.load(source);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Impact map must be a YAML object");
  }
  if (parsed.version !== 1) throw new Error("Impact map version must be 1");
  if (!Array.isArray(parsed.allSuites) || parsed.allSuites.length === 0) {
    throw new Error("allSuites must be a non-empty array");
  }
  const allSuites = parsed.allSuites.map((suite) =>
    assertString(suite, "suite"),
  );
  for (const suite of allSuites) {
    if (!allowedSet.has(suite)) throw new Error(`Unknown suite: ${suite}`);
  }
  if (unique(allSuites).length !== allSuites.length) {
    throw new Error("allSuites contains duplicates");
  }
  const missingSuites = allowedSuites.filter(
    (suite) => !allSuites.includes(suite),
  );
  if (missingSuites.length > 0) {
    throw new Error(
      `allSuites is missing allowed suites: ${missingSuites.join(", ")}`,
    );
  }
  if (!Array.isArray(parsed.rules) || parsed.rules.length === 0) {
    throw new Error("rules must be a non-empty array");
  }

  const seenRuleIds = new Set();
  const rules = parsed.rules.map((rawRule, index) => {
    if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) {
      throw new Error(`rule ${index} must be an object`);
    }
    const id = assertString(rawRule.id, `rule ${index} id`);
    if (seenRuleIds.has(id)) throw new Error(`Duplicate rule id: ${id}`);
    seenRuleIds.add(id);
    const reason = assertString(rawRule.reason, `rule ${id} reason`);
    if (!Array.isArray(rawRule.paths) || rawRule.paths.length === 0) {
      throw new Error(`rule ${id} paths must be non-empty`);
    }
    const paths = rawRule.paths.map((entry) =>
      assertString(entry, `rule ${id} path`),
    );
    const matchers = paths.map(compileGlob);
    if (
      !Array.isArray(rawRule.requirements) ||
      rawRule.requirements.length === 0
    ) {
      throw new Error(`rule ${id} requirements must be non-empty`);
    }
    const requirements = rawRule.requirements.map((entry) =>
      assertString(entry, `rule ${id} requirement`),
    );
    if (unique(requirements).length !== requirements.length) {
      throw new Error(`rule ${id} requirements contain duplicates`);
    }
    if (allowedRequirementSet) {
      for (const requirement of requirements) {
        if (!allowedRequirementSet.has(requirement)) {
          throw new Error(`Unknown requirement: ${requirement}`);
        }
      }
    }
    if (!Array.isArray(rawRule.suites) || rawRule.suites.length === 0) {
      throw new Error(`rule ${id} suites must be non-empty`);
    }
    const suites = rawRule.suites.map((entry) =>
      assertString(entry, `rule ${id} suite`),
    );
    for (const suite of suites) {
      if (suite !== "all" && !allowedSet.has(suite)) {
        throw new Error(`Unknown suite: ${suite}`);
      }
    }
    if (Object.hasOwn(rawRule, "acceptanceGate")) {
      throw new Error(
        `rule ${id} must use structured acceptanceGates, not acceptanceGate`,
      );
    }
    const acceptanceGates = Object.hasOwn(rawRule, "acceptanceGates")
      ? assertStructuredAcceptanceGates(rawRule.acceptanceGates, id)
      : undefined;
    return {
      id,
      reason,
      paths,
      matchers,
      requirements,
      suites,
      ...(acceptanceGates ? { acceptanceGates } : {}),
    };
  });
  if (allowedRequirements) {
    const mappedRequirements = new Set(
      rules.flatMap((rule) => rule.requirements),
    );
    const missingRequirements = allowedRequirements.filter(
      (requirement) => !mappedRequirements.has(requirement),
    );
    if (missingRequirements.length > 0) {
      throw new Error(
        `Impact map is missing requirements: ${missingRequirements.join(", ")}`,
      );
    }
  }
  if (parsed.default !== "all") throw new Error('default must be "all"');
  const map = { version: 1, allSuites, rules, default: "all" };
  if (rules.some((rule) => Object.hasOwn(rule, "acceptanceGates"))) {
    validateAcceptanceGateRegistration({
      map,
      localCiRegistry: options.localCiRegistry,
    });
  }
  return map;
}

// A docs-markdown-only selection: every changed path is Markdown under docs/
// (`^docs/.+\.md$`), work records included. This is NOT the docs-only PR
// exception of GDX-TRACE-001 / ship-branch (a narrower merge-condition rule
// that excludes operational-rule documents and documents named by path from
// code); it only decides which Light commands run. No Rust code, build script
// or manifest reads docs/, so such a selection gets no cargo command; of the
// Node commands only the ones that can read docs/ are kept. The suite selection
// itself (requirements, heavy and blocked reports) is unchanged. Keep
// DOCS_READER_VITEST_FILES in step with the vitest files that read docs/
// (impact-map.test.mjs scans for new ones).
const DOCS_MARKDOWN_ONLY_PATH = /^docs\/.+\.md$/u;
export const DOCS_READER_VITEST_FILES = Object.freeze([
  "electron/main/rendererContainmentGOpenRecord.test.ts",
]);

export function isDocsMarkdownOnlyChange(changedPaths) {
  return (
    changedPaths.length > 0 &&
    changedPaths.every((candidate) => DOCS_MARKDOWN_ONLY_PATH.test(candidate))
  );
}

/**
 * The commands of one Light suite that still run for a docs-markdown-only
 * selection (a suite left with no command is reported as skipped, not failed).
 * Kept: `pnpm test:quality`, `pnpm test:narrative:*` and `node --test ...`
 * (Node-only readers of docs/), and the vitest run narrowed to the electron
 * test that reads docs/. Dropped: every cargo command and every other command.
 */
export function docsMarkdownOnlyCommands(commands) {
  const kept = [];
  for (const command of commands) {
    const [executable, script, flag, ...rest] = command;
    if (executable === "node" && script === "--test") {
      kept.push(command);
    } else if (
      executable === "pnpm" &&
      (script === "test:quality" || script?.startsWith("test:narrative:"))
    ) {
      kept.push(command);
    } else if (
      executable === "pnpm" &&
      script === "test:electron" &&
      flag === "--run"
    ) {
      const files = rest.filter((file) =>
        DOCS_READER_VITEST_FILES.includes(file),
      );
      if (files.length > 0) kept.push([executable, script, flag, ...files]);
    }
  }
  return kept;
}

function isInvariantAllPath(candidate) {
  return (
    candidate === "AGENTS.md" ||
    candidate === "package.json" ||
    candidate === "pnpm-lock.yaml" ||
    candidate.startsWith(".agents/skills/") ||
    candidate.startsWith(".github/workflows/") ||
    candidate.startsWith("policies/quality/") ||
    candidate.startsWith("evals/") ||
    candidate.startsWith("scripts/quality/")
  );
}

export function selectImpact(map, changedPaths, options = {}) {
  const {
    changedPaths: paths,
    matchedRules,
    matchedRuleIds,
    unmatchedPaths,
  } = classifyChangedPaths(map.rules, changedPaths);
  const allRequirementIds = unique(
    map.rules.flatMap((rule) => rule.requirements),
  );
  const explicitAll = matchedRules.some((rule) => rule.suites.includes("all"));
  const invariantAllPaths = paths.filter(isInvariantAllPath);
  const forcedReason = options.forceAllReason?.trim();
  const { fallback, allSelected } = resolveSafeAll({
    changedPaths: paths,
    unmatchedPaths,
    incompleteReason: forcedReason,
    policyAllPaths: invariantAllPaths,
    explicitAll,
  });
  const suiteIds = allSelected
    ? [...map.allSuites]
    : map.allSuites.filter(
        (suite) => matchedRules.some((rule) => rule.suites.includes(suite)),
      );
  const requirementIds = allSelected
    ? allRequirementIds
    : unique(matchedRules.flatMap((rule) => rule.requirements));
  const docsMarkdownOnly = !forcedReason && isDocsMarkdownOnlyChange(paths);
  const reason = forcedReason
    ? forcedReason
    : paths.length === 0
      ? "Empty diff; selected all suites by default."
      : unmatchedPaths.length > 0
        ? `Unclassified paths require all suites: ${unmatchedPaths.join(", ")}`
        : invariantAllPaths.length > 0
          ? `Critical workflow paths require all suites: ${invariantAllPaths.join(", ")}`
          : explicitAll
            ? "A matched global rule selected all suites."
            : "All changed paths were classified.";

  return {
    changedPaths: paths,
    matchedRuleIds,
    matchedReasons: matchedRules.map((rule) => ({
      id: rule.id,
      reason: rule.reason,
    })),
    unmatchedPaths,
    invariantAllPaths,
    requirementIds,
    suiteIds,
    fallback,
    allSelected,
    docsMarkdownOnly,
    reason: docsMarkdownOnly
      ? `${reason} Docs-markdown-only selection: cargo and commands that cannot read docs/ are not run.`
      : reason,
  };
}

function markdownList(values) {
  return values.length > 0
    ? values.map((value) => `- ${value}`).join("\n")
    : "- (none)";
}

export function formatImpactSummary(selection, execution = []) {
  const executionLines = execution.map((entry) => {
    const timing = entry.durationMs == null ? "" : ` (${entry.durationMs}ms)`;
    const classification = (() => {
      if (entry.status === "failed") {
        return `; classification=${entry.classificationStatus}; failure=${entry.failureClass ?? `pending (${entry.candidateFailureClasses.join(", ")})`}`;
      }
      if (entry.status === "not-run") {
        return `; classification=not-run; candidates=${entry.candidateFailureClasses.join(", ")}; reason=${entry.reason}`;
      }
      if (entry.status === "skipped") return `; reason=${entry.reason}`;
      return "";
    })();
    return `${entry.suiteId}: ${entry.status}${timing}${classification}`;
  });
  return formatImpactMarkdown({
    title: "Grimodex quality impact gate",
    changedPaths: selection.changedPaths,
    matchedRuleIds: selection.matchedRuleIds,
    sections: [
      {
        heading: "Affected requirements",
        values: selection.requirementIds,
      },
      {
        heading: "Selected light suites",
        values: selection.suiteIds,
      },
    ],
    trailingSections:
      executionLines.length > 0
        ? [{ heading: "Execution", values: executionLines }]
        : [],
    fallback: selection.fallback,
    reason: selection.reason,
  });
}

function deferredHeavy(selection, heavyEvaluations) {
  return heavyEvaluations
    .filter((entry) => selection.suiteIds.includes(entry.suiteId))
    .map((entry) => ({ ...entry, status: "deferred" }));
}

function parseHeavyEvaluations(manifest) {
  if (!Array.isArray(manifest?.heavyEvaluations)) {
    throw new Error("quality manifest heavyEvaluations must be an array");
  }
  const seenIds = new Set();
  return manifest.heavyEvaluations.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`heavy evaluation ${index} must be an object`);
    }
    const id = assertString(entry.id, `heavy evaluation ${index} id`);
    if (seenIds.has(id))
      throw new Error(`Duplicate heavy evaluation id: ${id}`);
    seenIds.add(id);
    const suiteId = assertString(
      entry.suiteId,
      `heavy evaluation ${id} suiteId`,
    );
    if (!Object.hasOwn(LIGHT_SUITE_DEFINITIONS, suiteId)) {
      throw new Error(`heavy evaluation ${id} has unknown suite: ${suiteId}`);
    }
    return {
      id,
      suiteId,
      command: assertString(entry.command, `heavy evaluation ${id} command`),
      reason: assertString(entry.reason, `heavy evaluation ${id} reason`),
    };
  });
}

function parseQualityManifestMetadata(manifest) {
  if (manifest?.version !== 1) {
    throw new Error("quality manifest version must be 1");
  }
  if (!Array.isArray(manifest.lightSuites)) {
    throw new Error("quality manifest lightSuites must be an array");
  }
  const staticSuites = Object.keys(LIGHT_SUITE_DEFINITIONS);
  const manifestSuites = manifest.lightSuites.map((suite) =>
    assertString(suite, "quality manifest suite"),
  );
  if (
    manifestSuites.length !== staticSuites.length ||
    staticSuites.some((suite) => !manifestSuites.includes(suite))
  ) {
    throw new Error(
      "quality manifest lightSuites must match the static Light suite registry",
    );
  }
  if (
    !Array.isArray(manifest.requirements) ||
    manifest.requirements.length === 0
  ) {
    throw new Error("quality manifest requirements must be a non-empty array");
  }
  const requirementIds = manifest.requirements.map((requirement, index) =>
    assertString(requirement?.id, `quality requirement ${index} id`),
  );
  if (unique(requirementIds).length !== requirementIds.length) {
    throw new Error("quality manifest contains duplicate requirement IDs");
  }
  return { requirementIds };
}

function parseBlockedEvaluations(manifest, heavyEvaluations) {
  if (!Array.isArray(manifest?.blockedEvaluations)) {
    throw new Error("quality manifest blockedEvaluations must be an array");
  }
  const seenIds = new Set(heavyEvaluations.map((entry) => entry.id));
  return manifest.blockedEvaluations.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`blocked evaluation ${index} must be an object`);
    }
    const id = assertString(entry.id, `blocked evaluation ${index} id`);
    if (seenIds.has(id)) throw new Error(`Duplicate evaluation id: ${id}`);
    seenIds.add(id);
    const suiteId = assertString(
      entry.suiteId,
      `blocked evaluation ${id} suiteId`,
    );
    if (!Object.hasOwn(LIGHT_SUITE_DEFINITIONS, suiteId)) {
      throw new Error(`blocked evaluation ${id} has unknown suite: ${suiteId}`);
    }
    return {
      id,
      suiteId,
      reason: assertString(entry.reason, `blocked evaluation ${id} reason`),
      requiredAction: assertString(
        entry.requiredAction,
        `blocked evaluation ${id} requiredAction`,
      ),
    };
  });
}

function selectedBlockedEvaluations(selection, blockedEvaluations) {
  return blockedEvaluations
    .filter((entry) => selection.suiteIds.includes(entry.suiteId))
    .map((entry) => ({ ...entry, status: "blocked" }));
}

function formatHeavyEvaluations(entries) {
  return [
    "### Heavy evaluations",
    markdownList(
      entries.map(
        (entry) =>
          `${entry.suiteId}: deferred — ${entry.command} (${entry.reason})`,
      ),
    ),
  ].join("\n");
}

function formatBlockedEvaluations(entries) {
  return [
    "### Blocked evaluations",
    markdownList(
      entries.map(
        (entry) =>
          `${entry.suiteId}: blocked — ${entry.reason} (required: ${entry.requiredAction})`,
      ),
    ),
  ].join("\n");
}

function formatRunContext(comparison, environment) {
  return [
    "### Comparison and runtime",
    `- source: ${comparison.source}`,
    `- requested base: ${comparison.requested.base ?? "(none)"}`,
    `- requested head: ${comparison.requested.head ?? "(none)"}`,
    `- resolved base: ${comparison.resolved.base ?? "(none)"}`,
    `- resolved head: ${comparison.resolved.head ?? "(none)"}`,
    `- merge base: ${comparison.resolved.mergeBase ?? "(none)"}`,
    `- working tree included: ${comparison.includesWorkingTree ? "yes" : "no"}`,
    `- runtime: Node ${environment.node} on ${environment.platform}/${environment.arch}`,
  ].join("\n");
}

function runCommand(command, args, cwd, { routeStdoutToStderr = false } = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    // Invoke the Windows package-manager shim directly; never pass frozen
    // argv through caller-controlled ComSpec/cmd.exe meta-character parsing.
    const executable =
      process.platform === "win32" && command === "pnpm" ? "pnpm.cmd" : command;
    const commandArgs = args;
    const child = spawn(executable, commandArgs, {
      cwd,
      stdio: routeStdoutToStderr ? ["inherit", "pipe", "inherit"] : "inherit",
      shell: false,
    });
    if (routeStdoutToStderr) {
      child.stdout?.on("data", (chunk) => process.stderr.write(chunk));
    }
    child.on("error", (error) =>
      resolve({
        status: "failed",
        exitCode: null,
        error: error.message,
        durationMs: Math.round(performance.now() - started),
      }),
    );
    child.on("exit", (exitCode, signal) =>
      resolve({
        status: exitCode === 0 ? "passed" : "failed",
        exitCode,
        ...(signal ? { signal } : {}),
        durationMs: Math.round(performance.now() - started),
      }),
    );
  });
}

/**
 * The suite definitions as they actually run for `selection`: a docs-only
 * change narrows every suite's commands (docsMarkdownOnlyCommands). The single source
 * for both runSelectedSuites and the Quick command plan, so part assignment,
 * `stepIndex` and the coverage check all index the narrowed commands.
 */
export function effectiveSuiteDefinitions(selection, definitions) {
  if (!selection.docsMarkdownOnly) return definitions;
  const effective = {};
  for (const suiteId of selection.suiteIds) {
    const definition = definitions[suiteId];
    if (definition) {
      effective[suiteId] = {
        ...definition,
        commands: docsMarkdownOnlyCommands(definition.commands),
      };
    }
  }
  return effective;
}

/** Every command that runs for `selection`, with the Quick part that runs it. */
export function planSelectedCommands(
  selection,
  definitions = LIGHT_SUITE_DEFINITIONS,
) {
  return planImpactCommands(
    selection,
    effectiveSuiteDefinitions(selection, definitions),
  );
}

// `part` ({ index, count }, 1-based) runs only that part of the selected
// commands (hosted Quick split); omitted, every selected command runs. In part
// mode a suite with no command in this part is left out of the report: the
// aggregate coverage check compares reports with the command plan, which lists
// commands only, so a docs-only suite with nothing to run is not reported (it
// would otherwise be a "skipped" entry that no part is assigned).
export async function runSelectedSuites(
  selection,
  {
    repoRoot = DEFAULT_REPO_ROOT,
    routeStdoutToStderr = false,
    part = null,
    definitions = LIGHT_SUITE_DEFINITIONS,
    runner = runCommand,
  } = {},
) {
  const results = [];
  let previousFailure = null;
  const effective = effectiveSuiteDefinitions(selection, definitions);
  const assigned = part
    ? new Set(
        partitionImpactCommands(selection, effective, part.count)[
          part.index - 1
        ].map(impactCommandKey),
      )
    : null;
  for (const suiteId of selection.suiteIds) {
    const fullDefinition = effective[suiteId];
    if (!fullDefinition)
      throw new Error(`No static command for suite ${suiteId}`);
    const definition = assigned
      ? {
          ...fullDefinition,
          commands: fullDefinition.commands.filter((_, stepIndex) =>
            assigned.has(impactCommandKey({ suiteId, stepIndex })),
          ),
        }
      : fullDefinition;
    if (assigned && definition.commands.length === 0) continue;
    if (previousFailure) {
      results.push({
        suiteId,
        failureClass: null,
        candidateFailureClasses: definition.failureClasses,
        classificationStatus: "not-run",
        commands: definition.commands,
        steps: [],
        status: "not-run",
        exitCode: null,
        reason: `Fail-fast after ${previousFailure}.`,
        durationMs: 0,
      });
      continue;
    }
    const commands = definition.commands;
    if (commands.length === 0) {
      results.push({
        suiteId,
        failureClass: null,
        candidateFailureClasses: definition.failureClasses,
        classificationStatus: "not-applicable",
        commands,
        steps: [],
        status: "skipped",
        exitCode: null,
        reason:
          "Docs-markdown-only selection: no command of this suite can read docs/.",
        durationMs: 0,
      });
      continue;
    }
    const started = performance.now();
    const steps = [];
    let failedCommand = null;
    for (const staticCommand of commands) {
      if (failedCommand) {
        steps.push({
          command: staticCommand,
          status: "not-run",
          exitCode: null,
          reason: `Fail-fast after ${failedCommand.join(" ")}.`,
          durationMs: 0,
        });
        continue;
      }
      const [command, ...args] = staticCommand;
      const step = await runner(command, args, repoRoot, {
        routeStdoutToStderr,
      });
      steps.push({ command: staticCommand, ...step });
      if (step.status !== "passed") failedCommand = staticCommand;
    }
    const failedStep = steps.find((step) => step.status !== "passed");
    results.push({
      suiteId,
      failureClass:
        failedStep && definition.failureClasses.length === 1
          ? definition.failureClasses[0]
          : null,
      candidateFailureClasses: definition.failureClasses,
      classificationStatus: failedStep
        ? definition.failureClasses.length === 1
          ? "classified"
          : "pending-triage"
        : "not-applicable",
      commands,
      steps,
      status: failedStep ? "failed" : "passed",
      exitCode: failedStep ? failedStep.exitCode : 0,
      ...(failedStep?.signal ? { signal: failedStep.signal } : {}),
      ...(failedStep?.error ? { error: failedStep.error } : {}),
      durationMs: Math.round(performance.now() - started),
    });
    if (failedStep) previousFailure = suiteId;
  }
  return results;
}

function parseArgs(argv) {
  const result = {
    changedFiles: [],
    format: "markdown",
    run: false,
    part: null,
    commandPlan: false,
  };
  const readValue = (option, index) => {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${option} requires a value`);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--run") result.run = true;
    else if (arg === "--base") result.base = readValue(arg, index++);
    else if (arg === "--head") result.head = readValue(arg, index++);
    else if (arg === "--changed-file")
      result.changedFiles.push(readValue(arg, index++));
    else if (arg === "--format") result.format = readValue(arg, index++);
    else if (arg === "--report") result.report = readValue(arg, index++);
    else if (arg === "--part")
      result.part = parseImpactPart(readValue(arg, index++));
    else if (arg === "--command-plan") result.commandPlan = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!["markdown", "json"].includes(result.format))
    throw new Error(`Unsupported format: ${result.format}`);
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const qualityManifest = yaml.load(
    await readFile(
      path.join(DEFAULT_REPO_ROOT, "evals/quality-manifest.yaml"),
      "utf8",
    ),
  );
  const qualityMetadata = parseQualityManifestMetadata(qualityManifest);
  const heavyEvaluations = parseHeavyEvaluations(qualityManifest);
  const blockedEvaluations = parseBlockedEvaluations(
    qualityManifest,
    heavyEvaluations,
  );
  const map = parseImpactMap(
    await readFile(
      path.join(DEFAULT_REPO_ROOT, "evals/impact-map.yaml"),
      "utf8",
    ),
    { allowedRequirements: qualityMetadata.requirementIds },
  );
  let changed;
  if (args.changedFiles.length > 0) {
    changed = {
      paths: args.changedFiles,
      complete: true,
      reason: "Explicit changed files.",
      comparison: {
        source: "explicit-paths",
        requested: { base: args.base ?? null, head: args.head ?? null },
        resolved: { base: null, head: null, mergeBase: null },
        includesWorkingTree: false,
      },
    };
  } else {
    changed = await collectChangedPaths({
      repoRoot: DEFAULT_REPO_ROOT,
      base: args.base || undefined,
      head: args.head || "HEAD",
    });
  }
  const selection = selectImpact(map, changed.paths, {
    forceAllReason: changed.complete ? undefined : changed.reason,
  });
  const execution = args.run
    ? await runSelectedSuites(selection, {
        routeStdoutToStderr: args.format === "json",
        part: args.part,
      })
    : [];
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    comparison: changed.comparison,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    selection,
    ...(args.part ? { part: args.part } : {}),
    // Every selected command with the Quick part that runs it (the aggregate
    // job recomputes this independently of the parts).
    ...(args.commandPlan
      ? { commandPlan: planSelectedCommands(selection) }
      : {}),
    execution,
    heavy: deferredHeavy(selection, heavyEvaluations),
    blocked: selectedBlockedEvaluations(selection, blockedEvaluations),
  };
  const markdown = [
    formatImpactSummary(selection, execution),
    formatRunContext(report.comparison, report.environment),
    formatHeavyEvaluations(report.heavy),
    formatBlockedEvaluations(report.blocked),
  ].join("\n\n");
  const output =
    args.format === "json" ? JSON.stringify(report, null, 2) : markdown;
  process.stdout.write(`${output}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
  if (args.report) {
    await writeFile(
      path.resolve(DEFAULT_REPO_ROOT, args.report),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  }
  if (
    execution.some(
      (entry) => entry.status !== "passed" && entry.status !== "skipped",
    )
  )
    process.exitCode = 1;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
