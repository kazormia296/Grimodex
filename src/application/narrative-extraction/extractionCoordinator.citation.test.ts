import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildNarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/buildSnapshot";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import { createMentionSendText } from "./mentionSendText";
import { CITATION_ID_OBSERVATION_EVIDENCE_MODE } from "./aiTasks/citationIdObservation";
import type {
  CreateRunPayload,
  FinishTaskPayload,
  GetRunReviewBundleResult,
  ReviewBundleArtifact,
} from "./nativeApi";
import {
  listInlineJsonArtifacts,
  resetNarrativeArtifactIndexForTests,
} from "./artifactRepository";
import cases from "./sentMentionCases.json";
import { resetNarrativeExtractionRunIndexForTests } from "./runRepository";
import {
  getEvidenceSpanCatalogBuildExpectedEntriesCountForTests,
  resetEvidenceSpanCatalogInstrumentationForTests,
} from "@/features/narrative-extraction/evidence/spanCatalog";

import { sha256Digest } from "@/features/narrative-extraction/source/digest";
import {
  extractionReply,
  observationReply,
  mention,
  sceneBody,
} from "./mentionExtraction.testSupport";

const send = vi.hoisted(() => vi.fn());
const readScenes = vi.hoisted(() => vi.fn());
const readEntries = vi.hoisted(() => vi.fn());
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  sendChatMessageWithThinking: send,
}));
const blockAi = vi.hoisted(() => vi.fn(() => false));
vi.mock("./aiTasks/narrativeAiTaskGuard", () => ({
  blockNarrativeAiTask: blockAi,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/chat/modelRouting", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveRoleSendOverride: () => ({ provider: "openai", model: "test" }),
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  loadProjectNarrativeSourceRows: readScenes,
}));
vi.mock("./mentionNames", () => ({ readMentionNames: readEntries }));

const visible = vi.hoisted(() => vi.fn());
const skip = vi.hoisted(() => vi.fn());
const begin = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@/features/codex/context/codexHiddenFromAi", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  visibleCodexForAi: visible,
}));
vi.mock("@/features/ai-audit/api", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  beginAiAuditExecution: begin,
  skipAiAuditExecution: skip,
}));
const claimMock = vi.hoisted(() => vi.fn());
const finishMock = vi.hoisted(() => vi.fn());
const failMock = vi.hoisted(() => vi.fn());
const createRunMock = vi.hoisted(() => vi.fn());
const cancelRunMock = vi.hoisted(() => vi.fn());
const getRunMock = vi.hoisted(() => vi.fn());
const getRunReviewBundleMock = vi.hoisted(() => vi.fn());
const buildProposalSetPayloadMock = vi.hoisted(() => vi.fn());
const buildSnapshotSourceBasisMock = vi.hoisted(() => vi.fn());
const buildProductionV2EnvelopesMock = vi.hoisted(() => vi.fn());
const captureWorkspaceBindingMock = vi.hoisted(() => vi.fn());
const planExtractionWindowsMock = vi.hoisted(() => vi.fn());

vi.mock("./nativeApi", () => ({
  captureNarrativeExtractionWorkspaceBinding: captureWorkspaceBindingMock,
  narrativeExtractionClaimTask: claimMock,
  narrativeExtractionFinishTask: finishMock,
  narrativeExtractionFailTask: failMock,
  narrativeExtractionCreateRun: createRunMock,
  narrativeExtractionCancelRun: cancelRunMock,
  narrativeExtractionGetRun: getRunMock,
  narrativeExtractionGetRunReviewBundle: getRunReviewBundleMock,
}));

vi.mock("./runRepository", async () => {
  const actual =
    await vi.importActual<typeof import("./runRepository")>("./runRepository");
  return {
    ...actual,
    createRun: createRunMock,
    cancelRun: cancelRunMock,
    getRun: getRunMock,
  };
});

vi.mock("./proposalRepository", () => ({
  buildChronicleProposalSetPayload: buildProposalSetPayloadMock,
  buildSnapshotSourceBasis: buildSnapshotSourceBasisMock,
}));

vi.mock("./chronicleV2Production", () => ({
  buildChronicleProductionV2Envelopes: buildProductionV2EnvelopesMock,
  CHRONICLE_SCENE_EVENT_V2_PRODUCTION: true,
}));

vi.mock("@/features/chronicle/extraction/windowPlanner", async () => {
  const actual = await vi.importActual<
    typeof import("@/features/chronicle/extraction/windowPlanner")
  >("@/features/chronicle/extraction/windowPlanner");
  planExtractionWindowsMock.mockImplementation(actual.planExtractionWindows);
  return { ...actual, planExtractionWindows: planExtractionWindowsMock };
});

import {
  CHRONICLE_EXTRACT_ARTIFACT_KINDS,
  CHRONICLE_EXTRACT_SURFACE_PATH,
  CHRONICLE_EXTRACT_TASK_KINDS,
  runChronicleExtractionCoordinator,
  type ChronicleExtractionRequest,
  type ExtractionCoordinatorDeps,
} from "./extractionCoordinator";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  buildChronicleStageTerminalReceiptV1,
  createStageModelExecutionBindingV1,
  type ChronicleStageTerminalReceiptV1,
} from "@/features/narrative-extraction/reconciler/stageProvenance";
import type { NarrativeStageExecutionContext } from "@/features/narrative-extraction/reconciler/stageExecution";
import type { EventHypothesis } from "@/features/narrative-extraction/ir/inferences/eventHypothesis";

const TEST_DIGEST = `sha256:${"a".repeat(64)}` as const;
const TEST_WORKSPACE_BINDING = {
  authorityId: "workspace:a",
  generation: 1,
  authorityInstanceId: "1",
} as const;
const CHRONICLE_TASK_CHAIN = [
  CHRONICLE_EXTRACT_TASK_KINDS.snapshot,
  CHRONICLE_EXTRACT_TASK_KINDS.windowPlan,
  CHRONICLE_EXTRACT_TASK_KINDS.observe,
  CHRONICLE_EXTRACT_TASK_KINDS.resolveEvidence,
  CHRONICLE_EXTRACT_TASK_KINDS.mergeObservations,
  CHRONICLE_EXTRACT_TASK_KINDS.cluster,
  CHRONICLE_EXTRACT_TASK_KINDS.synthesize,
  CHRONICLE_EXTRACT_TASK_KINDS.matchExisting,
  CHRONICLE_EXTRACT_TASK_KINDS.planProposals,
] as const;
const COMPLETED_PREFIX = new Set(CHRONICLE_TASK_CHAIN.slice(0, 6));
const SNAPSHOT_AND_WINDOW_PLAN_COMPLETED = new Set([
  CHRONICLE_EXTRACT_TASK_KINDS.snapshot,
  CHRONICLE_EXTRACT_TASK_KINDS.windowPlan,
]);

function prose(text: string): string {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: text ? [{ type: "text", text }] : [],
      },
    ],
  });
}

function authority() {
  return {
    projectId: "project-a",
    currentProjectId: () => "project-a",
    workspacePath: "/workspace/a",
    workspaceOpenRevision: 1,
  } as const;
}

function request(runId: string, resume = false): ChronicleExtractionRequest {
  return {
    projectId: "project-a",
    folderId: "folder-1",
    language: "ja",
    sceneIds: ["scene-one", "scene-two"],
    authority: authority(),
    runId,
    ...(resume ? { resume: true } : {}),
  };
}

async function fixtureSnapshot(
  snapshotId: string,
): Promise<NarrativeCorpusSnapshot> {
  const built = await buildNarrativeCorpusSnapshot({
    snapshotId,
    language: "ja",
    origin: { kind: "grimodex-project", projectId: "project-a" },
    documents: [
      {
        sourceKey: "project:scene:one",
        parentSourceKey: null,
        title: "門",
        orderIndex: 0,
        proseMirrorJson: prose("門が開いた。"),
        origin: {
          kind: "project-node",
          projectId: "project-a",
          nodeId: "scene-one",
          sourceVersion: 1,
          sourceUpdatedAt: "2026-09-05T00:00:00.000Z",
          sourceUri: null,
        },
      },
      {
        sourceKey: "project:scene:two",
        parentSourceKey: null,
        title: "灯り",
        orderIndex: 1,
        proseMirrorJson: prose("灯りが消えた。"),
        origin: {
          kind: "project-node",
          projectId: "project-a",
          nodeId: "scene-two",
          sourceVersion: 1,
          sourceUpdatedAt: "2026-09-05T00:00:00.000Z",
          sourceUri: null,
        },
      },
    ],
    omissions: [],
    createdAt: "2026-09-05T00:00:00.000Z",
  });
  if (!built.ok) throw new Error("synthetic snapshot did not build");
  return built.snapshot;
}

async function emitStageReceipt(input: {
  readonly stageExecution: NarrativeStageExecutionContext | undefined;
  readonly onStageReceipt:
    | ((receipt: ChronicleStageTerminalReceiptV1) => void | Promise<void>)
    | undefined;
}): Promise<void> {
  if (!input.stageExecution) throw new Error("missing stage execution");
  await input.onStageReceipt?.(
    await buildChronicleStageTerminalReceiptV1({
      stageExecution: input.stageExecution,
      contextSetVersion: "chronicle-context-set/1",
      contextSetDigest: TEST_DIGEST,
      componentContractDigest: TEST_DIGEST,
      finalRequestDigest: TEST_DIGEST,
      modelExecutionBinding: createStageModelExecutionBindingV1({
        resolutionStatus: "unresolved",
      }),
      responseDigest: TEST_DIGEST,
      rawObservationsDigest: TEST_DIGEST,
      parsedOutputDigest: TEST_DIGEST,
      parseStatus: "parsed",
      terminalStatus: "succeeded",
    }),
  );
}

function idObserver(
  calls: Array<{
    readonly windowId: string;
    readonly bindingDigest: string;
    readonly bindingWindowCount: number;
    readonly bindingCatalog: unknown;
    readonly bindingSnapshot: unknown;
  }>,
): NonNullable<ExtractionCoordinatorDeps["observeWithAi"]> {
  return async ({
    windows,
    evidenceMode,
    evidenceSpanCatalogBinding,
    stageExecution,
    onStageReceipt,
  }) => {
    if (windows.length !== 1)
      throw new Error("observer received multiple windows");
    if (
      evidenceMode !== CITATION_ID_OBSERVATION_EVIDENCE_MODE ||
      !evidenceSpanCatalogBinding
    ) {
      throw new Error("observer did not receive the citation binding");
    }
    const window = windows[0];
    if (!window?.windowId) throw new Error("observer window id is missing");
    const bindingWindow = evidenceSpanCatalogBinding.windows[0];
    if (!bindingWindow || bindingWindow.windowId !== window.windowId) {
      throw new Error("observer binding is not the exact request window");
    }
    const alias = evidenceSpanCatalogBinding.aliases.find((entry) =>
      entry.windowIds.includes(window.windowId!),
    );
    if (!alias) throw new Error("observer binding has no visible alias");
    const catalogEntry = evidenceSpanCatalogBinding.catalog.entries.find(
      (entry) => entry.sourceRef === alias.canonicalSourceRef,
    );
    if (!catalogEntry) throw new Error("observer alias has no catalog entry");
    calls.push({
      windowId: window.windowId,
      bindingDigest: evidenceSpanCatalogBinding.catalogDigest,
      bindingWindowCount: evidenceSpanCatalogBinding.windows.length,
      bindingCatalog: evidenceSpanCatalogBinding.catalog,
      bindingSnapshot: evidenceSpanCatalogBinding.snapshot,
    });
    await emitStageReceipt({ stageExecution, onStageReceipt });
    return [
      {
        localId: "model-observation-1",
        evidence: [
          {
            sourceRef: catalogEntry.sourceRef,
            quote: catalogEntry.quote,
          },
        ],
        assertion: {
          attribution: "narrator",
          narrativeFrame: "story-world",
        },
        payload: {
          predicate: catalogEntry.quote.replace(/。$/u, ""),
          actuality: "actual",
          participants: [],
          temporalExpressions: [],
          durationKind: "instant",
        },
      },
    ];
  };
}

function successfulSynthesizer(): NonNullable<
  ExtractionCoordinatorDeps["synthesizeWithAi"]
> {
  return async ({
    clusterRef,
    observations,
    stageExecution,
    onStageReceipt,
    onTerminalOutput,
  }) => {
    if (!stageExecution) throw new Error("missing synthesis stage execution");
    const hypotheses = [
      {
        hypothesisId: `hypothesis-${clusterRef}`,
        clusterRef,
        observationRefs: observations.map((observation) => observation.localId),
        titleSuggestion: "観測された出来事",
        summary: observations[0]?.payload.predicate ?? "観測",
        actuality: "actual",
        significance: "major",
      } satisfies EventHypothesis,
    ];
    await emitStageReceipt({ stageExecution, onStageReceipt });
    await onTerminalOutput?.({
      rootStageExecution: stageExecution,
      terminalStageExecution: stageExecution,
      disposition: "root-success",
      clusterRef,
      rawObservations: observations,
      eventOutput: {
        clusterRef,
        resolution: "single-event",
        events: [
          {
            observationRefs: observations.map(
              (observation) => observation.localId,
            ),
            titleSuggestion: "観測された出来事",
            summary: observations[0]?.payload.predicate ?? "観測",
            actuality: "actual",
            significance: "major",
          },
        ],
      },
      hypotheses,
      rawObservationsDigest: TEST_DIGEST,
      parsedOutputDigest: TEST_DIGEST,
    });
    return hypotheses;
  };
}

function installNativeMocks(): void {
  captureWorkspaceBindingMock.mockResolvedValue(TEST_WORKSPACE_BINDING);
  let taskSequence = 0;
  createRunMock.mockImplementation(async (payload: CreateRunPayload) => ({
    runId: payload.runId ?? "run-citation-coordinator",
    status: "running",
    taskIds: [],
  }));
  claimMock.mockImplementation(
    async (payload: { taskKinds?: readonly string[] }) => {
      taskSequence += 1;
      const taskKind = payload.taskKinds?.[0] ?? "unknown";
      return {
        claimed: true,
        task: {
          taskId: `task-${taskSequence}`,
          runId: "run-citation-coordinator",
          taskKind,
          status: "running",
          inputJson: {},
          attemptId: `attempt-${taskSequence}`,
          attemptNumber: 1,
          leaseOwner: "test",
          leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      };
    },
  );
  finishMock.mockImplementation(async (payload: FinishTaskPayload) => ({
    taskId: payload.taskId,
    attemptId: payload.attemptId,
    status: "completed",
    ...(payload.chroniclePlanProposalSet
      ? {
          proposalSet: {
            proposalSetId:
              payload.chroniclePlanProposalSet.proposalSet.proposalSetId ??
              "missing-proposal-set-id",
            proposals:
              payload.chroniclePlanProposalSet.proposalSet.proposals.map(
                (proposal, index) => ({
                  proposalId: `proposal-${index + 1}`,
                  proposalKey: proposal.proposalKey,
                  revisionId: `revision-${index + 1}`,
                  status: "unreviewed" as const,
                }),
              ),
          },
        }
      : {}),
  }));
  failMock.mockResolvedValue({ status: "failed" });
  cancelRunMock.mockResolvedValue({ status: "cancelled" });
  getRunReviewBundleMock.mockRejectedValue(
    new Error("unexpected cold-process hydration"),
  );
  buildSnapshotSourceBasisMock.mockReturnValue([]);
  buildProposalSetPayloadMock.mockImplementation(
    async (input: {
      readonly runId: string;
      readonly projectId: string;
      readonly proposalSetId?: string;
      readonly summaryJson?: Readonly<Record<string, unknown>>;
      readonly proposals: readonly {
        readonly proposalKey: string;
        readonly payload: Readonly<Record<string, unknown>>;
      }[];
    }) => ({
      runId: input.runId,
      projectId: input.projectId,
      proposalSetId: input.proposalSetId,
      setKind: "chronicle.extract.review@1",
      summaryJson: input.summaryJson,
      proposals: input.proposals.map((proposal) => ({
        proposalKey: proposal.proposalKey,
        kind: "chronicle.create-event@1",
        payloadJson: proposal.payload,
      })),
    }),
  );
  buildProductionV2EnvelopesMock.mockResolvedValue({
    envelopeByProposalKey: new Map(),
    stageReceiptRefs: [],
  });
}

function snapshotBuild(snapshot: NarrativeCorpusSnapshot) {
  return async () => ({
    ok: true as const,
    snapshot,
    scopeAuthorityDocuments: [],
    flush: {
      status: "already-clean" as const,
      blockedDocuments: [],
    },
  });
}

function createIdFactory(prefix: string) {
  let index = 0;
  return () => `${prefix}-${++index}`;
}

interface DurablePrefix {
  readonly runPayload: CreateRunPayload;
  readonly artifacts: readonly ReviewBundleArtifact[];
  readonly stageReceipts: readonly ChronicleStageTerminalReceiptV1[];
  readonly taskIdByKind: ReadonlyMap<string, string>;
  readonly finishByTaskId: ReadonlyMap<string, FinishTaskPayload>;
}

function finishPayloads(): readonly FinishTaskPayload[] {
  return finishMock.mock.calls.map(([payload]) => payload as FinishTaskPayload);
}

function durableArtifacts(runId: string): readonly ReviewBundleArtifact[] {
  let artifactIndex = 0;
  return finishPayloads().flatMap((payload, payloadIndex) =>
    (payload.artifacts ?? []).map((artifact, itemIndex) => {
      artifactIndex += 1;
      return {
        artifactId:
          artifact.artifactId ??
          `durable-artifact-${payloadIndex + 1}-${itemIndex + 1}-${artifactIndex}`,
        runId,
        taskId: payload.taskId,
        attemptId: payload.attemptId,
        artifactKind: artifact.artifactKind,
        payloadStorage: artifact.payloadStorage ?? "inline-json",
        payloadJson: artifact.payloadJson ?? null,
        payloadRef: artifact.payloadRef ?? null,
        payloadDigest: TEST_DIGEST,
        createdAt: `2026-09-05T00:00:${String(artifactIndex).padStart(2, "0")}.000Z`,
      } satisfies ReviewBundleArtifact;
    }),
  );
}

function captureDurablePrefix(
  runPayload: CreateRunPayload,
  runId: string,
): DurablePrefix {
  const taskIdByKind = new Map<string, string>();
  claimMock.mock.calls.forEach(([rawPayload], index) => {
    const payload = rawPayload as { taskKinds?: readonly string[] };
    const taskKind = payload.taskKinds?.[0];
    if (taskKind) taskIdByKind.set(taskKind, `task-${index + 1}`);
  });
  const finishByTaskId = new Map(
    finishPayloads().map((payload) => [payload.taskId, payload] as const),
  );
  const stageReceipts = finishPayloads().flatMap(
    (payload) => payload.chronicleStageReceipts ?? [],
  );
  return {
    runPayload,
    artifacts: durableArtifacts(runId),
    stageReceipts,
    taskIdByKind,
    finishByTaskId,
  };
}

function coordinatorContractDigest(prefix: DurablePrefix): string {
  const digest = prefix.runPayload.specJson.coordinatorContractDigest;
  if (typeof digest !== "string") {
    throw new Error("sealed coordinator contract digest is missing");
  }
  return digest;
}

function runProjection(
  prefix: DurablePrefix,
  runId: string,
  completedTaskKinds: ReadonlySet<string> = COMPLETED_PREFIX,
) {
  const tasks = CHRONICLE_TASK_CHAIN.map((taskKind, index) => {
    const taskId = prefix.taskIdByKind.get(taskKind) ?? `task-${index + 1}`;
    const finished = prefix.finishByTaskId.get(taskId);
    const status = completedTaskKinds.has(taskKind) ? "completed" : "queued";
    return {
      taskId,
      runId,
      taskKind,
      status,
      inputJson: { stage: index + 1 },
      outputJson:
        status === "completed" ? (finished?.outputJson ?? null) : null,
      priority: CHRONICLE_TASK_CHAIN.length - index,
      attemptCount: 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      errorMessage: null,
      createdAt: "2026-09-05T00:00:00.000Z",
      startedAt: null,
      completedAt: status === "completed" ? "2026-09-05T00:00:00.000Z" : null,
      version: 1,
    };
  });
  const completedCount = tasks.filter(
    (task) => task.status === "completed",
  ).length;
  const queuedCount = tasks.filter((task) => task.status === "queued").length;
  return {
    run: {
      runId,
      projectId: "project-a",
      surfacePathId: CHRONICLE_EXTRACT_SURFACE_PATH,
      scopeJson: { folderId: "folder-1", sceneIds: ["scene-one", "scene-two"] },
      specJson: prefix.runPayload.specJson,
      specDigest: prefix.runPayload.specDigest,
      snapshotDigest: prefix.runPayload.snapshotDigest,
      catalogDigest: prefix.runPayload.catalogDigest,
      registryDigest: null,
      status: "running" as const,
      coverageJson: prefix.runPayload.coverageJson ?? {},
      outcomeSummaryJson: null,
      createdAt: "2026-09-05T00:00:00.000Z",
      startedAt: "2026-09-05T00:00:00.000Z",
      completedAt: null,
      version: 1,
    },
    tasks,
    taskCounts: {
      queued: queuedCount,
      running: 0,
      completed: completedCount,
      failed: 0,
      cancelled: 0,
    },
  };
}

function installResumeMocks(
  prefix: DurablePrefix,
  runId: string,
  artifacts = prefix.artifacts,
  completedTaskKinds: ReadonlySet<string> = COMPLETED_PREFIX,
): void {
  resetNarrativeArtifactIndexForTests();
  resetNarrativeExtractionRunIndexForTests();
  vi.clearAllMocks();
  setCurrentWorkspaceIdentity({ path: "/workspace/a", openRevision: 1 });
  installNativeMocks();
  let taskSequence = completedTaskKinds.size;
  claimMock.mockImplementation(
    async (payload: { taskKinds?: readonly string[] }) => {
      taskSequence += 1;
      return {
        claimed: true,
        task: {
          taskId: `task-${taskSequence}`,
          runId,
          taskKind: payload.taskKinds?.[0] ?? "unknown",
          status: "running",
          inputJson: {},
          attemptId: `resume-attempt-${taskSequence}`,
          attemptNumber: 1,
          leaseOwner: "test",
          leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      };
    },
  );
  getRunMock.mockResolvedValue(
    runProjection(prefix, runId, completedTaskKinds),
  );
  const completedTaskIds = taskIdsForKinds(prefix, completedTaskKinds);
  const bundle: GetRunReviewBundleResult = {
    runId,
    projectId: "project-a",
    artifacts,
    stageReceipts: prefix.stageReceipts.filter((receipt) =>
      completedTaskIds.has(receipt.stageExecution.taskId),
    ),
    proposalSet: null,
    proposals: [],
  };
  getRunReviewBundleMock.mockResolvedValue(bundle);
}

async function createInterruptedIdRun(
  snapshot: NarrativeCorpusSnapshot,
  runId: string,
): Promise<DurablePrefix> {
  const observationCalls: Array<{
    readonly windowId: string;
    readonly bindingDigest: string;
    readonly bindingWindowCount: number;
    readonly bindingCatalog: unknown;
    readonly bindingSnapshot: unknown;
  }> = [];
  const runPayloadPromise = new Promise<CreateRunPayload>((resolve) => {
    createRunMock.mockImplementationOnce(async (payload: CreateRunPayload) => {
      resolve(payload);
      return { runId, status: "running", taskIds: [] };
    });
  });
  await expect(
    runChronicleExtractionCoordinator(request(runId), {
      useAi: true,
      createId: createIdFactory("prefix"),
      buildSnapshot: snapshotBuild(snapshot),
      observeWithAi: idObserver(observationCalls),
      synthesizeWithAi: async () => {
        throw new Error("simulated process exit after ID observation");
      },
    }),
  ).rejects.toThrow("simulated process exit after ID observation");
  const runPayload = await runPayloadPromise;
  return captureDurablePrefix(runPayload, runId);
}

function snapshotArtifact(prefix: DurablePrefix): ReviewBundleArtifact {
  const artifact = prefix.artifacts.find(
    (candidate) =>
      candidate.artifactKind === CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot,
  );
  if (!artifact) throw new Error("durable snapshot artifact is missing");
  return artifact;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function taskIdsForKinds(
  prefix: DurablePrefix,
  taskKinds: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    [...taskKinds]
      .map((taskKind) => prefix.taskIdByKind.get(taskKind))
      .filter((taskId): taskId is string => taskId !== undefined),
  );
}

function artifactsForTaskKinds(
  prefix: DurablePrefix,
  taskKinds: ReadonlySet<string>,
): readonly ReviewBundleArtifact[] {
  const taskIds = taskIdsForKinds(prefix, taskKinds);
  return prefix.artifacts.filter(
    (artifact) => artifact.taskId !== null && taskIds.has(artifact.taskId),
  );
}

function tamperSnapshotArtifact(
  prefix: DurablePrefix,
  mutate: (evidence: Record<string, unknown>) => Record<string, unknown>,
): readonly ReviewBundleArtifact[] {
  return prefix.artifacts.map((artifact) => {
    if (
      artifact.artifactKind !== CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot ||
      !artifact.payloadJson
    ) {
      return artifact;
    }
    const payload = cloneJson(artifact.payloadJson);
    const evidence = payload.evidence;
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
      throw new Error("snapshot evidence companion is missing in fixture");
    }
    return {
      ...artifact,
      payloadJson: {
        ...payload,
        evidence: mutate(evidence as Record<string, unknown>),
      },
    };
  });
}

async function longParagraphSnapshot(
  snapshotId: string,
): Promise<NarrativeCorpusSnapshot> {
  const sentence = "The courier crossed the quiet bridge before dawn. ";
  const longParagraph = sentence.repeat(260).slice(0, 13_000);
  const built = await buildNarrativeCorpusSnapshot({
    snapshotId,
    language: "ja",
    origin: { kind: "grimodex-project", projectId: "project-a" },
    documents: [
      {
        sourceKey: "project:scene:one",
        parentSourceKey: null,
        title: "橋",
        orderIndex: 0,
        proseMirrorJson: prose(longParagraph),
        origin: {
          kind: "project-node",
          projectId: "project-a",
          nodeId: "scene-one",
          sourceVersion: 1,
          sourceUpdatedAt: "2026-09-05T00:00:00.000Z",
          sourceUri: null,
        },
      },
    ],
    omissions: [],
    createdAt: "2026-09-05T00:00:00.000Z",
  });
  if (!built.ok) throw new Error("long paragraph snapshot did not build");
  return built.snapshot;
}

async function sceneSnapshot(...contents: string[]) {
  const built = await buildNarrativeCorpusSnapshot({
    snapshotId: "snapshot-bell",
    language: "ja",
    origin: { kind: "grimodex-project", projectId: "project-a" },
    documents: contents.map((proseMirrorJson, orderIndex) => ({
      sourceKey: `project:scene:${orderIndex}`,
      parentSourceKey: null,
      title: "鐘",
      orderIndex,
      proseMirrorJson,
      origin: {
        kind: "project-node",
        projectId: "project-a",
        nodeId: request("bell").sceneIds[orderIndex]!,
        sourceVersion: 1,
        sourceUpdatedAt: "2026-09-05T00:00:00.000Z",
        sourceUri: null,
      },
    })),
    omissions: [],
    createdAt: "2026-09-05T00:00:00.000Z",
  });
  if (!built.ok) throw new Error("写しを作れません");
  readScenes.mockResolvedValue(
    built.snapshot.documents.map(({ origin }, i) => ({
      nodeId: origin.nodeId,
      version: 1,
      content: contents[i],
    })),
  );
  return built.snapshot;
}

function extract(snapshot: NarrativeCorpusSnapshot) {
  return runChronicleExtractionCoordinator(
    {
      ...request("run-bell"),
      sceneIds: snapshot.documents.map(({ origin }) => origin.nodeId),
    },
    {
      useAi: true,
      createId: createIdFactory("bell"),
      buildSnapshot: snapshotBuild(snapshot),
    },
  );
}

function prompts() {
  return send.mock.calls.map(
    ([messages]) =>
      messages.map((m: { content: string }) => m.content).join("\n") as string,
  );
}

function artifact(kind: string) {
  return finishPayloads()
    .flatMap((p) => p.artifacts ?? [])
    .find((a) => a.artifactKind === kind)?.payloadJson;
}

describe("runChronicleExtractionCoordinator citation-ID lane", () => {
  beforeEach(() => {
    setCurrentWorkspaceIdentity({ path: "/workspace/a", openRevision: 1 });
    resetNarrativeArtifactIndexForTests();
    resetNarrativeExtractionRunIndexForTests();
    vi.clearAllMocks();
    planExtractionWindowsMock.mockClear();
    resetEvidenceSpanCatalogInstrumentationForTests();
    installNativeMocks();
    readEntries.mockResolvedValue([]);
    send.mockReset().mockImplementation(async (messages, { pathId }) => ({
      text:
        pathId === "narrative_observation_extract"
          ? "{}"
          : extractionReply(messages.at(-1).content),
    }));
  });

  it("言及を含む引用と位置、統合の観測 digest を固定する", async () => {
    await extract(
      await sceneSnapshot(sceneBody([mention("楓"), "の鐘が鳴る。"])),
    );
    const kinds = CHRONICLE_EXTRACT_ARTIFACT_KINDS;
    const evidence = { sourceRef: "E000001", quote: "@楓の鐘が鳴る。" };
    expect(artifact(kinds.resolvedEvidence)).toMatchObject({
      anchors: [
        {
          ...evidence,
          canonicalRange: { start: 0, end: 8 },
          sourceRange: { start: 0, end: 8 },
          projection: {
            fragments: [
              { from: 1, to: 2, kind: "atomic" },
              { from: 2, to: 8, kind: "linear" },
            ],
          },
        },
      ],
    });
    expect(artifact(kinds.stageSynthesisOutputs)).toMatchObject({
      outputs: [
        {
          rawObservations: { observations: [{ evidence: [evidence] }] },
          output: {
            rawObservationsDigest:
              "sha256:5957ff014ef418b45e6282bd08aeab50fbeef12a14a611aa76620216f6c670df",
          },
        },
      ],
    });
  });

  it("言及のない観測・修復・統合の依頼文を固定する", async () => {
    await extract(await sceneSnapshot(prose("鐘が鳴る。")));
    expect(
      await Promise.all(
        send.mock.calls.map(([messages]) =>
          sha256Digest(JSON.stringify(messages)),
        ),
      ),
    ).toEqual([
      "sha256:45e6328f9547f2d9f1c2c131a0fbb4559f6a9c60c4b9aafb18ad56a30d9f4f7b",
      "sha256:dd928b8e00987a8271c556e161b8ae9f443785be2d4bb132cb62623ffc1cef41",
      "sha256:f70a3b840d737c5bab4cec68207696506dea0717e166309541e1a574d3518514",
    ]);
    expect(readScenes).not.toHaveBeenCalled();
    expect(readEntries).not.toHaveBeenCalled();
  });

  it("場面の言及は観測・修復・統合で同じ文字を使う", async () => {
    await extract(
      await sceneSnapshot(sceneBody([mention("塔", "scene"), "の鐘が鳴る。"])),
    );
    expect(prompts()).toHaveLength(3);
    for (const prompt of prompts()) expect(prompt).toContain("@塔の鐘が鳴る。");
  });

  describe("言及の送信", () => {
    const body = sceneBody([mention("楓"), "の鐘が鳴る。"]);
    beforeEach(() => {
      readEntries.mockResolvedValue([{ id: "item-maple", name: "梓" }]);
      visible.mockReset().mockResolvedValue({ ids: ["item-maple"] });
    });

    function checkAll(expected: string) {
      expect(prompts()).toHaveLength(3);
      for (const prompt of prompts()) {
        expect(prompt).toContain(expected);
        expect(prompt).not.toMatch(/楓|item-maple/u);
      }
    }
    const sentKind = "chronicle.sent-mentions@1";
    function sentRecords() {
      return finishPayloads().flatMap((task) =>
        (task.artifacts ?? [])
          .filter((a) => a.artifactKind === sentKind)
          .map(({ payloadJson }) => payloadJson),
      );
    }
    it("段の完了時に依頼ごとの送信文字だけを記録し、画面用の控えには残さない", async () => {
      readEntries.mockImplementation(async () => [
        { id: "item-maple", name: ["梓", "榊", "桂"][send.mock.calls.length] },
      ]);
      const snapshot = await sceneSnapshot(body);
      await extract(snapshot);
      const tasks = finishPayloads().filter((task) =>
        task.artifacts?.some((a) => a.artifactKind === sentKind),
      );
      expect(tasks).toHaveLength(2);
      const entry = (stageExecutionId: string, text: string) => ({
        stageExecutionId,
        documentRef: snapshot.documents[0]!.ref,
        start: 0,
        end: 2,
        text,
      });
      const receipts = tasks[0]!.chronicleStageReceipts!;
      const root = receipts.find(
        (r) => !r.stageExecution.parentStageExecutionId,
      )!;
      const repair = receipts.find(
        (r) => r.stageExecution.parentStageExecutionId,
      )!;
      const synthesis = tasks[1]!.chronicleStageReceipts![0]!;
      expect(sentRecords()).toEqual([
        {
          mentions: [
            entry(root.stageExecution.stageExecutionId, "@梓"),
            entry(repair.stageExecution.stageExecutionId, "@榊"),
          ],
        },
        { mentions: [entry(synthesis.stageExecution.stageExecutionId, "@桂")] },
      ]);
      expect(
        listInlineJsonArtifacts("run-bell", authority()).map(
          (a) => a.artifactKind,
        ),
      ).not.toContain(sentKind);
      expect(readEntries).toHaveBeenCalledTimes(5);
      expect(
        JSON.stringify([
          send.mock.calls,
          begin.mock.calls,
          tasks.map((task) => task.chronicleStageReceipts),
        ]),
      ).not.toContain(sentKind);
    });
    it.each([true, false])(
      "送信を停止したときは記録しない（表示可: %s）",
      async (allowed) => {
        if (!allowed) visible.mockResolvedValue({ ids: [] });
        blockAi.mockReturnValueOnce(true);
        await extract(await sceneSnapshot(body));
        expect(send).not.toHaveBeenCalled();
        expect(sentRecords()).toEqual([]);
      },
    );
    it("同じ文字なら記録を作らない", async () => {
      readEntries.mockResolvedValue([{ id: "item-maple", name: "楓" }]);
      await extract(await sceneSnapshot(body));
      expect(sentRecords()).toEqual([]);
    });
    it("同じ名前で文の切れ目だけが変わるときは空の並びを記録する", async () => {
      readEntries.mockResolvedValue([{ id: "item-maple", name: "楓。葉" }]);
      await extract(
        await sceneSnapshot(sceneBody([mention("楓。葉"), "の鐘が鳴る。"])),
      );
      expect(sentRecords()).toEqual([{ mentions: [] }, { mentions: [] }]);
    });
    it("名前の符号位置数・制御文字・単独サロゲートで送信文字を決める", async () => {
      const snapshot = await sceneSnapshot(body);
      const document = snapshot.documents[0]!;
      const view = await buildNarrativeSourceView({
        ref: "S0001",
        document,
        documentRange: { start: 0, end: document.canonical.text.length },
      });
      const prepare = await createMentionSendText("project-a", snapshot, [
        view,
      ]);
      for (const { name, valid } of [
        ...cases.names,
        ...cases.invalidUtf16.map((units) => ({
          name: String.fromCharCode(...units),
          valid: false,
        })),
      ]) {
        readEntries.mockResolvedValue([{ id: "item-maple", name }]);
        expect(
          await prepare!([{ sourceRef: view.ref, text: view.text, offset: 0 }]),
        ).toEqual([`${valid ? `@${name}` : ""}の鐘が鳴る。`]);
      }
    });
    it("名前を引けない言及は空文字で送る", async () => {
      visible.mockResolvedValue({ ids: [] });
      await extract(await sceneSnapshot(body));
      checkAll("の鐘が鳴る。");
      expect(prompts().join("")).not.toContain("梓");
    });
    it("言及は今の名前で送る", async () => {
      await extract(await sceneSnapshot(body));
      checkAll("@梓の鐘が鳴る。");
      expect(readEntries).toHaveBeenCalledTimes(5);
      for (const args of readEntries.mock.calls)
        expect(args).toEqual(["project-a", ["item-maple"]]);
    });
    it("保存した写しから再開して言及を判定する", async () => {
      const snapshot = await sceneSnapshot(body, prose("夕方。"));
      send.mockRejectedValueOnce(new Error("中断"));
      await expect(extract(snapshot)).rejects.toThrow("中断");
      const prefix = captureDurablePrefix(
        createRunMock.mock.calls[0]![0],
        "run-bell",
      );
      installResumeMocks(
        prefix,
        "run-bell",
        artifactsForTaskKinds(prefix, SNAPSHOT_AND_WINDOW_PLAN_COMPLETED),
        SNAPSHOT_AND_WINDOW_PLAN_COMPLETED,
      );
      readEntries.mockResolvedValue([{ id: "item-maple", name: "榊" }]);
      await runChronicleExtractionCoordinator(
        {
          ...request("run-bell", true),
          specDigest: coordinatorContractDigest(prefix),
        },
        { useAi: true, createId: createIdFactory("resume") },
      );
      expect(prompts().filter((p) => p.includes("@榊の鐘"))).toHaveLength(3);
      expect(prompts().join("")).not.toMatch(/楓|梓/u);
    });
    it("修復と次の窓と統合で判定を更新する", async () => {
      send.mockImplementationOnce(async () => {
        visible.mockResolvedValue({ ids: [] });
        return { text: "{}" };
      });
      await extract(await sceneSnapshot(body, body));
      expect(prompts()[0]).toContain("@梓");
      expect(prompts().slice(1).join("")).not.toMatch(/楓|梓/u);
      expect(visible.mock.calls.map(([, o]) => o.sceneId).slice(0, 7)).toEqual([
        "scene-one",
        "scene-two",
        "scene-one",
        "scene-one",
        "scene-two",
        "scene-two",
        "scene-one",
      ]);
    });
    it("一場面で対象外なら段全体で空文字にする", async () => {
      visible.mockImplementation(async (_, { sceneId }) => ({
        ids: sceneId === "scene-two" ? [] : ["item-maple"],
      }));
      await extract(await sceneSnapshot(body, prose("朝。")));
      expect(prompts().join("")).not.toMatch(/楓|梓/u);
    });
    it.each(["版", "本文", "行なし"])(
      "一致しない場面だけ言及を空文字にする（%s）",
      async (mode) => {
        const first = sceneBody([
          mention("森", "scene"),
          mention("楓"),
          "へ。",
        ]);
        const snapshot = await sceneSnapshot(first, body);
        readScenes.mockResolvedValue([
          ...(mode === "行なし"
            ? []
            : [
                {
                  nodeId: "scene-one",
                  version: mode === "版" ? 2 : 1,
                  content: mode === "本文" ? body : first,
                },
              ]),
          { nodeId: "scene-two", version: 1, content: body },
        ]);
        await extract(snapshot);
        expect(prompts()[0]).toContain('"text":"へ。"');
        expect(prompts().join("")).not.toMatch(/森|楓/u);
        expect(prompts().filter((p) => p.includes("@梓の鐘"))).toHaveLength(3);
      },
    );
    it.each(["判定", "場面", "項目"])(
      "%sの読み取りが失敗しても抽出を終える",
      async (mode) => {
        const snapshot = await sceneSnapshot(body);
        (mode === "判定"
          ? visible
          : mode === "場面"
            ? readScenes
            : readEntries
        ).mockRejectedValue(new Error("読み取り失敗"));
        await extract(snapshot);
        checkAll("の鐘が鳴る。");
        expect(prompts().join("")).not.toContain("梓");
      },
    );
    it("言及だけの文が空になれば ID を付けず、選択は修復でも断る", async () => {
      visible.mockResolvedValue({ ids: [] });
      let first = "";
      send.mockImplementation(async (messages) => {
        const id = messages
          .at(-1)
          .content.match(/"evidenceRef":"([^"]+)"/u)?.[1];
        if (!id) throw new Error("文の ID がありません");
        first = id.replace(/-\d+$/u, "-001");
        return { text: observationReply(first) };
      });
      await expect(
        extract(
          await sceneSnapshot(sceneBody([mention("楓")], ["鐘が鳴る。"])),
        ),
      ).rejects.toThrow(/CITATION_ID/u);
      expect(prompts()).toHaveLength(2);
      expect(prompts()[0]).not.toContain(first);
      expect(
        prompts()[1]!.split("structured-repair-citation:broken-response")[0],
      ).not.toContain(first);
      expect(prompts()[1]).toContain('"text":""}');
    });
    it("修復の直前に窓が空になったら送らずに進む", async () => {
      send.mockImplementationOnce(async () => {
        visible.mockResolvedValue({ ids: [] });
        return { text: "{}" };
      });
      const result = await extract(
        await sceneSnapshot(sceneBody([mention("楓")])),
      );
      expect(result.proposals).toHaveLength(0);
      expect(send).toHaveBeenCalledTimes(1);
      expect(skip).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          reason: "narrative-observation-preflight-empty",
        }),
      );
    });
    it("修復と統合の直前に読み直した名前を使う", async () => {
      readEntries.mockImplementation(async () => [
        { id: "item-maple", name: ["梓", "榊", "桂"][send.mock.calls.length] },
      ]);
      await extract(await sceneSnapshot(body));
      expect(prompts().map((p) => p.match(/@[梓榊桂]/u)?.[0])).toEqual([
        "@梓",
        "@榊",
        "@桂",
      ]);
    });
    it.each([false, true])(
      "空になった窓は 0 件で進む（次の窓あり: %s）",
      async (more) => {
        visible.mockResolvedValue({ ids: [] });
        const result = await extract(
          await sceneSnapshot(
            sceneBody([mention("楓")]),
            ...(more ? [prose("鐘が鳴る。")] : []),
          ),
        );
        expect(send).toHaveBeenCalledTimes(more ? 3 : 0);
        expect(sentRecords()).toEqual([
          {
            mentions: [
              {
                stageExecutionId: expect.any(String),
                documentRef: expect.any(String),
                start: 0,
                end: 2,
                text: "",
              },
            ],
          },
        ]);
        expect(result.proposals).toHaveLength(more ? 1 : 0);
        expect(skip).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            reason: "narrative-observation-preflight-empty",
          }),
        );
        expect(begin.mock.calls[0]![0].request.messages[0].content).toContain(
          '"text":""}',
        );
        expect(
          finishPayloads()
            .flatMap((p) => p.chronicleStageReceipts ?? [])
            .filter((r) => r.terminalStatus === "skipped"),
        ).toHaveLength(1);
      },
    );
    it("文の境界をまたぐ言及は先頭側に一度だけ書く", async () => {
      await extract(
        await sceneSnapshot(
          sceneBody([mention("楓。葉", "codex"), "の鐘が鳴る。"]),
        ),
      );
      for (const p of prompts()) {
        expect(p.match(/@梓/gu)).toHaveLength(1);
        expect(p).not.toMatch(/楓|葉/u);
      }
    });
    it("旧方式の繰り返す引用は全位置で同じ送信文になる時だけ使う", async () => {
      const snapshot = await sceneSnapshot(
        sceneBody([mention("楓"), "「はい」「はい」", mention("楓"), "楓"]),
        prose("「はい」「はい」"),
      );
      const views = await Promise.all(
        snapshot.documents.map((document, i) =>
          buildNarrativeSourceView({
            ref: `S000${i + 1}`,
            document,
            documentRange: { start: 0, end: document.canonical.text.length },
          }),
        ),
      );
      const prepare = await createMentionSendText("project-a", snapshot, views);
      expect(
        await prepare!([
          { sourceRef: "S0002", text: "「はい」" },
          { sourceRef: "S0001", text: "「はい」" },
          { sourceRef: "S0001", text: "@楓" },
          { sourceRef: "S0001", text: "楓" },
          { sourceRef: "S0001", text: "別の文" },
          { sourceRef: "S0002", text: "別の文" },
          { sourceRef: "S0003", text: "別の文" },
        ]),
      ).toEqual(["「はい」", "「はい」", "@梓", "", "", "別の文", ""]);
    });

    it("旧方式の本文でも言及を今の名前で送る", async () => {
      const snapshot = await sceneSnapshot(body);
      send.mockResolvedValue({ text: '{"observations":[]}' });
      await runChronicleExtractionCoordinator(
        {
          ...request("legacy"),
          sceneIds: ["scene-one"],
          evidenceMode: "legacy-v1",
        },
        { useAi: true, buildSnapshot: snapshotBuild(snapshot) },
      );
      expect(prompts()[0]).toContain("@梓の鐘が鳴る。");
    });
  });

  it("defaults AI runs to citation-ID, binds exactly one window, and persists the companion", async () => {
    const snapshot = await fixtureSnapshot("snapshot-citation-fresh");
    const observationCalls: Array<{
      readonly windowId: string;
      readonly bindingDigest: string;
      readonly bindingWindowCount: number;
      readonly bindingCatalog: unknown;
      readonly bindingSnapshot: unknown;
    }> = [];

    const result = await runChronicleExtractionCoordinator(
      request("run-citation-fresh"),
      {
        useAi: true,
        createId: createIdFactory("fresh"),
        buildSnapshot: snapshotBuild(snapshot),
        observeWithAi: idObserver(observationCalls),
        synthesizeWithAi: successfulSynthesizer(),
      },
    );

    expect(result.runId).toBe("run-citation-fresh");
    expect(observationCalls).toHaveLength(snapshot.documents.length);
    expect(
      observationCalls.every((call) => call.bindingWindowCount === 1),
    ).toBe(true);
    expect(
      new Set(observationCalls.map((call) => call.bindingDigest)).size,
    ).toBe(1);
    expect(getEvidenceSpanCatalogBuildExpectedEntriesCountForTests()).toBe(1);

    const createPayload = createRunMock.mock.calls[0]?.[0] as
      | CreateRunPayload
      | undefined;
    expect(createPayload?.coverageJson).toMatchObject({
      mode: "complete",
      evidenceMode: CITATION_ID_OBSERVATION_EVIDENCE_MODE,
      evidenceCatalogDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    });
    const snapshotFinish = finishPayloads().find((payload) =>
      payload.artifacts?.some(
        (artifact) =>
          artifact.artifactKind === CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot,
      ),
    );
    const snapshotInput = snapshotFinish?.artifacts?.find(
      (artifact) =>
        artifact.artifactKind === CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot,
    );
    const snapshotPayload = snapshotInput?.payloadJson;
    const companion = snapshotPayload?.evidence;
    expect(companion).toMatchObject({
      kind: "chronicle.snapshot-evidence-companion@1",
      version: 1,
      mode: CITATION_ID_OBSERVATION_EVIDENCE_MODE,
      snapshotDigest: snapshot.digest,
      snapshotArtifactDigest: snapshot.artifactDigest,
      catalogDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      catalog: expect.objectContaining({
        kind: "narrative-evidence-span-catalog",
        version: 1,
      }),
    });
    if (
      !companion ||
      typeof companion !== "object" ||
      Array.isArray(companion)
    ) {
      throw new Error("citation companion was not persisted");
    }
    const typedCompanion = companion as {
      readonly catalogDigest?: unknown;
      readonly catalog?: { readonly digest?: unknown };
    };
    expect(typedCompanion.catalogDigest).toBe(typedCompanion.catalog?.digest);
    expect(createPayload?.coverageJson?.evidenceCatalogDigest).toBe(
      typedCompanion.catalogDigest,
    );
    expect(snapshotFinish?.outputJson).toMatchObject({
      snapshotDigest: snapshot.digest,
      corpusPayloadDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    });
    const observationFinish = finishPayloads().find((payload) =>
      payload.artifacts?.some(
        (artifact) =>
          artifact.artifactKind ===
          CHRONICLE_EXTRACT_ARTIFACT_KINDS.observations,
      ),
    );
    expect(observationFinish?.outputJson).toEqual({ observationCount: 2 });
  });

  it("cold-resumes with observation pending and shares one catalog capture across windows", async () => {
    const snapshot = await fixtureSnapshot("snapshot-citation-resume");
    const prefix = await createInterruptedIdRun(
      snapshot,
      "run-citation-resume",
    );
    const originalSnapshot = snapshotArtifact(prefix);
    const originalPayload = originalSnapshot.payloadJson;
    if (!originalPayload) throw new Error("snapshot payload is missing");
    const originalCompanion = originalPayload.evidence;
    if (!originalCompanion || typeof originalCompanion !== "object") {
      throw new Error("snapshot companion is missing");
    }

    installResumeMocks(
      prefix,
      "run-citation-resume",
      artifactsForTaskKinds(prefix, SNAPSHOT_AND_WINDOW_PLAN_COMPLETED),
      SNAPSHOT_AND_WINDOW_PLAN_COMPLETED,
    );
    resetEvidenceSpanCatalogInstrumentationForTests();
    const buildSnapshot = vi.fn(async () => {
      throw new Error("resume must not rebuild a live snapshot");
    });
    const observationCalls: Array<{
      readonly windowId: string;
      readonly bindingDigest: string;
      readonly bindingWindowCount: number;
      readonly bindingCatalog: unknown;
      readonly bindingSnapshot: unknown;
    }> = [];
    const resumed = await runChronicleExtractionCoordinator(
      {
        ...request("run-citation-resume", true),
        specDigest: coordinatorContractDigest(prefix),
      },
      {
        useAi: true,
        createId: createIdFactory("resume"),
        buildSnapshot,
        observeWithAi: idObserver(observationCalls),
        synthesizeWithAi: successfulSynthesizer(),
      },
    );

    expect(resumed.runId).toBe("run-citation-resume");
    expect(buildSnapshot).not.toHaveBeenCalled();
    expect(createRunMock).not.toHaveBeenCalled();
    expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1);
    expect(observationCalls).toHaveLength(snapshot.documents.length);
    expect(
      observationCalls.every((call) => call.bindingWindowCount === 1),
    ).toBe(true);
    expect(
      new Set(observationCalls.map((call) => call.bindingCatalog)).size,
    ).toBe(1);
    expect(
      new Set(observationCalls.map((call) => call.bindingSnapshot)).size,
    ).toBe(1);
    expect(getEvidenceSpanCatalogBuildExpectedEntriesCountForTests()).toBe(1);
    expect(originalCompanion).toMatchObject({
      mode: CITATION_ID_OBSERVATION_EVIDENCE_MODE,
    });
    const resumeClaims = claimMock.mock.calls.map(
      ([payload]) =>
        (payload as { taskKinds?: readonly string[] }).taskKinds?.[0],
    );
    expect(resumeClaims).toEqual([
      CHRONICLE_EXTRACT_TASK_KINDS.observe,
      CHRONICLE_EXTRACT_TASK_KINDS.resolveEvidence,
      CHRONICLE_EXTRACT_TASK_KINDS.mergeObservations,
      CHRONICLE_EXTRACT_TASK_KINDS.cluster,
      CHRONICLE_EXTRACT_TASK_KINDS.synthesize,
      CHRONICLE_EXTRACT_TASK_KINDS.matchExisting,
      CHRONICLE_EXTRACT_TASK_KINDS.planProposals,
    ]);
  });

  it("rejects app-like cold resume when an ID coverage marker has no companion", async () => {
    const snapshot = await fixtureSnapshot(
      "snapshot-citation-missing-companion",
    );
    const prefix = await createInterruptedIdRun(
      snapshot,
      "run-citation-missing-companion",
    );
    const artifacts = prefix.artifacts.map((artifact) => {
      if (
        artifact.artifactKind !== CHRONICLE_EXTRACT_ARTIFACT_KINDS.snapshot ||
        !artifact.payloadJson
      ) {
        return artifact;
      }
      const payload = cloneJson(artifact.payloadJson);
      const { evidence: _evidence, ...withoutEvidence } = payload;
      return { ...artifact, payloadJson: withoutEvidence };
    });
    installResumeMocks(prefix, "run-citation-missing-companion", artifacts);

    await expect(
      runChronicleExtractionCoordinator(
        {
          ...request("run-citation-missing-companion", true),
          specDigest: coordinatorContractDigest(prefix),
        },
        {
          useAi: true,
          createId: createIdFactory("missing-companion"),
          buildSnapshot: vi.fn(async () => {
            throw new Error("resume must not rebuild a live snapshot");
          }),
          observeWithAi: async () => {
            throw new Error("missing companion must reject before observe");
          },
          synthesizeWithAi: successfulSynthesizer(),
        },
      ),
    ).rejects.toThrow(/NEX_CHRONICLE_RESUME_EVIDENCE_COMPANION_MISSING/u);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "stale catalog entry",
      mutate: (evidence: Record<string, unknown>) => {
        const catalog = cloneJson(evidence.catalog) as Record<string, unknown>;
        const entries = Array.isArray(catalog.entries)
          ? [...catalog.entries]
          : [];
        const first = entries[0];
        if (!first || typeof first !== "object") {
          throw new Error("catalog fixture entry is missing");
        }
        entries[0] = { ...(first as Record<string, unknown>), quote: "改竄" };
        return { ...evidence, catalog: { ...catalog, entries } };
      },
      error: /NEX_CHRONICLE_RESUME_EVIDENCE_CATALOG_INVALID/u,
    },
    {
      label: "tampered catalog digest",
      mutate: (evidence: Record<string, unknown>) => ({
        ...evidence,
        catalogDigest: `sha256:${"b".repeat(64)}`,
      }),
      error: /NEX_CHRONICLE_RESUME_EVIDENCE_(?:COMPANION|CATALOG)/u,
    },
    {
      label: "unknown companion mode",
      mutate: (evidence: Record<string, unknown>) => ({
        ...evidence,
        mode: "citation-id-v3",
      }),
      error: /NEX_CHRONICLE_RESUME_EVIDENCE_COMPANION_MISMATCH/u,
    },
    {
      label: "unknown companion version",
      mutate: (evidence: Record<string, unknown>) => ({
        ...evidence,
        version: 99,
      }),
      error: /NEX_CHRONICLE_RESUME_EVIDENCE_COMPANION_MISMATCH/u,
    },
  ])(
    "rejects $label before any resumed provider dispatch",
    async ({ mutate, error }) => {
      const snapshot = await fixtureSnapshot(
        `snapshot-citation-${String(mutate)}`,
      );
      const runId = "run-citation-tamper";
      const prefix = await createInterruptedIdRun(snapshot, runId);
      const artifacts = tamperSnapshotArtifact(prefix, mutate);
      installResumeMocks(prefix, runId, artifacts);

      await expect(
        runChronicleExtractionCoordinator(
          {
            ...request(runId, true),
            specDigest: coordinatorContractDigest(prefix),
          },
          {
            useAi: true,
            createId: createIdFactory("tampered"),
            buildSnapshot: vi.fn(async () => {
              throw new Error("tampered resume must not rebuild snapshot");
            }),
            observeWithAi: async () => {
              throw new Error("tampered companion must reject before observe");
            },
            synthesizeWithAi: successfulSynthesizer(),
          },
        ),
      ).rejects.toThrow(error);
      expect(claimMock).not.toHaveBeenCalled();
    },
  );

  it("plans a long newline-free paragraph so every catalog entry is visible in some window", async () => {
    const snapshot = await longParagraphSnapshot(
      "snapshot-citation-long-paragraph",
    );
    const observationCalls: Array<{
      readonly windowId: string;
      readonly bindingDigest: string;
      readonly bindingWindowCount: number;
      readonly bindingCatalog: unknown;
      readonly bindingSnapshot: unknown;
    }> = [];

    const result = await runChronicleExtractionCoordinator(
      request("run-citation-long-paragraph"),
      {
        useAi: true,
        createId: createIdFactory("long-paragraph"),
        buildSnapshot: snapshotBuild(snapshot),
        observeWithAi: idObserver(observationCalls),
        synthesizeWithAi: successfulSynthesizer(),
      },
    );

    expect(result.runId).toBe("run-citation-long-paragraph");
    // 13k chars over a 6000-char owned budget: 3 windows, none dropped.
    expect(observationCalls.length).toBeGreaterThan(1);
    // Both the run-creation plan and the source.window-plan@1 task plan carry
    // the sealed catalog, so they cannot diverge from the sealed source views.
    expect(planExtractionWindowsMock).toHaveBeenCalledTimes(2);
    for (const call of planExtractionWindowsMock.mock.calls) {
      expect(call[1]).toMatchObject({
        evidenceCatalog: expect.objectContaining({
          kind: "narrative-evidence-span-catalog",
        }),
      });
    }
  });

  it("re-plans a long paragraph on cold resume from the persisted catalog without a coverage failure", async () => {
    const snapshot = await longParagraphSnapshot(
      "snapshot-citation-long-paragraph-resume",
    );
    const prefix = await createInterruptedIdRun(
      snapshot,
      "run-citation-long-paragraph-resume",
    );
    const originalPlan = prefix.artifacts.find(
      (artifact) =>
        artifact.artifactKind === CHRONICLE_EXTRACT_ARTIFACT_KINDS.windowPlan,
    )?.payloadJson;
    if (!originalPlan) throw new Error("original window plan is missing");

    // Only the snapshot task is durable, so the resume re-runs
    // source.window-plan@1 from the companion's persisted catalog.
    const snapshotOnly = new Set([CHRONICLE_EXTRACT_TASK_KINDS.snapshot]);
    installResumeMocks(
      prefix,
      "run-citation-long-paragraph-resume",
      artifactsForTaskKinds(prefix, snapshotOnly),
      snapshotOnly,
    );
    planExtractionWindowsMock.mockClear();
    const buildSnapshot = vi.fn(async () => {
      throw new Error("resume must not rebuild a live snapshot");
    });
    const observationCalls: Array<{
      readonly windowId: string;
      readonly bindingDigest: string;
      readonly bindingWindowCount: number;
      readonly bindingCatalog: unknown;
      readonly bindingSnapshot: unknown;
    }> = [];

    const resumed = await runChronicleExtractionCoordinator(
      {
        ...request("run-citation-long-paragraph-resume", true),
        specDigest: coordinatorContractDigest(prefix),
      },
      {
        useAi: true,
        createId: createIdFactory("long-paragraph-resume"),
        buildSnapshot,
        observeWithAi: idObserver(observationCalls),
        synthesizeWithAi: successfulSynthesizer(),
      },
    );

    expect(resumed.runId).toBe("run-citation-long-paragraph-resume");
    expect(buildSnapshot).not.toHaveBeenCalled();
    expect(planExtractionWindowsMock).toHaveBeenCalledTimes(1);
    expect(planExtractionWindowsMock.mock.calls[0]?.[1]).toMatchObject({
      evidenceCatalog: expect.objectContaining({
        kind: "narrative-evidence-span-catalog",
      }),
    });
    const resumedPlan = finishPayloads()
      .flatMap((payload) => payload.artifacts ?? [])
      .find(
        (artifact) =>
          artifact.artifactKind === CHRONICLE_EXTRACT_ARTIFACT_KINDS.windowPlan,
      )?.payloadJson;
    expect(resumedPlan).toEqual(originalPlan);
    expect(observationCalls.length).toBeGreaterThan(1);
  });

  it("rejects an evidence coverage hole before the first observer dispatch", async () => {
    const snapshot = await fixtureSnapshot("snapshot-citation-coverage-hole");
    planExtractionWindowsMock.mockImplementationOnce(() => ({ windows: [] }));
    const observeWithAi = vi.fn(async () => {
      throw new Error("coverage hole must reject before provider dispatch");
    });

    await expect(
      runChronicleExtractionCoordinator(request("run-citation-coverage-hole"), {
        useAi: true,
        createId: createIdFactory("coverage-hole"),
        buildSnapshot: snapshotBuild(snapshot),
        observeWithAi,
        synthesizeWithAi: successfulSynthesizer(),
      }),
    ).rejects.toThrow(/Evidence span catalog coverage hole/u);
    expect(observeWithAi).not.toHaveBeenCalled();
    expect(createRunMock).not.toHaveBeenCalled();
  });
});
