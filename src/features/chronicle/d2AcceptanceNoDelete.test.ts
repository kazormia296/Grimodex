import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Fixed inventory of product modules from the D2 acceptance commits.
const acceptanceModules = [
  "electron/main/profileEgress.ts",
  // eslint-disable-next-line grimodex-boundaries/narrative-maintenance -- This test reads the declaration as text.
  "electron/native/grimodex-node/index.d.ts",
  "electron/shared/ipcContract.ts",
  "src-tauri/crates/grimodex-core/src/narrative_object_identity.rs",
  "src-tauri/crates/grimodex-db/src/narrative_extraction/application_contributions.rs",
  "src-tauri/crates/grimodex-db/src/narrative_extraction/bulk_approval.rs",
  "src-tauri/crates/grimodex-db/src/narrative_extraction/chronicle_duplicate_recheck.rs",
  "src-tauri/crates/grimodex-db/src/narrative_extraction/chronicle_event_hints.rs",
  "src-tauri/crates/grimodex-db/src/narrative_extraction/chronicle_event_origin.rs",
  "src-tauri/crates/grimodex-db/src/narrative_extraction/mod.rs",
  "src-tauri/crates/grimodex-db/src/narrative_extraction/scene_proposals.rs",
  "src/application/narrative-extraction/nativeApi.ts",
  "src/features/chronicle/ChangeSinceBoundary.tsx",
  "src/features/chronicle/ChronicleBulkApproveOutcomeNote.tsx",
  "src/features/chronicle/ChronicleEnableApplyDialog.tsx",
  "src/features/chronicle/ChronicleExtractDialog.tsx",
  "src/features/chronicle/ChronicleInspector.tsx",
  "src/features/chronicle/ChronicleProposalCard.tsx",
  "src/features/chronicle/ChronicleProposalReview.tsx",
  "src/features/chronicle/ChronicleRecordComparison.tsx",
  "src/features/chronicle/ChronicleRecordComparisonSlot.tsx",
  "src/features/chronicle/ChronicleSameBatchOutcomeNote.tsx",
  "src/features/chronicle/chronicleActionResultText.ts",
  "src/features/chronicle/chronicleApplyEnable.ts",
  "src/features/chronicle/chronicleBatchApply.ts",
  "src/features/chronicle/chronicleBulkApprovalReasons.ts",
  "src/features/chronicle/chronicleCardFeedback.ts",
  "src/features/chronicle/chronicleChangeTranslations.ts",
  "src/features/chronicle/chronicleExtractionApi.ts",
  "src/features/chronicle/chronicleExtractionStore.ts",
  "src/features/chronicle/chronicleRecordChange.ts",
  "src/features/chronicle/chronicleSameBatch.ts",
  "src/features/chronicle/extraction/chronicleProposalActions.ts",
  "src/features/chronicle/useChronicleEventTitles.ts",
  "src/features/editor/sceneMeta/SceneEventCandidates.tsx",
  "src/features/editor/sceneMeta/SceneInterpretationPanel.tsx",
  "src/features/editor/sceneMeta/sceneBatchStore.ts",
  "src/features/editor/sceneMeta/sceneInterpretationTranslations.ts",
  "src/features/editor/sceneMeta/sceneProposalPresentation.ts",
  "src/features/editor/sceneMeta/sceneSameBatch.ts",
  "src/features/editor/sceneMeta/useSceneEventTitles.ts",
  "src/features/narrative-extraction/runtime/narrativeRuntimePolicyApi.ts",
];

const excludedModules = [
  {
    file: "src-tauri/crates/grimodex-db/src/lib.rs",
    reason: "Existing backup compaction and expired log cleanup.",
  },
  {
    file: "src-tauri/crates/grimodex-db/src/migrate.rs",
    reason: "Existing schema and data migrations clean up obsolete rows.",
  },
  {
    file: "src-tauri/crates/grimodex-db/src/narrative_extraction/repository.rs",
    reason:
      "Existing test fixtures discard intermediate rows to model corruption.",
  },
  {
    file: "src-tauri/crates/grimodex-db/src/narrative_runtime_policy.rs",
    reason: "Existing policy migration cleans up legacy settings.",
  },
];

// Match unlink as a word so IPC names such as scene_event_unlink remain ordinary references.
const deletionTerm =
  /DELETE FROM|removeItem|\bunlink\b|rmSync|fs\.rm|std::fs::remove|remove_file|remove_dir_all/;

it("the chronicle acceptance product modules contain no deletion of stored items", () => {
  for (const { file, reason } of excludedModules) {
    expect(acceptanceModules, reason).not.toContain(file);
  }

  const matches: string[] = [];
  for (const file of acceptanceModules) {
    const [productSource] = readFileSync(file, "utf8").split("#[cfg(test)]", 1);
    for (const [index, line] of productSource.split("\n").entries()) {
      if (deletionTerm.test(line)) {
        matches.push(`${file}:${index + 1}: ${line.trim()}`);
      }
    }
  }

  expect(matches).toEqual([]);
});
