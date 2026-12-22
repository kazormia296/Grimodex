import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

beforeEach(() => {
  setCurrentWorkspaceIdentity({ path: "/ws/cold", openRevision: 3 });
});

afterEach(() => {
  setCurrentWorkspaceIdentity(null);
});

const getRunReviewBundleMock = vi.hoisted(() => vi.fn());
const getRunMock = vi.hoisted(() => vi.fn());
const listResumableRunsMock = vi.hoisted(() => vi.fn());
const createHumanDerivedRevisionMock = vi.hoisted(() => vi.fn());

vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/application/narrative-extraction/nativeApi")
      >();
    return {
      ...actual,
      narrativeExtractionGetRunReviewBundle: getRunReviewBundleMock,
      narrativeExtractionGetRun: getRunMock,
    };
  },
);

vi.mock("@/application/narrative-extraction/runRepository", () => ({
  getRun: (...args: unknown[]) => getRunMock(...args),
  listChronicleTaskResumeCandidates: vi.fn(),
  listResumableRuns: listResumableRunsMock,
}));

vi.mock(
  "@/application/narrative-extraction/proposalRepository",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/application/narrative-extraction/proposalRepository")
      >();
    return {
      ...actual,
      createHumanDerivedRevision: createHumanDerivedRevisionMock,
    };
  },
);

import { resetNarrativeArtifactIndexForTests } from "@/application/narrative-extraction/artifactRepository";
import { CHRONICLE_EXTRACT_ARTIFACT_KINDS } from "@/application/narrative-extraction/extractionCoordinator";
import type { CreateChronicleEventProposalPayloadV1 } from "@/features/narrative-extraction/proposals/chronicleEventProposal";
import {
  getChronicleExtractionReview,
  resetChronicleExtractionApiCachesForTests,
  reviseChronicleProposal,
  restoreChronicleExtractionReview,
} from "./chronicleExtractionApi";
import {
  isBulkApprovalTarget,
  resetChronicleExtractionStoreForTests,
  useChronicleExtractionStore,
} from "./chronicleExtractionStore";
import { getChronicleSceneWriteEpoch } from "./chronicleSceneWriteEpoch";
import { refreshChronicleReviewAfterSceneWrite } from "./refreshChronicleReviewAfterSceneWrite";

it("advances the scene write epoch only when a Run was affected", async () => {
  const epoch = getChronicleSceneWriteEpoch();
  await refreshChronicleReviewAfterSceneWrite("proj", []);
  expect(getChronicleSceneWriteEpoch()).toBe(epoch);
  await refreshChronicleReviewAfterSceneWrite("proj", ["run1"]);
  expect(getChronicleSceneWriteEpoch()).toBe(epoch + 1);
});

function sampleProposal(
  overrides?: Partial<CreateChronicleEventProposalPayloadV1>,
): CreateChronicleEventProposalPayloadV1 {
  return {
    eventId: "ev-cold-1",
    title: "Cold start event",
    note: null,
    actuality: "actual",
    significance: "scene-level",
    evidenceAnchorIds: ["anchor-1"],
    evidenceDocumentRefs: ["doc:scene-1"],
    disclosure: {
      secret: false,
      revealDocumentRef: "doc:scene-1",
    },
    unresolvedMetadata: {
      participantSurfaces: [],
      locationSurface: null,
      temporalExpressions: [],
    },
    ...overrides,
  };
}

function supportArtifacts(
  runId: string,
  hypothesisId: string,
  actuality: "actual" | "rumored" | "planned" | "dreamed" = "actual",
) {
  return [
    {
      artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.mergedObservations,
      payloadJson: {
        observations: [
          {
            localId: "obs-cold",
            evidence: [{ sourceRef: "S1", quote: "quoted text" }],
            assertion: {
              attribution: "narrator",
              narrativeFrame: "story-world",
            },
            payload: {
              predicate: "event",
              actuality,
              participants: [],
              temporalExpressions: [],
            },
          },
        ],
      },
    },
    {
      artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.hypotheses,
      payloadJson: {
        hypotheses: [
          {
            hypothesisId,
            clusterRef: "cluster-cold",
            observationRefs: ["obs-cold"],
            titleSuggestion: "event",
            summary: "event",
            actuality: "actual",
            significance: "scene-level",
          },
        ],
      },
    },
  ].map((row, index) => ({
    ...row,
    artifactId: `support-${index}`,
    runId,
    taskId: `support-task-${index}`,
    attemptId: `support-attempt-${index}`,
    payloadStorage: "inline-json",
    payloadRef: null,
    payloadDigest: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  }));
}

describe("getChronicleExtractionReview cold-start restore", () => {
  beforeEach(() => {
    resetNarrativeArtifactIndexForTests();
    resetChronicleExtractionStoreForTests();
    resetChronicleExtractionApiCachesForTests();
    getRunReviewBundleMock.mockReset();
    getRunMock.mockReset();
    listResumableRunsMock.mockReset();
    createHumanDerivedRevisionMock.mockReset();
  });

  it.each(["actual", "rumored", "planned", "dreamed"] as const)(
    "checks %s support even when the saved review contains only already-satisfied rows",
    async (actuality) => {
      const runId = "run-already-satisfied";
      getRunMock.mockResolvedValue({
        run: {
          runId,
          projectId: "project-cold",
          surfacePathId: "chronicle.extract",
          status: "completed",
          coverageJson: {},
        },
        taskCounts: {
          queued: 0,
          running: 0,
          completed: 9,
          failed: 0,
          cancelled: 0,
        },
        tasks: [],
      });
      getRunReviewBundleMock.mockResolvedValue({
        runId,
        projectId: "project-cold",
        artifacts: [
          ...supportArtifacts(runId, "hyp-satisfied", actuality),
          {
            artifactId: "satisfied-plan",
            runId,
            taskId: "plan",
            attemptId: "attempt",
            artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals,
            payloadStorage: "inline-json",
            payloadJson: {
              proposals: [],
              planned: [],
              alreadySatisfied: [
                {
                  hypothesisId: "hyp-satisfied",
                  title: "Existing event",
                  existingRef: "event-existing",
                },
              ],
            },
            payloadRef: null,
            payloadDigest: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        proposalSet: {
          proposalSetId: "set-satisfied",
          projectId: "project-cold",
          runId,
          setKind: "chronicle.extract.review@1",
        },
        proposals: [],
      });
      const execution = getChronicleExtractionReview(runId, {
        projectId: "project-cold",
        workspacePath: "/ws/cold",
        openRevision: 3,
      });
      if (actuality !== "actual") {
        await expect(execution).rejects.toThrow(
          "NEX_CHRONICLE_REANALYSIS_REQUIRED",
        );
        expect(useChronicleExtractionStore.getState().projection).toBeNull();
      } else {
        const restored = await execution;
        expect(restored.proposals).toHaveLength(1);
        expect(restored.proposals[0]).toMatchObject({
          displayTitle: "Existing event",
          applicability: "already-satisfied",
        });
      }
      expect(createHumanDerivedRevisionMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["actual", "approved"],
    ["rumored", "approved"],
    ["planned", "approved"],
    ["dreamed", "approved"],
    ["actual", "rejected"],
  ] as const)(
    "validates cold %s support when restoring an applied %s proposal",
    async (actuality, status) => {
      const plannedProposal = sampleProposal();
      const proposal = sampleProposal({
        title: "Current human revision",
        note: "A current-revision decision must survive cold hydration.",
      });
      const nativeRevisionId = "rev-native-abc";
      const nativeProposalId = "prop-native-xyz";

      getRunMock.mockResolvedValue({
        run: {
          runId: "run-cold-1",
          projectId: "project-cold",
          surfacePathId: "chronicle.extract",
          scopeJson: {},
          specJson: {},
          specDigest: "spec",
          snapshotDigest: null,
          catalogDigest: null,
          registryDigest: null,
          status: "completed",
          coverageJson: {
            mode: "complete",
            documentCount: 1,
            windowCount: 1,
            completedWindows: 1,
            gaps: [],
          },
          outcomeSummaryJson: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          startedAt: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:01:00.000Z",
          version: 1,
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

      const redecide =
        status === "approved"
          ? {
              rejectedBy: null,
              removedVia: null,
              rejectedAt: null,
              reapproval: { available: false, reason: "already-approved" },
            }
          : {
              rejectedBy: "event-removed",
              removedVia: "screen-delete",
              rejectedAt: "2026-01-01T00:01:00.000Z",
              reapproval: { available: true, reason: null },
            };
      getRunReviewBundleMock.mockResolvedValue({
        runId: "run-cold-1",
        projectId: "project-cold",
        artifacts: [
          ...supportArtifacts("run-cold-1", "hyp-1", actuality),
          {
            artifactId: "art-proposals",
            runId: "run-cold-1",
            taskId: "task-1",
            attemptId: "attempt-1",
            artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals,
            payloadStorage: "inline-json",
            payloadJson: {
              proposalSetId: "set-cold-1",
              proposals: [plannedProposal],
              planned: [
                {
                  proposal: plannedProposal,
                  match: { status: "none" },
                  hypothesisId: "hyp-1",
                },
              ],
            },
            payloadRef: null,
            payloadDigest: null,
            createdAt: "2026-01-01T00:00:30.000Z",
          },
          {
            artifactId: "art-evidence",
            runId: "run-cold-1",
            taskId: "task-1",
            attemptId: "attempt-1",
            artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.resolvedEvidence,
            payloadStorage: "inline-json",
            payloadJson: {
              anchors: [
                {
                  id: "anchor-1",
                  documentRef: "doc:scene-1",
                  quote: "quoted text",
                  method: "exact",
                },
              ],
            },
            payloadRef: null,
            payloadDigest: null,
            createdAt: "2026-01-01T00:00:20.000Z",
          },
          {
            artifactId: "art-snapshot",
            runId: "run-cold-1",
            taskId: "task-1",
            attemptId: "attempt-1",
            artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot,
            payloadStorage: "inline-json",
            payloadJson: {
              snapshot: {
                documents: [
                  {
                    ref: "doc:scene-1",
                    origin: { kind: "project-node", nodeId: "scene-1" },
                  },
                ],
              },
            },
            payloadRef: null,
            payloadDigest: null,
            createdAt: "2026-01-01T00:00:10.000Z",
          },
        ],
        proposalSet: {
          proposalSetId: "set-cold-1",
          runId: "run-cold-1",
          projectId: "project-cold",
          setKind: "chronicle.extract.review@1",
          status: "draft",
          summaryJson: {},
          createdAt: "2026-01-01T00:00:40.000Z",
          updatedAt: "2026-01-01T00:00:40.000Z",
          version: 0,
        },
        proposals: [
          {
            proposalId: nativeProposalId,
            proposalSetId: "set-cold-1",
            proposalKey: "ev-cold-1:0",
            kind: "chronicle.create-event@1",
            status,
            payloadJson: proposal,
            currentRevisionId: nativeRevisionId,
            createdAt: "2026-01-01T00:00:40.000Z",
            updatedAt: "2026-01-01T00:00:50.000Z",
            reconciliationEnvelopeDigest: `sha256:${"d".repeat(64)}`,
            reconciliationEnvelopeSchemaVersion: 2,
            latestDecision: {
              decisionId: "dec-1",
              proposalId: nativeProposalId,
              revisionId: nativeRevisionId,
              decision: status,
              decisionJson:
                status === "approved"
                  ? { probableDuplicateChoice: "create-as-new" }
                  : {
                      cause: "event-removed",
                      removedVia: "screen-delete",
                      removedEventId: "event-cold-1",
                      revokesDecisionId: "prior-approval",
                    },
              createdAt:
                status === "approved"
                  ? "2026-01-01T00:00:50.000Z"
                  : "2026-01-01T00:01:00.000Z",
              createdBy:
                status === "approved"
                  ? "reviewer"
                  : "native:event-existence-sync",
            },
            ...redecide,
            application: {
              commitId: "commit-cold-1",
              revisionId: nativeRevisionId,
              appliedEntityKind: "chronicle-event",
              appliedEntityId: "event-cold-1",
              createdAt: "2026-01-01T00:00:55.000Z",
              applicationKind: "normal",
              compensatesApplicationId: null,
            },
          },
        ],
      });

      const execution = getChronicleExtractionReview("run-cold-1", {
        projectId: "project-cold",
        workspacePath: "/ws/cold",
        openRevision: 3,
      });

      if (actuality !== "actual") {
        await expect(execution).rejects.toThrow(
          "NEX_CHRONICLE_REANALYSIS_REQUIRED",
        );
        expect(useChronicleExtractionStore.getState().projection).toBeNull();
        expect(createHumanDerivedRevisionMock).not.toHaveBeenCalled();
        return;
      }
      const restored = await execution;
      expect(getRunReviewBundleMock).toHaveBeenCalledWith({
        runId: "run-cold-1",
        projectId: "project-cold",
      });
      expect(restored.proposalSetId).toBe("set-cold-1");
      expect(restored.proposals).toHaveLength(1);
      const [row] = restored.proposals;
      expect(row.proposalId).toBe(nativeProposalId);
      expect(row.revisionId).toBe(nativeRevisionId);
      expect(row.revisionId).not.toMatch(/^local-rev-/);
      expect(row.proposalId).not.toMatch(/^local-proposal-/);
      expect(row.status).toBe(status);
      expect(row.redecide).toEqual(redecide);
      expect(row.application).toMatchObject({
        commitId: "commit-cold-1",
        revisionId: nativeRevisionId,
        appliedEntityId: "event-cold-1",
        applicationKind: "normal",
      });
      expect(row.reconciliationEnvelopeSchemaVersion).toBe(2);
      expect(row.displayTitle).toBe("Current human revision");
      expect(row.probableDuplicateChoice).toBe(
        status === "approved" ? "create-as-new" : null,
      );
      expect(row.safety).toMatchObject({
        fresh: false,
        noDuplicate: false,
        riskLow: false,
      });
      expect(row.evidence[0]?.quote).toBe("quoted text");
    },
  );

  it("uses the current human revision payload and never carries a prior revision decision forward", async () => {
    const plannedPayload = sampleProposal({
      title: "Initial terminal proposal",
    });
    const currentPayload = sampleProposal({
      title: "Human revised terminal proposal",
      note: "The revision is the reviewable payload.",
    });

    getRunMock.mockResolvedValue({
      run: {
        runId: "run-cold-current-revision",
        projectId: "project-cold",
        surfacePathId: "chronicle.extract",
        scopeJson: {},
        specJson: {},
        specDigest: "spec",
        snapshotDigest: null,
        catalogDigest: null,
        registryDigest: null,
        status: "completed",
        coverageJson: {},
        outcomeSummaryJson: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:00.000Z",
        version: 1,
      },
      tasks: [],
      taskCounts: {
        queued: 0,
        running: 0,
        completed: 9,
        failed: 0,
        cancelled: 0,
      },
    });
    const initialBundle = {
      runId: "run-cold-current-revision",
      projectId: "project-cold",
      artifacts: [
        ...supportArtifacts("run-cold-current-revision", "hyp-current"),
        {
          artifactId: "art-current-proposals",
          runId: "run-cold-current-revision",
          taskId: "task-plan",
          attemptId: "attempt-plan",
          artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals,
          payloadStorage: "inline-json",
          payloadJson: {
            proposalSetId:
              "chronicle-plan-proposals:run-cold-current-revision:task-plan",
            proposals: [plannedPayload],
            planned: [
              {
                proposal: plannedPayload,
                match: { status: "none" },
                hypothesisId: "hyp-current",
              },
            ],
          },
          payloadRef: null,
          payloadDigest: null,
          createdAt: "2026-01-01T00:00:30.000Z",
        },
        {
          artifactId: "art-current-snapshot",
          runId: "run-cold-current-revision",
          taskId: "task-snapshot",
          attemptId: "attempt-snapshot",
          artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot,
          payloadStorage: "inline-json",
          payloadJson: {
            snapshot: { documents: [] },
            existingEventsCatalog: {
              kind: "chronicle.existing-events-catalog@1",
              events: [
                {
                  ref: "event-existing-revised-title",
                  sourceKey: "chronicle:event:event-existing-revised-title",
                  title: currentPayload.title,
                  note: null,
                  version: 1,
                  linkedDocumentSourceKeys: [],
                  participantEntityRefs: [],
                  startTime: null,
                  endTime: null,
                  digest: `sha256:${"c".repeat(64)}`,
                  applicationProvenanceKeys: [],
                },
              ],
            },
          },
          payloadRef: null,
          payloadDigest: null,
          createdAt: "2026-01-01T00:00:10.000Z",
        },
      ],
      proposalSet: {
        proposalSetId:
          "chronicle-plan-proposals:run-cold-current-revision:task-plan",
        runId: "run-cold-current-revision",
        projectId: "project-cold",
        setKind: "chronicle.extract.review@1",
        status: "draft",
        summaryJson: {},
        createdAt: "2026-01-01T00:00:40.000Z",
        updatedAt: "2026-01-01T00:00:40.000Z",
        version: 1,
      },
      proposals: [
        {
          proposalId: "prop-current-revision",
          proposalSetId:
            "chronicle-plan-proposals:run-cold-current-revision:task-plan",
          proposalKey: "ev-cold-1:0",
          kind: "chronicle.create-event@1",
          status: "unreviewed",
          payloadJson: currentPayload,
          currentRevisionId: "revision-2-current",
          createdAt: "2026-01-01T00:00:40.000Z",
          updatedAt: "2026-01-01T00:00:50.000Z",
          reconciliationEnvelopeDigest: `sha256:${"f".repeat(64)}`,
          reconciliationEnvelopeSchemaVersion: 2,
          latestDecision: {
            decisionId: "decision-on-revision-1",
            proposalId: "prop-current-revision",
            revisionId: "revision-1-terminal",
            decision: "approved",
            decisionJson: { probableDuplicateChoice: "create-as-new" },
            createdAt: "2026-01-01T00:00:45.000Z",
            createdBy: "reviewer",
          },
        },
      ],
    };
    getRunReviewBundleMock.mockResolvedValue(initialBundle);

    const restored = await getChronicleExtractionReview(
      "run-cold-current-revision",
      {
        projectId: "project-cold",
        workspacePath: "/ws/cold",
        openRevision: 3,
      },
    );

    const [row] = restored.proposals;
    expect(row).toMatchObject({
      proposalId: "prop-current-revision",
      revisionId: "revision-2-current",
      status: "unreviewed",
      displayTitle: "Human revised terminal proposal",
      payload: currentPayload,
    });
    expect(row?.probableDuplicateChoice).toBeNull();
    expect(row?.match).toEqual({
      status: "probable-duplicate",
      candidates: ["event-existing-revised-title"],
      reasons: ["title-only"],
    });
    expect(row?.safety).toMatchObject({
      fresh: false,
      noDuplicate: false,
      riskLow: false,
    });
    // No Native judgement was received for it: never a bulk-approval target.
    expect(row && isBulkApprovalTarget(row)).toBe(false);

    createHumanDerivedRevisionMock.mockResolvedValue({
      revisionId: "revision-3-reverted",
      reconciliationEnvelopeDigest: `sha256:${"e".repeat(64)}`,
    });
    getRunReviewBundleMock.mockResolvedValue({
      ...initialBundle,
      proposals: initialBundle.proposals.map((proposal) => ({
        ...proposal,
        currentRevisionId: "revision-3-reverted",
        payloadJson: { ...currentPayload, title: plannedPayload.title },
        reconciliationEnvelopeDigest: `sha256:${"e".repeat(64)}`,
      })),
    });
    await reviseChronicleProposal({
      proposalId: "prop-current-revision",
      patch: { title: plannedPayload.title },
    });

    const reverted =
      useChronicleExtractionStore.getState().projection?.proposals[0];
    expect(reverted).toMatchObject({
      revisionId: "revision-3-reverted",
      displayTitle: plannedPayload.title,
      plannedTitle: plannedPayload.title,
      plannedMatch: { status: "none" },
      match: { status: "none" },
      status: "unreviewed",
      probableDuplicateChoice: null,
    });
  });

  it("puts Native's bulk-approval judgement from the review bundle into the projection (BAO/1)", async () => {
    const runId = "run-cold-judgement";
    const body = sampleProposal();
    const artifact = (
      artifactId: string,
      artifactKind: string,
      payloadJson: unknown,
    ) => ({
      artifactId,
      runId,
      taskId: "task-1",
      attemptId: "attempt-1",
      artifactKind,
      payloadStorage: "inline-json",
      payloadJson,
      payloadRef: null,
      payloadDigest: null,
      createdAt: "2026-01-01T00:00:30.000Z",
    });
    getRunMock.mockResolvedValue({
      run: {
        runId,
        projectId: "project-cold",
        surfacePathId: "chronicle.extract",
        status: "completed",
        coverageJson: {},
      },
      taskCounts: {
        queued: 0,
        running: 0,
        completed: 1,
        failed: 0,
        cancelled: 0,
      },
      tasks: [],
    });
    const nativeRow = (
      proposalId: string,
      proposalKey: string,
      bulkApproval?: { eligible: boolean; reasons: string[] },
    ) => ({
      proposalId,
      proposalSetId: "set-cold-judgement",
      proposalKey,
      kind: "chronicle.create-event@1",
      status: "unreviewed",
      payloadJson: body,
      currentRevisionId: `rev-${proposalId}`,
      createdAt: "2026-01-01T00:00:40.000Z",
      updatedAt: "2026-01-01T00:00:50.000Z",
      reconciliationEnvelopeDigest: `sha256:${"d".repeat(64)}`,
      reconciliationEnvelopeSchemaVersion: 2,
      latestDecision: null,
      application: null,
      ...(bulkApproval ? { bulkApproval } : {}),
    });
    const bundleWith = (rows: ReturnType<typeof nativeRow>[]) => ({
      runId,
      projectId: "project-cold",
      artifacts: [
        ...supportArtifacts(runId, "hyp-1", "actual"),
        artifact("art-proposals", CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals, {
          proposalSetId: "set-cold-judgement",
          proposals: [body],
          planned: [
            {
              proposal: body,
              match: { status: "none" },
              hypothesisId: "hyp-1",
            },
          ],
        }),
        artifact(
          "art-evidence",
          CHRONICLE_EXTRACT_ARTIFACT_KINDS.resolvedEvidence,
          {
            anchors: [
              {
                id: "anchor-1",
                documentRef: "doc:scene-1",
                quote: "quoted text",
                method: "exact",
              },
            ],
          },
        ),
        artifact("art-snapshot", CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot, {
          snapshot: {
            documents: [
              {
                ref: "doc:scene-1",
                origin: { kind: "project-node", nodeId: "scene-1" },
              },
            ],
          },
        }),
      ],
      proposalSet: {
        proposalSetId: "set-cold-judgement",
        runId,
        projectId: "project-cold",
        setKind: "chronicle.extract.review@1",
        status: "draft",
        summaryJson: {},
        createdAt: "2026-01-01T00:00:40.000Z",
        updatedAt: "2026-01-01T00:00:40.000Z",
        version: 0,
      },
      proposals: rows,
    });
    const restore = async (rows: ReturnType<typeof nativeRow>[]) => {
      resetNarrativeArtifactIndexForTests();
      resetChronicleExtractionStoreForTests();
      getRunReviewBundleMock.mockResolvedValue(bundleWith(rows));
      return getChronicleExtractionReview(runId, {
        projectId: "project-cold",
        workspacePath: "/ws/cold",
        openRevision: 3,
      });
    };
    const eligible = await restore([
      nativeRow("prop-eligible", "ev-cold-1:0", {
        eligible: true,
        reasons: [],
      }),
    ]);
    expect(eligible.proposals[0]?.redecide).toBeNull();
    expect(eligible.proposals[0]?.bulkApproval).toEqual({
      eligible: true,
      reasons: [],
    });
    expect(eligible.proposals.filter(isBulkApprovalTarget)).toHaveLength(1);

    const notEligible = await restore([
      nativeRow("prop-reason", "ev-cold-1:0", {
        eligible: false,
        reasons: ["r3-significance"],
      }),
    ]);
    expect(notEligible.proposals[0]?.bulkApproval).toEqual({
      eligible: false,
      reasons: ["r3-significance"],
    });
    expect(notEligible.proposals.filter(isBulkApprovalTarget)).toHaveLength(0);

    // A bundle row without a judgement (not a current Chronicle Run).
    const none = await restore([nativeRow("prop-none", "ev-cold-1:0")]);
    expect(none.proposals[0]?.bulkApproval ?? null).toBeNull();
    expect(none.proposals.filter(isBulkApprovalTarget)).toHaveLength(0);
    expect(none.proposals[0]).not.toHaveProperty("existingEvents");

    const existingEvents = [{ eventId: "e", reasons: ["same-title"] }];
    const row = { ...nativeRow("prop-none", "ev-cold-1:0"), existingEvents };
    const restored = (await restore([row])).proposals[0];
    expect(restored).toStrictEqual({ ...none.proposals[0], existingEvents });
    const hints = restored!.existingEvents!;
    expect(hints).not.toBe(existingEvents);
    expect(hints[0]).not.toBe(existingEvents[0]);
    Reflect.set(hints[0]!.reasons, 0, "same-quote");
    expect(existingEvents[0]?.reasons).toEqual(["same-title"]);
  });

  it("fails closed when Native proposal set is missing", async () => {
    setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
    getRunMock.mockResolvedValue({
      run: {
        runId: "run-cold-empty",
        projectId: "project-cold",
        surfacePathId: "chronicle.extract",
        scopeJson: {},
        specJson: {},
        specDigest: "spec",
        snapshotDigest: null,
        catalogDigest: null,
        registryDigest: null,
        status: "completed",
        coverageJson: {},
        outcomeSummaryJson: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        startedAt: null,
        completedAt: null,
        version: 0,
      },
      tasks: [],
      taskCounts: {
        queued: 0,
        running: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      },
    });
    getRunReviewBundleMock.mockResolvedValue({
      runId: "run-cold-empty",
      projectId: "project-cold",
      artifacts: [],
      proposalSet: null,
      proposals: [],
    });

    await expect(
      getChronicleExtractionReview("run-cold-empty", {
        projectId: "project-cold",
        workspacePath: "/ws",
        openRevision: 1,
      }),
    ).rejects.toThrow(/no Native proposal set/);
  });
});

describe("restoreChronicleExtractionReview candidate fallback", () => {
  beforeEach(() => {
    resetNarrativeArtifactIndexForTests();
    resetChronicleExtractionStoreForTests();
    resetChronicleExtractionApiCachesForTests();
    getRunReviewBundleMock.mockReset();
    getRunMock.mockReset();
    listResumableRunsMock.mockReset();
  });

  it("cold resumes a partially applied run with approved, held and untouched proposals", async () => {
    const runId = "run-partial";
    const scope = {
      projectId: "project-cold",
      workspacePath: "/ws/cold",
      openRevision: 3,
    };
    const run = {
      runId,
      projectId: scope.projectId,
      surfacePathId: "chronicle.extract",
      status: "completed",
    };
    listResumableRunsMock.mockResolvedValue([{ run }]);
    getRunMock.mockResolvedValue({
      run: { ...run, coverageJson: {} },
      taskCounts: {},
    });
    const statuses = ["approved", "approved", "held", "unreviewed"] as const;
    const bodies = statuses.map((_, i) =>
      sampleProposal({ eventId: `event-${i}`, title: `出来事 ${i}` }),
    );
    const bundle = {
      runId,
      projectId: scope.projectId,
      proposalSet: {
        proposalSetId: "set-partial",
        runId,
        projectId: scope.projectId,
        setKind: "chronicle.extract.review@1",
      },
      artifacts: [
        ...supportArtifacts(runId, "hyp"),
        {
          artifactId: "partial-plan",
          runId,
          taskId: "plan",
          attemptId: "plan-attempt",
          artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals,
          payloadStorage: "inline-json",
          payloadJson: {
            proposals: bodies,
            planned: bodies.map((proposal) => ({
              proposal,
              hypothesisId: "hyp",
              match: { status: "none" },
            })),
          },
        },
      ],
      proposals: bodies.map((payloadJson, i) => ({
        proposalId: `p-${i}`,
        proposalSetId: "set-partial",
        proposalKey: `event-${i}:${i}`,
        kind: "chronicle.create-event@1",
        status: statuses[i],
        payloadJson,
        currentRevisionId: `r-${i}`,
        latestDecision:
          i === 3
            ? null
            : {
                proposalId: `p-${i}`,
                revisionId: `r-${i}`,
                decision: statuses[i],
                decisionJson:
                  i === 2 ? { probableDuplicateChoice: "hold" } : {},
              },
        application:
          i === 0
            ? {
                commitId: "commit-first",
                revisionId: "r-0",
                applicationKind: "normal",
                appliedEntityKind: "chronicle-event",
                appliedEntityId: "event-0",
              }
            : null,
        bulkApproval: {
          eligible: i === 3,
          reasons: i === 3 ? [] : [i === 0 ? "applied" : statuses[i]],
        },
      })),
    };
    getRunReviewBundleMock.mockResolvedValue(bundle);

    const restored = await restoreChronicleExtractionReview(scope);
    expect(restored?.proposals).toMatchObject([
      {
        proposalId: "p-0",
        revisionId: "r-0",
        status: "approved",
        application: { commitId: "commit-first" },
      },
      {
        proposalId: "p-1",
        revisionId: "r-1",
        status: "approved",
        application: null,
      },
      {
        proposalId: "p-2",
        status: "held",
        application: null,
        probableDuplicateChoice: "hold",
      },
      {
        proposalId: "p-3",
        status: "unreviewed",
        application: null,
        bulkApproval: { eligible: true },
      },
    ]);
    expect(listResumableRunsMock).toHaveBeenCalledWith({
      projectId: scope.projectId,
      surfacePathId: run.surfacePathId,
      limit: 5,
    });
    expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1);

    const restoreWithPendingRead = (dialogIsCurrent?: () => boolean) => {
      getRunReviewBundleMock.mockClear();
      let release!: (value: typeof bundle) => void;
      getRunReviewBundleMock.mockImplementationOnce(
        () =>
          new Promise<typeof bundle>((resolve) => {
            release = resolve;
          }),
      );
      const pending = restoreChronicleExtractionReview(scope, dialogIsCurrent);
      return { pending, release: () => release(bundle) };
    };
    const store = useChronicleExtractionStore;
    const latestBundle = {
      ...bundle,
      proposals: bundle.proposals.map((proposal) =>
        proposal.proposalId === "p-1"
          ? {
              ...proposal,
              application: {
                ...bundle.proposals[0].application!,
                commitId: "commit-second",
                revisionId: "r-1",
                appliedEntityId: "event-1",
              },
              bulkApproval: { eligible: false, reasons: ["applied"] },
            }
          : proposal,
      ),
    };
    resetChronicleExtractionStoreForTests();
    getRunReviewBundleMock.mockResolvedValue(latestBundle);
    const written = restoreWithPendingRead();
    await vi.waitFor(() =>
      expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1),
    );
    await refreshChronicleReviewAfterSceneWrite(scope.projectId, [runId]);
    written.release();
    expect((await written.pending)?.proposals[1].application).toBeNull();
    expect(getRunReviewBundleMock).toHaveBeenCalledTimes(2);
    expect(
      store.getState().projection?.proposals[1].application?.commitId,
    ).toBe("commit-second");

    resetChronicleExtractionStoreForTests();
    let dialogOpen = true;
    const unsubscribe = store.subscribe(({ projection }) => {
      if (projection) dialogOpen = false;
    });
    try {
      const closed = restoreWithPendingRead(() => dialogOpen);
      await vi.waitFor(() =>
        expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1),
      );
      await refreshChronicleReviewAfterSceneWrite(scope.projectId, [runId]);
      closed.release();
      expect(await closed.pending).not.toBeNull();
      expect(dialogOpen).toBe(false);
      expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }

    resetChronicleExtractionStoreForTests();
    const switched = restoreWithPendingRead();
    await vi.waitFor(() =>
      expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1),
    );
    setCurrentWorkspaceIdentity({ path: "/ws/new", openRevision: 4 });
    switched.release();
    expect(await switched.pending).toBeNull();
    expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1);
    expect(store.getState().projection).toBeNull();
  });

  it.each(["actual", "planned"] as const)(
    "skips a newer incomplete run and checks older %s support without swallowing reanalysis errors",
    async (actuality) => {
      listResumableRunsMock.mockResolvedValue([
        {
          run: {
            runId: "run-crash",
            projectId: "project-cold",
            surfacePathId: "chronicle.extract",
            status: "running",
          },
        },
        {
          run: {
            runId: "run-old-review",
            projectId: "project-cold",
            surfacePathId: "chronicle.extract",
            status: "completed",
          },
        },
      ]);

      getRunMock.mockImplementation(async (runId: string) => ({
        run: {
          runId,
          projectId: "project-cold",
          surfacePathId: "chronicle.extract",
          scopeJson: {},
          specJson: {},
          specDigest: "spec",
          snapshotDigest: null,
          catalogDigest: null,
          registryDigest: null,
          status: runId === "run-crash" ? "running" : "completed",
          coverageJson: {},
          outcomeSummaryJson: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          startedAt: null,
          completedAt: null,
          version: 0,
        },
        tasks: [],
        taskCounts: {
          queued: 0,
          running: 0,
          completed: 0,
          failed: 0,
          cancelled: 0,
        },
      }));

      getRunReviewBundleMock.mockImplementation(
        async (args: { runId: string }) => {
          if (args.runId === "run-crash") {
            return {
              runId: "run-crash",
              projectId: "project-cold",
              artifacts: [],
              proposalSet: null,
              proposals: [],
            };
          }
          const proposal = sampleProposal({
            eventId: "ev-old",
            title: "Older review event",
          });
          return {
            runId: "run-old-review",
            projectId: "project-cold",
            artifacts: [
              ...supportArtifacts("run-old-review", "hyp-old", actuality),
              {
                artifactId: "art-old-plan",
                runId: "run-old-review",
                taskId: "plan-old",
                attemptId: "attempt-old",
                artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals,
                payloadStorage: "inline-json",
                payloadJson: {
                  proposals: [proposal],
                  planned: [
                    {
                      proposal,
                      hypothesisId: "hyp-old",
                      match: { status: "none" },
                    },
                  ],
                },
                payloadRef: null,
                payloadDigest: null,
                createdAt: "2026-01-01T00:00:30.000Z",
              },
            ],
            proposalSet: {
              proposalSetId: "set-old",
              runId: "run-old-review",
              projectId: "project-cold",
              setKind: "chronicle.extract.review@1",
              status: "draft",
              summaryJson: {},
              createdAt: "2026-01-01T00:00:40.000Z",
              updatedAt: "2026-01-01T00:00:40.000Z",
              version: 0,
            },
            proposals: [
              {
                proposalId: "prop-old",
                proposalSetId: "set-old",
                proposalKey: "ev-old:0",
                kind: "chronicle.create-event@1",
                status: "approved",
                payloadJson: proposal,
                currentRevisionId: "rev-old",
                createdAt: "2026-01-01T00:00:40.000Z",
                updatedAt: "2026-01-01T00:00:50.000Z",
                latestDecision: null,
              },
            ],
          };
        },
      );

      const execution = restoreChronicleExtractionReview({
        projectId: "project-cold",
        workspacePath: "/ws/cold",
        openRevision: 3,
      });

      if (actuality !== "actual") {
        await expect(execution).rejects.toThrow(
          "NEX_CHRONICLE_REANALYSIS_REQUIRED",
        );
        expect(useChronicleExtractionStore.getState().projection).toBeNull();
        return;
      }
      const restored = await execution;
      expect(restored?.runId).toBe("run-old-review");
      expect(restored?.proposals[0]?.displayTitle).toBe("Older review event");
      expect(listResumableRunsMock).toHaveBeenCalled();
      const runIds = getRunReviewBundleMock.mock.calls.map(
        (call) => call[0]?.runId,
      );
      // Bundle hydrate is intentionally not cached after completion (mutable
      // proposal state). Assert candidate order, not call cardinality.
      expect([...new Set(runIds)]).toEqual(["run-crash", "run-old-review"]);
      expect(runIds[0]).toBe("run-crash");
    },
  );
});
