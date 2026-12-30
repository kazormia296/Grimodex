// @vitest-environment happy-dom
import { createElement } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IdentityCorrectionSurfaceInput,
  IdentityCorrectionSurfaceOutcome,
  IdentityCorrectionSurfaceResolveResult,
} from "../../../electron/shared/ipcContract";
import type { BindCodexEntityPayload } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { CodexIdentityRuleExcludedError } from "./extraction/blockedReasons";

beforeEach(() => {
  setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
});

afterEach(() => {
  setCurrentWorkspaceIdentity(null);
});

const buildSnapshotMock = vi.hoisted(() => vi.fn());
const runPrepassMock = vi.hoisted(() => vi.fn());
const getProjectSettingMock = vi.hoisted(() => vi.fn());
const captureCodexCatalogRevisionMock = vi.hoisted(() => vi.fn());
const resolveIdentityCorrectionSurfacesMock = vi.hoisted(() => vi.fn());
const applyIdentityCorrectionExtractionMock = vi.hoisted(() => vi.fn());
const createRunMock = vi.hoisted(() => vi.fn());
const getRunMock = vi.hoisted(() => vi.fn());
const cancelRunMock = vi.hoisted(() => vi.fn());
const saveProposalSetMock = vi.hoisted(() => vi.fn());
const buildNativeReconciliationEnvelopeMock = vi.hoisted(() => vi.fn());
const buildSnapshotSourceBasisMock = vi.hoisted(() => vi.fn());
const appendDecisionMock = vi.hoisted(() => vi.fn());
const appendHumanDecisionMock = vi.hoisted(() => vi.fn());
const appendRevisionMock = vi.hoisted(() => vi.fn());
const reviseAndDecideMock = vi.hoisted(() => vi.fn());
const reviseAndDecideAsHumanMock = vi.hoisted(() => vi.fn());
const claimTaskMock = vi.hoisted(() => vi.fn());
const finishTaskMock = vi.hoisted(() => vi.fn());
const failTaskMock = vi.hoisted(() => vi.fn());
const captureWorkspaceBindingMock = vi.hoisted(() => vi.fn());
const getRunReviewBundleMock = vi.hoisted(() => vi.fn());
const readCarryoverSourceMock = vi.hoisted(() => vi.fn());
const createIdentityCorrectionRuleMock = vi.hoisted(() => vi.fn());

vi.mock("./codexCatalogRevision", () => ({
  captureCodexCatalogRevision: captureCodexCatalogRevisionMock,
}));
vi.mock("@/application/narrative-extraction/projectSnapshotAdapter", () => ({
  buildProjectNarrativeSnapshot: buildSnapshotMock,
}));
vi.mock("./extraction/entityCandidatePrepass", () => ({
  runEntityCandidatePrepass: runPrepassMock,
}));
vi.mock("./identityCorrectionApi", () => ({
  resolveIdentityCorrectionSurfaces: resolveIdentityCorrectionSurfacesMock,
  applyIdentityCorrectionExtraction: applyIdentityCorrectionExtractionMock,
  listIdentityCorrectionRules: vi.fn(async () => []),
  createIdentityCorrectionRule: createIdentityCorrectionRuleMock,
}));
vi.mock("./identityCorrection/pendingReapply", () => ({
  addPendingReapply: vi.fn(async () => {}),
}));
vi.mock("@/application/narrative-extraction/runRepository", () => ({
  createRun: createRunMock,
  getRun: getRunMock,
  cancelRun: cancelRunMock,
  listResumableRuns: vi.fn(),
}));
vi.mock("@/application/narrative-extraction/proposalRepository", () => ({
  saveProposalSet: saveProposalSetMock,
  buildNativeReconciliationEnvelope: buildNativeReconciliationEnvelopeMock,
  buildSnapshotSourceBasis: buildSnapshotSourceBasisMock,
  appendDecision: appendDecisionMock,
  appendHumanDecision: appendHumanDecisionMock,
  appendRevision: appendRevisionMock,
  reviseAndDecide: reviseAndDecideMock,
  reviseAndDecideAsHuman: reviseAndDecideAsHumanMock,
}));
vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/application/narrative-extraction/nativeApi")
      >();
    return {
      ...actual,
      captureNarrativeExtractionWorkspaceBinding: captureWorkspaceBindingMock,
      narrativeExtractionClaimTask: claimTaskMock,
      narrativeExtractionFinishTask: finishTaskMock,
      narrativeExtractionFailTask: failTaskMock,
      narrativeExtractionGetRunReviewBundle: getRunReviewBundleMock,
      narrativeExtractionCodexCarryoverSource: readCarryoverSourceMock,
    };
  },
);
vi.mock("@/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/settings/api")>();
  return { ...actual, getProjectSetting: getProjectSettingMock };
});

import { resetNarrativeArtifactIndexForTests } from "@/application/narrative-extraction/artifactRepository";
import {
  resetCodexStructureExtractionApiCachesForTests,
  CODEX_STRUCTURE_EXTRACT_SURFACE_PATH,
  bulkApproveSafeCodexStructureProposals,
  decideCodexStructureProposal,
  getCodexStructureExtractionReview,
  reviseCodexStructureProposal,
  startCodexStructureExtraction,
} from "./codexStructureExtractionApi";
import { RememberExclusionSection } from "./identityCorrection/RememberExclusionSection";
import { listIdentityCorrectionRules } from "./identityCorrectionApi";
import { addPendingReapply } from "./identityCorrection/pendingReapply";
import "./identityCorrection/learnedRulesTranslations";
import {
  useReapplyLedgerStore,
  workspaceKey,
} from "./identityCorrection/reapplyLedgerStore";
import { summarizeRuleOutcome } from "./extraction/identityCorrectionBinding";
import {
  bindPayloadToRuleEntry,
  isBoundToRef,
} from "./extraction/identityCorrectionBinding";
import { buildCodexReviewRevisionEnvelope } from "./extraction/reviewRevisionEnvelope";
import { buildCodexRelationSemanticKey } from "./extraction/relationVocabulary";
import {
  isSafeForCodexEntityBulkApprove,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
} from "./codexStructureExtractionStore";

const TYPE_CATALOG = [
  {
    ref: "T0001",
    sourceKey: "character",
    slug: "character",
    label: "character",
    coarseClassHints: ["person" as const],
    expectedVersion: 1,
  },
];

const INITIAL_ENVELOPE_DIGEST =
  "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

function existingEntry(name: string, aliases: readonly string[] = []) {
  return {
    ref: "K0001",
    sourceKey: "db:existing",
    name,
    aliases,
    typeRef: "T0001",
    expectedVersion: 1,
  };
}

function dismissedAs(keys: readonly string[]) {
  getProjectSettingMock.mockResolvedValue(JSON.stringify(keys));
}

function stubNativePersistHappyPath(options?: {
  readonly omitEnvelopeDigest?: boolean;
}) {
  captureWorkspaceBindingMock.mockResolvedValue({
    authorityId: "workspace-authority-codex",
    generation: 1,
    authorityInstanceId: "1",
  });
  createRunMock.mockResolvedValue({
    runId: "native-run-1",
    status: "running",
    taskIds: ["task-1"],
  });
  claimTaskMock.mockResolvedValue({
    claimed: true,
    task: {
      taskId: "task-1",
      runId: "native-run-1",
      taskKind: "codex.entity.resolve",
      status: "running",
      inputJson: { stage: 1 },
      attemptId: "attempt-1",
      attemptNumber: 1,
      leaseOwner: "codex-structure-extract",
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
    },
  });
  finishTaskMock.mockResolvedValue({
    taskId: "task-1",
    attemptId: "attempt-1",
    status: "completed",
  });
  failTaskMock.mockResolvedValue({ status: "failed" });
  getRunMock.mockResolvedValue({
    run: {
      runId: "native-run-1",
      projectId: "p1",
      surfacePathId: CODEX_STRUCTURE_EXTRACT_SURFACE_PATH,
      scopeJson: { folderId: "f1" },
      status: "completed",
      coverageJson: {},
      outcomeSummaryJson: null,
      createdAt: "t",
      startedAt: null,
      completedAt: null,
      version: 0,
    },
    tasks: [],
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
  });
  buildSnapshotSourceBasisMock.mockReturnValue([]);
  buildNativeReconciliationEnvelopeMock.mockResolvedValue({
    schemaVersion: 1,
    proposalSchemaId: "test.proposal",
    proposalSchemaVersion: 1,
    sourceBasis: [],
    readSet: [],
    evidenceSet: [],
    reconciler: { id: "test.reconciler", version: 1 },
    readSetDigest: INITIAL_ENVELOPE_DIGEST,
  });
  saveProposalSetMock.mockImplementation(
    async (input: {
      readonly proposals: readonly {
        readonly proposalId: string;
        readonly proposalKey: string;
      }[];
    }) => ({
      proposalSetId: "native-ps-1",
      proposals: input.proposals.map((proposal, index) => ({
        ...proposal,
        revisionId: `native-rev-${index + 1}`,
        ...(!options?.omitEnvelopeDigest
          ? { reconciliationEnvelopeDigest: INITIAL_ENVELOPE_DIGEST }
          : {}),
        status: "unreviewed",
      })),
    }),
  );
  appendDecisionMock.mockResolvedValue({ decisionId: "decision-1" });
}

function ruleResult(
  inputs: readonly IdentityCorrectionSurfaceInput[],
  outcomeForSurface: (surface: string) => IdentityCorrectionSurfaceOutcome,
): IdentityCorrectionSurfaceResolveResult {
  return {
    resolutions: inputs.map(({ surface, sceneIds }) => ({
      byScene: (sceneIds.length > 0 ? sceneIds : [null]).map((sceneId) => ({
        sceneId,
        outcome: outcomeForSurface(surface),
      })),
    })),
    unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
  };
}

async function runExtraction(options: {
  readonly text: string;
  readonly surfaces: readonly string[];
  readonly existingEntries?: ReturnType<typeof existingEntry>[];
  readonly existingRelations?: Parameters<
    typeof startCodexStructureExtraction
  >[0]["existingRelations"];
  readonly coMentionContext?: boolean;
  readonly sceneIds?: readonly string[];
  readonly persist?: boolean;
  readonly omitEnvelopeDigest?: boolean;
  readonly heuristicSeeds?: Parameters<
    typeof startCodexStructureExtraction
  >[0]["heuristicSeeds"];
}) {
  const { buildNarrativeCorpusSnapshot } =
    await import("@/features/narrative-extraction/source/buildSnapshot");
  const sceneIds = options.sceneIds ?? ["s1"];
  const snapshotResult = await buildNarrativeCorpusSnapshot({
    snapshotId: "snapshot-identity-correction",
    language: "ja",
    origin: { kind: "grimodex-project", projectId: "p1" },
    omissions: [],
    createdAt: "2026-08-10T00:01:00.000Z",
    documents: sceneIds.map((nodeId, orderIndex) => ({
      sourceKey: `project:scene:${nodeId}`,
      parentSourceKey: null,
      title: "Scene",
      orderIndex,
      proseMirrorJson: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: options.text }],
          },
        ],
      }),
      origin: {
        kind: "project-node" as const,
        projectId: "p1",
        nodeId,
        sourceVersion: 1,
        sourceUpdatedAt: "2026-08-10T00:00:00.000Z",
        sourceUri: null,
      },
    })),
  });
  if (!snapshotResult.ok) throw new Error("snapshot build failed in test");
  const documents = snapshotResult.snapshot.documents;
  buildSnapshotMock.mockResolvedValue({
    ok: true,
    snapshot: snapshotResult.snapshot,
    diagnostics: [],
  });
  runPrepassMock.mockResolvedValue({
    status: "complete",
    seeds: options.surfaces.map((surface) => {
      const starts: number[] = [];
      for (
        let at = options.text.indexOf(surface);
        at >= 0;
        at = options.text.indexOf(surface, at + surface.length)
      ) {
        starts.push(at);
      }
      return {
        seedId: `seed-${surface}`,
        surface,
        normalizedSurface: surface,
        features: {
          occurrenceCount: starts.length * documents.length,
          appearsAsProperName: true,
          appearsInDialogue: false,
          appearsInNarration: true,
        },
        occurrences: documents.flatMap((document, documentIndex) =>
          starts.map((start, index) => ({
            sourceRef: `S${documentIndex + 1}`,
            documentRef: document.ref,
            quote: surface,
            canonicalRange: { start, end: start + surface.length },
            context: options.coMentionContext
              ? {
                  prefix: options.text.slice(0, start),
                  suffix: options.text.slice(start + surface.length),
                }
              : { prefix: "", suffix: "" },
            evidence: {
              id: `ea-${surface}-${documentIndex}-${index}`,
              quote: surface,
              documentRef: document.ref,
              method: "exact",
            },
          })),
        ),
      };
    }),
    rejections: [],
  });
  if (options.persist) {
    stubNativePersistHappyPath({
      omitEnvelopeDigest: options.omitEnvelopeDigest,
    });
  }
  return startCodexStructureExtraction({
    projectId: "p1",
    folderId: "f1",
    sceneIds,
    authority: {
      projectId: "p1",
      currentProjectId: () => "p1",
      workspacePath: "/w",
      workspaceOpenRevision: 1,
    },
    workspacePath: "/w",
    openRevision: 1,
    useAi: false,
    skipNativePersist: !options.persist,
    typeCatalog: TYPE_CATALOG,
    ...(options.existingEntries
      ? { existingEntries: options.existingEntries }
      : {}),
    ...(options.existingRelations
      ? { existingRelations: options.existingRelations }
      : {}),
    ...(options.heuristicSeeds
      ? { heuristicSeeds: options.heuristicSeeds }
      : {}),
  });
}

function proposalPayloads(
  projection: Awaited<ReturnType<typeof runExtraction>>,
) {
  return projection.proposals.map(({ displayTitle, proposal }) => ({
    displayTitle,
    payload: proposal.payload,
  }));
}

function scene(
  outcome: IdentityCorrectionSurfaceOutcome,
  sceneId: string | null = "s1",
) {
  return { sceneId, outcome };
}

function bound(
  entryId: string,
  ruleRevisionId: string,
): IdentityCorrectionSurfaceOutcome {
  return { kind: "bound", entryId, ruleRevisionId, scope: "scene" };
}

describe("startCodexStructureExtraction: identity corrections", () => {
  beforeEach(() => {
    resetNarrativeArtifactIndexForTests();
    resetCodexStructureExtractionStoreForTests();
    resetCodexStructureExtractionApiCachesForTests();
    buildSnapshotMock.mockReset();
    runPrepassMock.mockReset();
    getProjectSettingMock.mockReset();
    getProjectSettingMock.mockResolvedValue(null);
    captureCodexCatalogRevisionMock.mockReset();
    captureCodexCatalogRevisionMock.mockImplementation(
      async (input: { projectId: string }) => ({
        sourceKind: "codex-catalog",
        sourceKey: `project:codex-catalog:${input.projectId}`,
        revisionToken:
          "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      }),
    );
    resolveIdentityCorrectionSurfacesMock.mockReset();
    applyIdentityCorrectionExtractionMock.mockReset();
    createRunMock.mockReset();
    getRunMock.mockReset();
    cancelRunMock.mockReset();
    saveProposalSetMock.mockReset();
    buildNativeReconciliationEnvelopeMock.mockReset();
    buildSnapshotSourceBasisMock.mockReset();
    appendDecisionMock.mockReset();
    appendHumanDecisionMock.mockReset();
    appendRevisionMock.mockReset();
    reviseAndDecideMock.mockReset();
    reviseAndDecideAsHumanMock.mockReset();
    claimTaskMock.mockReset();
    finishTaskMock.mockReset();
    failTaskMock.mockReset();
    captureWorkspaceBindingMock.mockReset();
    getRunReviewBundleMock.mockReset();
    readCarryoverSourceMock.mockReset();
  });

  it.each(["実行直後", "開き直し"])(
    "%sに短く編集した却下提案から元の表記を覚える",
    async (path) => {
      const original = "テスト人物・乙";
      const renamed = "テスト人物";
      const entry = existingEntry("テスト項目", [original]);
      resolveIdentityCorrectionSurfacesMock.mockResolvedValue({
        resolutions: [{ byScene: [] }],
      });
      const projection = await runExtraction({
        text: original,
        surfaces: [original],
        existingEntries: [entry],
        persist: true,
      });
      const proposalId = projection.proposals[0]!.proposalId;
      const store = useCodexStructureExtractionStore.getState();
      store.setProjection(projection);
      appendRevisionMock.mockResolvedValueOnce({ revisionId: "edited-r2" });
      appendHumanDecisionMock.mockResolvedValueOnce({ decisionId: "rejected" });
      await reviseCodexStructureProposal({
        proposalId,
        patch: { canonicalName: renamed },
      });
      await decideCodexStructureProposal({ proposalId, status: "rejected" });
      const edited =
        useCodexStructureExtractionStore.getState().projection!.proposals[0]!;
      expect(edited.displayTitle).toBe(renamed);
      expect(edited.status).toBe("rejected");

      if (path === "開き直し") {
        const saved = saveProposalSetMock.mock.calls[0]![0];
        const origin = saved.proposals[0].payloadJson.reviewPayload;
        expect(origin.canonicalName).toBe(original);
        const artifact = finishTaskMock.mock.calls[0]![0].artifacts[0];
        getRunReviewBundleMock.mockResolvedValueOnce({
          runId: projection.runId,
          projectId: projection.projectId,
          artifacts: [
            {
              ...artifact,
              runId: projection.runId,
              payloadStorage: "inline-json",
            },
          ],
          stageReceipts: [],
          proposalSet: {
            proposalSetId: projection.proposalSetId,
            summaryJson: saved.summaryJson,
          },
          proposals: [
            {
              ...saved.proposals[0],
              status: edited.status,
              currentRevisionId: edited.revisionId,
              payloadJson: appendRevisionMock.mock.calls[0]![0].payloadJson,
              identityOriginSurface: origin.canonicalName,
            },
          ],
        });
        const reopened = await getCodexStructureExtractionReview(
          projection.runId,
          {
            projectId: projection.projectId,
            workspacePath: "/w",
            openRevision: 1,
            folderId: "f1",
          },
          { forceNative: true },
        );
        store.setProjection(reopened);
      }
      store.selectProposal(proposalId);
      const selected = useCodexStructureExtractionStore.getState().projection!;
      expect(selected.proposals[0]!.revisionId).toBe("edited-r2");
      expect(selected.proposals[0]!.displayTitle).toBe(renamed);
      createIdentityCorrectionRuleMock.mockReset().mockResolvedValue({
        id: "exclusion",
        kind: "cannot-link-surface",
        scope_kind: "any",
        surface_text: original,
        entry_id: entry.sourceKey,
      });
      useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());
      render(
        createElement(RememberExclusionSection, {
          projectId: selected.projectId,
          proposal: selected.proposals[0]!,
          catalog: selected.catalog,
          reapply: vi.fn(async () => {}),
        }),
      );
      const button = await screen.findByTestId(
        "codex-remember-exclusion-button",
      );
      expect(
        screen.getByTestId("codex-remember-exclusion").textContent,
      ).toContain(original);
      fireEvent.click(button);
      await waitFor(() =>
        expect(
          createIdentityCorrectionRuleMock,
        ).toHaveBeenCalledExactlyOnceWith(projection.projectId, {
          kind: "cannot-link-surface",
          scopeKind: "any",
          surfaceText: original,
          entryId: entry.sourceKey,
        }),
      );
    },
  );

  it.each(["読み込み", "作成", "控え", "作成中の解析変更"])(
    "除外の規則：%sで切り替えたら作成済みの版だけ控え、当て直さない",
    async (step) => {
      const surface = "テスト人物・乙";
      resolveIdentityCorrectionSurfacesMock.mockResolvedValue({
        resolutions: [{ byScene: [] }],
      });
      const projection = await runExtraction({
        text: surface,
        surfaces: [surface],
        existingEntries: [existingEntry("テスト項目", [surface])],
        persist: true,
      });
      const proposal = {
        ...projection.proposals[0]!,
        status: "rejected" as const,
      };
      useCodexStructureExtractionStore.getState().setProjection({
        ...projection,
        proposals: [proposal],
      });
      useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());
      const reapply = vi.fn(async () => {});
      render(
        createElement(RememberExclusionSection, {
          projectId: projection.projectId,
          proposal,
          catalog: projection.catalog,
          reapply,
        }),
      );
      const button = await screen.findByTestId(
        "codex-remember-exclusion-button",
      );
      const change = () =>
        setCurrentWorkspaceIdentity({ path: "/other", openRevision: 1 });
      createIdentityCorrectionRuleMock
        .mockReset()
        .mockImplementation(async () => {
          if (step === "作成") change();
          if (step === "作成中の解析変更")
            useCodexStructureExtractionStore.getState().clearProjection();
          return { id: "exclusion" };
        });
      vi.mocked(addPendingReapply).mockClear();
      if (step === "控え")
        vi.mocked(addPendingReapply).mockImplementationOnce(async () =>
          change(),
        );
      if (step === "読み込み")
        vi.mocked(listIdentityCorrectionRules).mockImplementationOnce(
          async () => {
            change();
            return [];
          },
        );
      await act(async () => fireEvent.click(button));
      if (step === "読み込み")
        expect(createIdentityCorrectionRuleMock).not.toHaveBeenCalled();
      if (step !== "読み込み")
        expect(
          useReapplyLedgerStore.getState().pending[
            workspaceKey(projection.projectId, "/w")
          ],
        ).toEqual([{ id: "exclusion", kind: "learn" }]);
      if (step === "作成") expect(addPendingReapply).not.toHaveBeenCalled();
      if (step === "作成中の解析変更")
        expect(addPendingReapply).toHaveBeenCalledExactlyOnceWith(
          projection.projectId,
          "exclusion",
          "learn",
        );
      expect(reapply).not.toHaveBeenCalled();
      expect(
        useReapplyLedgerStore.getState().busy[
          workspaceKey(projection.projectId, "/w")
        ],
      ).toBe(false);
    },
  );

  it("prepass の seed が空なら resolve を呼ばない", async () => {
    await runExtraction({ text: "誰もいない", surfaces: [] });
    expect(resolveIdentityCorrectionSurfacesMock).not.toHaveBeenCalled();
  });

  it("候補が 2,000 を超えても分けて読み、後ろの結果も使う", async () => {
    const surfaces = Array.from({ length: 2_001 }, (_, i) => `候補${i}`);
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) =>
        ruleResult(inputs, (surface) =>
          surface === "候補2000"
            ? bound("db:not-in-catalog", "rule-last")
            : { kind: "none" },
        ),
    );
    const projection = await runExtraction({ text: "。", surfaces });
    expect(
      resolveIdentityCorrectionSurfacesMock.mock.calls.map(
        (call) => (call[1] as unknown[]).length,
      ),
    ).toEqual([2_000, 1]);
    expect(projection.identityCorrectionRulesWithoutCatalogEntry).toBe(1);
  });

  it("none は既存の提案 payload を保ち、関係語と見送りを従来どおり除外する", async () => {
    dismissedAs(["リク"]);
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => ({ kind: "none" })),
    );
    const noRules = await runExtraction({
      text: "兄さんとリクとライカとライカが歩く",
      surfaces: ["兄さん", "リク", "ライカ"],
    });
    expect(resolveIdentityCorrectionSurfacesMock).toHaveBeenCalledTimes(1);
    expect(resolveIdentityCorrectionSurfacesMock.mock.calls[0]?.[1]).toEqual([
      { surface: "兄さん", sceneIds: ["s1"] },
      { surface: "リク", sceneIds: ["s1"] },
      { surface: "ライカ", sceneIds: ["s1"] },
    ]);
    expect(noRules.proposals.map((row) => row.displayTitle)).toEqual([
      "ライカ",
    ]);
    expect(noRules.skippedRelationalTerms).toEqual([
      { surface: "兄さん", kind: "kinship" },
    ]);
    expect(noRules.foldedDismissedSurfaces).toEqual([
      { surface: "リク", key: "リク" },
    ]);

    resolveIdentityCorrectionSurfacesMock.mockReset();
    const withoutResolve = await runExtraction({
      text: "ライカが歩く",
      surfaces: [],
      heuristicSeeds: [
        {
          surface: "ライカ",
          form: "proper-name",
          coarseClass: "person",
          typeRef: "T0001",
        },
      ],
    });
    expect(resolveIdentityCorrectionSurfacesMock).not.toHaveBeenCalled();
    expect(proposalPayloads(noRules)).toEqual(proposalPayloads(withoutResolve));
  });

  it("resolve が失敗しても抽出し、none の結果と同じ提案を返す", async () => {
    dismissedAs(["リク"]);
    const options = {
      text: "兄さんとリクとライカが歩く",
      surfaces: ["兄さん", "リク", "ライカ"],
      existingEntries: [existingEntry("ライカ")],
    };
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => ({ kind: "none" })),
    );
    const noRules = await runExtraction(options);
    resetCodexStructureExtractionStoreForTests();
    resetCodexStructureExtractionApiCachesForTests();
    resolveIdentityCorrectionSurfacesMock.mockRejectedValue(
      new Error("native unavailable"),
    );
    const failedResolve = await runExtraction(options);
    expect(failedResolve.coverage.mode).toBe("complete");
    expect(failedResolve.identityCorrectionsUnavailable).toBe(true);
    expect(proposalPayloads(failedResolve)).toEqual(proposalPayloads(noRules));
    expect(failedResolve.proposals[0]?.proposal.payload.binding).toMatchObject({
      kind: "bind-existing",
      entityRef: "K0001",
    });
  });

  it("表記ごとの除外を完全一致とあいまい候補を数える前に使う", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ({
        resolutions: inputs.map(({ surface, sceneIds }) => ({
          byScene: sceneIds.map((sceneId) => ({
            sceneId,
            outcome: { kind: "none" },
          })),
          excludedEntries: {
            ミラ: [{ entryId: "db:existing", ruleRevisionId: "exclude-mira" }],
            レイ: [{ entryId: "db:ray-1", ruleRevisionId: "exclude-ray" }],
            ソラ: [{ entryId: "db:existing", ruleRevisionId: "exclude-sora" }],
          }[surface as "ミラ" | "レイ" | "ソラ"],
        })),
        unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
      }),
    );
    const projection = await runExtraction({
      text: "ミラとレイとソラとルナが歩く",
      surfaces: ["ミラ", "レイ", "ソラ", "ルナ"],
      existingEntries: [
        existingEntry("ミラ", ["ソラ", "ルナ"]),
        { ...existingEntry("ミラ"), ref: "K0002", sourceKey: "db:mira-2" },
        { ...existingEntry("レイナ"), ref: "K0003", sourceKey: "db:ray-1" },
        { ...existingEntry("レイコ"), ref: "K0004", sourceKey: "db:ray-2" },
      ],
    });
    expect(
      projection.proposals.map((row) => row.proposal.payload.binding),
    ).toEqual([
      expect.objectContaining({ kind: "bind-existing", entityRef: "K0002" }),
      expect.objectContaining({
        kind: "unresolved",
        candidates: [expect.objectContaining({ ref: "K0004" })],
      }),
      expect.objectContaining({ kind: "create-new" }),
      expect.objectContaining({ kind: "bind-existing", entityRef: "K0001" }),
    ]);
  });

  it("17 件目の除外も完全一致を外し、履歴の wire は版 ID 順の 16 件に収める", async () => {
    const exclusions = Array.from({ length: 17 }, (_, index) => ({
      entryId: `db:entry-${index}`,
      ruleRevisionId: `exclude-${String(index).padStart(2, "0")}`,
    }));
    resolveIdentityCorrectionSurfacesMock.mockResolvedValue({
      resolutions: [
        {
          byScene: [scene({ kind: "none" }, "s1")],
          excludedEntries: exclusions,
        },
      ],
      unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
    });
    applyIdentityCorrectionExtractionMock.mockResolvedValue({
      items: [],
      outcomeCounts: {
        applied: 0,
        unchanged: 1,
        conflict: 0,
        "scene-split": 0,
        stale: 0,
      },
    });
    const projection = await runExtraction({
      text: "ミラが歩く",
      surfaces: ["ミラ"],
      existingEntries: exclusions
        .map(({ entryId }, index) => ({
          ...existingEntry(index === 16 ? "ミラ" : `別名${index}`),
          ref: `K${String(index + 1).padStart(4, "0")}`,
          sourceKey: entryId,
        }))
        .reverse(),
      persist: true,
    });
    expect(projection.proposals[0]?.proposal.payload.binding.kind).toBe(
      "create-new",
    );
    expect(applyIdentityCorrectionExtractionMock.mock.calls[0]?.[2]).toEqual([
      expect.objectContaining({
        outcome: "unchanged",
        reasonCode: "surface-entry-excluded",
        ruleRevisionIds: exclusions
          .slice(0, 16)
          .map(({ ruleRevisionId }) => ruleRevisionId),
      }),
    ]);
  });

  it.each(["live", "reopened"])(
    "負の規則で新規作成になった提案は %s で個別承認に残る",
    async (mode) => {
      resolveIdentityCorrectionSurfacesMock.mockResolvedValue({
        resolutions: [
          {
            byScene: [scene({ kind: "none" }, "s1")],
            excludedEntries: [
              { entryId: "db:existing", ruleRevisionId: "exclude-1" },
            ],
          },
        ],
        unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
      });
      applyIdentityCorrectionExtractionMock.mockResolvedValue({
        items: [],
        outcomeCounts: {
          applied: 0,
          unchanged: 1,
          conflict: 0,
          "scene-split": 0,
          stale: 0,
        },
      });
      const live = await runExtraction({
        text: "ネルが歩く",
        surfaces: ["ネル"],
        existingEntries: [existingEntry("ネル")],
        persist: true,
      });
      expect(applyIdentityCorrectionExtractionMock.mock.calls[0]?.[2]).toEqual([
        expect.objectContaining({
          outcome: "unchanged",
          reasonCode: "surface-entry-excluded",
        }),
      ]);
      const liveRow = live.proposals[0]!;
      let projection = live;
      if (mode === "reopened") {
        const [saved] = saveProposalSetMock.mock.calls[0]! as [
          {
            summaryJson: Record<string, unknown>;
          },
        ];
        const [finished] = finishTaskMock.mock.calls[0]! as [
          {
            artifacts: Record<string, unknown>[];
          },
        ];
        getRunReviewBundleMock.mockResolvedValue({
          runId: live.runId,
          projectId: "p1",
          artifacts: [
            {
              ...finished.artifacts[0],
              runId: live.runId,
              taskId: "task-1",
              attemptId: "attempt-1",
              payloadStorage: "inline-json",
              createdAt: "t",
            },
          ],
          stageReceipts: [],
          proposalSet: {
            proposalSetId: live.proposalSetId,
            runId: live.runId,
            projectId: "p1",
            setKind: "codex.structure.extraction",
            status: "complete",
            summaryJson: saved.summaryJson,
            createdAt: "t",
            updatedAt: "t",
            version: 1,
          },
          proposals: [
            {
              proposalId: liveRow.proposalId,
              proposalSetId: live.proposalSetId,
              proposalKey: liveRow.proposalKey,
              kind: "codex.entity.bind",
              status: "unreviewed",
              payloadJson: buildCodexReviewRevisionEnvelope({
                reviewPayload: liveRow.proposal.payload,
              }),
              currentRevisionId: liveRow.revisionId,
              reconciliationEnvelopeDigest:
                liveRow.reconciliationEnvelopeDigest,
              createdAt: "t",
              updatedAt: "t",
              originKind: "enveloped",
              latestDecision: null,
              identityRuleExcluded: false,
              identityRuleExclusionApplied: true,
            },
          ],
        });
        projection = await getCodexStructureExtractionReview(
          live.runId,
          {
            projectId: "p1",
            workspacePath: "/w",
            openRevision: 1,
            folderId: "f1",
          },
          { forceNative: true },
        );
      }
      const row = projection.proposals[0]!;
      expect(row.proposal.payload.binding.kind).toBe("create-new");
      expect(row.applicability).toBe("applicable");
      const store = useCodexStructureExtractionStore;
      store.getState().setProjection(projection);
      reviseAndDecideAsHumanMock.mockResolvedValue({
        proposalId: row.proposalId,
        revisionId: "approved-rev",
        status: "approved",
      });
      expect(await bulkApproveSafeCodexStructureProposals()).toMatchObject({
        approved: 0,
        failed: [],
        excluded: [],
      });
      expect(reviseAndDecideAsHumanMock).not.toHaveBeenCalled();
      expect(row).toMatchObject({ identityRuleExclusionApplied: true });
      expect(isSafeForCodexEntityBulkApprove(row.safety)).toBe(false);
      await decideCodexStructureProposal({
        proposalId: row.proposalId,
        status: "approved",
      });
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1);
      expect(store.getState().projection?.proposals[0]?.status).toBe(
        "approved",
      );
    },
  );

  it.each([2, 16, 17])("競合 %i 件と除外の履歴", async (count) => {
    const positiveRuleIds = [
      "bind-f",
      "bind-g",
      ...Array.from({ length: count - 2 }, (_, index) => `bind-${index}`),
    ];
    resolveIdentityCorrectionSurfacesMock.mockResolvedValue({
      resolutions: [
        {
          byScene: [
            scene({ kind: "conflict", ruleRevisionIds: positiveRuleIds }, "s1"),
          ],
          excludedEntries: [
            { entryId: "db:existing", ruleRevisionId: "exclude-mira" },
          ],
        },
      ],
      unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
    });
    applyIdentityCorrectionExtractionMock.mockResolvedValue({
      items: [],
      outcomeCounts: {
        applied: 0,
        unchanged: 0,
        conflict: 1,
        "scene-split": 0,
        stale: 0,
      },
    });
    const projection = await runExtraction({
      text: "ミラが歩く",
      surfaces: ["ミラ"],
      existingEntries: [
        existingEntry("ミラ"),
        { ...existingEntry("別名F"), ref: "K0002", sourceKey: "db:f" },
        { ...existingEntry("別名G"), ref: "K0003", sourceKey: "db:g" },
      ],
      persist: true,
    });
    const [proposal] = projection.proposals;
    expect(projection.proposals).toHaveLength(1);
    expect(proposal?.proposal.payload.binding.kind).toBe("create-new");
    expect(proposal?.learnedRuleConflict).toBe(true);
    expect(proposal?.identityRuleExclusionApplied).toBe(true);
    expect(isSafeForCodexEntityBulkApprove(proposal!.safety)).toBe(false);
    expect(applyIdentityCorrectionExtractionMock.mock.calls[0]?.[2]).toEqual([
      {
        proposalId: proposal?.proposalId,
        expectedRevisionId: proposal?.revisionId,
        surface: "ミラ",
        sceneIds: ["s1"],
        ruleRevisionIds: positiveRuleIds.slice(0, 15),
        excludedRuleRevisionIds: ["exclude-mira"],
        outcome: "conflict",
        reasonCode: "rule-conflict",
      },
    ]);
  });

  it("場面の正の規則は優先し、残りの場面だけ除外する", async () => {
    resolveIdentityCorrectionSurfacesMock.mockResolvedValue({
      resolutions: [
        {
          byScene: [
            scene(bound("db:other", "scene-rule"), "s1"),
            scene({ kind: "none" }, "s2"),
          ],
          excludedEntries: [
            { entryId: "db:existing", ruleRevisionId: "exclude-mira" },
          ],
        },
      ],
      unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
    });
    applyIdentityCorrectionExtractionMock.mockImplementation(
      async (
        _projectId: string,
        _runId: string,
        [applied]: readonly { proposalId: string }[],
      ) => ({
        items: [
          {
            proposalId: applied!.proposalId,
            outcome: "applied",
            revisionId: "corrected-revision",
            reconciliationEnvelopeDigest: INITIAL_ENVELOPE_DIGEST,
          },
        ],
        outcomeCounts: {
          applied: 1,
          unchanged: 1,
          conflict: 0,
          "scene-split": 0,
          stale: 0,
        },
      }),
    );
    const projection = await runExtraction({
      text: "ミラが歩く",
      surfaces: ["ミラ"],
      sceneIds: ["s1", "s2"],
      existingEntries: [
        existingEntry("ミラ"),
        { ...existingEntry("別名F"), ref: "K0002", sourceKey: "db:other" },
      ],
      persist: true,
    });
    expect(
      projection.proposals.map((row) => row.proposal.payload.binding),
    ).toEqual([
      expect.objectContaining({ kind: "bind-existing", entityRef: "K0002" }),
      expect.objectContaining({ kind: "create-new" }),
    ]);
    expect(applyIdentityCorrectionExtractionMock.mock.calls[0]?.[2]).toEqual([
      expect.objectContaining({
        sceneIds: ["s1"],
        outcome: "applied",
        reasonCode: "rule-bound",
        ruleRevisionIds: ["scene-rule"],
      }),
      expect.objectContaining({
        sceneIds: ["s2"],
        outcome: "unchanged",
        reasonCode: "surface-entry-excluded",
        ruleRevisionIds: ["exclude-mira"],
      }),
    ]);
  });

  it.each([false, true])(
    "除外が効いた提案は履歴の書き込み失敗=%s でも前の判断を写さない",
    async (fails) => {
      resolveIdentityCorrectionSurfacesMock.mockResolvedValue({
        resolutions: [
          {
            byScene: [scene({ kind: "none" }, "s1")],
            excludedEntries: [
              { entryId: "db:existing", ruleRevisionId: "exclude-mira" },
            ],
          },
        ],
        unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
      });
      if (fails) {
        applyIdentityCorrectionExtractionMock.mockRejectedValueOnce(
          new Error("rule changed"),
        );
      } else {
        applyIdentityCorrectionExtractionMock.mockResolvedValueOnce({
          items: [],
          outcomeCounts: {
            applied: 0,
            unchanged: 1,
            conflict: 0,
            "scene-split": 0,
            stale: 0,
          },
        });
      }
      readCarryoverSourceMock.mockResolvedValue({
        latestRunId: "prior-run",
        truncated: false,
        judgments: [
          {
            key: {
              surface: "ミラ",
              binding: { kind: "create-new" },
              type: { status: "resolved", slug: "character" },
            },
            decision: fails ? "held" : "rejected",
            edits: { summary: "以前の編集" },
            source: {
              runId: "prior-run",
              proposalId: "prior-proposal",
              carried: false,
            },
          },
        ],
      });
      reviseAndDecideMock.mockResolvedValue({ revisionId: "carried-revision" });
      const projection = await runExtraction({
        text: "ミラが歩く",
        surfaces: ["ミラ"],
        existingEntries: [existingEntry("ミラ")],
        persist: true,
      });
      const proposal = projection.proposals[0]!;
      expect(applyIdentityCorrectionExtractionMock.mock.calls[0]?.[2]).toEqual([
        {
          proposalId: proposal.proposalId,
          expectedRevisionId: "native-rev-1",
          surface: "ミラ",
          sceneIds: ["s1"],
          ruleRevisionIds: ["exclude-mira"],
          outcome: "unchanged",
          reasonCode: "surface-entry-excluded",
        },
      ]);
      expect(readCarryoverSourceMock).toHaveBeenCalledTimes(1);
      expect(projection.carryover).toMatchObject({
        applied: 0,
        skipped: 1,
        failed: 0,
      });
      expect(proposal.status).toBe("unreviewed");
      expect(proposal.revisionId).toBe("native-rev-1");
      expect(reviseAndDecideMock).not.toHaveBeenCalled();
      expect(appendRevisionMock).not.toHaveBeenCalled();
      expect(appendDecisionMock).not.toHaveBeenCalled();
    },
  );

  it("rule は関係語と見送りの除外を越えるが、提案の初期 binding は変えない", async () => {
    dismissedAs(["みな"]);
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => bound("db:existing", "rule-1")),
    );
    const projection = await runExtraction({
      text: "兄さんとみなが歩く",
      surfaces: ["兄さん", "みな"],
      existingEntries: [existingEntry("登録済み")],
    });
    expect(projection.proposals.map((row) => row.displayTitle)).toEqual([
      "兄さん",
      "みな",
    ]);
    expect(
      projection.proposals.map((row) => row.proposal.payload.binding.kind),
    ).toEqual(["create-new", "create-new"]);
    expect(projection.skippedRelationalTerms).toBeUndefined();
    expect(projection.foldedDismissedSurfaces).toBeUndefined();
  });

  it("場面で分かれる・食い違う規則の表記も除外せず、確認待ちに出す", async () => {
    dismissedAs(["みな"]);
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) =>
        ruleResult(inputs, (surface) =>
          surface === "兄さん"
            ? { kind: "conflict", ruleRevisionIds: ["rule-1", "rule-2"] }
            : bound("db:existing", "rule-3"),
        ),
    );
    const projection = await runExtraction({
      text: "兄さんとみなが歩く",
      surfaces: ["兄さん", "みな"],
      existingEntries: [existingEntry("登録済み")],
    });
    expect(
      projection.proposals.map((row) => row.proposal.payload.binding.kind),
    ).toEqual(["create-new", "create-new"]);
    expect(projection.skippedRelationalTerms).toBeUndefined();
    expect(projection.foldedDismissedSurfaces).toBeUndefined();
  });

  it("規則が当たらない抽出は task の出力に件数を足さない", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => ({ kind: "none" })),
    );
    await runExtraction({
      text: "ライカが歩く",
      surfaces: ["ライカ"],
      existingEntries: [existingEntry("登録済み")],
      persist: true,
    });
    expect(applyIdentityCorrectionExtractionMock).not.toHaveBeenCalled();
    expect(finishTaskMock).toHaveBeenCalledTimes(1);
    expect(finishTaskMock.mock.calls[0]?.[0].outputJson).not.toHaveProperty(
      "correctionRules",
    );
  });

  it("名簿に無い rule は規則なしとして扱い、現行の除外を適用する", async () => {
    dismissedAs(["ライカ"]);
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => bound("missing-entry", "rule-1")),
    );
    const projection = await runExtraction({
      text: "兄さんとライカが歩く",
      surfaces: ["兄さん", "ライカ"],
    });
    expect(projection.proposals).toEqual([]);
    expect(projection.skippedRelationalTerms).toEqual([
      { surface: "兄さん", kind: "kinship" },
    ]);
    expect(projection.foldedDismissedSurfaces).toEqual([
      { surface: "ライカ", key: "ライカ" },
    ]);
    expect(projection.identityCorrectionRulesWithoutCatalogEntry).toBe(2);
  });

  it("分割後は scene／project rule ごとに proposal と apply の sceneIds を分ける", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ({
        resolutions: inputs.map(({ surface, sceneIds }) => ({
          byScene: sceneIds.map((sceneId) => ({
            sceneId,
            outcome:
              surface !== "羅紗"
                ? { kind: "none" as const }
                : sceneId === "s1"
                  ? bound("db:x", "scene-rule")
                  : bound("db:y", "project-rule"),
          })),
        })),
        unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
      }),
    );
    applyIdentityCorrectionExtractionMock.mockImplementation(
      async (
        _projectId: string,
        _runId: string,
        items: readonly { proposalId: string }[],
      ) => ({
        items: items.map((item, index) => ({
          proposalId: item.proposalId,
          outcome: "applied",
          revisionId: `corrected-${index + 1}`,
          reconciliationEnvelopeDigest:
            "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        })),
        outcomeCounts: {
          applied: items.length,
          unchanged: 0,
          conflict: 0,
          "scene-split": 0,
          stale: 0,
        },
      }),
    );
    const projection = await runExtraction({
      text: "羅紗と蓮は友人だ",
      surfaces: ["羅紗", "蓮"],
      sceneIds: ["s1", "s2"],
      existingEntries: [
        { ...existingEntry("項目X"), ref: "K0001", sourceKey: "db:x" },
        { ...existingEntry("項目Y"), ref: "K0002", sourceKey: "db:y" },
      ],
      persist: true,
    });
    const sameName = projection.proposals.filter(
      (proposal) => proposal.displayTitle === "羅紗",
    );
    expect(
      sameName.map((proposal) => proposal.evidence.map((row) => row.sceneId)),
    ).toEqual([["s1"], ["s2"]]);
    expect(
      sameName.map((proposal) => proposal.proposal.payload.binding),
    ).toEqual([
      expect.objectContaining({ kind: "bind-existing", entityRef: "K0001" }),
      expect.objectContaining({ kind: "bind-existing", entityRef: "K0002" }),
    ]);
    const items = applyIdentityCorrectionExtractionMock.mock
      .calls[0]?.[2] as readonly {
      proposalId: string;
      surface: string;
      sceneIds: readonly string[];
      ruleRevisionIds: readonly string[];
    }[];
    expect(
      items.map(({ proposalId, surface, sceneIds, ruleRevisionIds }) => ({
        proposalId,
        surface,
        sceneIds,
        ruleRevisionIds,
      })),
    ).toEqual([
      {
        proposalId: sameName[0]!.proposalId,
        surface: "羅紗",
        sceneIds: ["s1"],
        ruleRevisionIds: ["scene-rule"],
      },
      {
        proposalId: sameName[1]!.proposalId,
        surface: "羅紗",
        sceneIds: ["s2"],
        ruleRevisionIds: ["project-rule"],
      },
    ]);
  });

  it("applied は binding だけを継承し、関係を引き直して decision を書く", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) =>
        ruleResult(inputs, () => bound("db:existing", "rule-revision-secret")),
    );
    applyIdentityCorrectionExtractionMock.mockImplementation(
      async (
        _projectId: string,
        _runId: string,
        items: readonly { proposalId: string }[],
      ) => ({
        items: items.map((item, index) => ({
          proposalId: item.proposalId,
          outcome: "applied",
          revisionId: `corrected-revision-${index + 1}`,
          reconciliationEnvelopeDigest:
            "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        })),
        outcomeCounts: {
          applied: items.length,
          unchanged: 0,
          conflict: 0,
          "scene-split": 0,
          stale: 0,
        },
      }),
    );
    const relationSemanticKey = buildCodexRelationSemanticKey({
      projectId: "p1",
      fromCodexId: "db:existing",
      toCodexId: "db:existing",
      relationType: "friend",
      directionality: "symmetric",
      forwardLabel: "友人",
      inverseLabel: "友人",
    });
    const projection = await runExtraction({
      text: "ライカとベルカは友人",
      surfaces: ["ライカ", "ベルカ"],
      existingEntries: [existingEntry("登録済み")],
      existingRelations: [
        {
          ref: "R0001",
          sourceKey: "db:friendship",
          semanticKey: relationSemanticKey,
          fromCodexId: "db:existing",
          toCodexId: "db:existing",
          relationType: "friend",
          directionality: "symmetric",
          forwardLabel: "友人",
          inverseLabel: "友人",
        },
      ],
      coMentionContext: true,
      persist: true,
    });

    expect(applyIdentityCorrectionExtractionMock).toHaveBeenCalledTimes(1);
    const [, runId, items] = applyIdentityCorrectionExtractionMock.mock
      .calls[0] as [
      string,
      string,
      {
        readonly proposalId: string;
        readonly expectedRevisionId: string;
        readonly surface: string;
        readonly sceneIds: readonly string[];
        readonly ruleRevisionIds: readonly string[];
        readonly outcome: string;
        readonly payloadJson?: Record<string, unknown>;
        readonly inheritReconciliationEnvelope?: {
          readonly parentRevisionId: string;
          readonly expectedEnvelopeDigest: string;
        };
      }[],
    ];
    expect(runId).toBe("native-run-1");
    expect(items).toHaveLength(2);
    const savedRows = saveProposalSetMock.mock.calls[0]?.[0]
      .proposals as readonly {
      readonly proposalId: string;
      readonly payloadJson: { readonly reviewPayload: BindCodexEntityPayload };
    }[];
    for (const item of items) {
      const proposal = projection.proposals.find(
        (row) => row.proposalId === item.proposalId,
      )!;
      const parentPayload = savedRows.find(
        (row) => row.proposalId === item.proposalId,
      )!.payloadJson.reviewPayload;
      expect(item.outcome).toBe("applied");
      expect(item.expectedRevisionId).toMatch(/^native-rev-/u);
      expect(item.surface).toBe(parentPayload.canonicalName);
      expect(item.sceneIds).toEqual(["s1"]);
      // 保存する根拠の場面と適用に渡す場面は同じ（Native が一致を確かめる）。
      const bindEvidence = buildNativeReconciliationEnvelopeMock.mock.calls
        .map(
          (call) =>
            call[0] as {
              readonly proposalSchemaId: string;
              readonly evidenceSet: readonly {
                readonly quote: string;
                readonly sourceKey?: string;
              }[];
            },
        )
        .find(
          (input) =>
            input.proposalSchemaId === "narrative.codex-entity.bind" &&
            input.evidenceSet.some((entry) => entry.quote === item.surface),
        )?.evidenceSet;
      expect(new Set(bindEvidence?.map((entry) => entry.sourceKey))).toEqual(
        new Set(item.sceneIds.map((id) => `project:scene:${id}`)),
      );
      expect(item.ruleRevisionIds).toEqual(["rule-revision-secret"]);
      expect(item.payloadJson).toEqual(
        buildCodexReviewRevisionEnvelope({
          reviewPayload: bindPayloadToRuleEntry(parentPayload, "K0001"),
        }) as unknown as Record<string, unknown>,
      );
      expect(item.inheritReconciliationEnvelope).toEqual({
        parentRevisionId: item.expectedRevisionId,
        expectedEnvelopeDigest: INITIAL_ENVELOPE_DIGEST,
      });
      expect(item).not.toHaveProperty("surfaceText");
      expect(item).not.toHaveProperty("reason");
      expect(item.payloadJson).not.toHaveProperty("reason");
      expect(isBoundToRef(proposal.proposal.payload, "K0001")).toBe(true);
      expect(proposal.proposal.target).toEqual({
        kind: "existing",
        entityRef: "K0001",
      });
      expect(proposal.revisionId).toBe(
        `corrected-revision-${items.indexOf(item) + 1}`,
      );
      expect(proposal.reconciliationEnvelopeDigest).toMatch(/^sha256:/u);
      expect(proposal.status).toBe("unreviewed");
      expect(proposal.applicability).toBe("applicable");
    }
    const outputJson = finishTaskMock.mock.calls[0]?.[0].outputJson;
    expect(outputJson.correctionRules).toEqual({
      applied: 2,
      unchanged: 0,
      conflict: 0,
      sceneSplit: 0,
      stale: 0,
      failed: 0,
      entryMissing: 0,
      resolveUnavailable: 0,
    });
    expect(JSON.stringify(outputJson)).not.toContain("ライカ");
    expect(JSON.stringify(outputJson)).not.toContain("rule-revision-secret");
    expect(projection.relationProposals).toHaveLength(1);
    expect(projection.relationProposals[0]?.applicability).toBe(
      "already-satisfied",
    );
    expect(appendDecisionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "native-run-1",
        proposalId: projection.relationProposals[0]?.proposalId,
        revisionId: projection.relationProposals[0]?.revisionId,
        decisionJson: {
          reason: "already-satisfied",
          existingRelationRef: "R0001",
        },
      }),
    );
    expect(
      applyIdentityCorrectionExtractionMock.mock.invocationCallOrder[0],
    ).toBeLessThan(appendDecisionMock.mock.invocationCallOrder[0]!);

    const saved = saveProposalSetMock.mock.calls[0]?.[0] as {
      readonly proposalSetId: string;
      readonly summaryJson: Record<string, unknown>;
      readonly proposals: readonly {
        readonly proposalId: string;
        readonly proposalKey: string;
        readonly kind: string;
      }[];
    };
    const finishInput = finishTaskMock.mock.calls[0]?.[0] as {
      readonly artifacts: readonly {
        readonly artifactId: string;
        readonly artifactKind: string;
        readonly payloadJson: Record<string, unknown>;
      }[];
    };
    const artifact = finishInput.artifacts[0]!;
    const excludedProposalId = projection.proposals[0]!.proposalId;
    getRunReviewBundleMock.mockResolvedValue({
      runId: projection.runId,
      projectId: "p1",
      artifacts: [
        {
          ...artifact,
          runId: projection.runId,
          taskId: "task-1",
          attemptId: "attempt-1",
          payloadStorage: "inline-json",
          payloadRef: null,
          payloadDigest: null,
          createdAt: "t",
        },
      ],
      stageReceipts: [],
      proposalSet: {
        proposalSetId: "native-ps-1",
        runId: projection.runId,
        projectId: "p1",
        setKind: "codex.structure.extraction",
        status: "complete",
        summaryJson: saved.summaryJson,
        createdAt: "t",
        updatedAt: "t",
        version: 1,
      },
      proposals: saved.proposals.map((seed) => {
        const current =
          projection.proposals.find(
            (row) => row.proposalId === seed.proposalId,
          ) ??
          projection.relationProposals.find(
            (row) => row.proposalId === seed.proposalId,
          )!;
        return {
          proposalId: seed.proposalId,
          proposalSetId: "native-ps-1",
          proposalKey: seed.proposalKey,
          kind: seed.kind,
          status: current.status,
          payloadJson: buildCodexReviewRevisionEnvelope({
            reviewPayload: current.proposal.payload,
          }) as unknown as Record<string, unknown>,
          currentRevisionId: current.revisionId,
          reconciliationEnvelopeDigest: current.reconciliationEnvelopeDigest,
          createdAt: "t",
          updatedAt: "t",
          originKind: "enveloped",
          latestDecision: null,
          ...(seed.kind === "codex.entity.bind"
            ? { identityRuleExcluded: seed.proposalId === excludedProposalId }
            : {}),
        };
      }),
    });
    const restored = await getCodexStructureExtractionReview(
      projection.runId,
      {
        projectId: "p1",
        workspacePath: "/w",
        openRevision: 1,
        folderId: "f1",
      },
      { forceNative: true },
    );
    for (const proposal of projection.proposals) {
      const restoredProposal = restored.proposals.find(
        (row) => row.proposalId === proposal.proposalId,
      )!;
      expect(restoredProposal.proposal).toEqual(proposal.proposal);
      expect(restoredProposal.revisionId).toBe(proposal.revisionId);
      expect(restoredProposal.reconciliationEnvelopeDigest).toBe(
        proposal.reconciliationEnvelopeDigest,
      );
      expect(restoredProposal.status).toBe(proposal.status);
      expect(restoredProposal.applicability).toBe(proposal.applicability);
      expect(restoredProposal.blockedReason).toBe(proposal.blockedReason);
      expect(restoredProposal.safety).toEqual(proposal.safety);
      expect(restoredProposal.identityRuleExcluded).toBe(
        proposal.proposalId === excludedProposalId,
      );
    }

    const store = useCodexStructureExtractionStore;
    store.getState().setProjection(projection);
    reviseAndDecideAsHumanMock.mockRejectedValueOnce(
      new Error("NEX_CODEX_IDENTITY_RULE_EXCLUDED"),
    );
    await expect(
      decideCodexStructureProposal({
        proposalId: excludedProposalId,
        status: "approved",
      }),
    ).rejects.toBeInstanceOf(CodexIdentityRuleExcludedError);
    expect(getRunReviewBundleMock).toHaveBeenCalledTimes(2);
    expect(
      store
        .getState()
        .projection?.proposals.find(
          (row) => row.proposalId === excludedProposalId,
        ),
    ).toMatchObject({ status: "unreviewed", identityRuleExcluded: true });
    await expect(
      decideCodexStructureProposal({
        proposalId: excludedProposalId,
        status: "approved",
      }),
    ).rejects.toBeInstanceOf(CodexIdentityRuleExcludedError);
    expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1);
  });

  it("unchanged/conflict/scene-split items do not send payload or envelope", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ({
        resolutions: inputs.map(({ surface, sceneIds }) => ({
          byScene:
            surface === "ソラ"
              ? [
                  scene(bound("db:existing", "split-rule-1"), "s1"),
                  scene(bound("db:other", "split-rule-2"), "s2"),
                ]
              : (sceneIds.length > 0 ? sceneIds : [null]).map((sceneId) => ({
                  sceneId,
                  outcome:
                    surface === "レイ"
                      ? { kind: "conflict", ruleRevisionIds: ["conflict-rule"] }
                      : bound("db:existing", "unchanged-rule"),
                })),
        })),
        unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
      }),
    );
    applyIdentityCorrectionExtractionMock.mockImplementation(
      async (
        _projectId: string,
        _runId: string,
        items: readonly {
          readonly proposalId: string;
          readonly outcome: "unchanged" | "conflict" | "scene-split";
        }[],
      ) => ({
        items: items.map((item) => ({
          proposalId: item.proposalId,
          outcome: item.outcome,
        })),
        outcomeCounts: {
          applied: 0,
          unchanged: 1,
          conflict: 1,
          "scene-split": 1,
          stale: 0,
        },
      }),
    );
    const projection = await runExtraction({
      text: "みなとレイとソラ",
      surfaces: ["みな", "レイ", "ソラ"],
      existingEntries: [existingEntry("みな")],
      persist: true,
    });
    const items = applyIdentityCorrectionExtractionMock.mock.calls[0]?.[2] as {
      readonly proposalId: string;
      readonly outcome: string;
      readonly payloadJson?: Record<string, unknown>;
      readonly inheritReconciliationEnvelope?: unknown;
    }[];
    expect(items.map((item) => item.outcome).sort()).toEqual([
      "conflict",
      "scene-split",
      "unchanged",
    ]);
    for (const item of items) {
      expect(item).not.toHaveProperty("payloadJson");
      expect(item).not.toHaveProperty("inheritReconciliationEnvelope");
    }
    expect(projection.proposals.map((row) => row.revisionId)).toEqual([
      "native-rev-1",
      "native-rev-2",
      "native-rev-3",
    ]);
    expect(
      finishTaskMock.mock.calls[0]?.[0].outputJson.correctionRules,
    ).toEqual(
      expect.objectContaining({ unchanged: 1, conflict: 1, sceneSplit: 1 }),
    );
    // 食い違う規則が当たった表記だけに、知らせの印が付く。
    expect(
      projection.proposals
        .filter((row) => row.learnedRuleConflict === true)
        .map((row) => row.displayTitle),
    ).toEqual(["レイ"]);
  });

  it("correction writer は 2,000 件ごとに分けて呼ぶ", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) =>
        ruleResult(inputs, () => ({
          kind: "conflict",
          ruleRevisionIds: ["conflict-rule"],
        })),
    );
    applyIdentityCorrectionExtractionMock.mockImplementation(
      async (
        _projectId: string,
        _runId: string,
        items: readonly { proposalId: string }[],
      ) => ({
        items: items.map((item) => ({
          proposalId: item.proposalId,
          outcome: "conflict",
        })),
        outcomeCounts: {
          applied: 0,
          unchanged: 0,
          conflict: items.length,
          "scene-split": 0,
          stale: 0,
        },
      }),
    );
    const surfaces = Array.from(
      { length: 2_001 },
      (_, index) => `候補${index}`,
    );
    const projection = await runExtraction({
      text: "。",
      surfaces,
      existingEntries: [existingEntry("登録済み")],
      persist: true,
    });
    expect(projection.proposals).toHaveLength(2_001);
    expect(
      applyIdentityCorrectionExtractionMock.mock.calls.map(
        (call) => (call[2] as readonly unknown[]).length,
      ),
    ).toEqual([2_000, 1]);
  });

  it("wrapper の失敗でも抽出を完了し、親 revision の提案を返す", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => bound("db:existing", "rule-1")),
    );
    applyIdentityCorrectionExtractionMock.mockRejectedValueOnce(
      new Error("native writer unavailable"),
    );
    const projection = await runExtraction({
      text: "ライカが歩く",
      surfaces: ["ライカ"],
      existingEntries: [existingEntry("登録済み")],
      persist: true,
    });
    expect(projection.coverage.mode).toBe("complete");
    expect(projection.proposals[0]?.revisionId).toBe("native-rev-1");
    expect(projection.proposals[0]?.proposal.payload.binding.kind).toBe(
      "create-new",
    );
    expect(finishTaskMock).toHaveBeenCalledTimes(1);
    expect(failTaskMock).not.toHaveBeenCalled();
    expect(
      finishTaskMock.mock.calls[0]?.[0].outputJson.correctionRules.failed,
    ).toBe(1);
  });

  it("Native の stale item は抽出を止めず、親 revision の提案を返す", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => bound("db:existing", "rule-1")),
    );
    applyIdentityCorrectionExtractionMock.mockImplementation(
      async (
        _projectId: string,
        _runId: string,
        items: readonly { proposalId: string }[],
      ) => ({
        items: items.map((item) => ({
          proposalId: item.proposalId,
          outcome: "stale",
        })),
        outcomeCounts: {
          applied: 0,
          unchanged: 0,
          conflict: 0,
          "scene-split": 0,
          stale: items.length,
        },
      }),
    );
    const projection = await runExtraction({
      text: "ライカが歩く",
      surfaces: ["ライカ"],
      existingEntries: [existingEntry("登録済み")],
      persist: true,
    });
    expect(projection.proposals[0]?.revisionId).toBe("native-rev-1");
    expect(projection.proposals[0]?.proposal.payload.binding.kind).toBe(
      "create-new",
    );
    expect(finishTaskMock).toHaveBeenCalledTimes(1);
    expect(
      finishTaskMock.mock.calls[0]?.[0].outputJson.correctionRules.stale,
    ).toBe(1);
  });

  it("親 envelope digest が無ければ correction を送らず failed に数える", async () => {
    resolveIdentityCorrectionSurfacesMock.mockImplementation(
      async (
        _projectId: string,
        inputs: readonly IdentityCorrectionSurfaceInput[],
      ) => ruleResult(inputs, () => bound("db:existing", "rule-1")),
    );
    const projection = await runExtraction({
      text: "ライカが歩く",
      surfaces: ["ライカ"],
      existingEntries: [existingEntry("登録済み")],
      persist: true,
      omitEnvelopeDigest: true,
    });
    expect(applyIdentityCorrectionExtractionMock).not.toHaveBeenCalled();
    expect(projection.proposals[0]?.revisionId).toBe("native-rev-1");
    expect(
      finishTaskMock.mock.calls[0]?.[0].outputJson.correctionRules.failed,
    ).toBe(1);
  });
});

describe("summarizeRuleOutcome", () => {
  it("同じ entry への bound を rule にまとめ、revision id を重複排除する", () => {
    expect(
      summarizeRuleOutcome([
        scene(bound("entry-1", "rev-1")),
        scene(bound("entry-1", "rev-1"), "s2"),
        scene(bound("entry-1", "rev-2"), "s3"),
      ]),
    ).toEqual({
      kind: "rule",
      entryId: "entry-1",
      ruleRevisionIds: ["rev-1", "rev-2"],
    });
  });

  it("conflict を優先し、関係する revision id の安定した和集合を返す", () => {
    expect(
      summarizeRuleOutcome([
        scene(bound("entry-1", "rev-1")),
        scene({ kind: "conflict", ruleRevisionIds: ["rev-2", "rev-1"] }, "s2"),
        scene({ kind: "none" }, "s3"),
      ]),
    ).toEqual({
      kind: "conflict",
      ruleRevisionIds: ["rev-1", "rev-2"],
    });
  });

  it.each([
    ["bound と none", [bound("entry-1", "rev-1"), { kind: "none" }]],
    ["異なる entry", [bound("entry-1", "rev-1"), bound("entry-2", "rev-2")]],
  ] as const)("%s は scene-split", (_label, outcomes) => {
    expect(
      summarizeRuleOutcome(
        outcomes.map((outcome, index) => scene(outcome, `s${index}`)),
      ),
    ).toEqual({
      kind: "scene-split",
      ruleRevisionIds: outcomes.flatMap((outcome) =>
        outcome.kind === "bound" ? [outcome.ruleRevisionId] : [],
      ),
    });
  });

  it("全場面 none と空配列は null", () => {
    expect(summarizeRuleOutcome([])).toBeNull();
    expect(summarizeRuleOutcome([scene({ kind: "none" })])).toBeNull();
  });

  it("rule revision id は安定順で 16 件まで", () => {
    const outcomes = Array.from({ length: 20 }, (_, index) =>
      bound("entry-1", `rev-${index + 1}`),
    );
    expect(
      summarizeRuleOutcome(
        outcomes.map((outcome, index) => scene(outcome, `s${index}`)),
      ),
    ).toEqual({
      kind: "rule",
      entryId: "entry-1",
      ruleRevisionIds: Array.from(
        { length: 16 },
        (_, index) => `rev-${index + 1}`,
      ),
    });
  });
});
