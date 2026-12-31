// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  listEvents: vi.fn(),
}));
vi.mock("./api", () => apiMocks);

const extractionMocks = vi.hoisted(() => ({
  USE_NARRATIVE_EXTRACTION_RUN: true,
  discardChronicleTaskResumeCandidate: vi.fn(),
  discoverChronicleTaskResumeCandidates: vi.fn().mockResolvedValue([]),
  startChronicleExtraction: vi.fn(),
  resumeChronicleExtraction: vi.fn(),
  applyChronicleExtractionReview: vi.fn(),
  restoreChronicleExtractionReview: vi.fn().mockResolvedValue(null),
}));
vi.mock("./extractEventsApi", () => extractionMocks);

const coordinator = vi.hoisted(() => vi.fn());
const reviewForeshadows = vi.hoisted(() => vi.fn());
vi.mock("@/application/narrative-extraction/extractionCoordinator", () => ({
  runChronicleExtractionCoordinator: coordinator,
}));
vi.mock("@/application/narrative-extraction/chronicleForeshadowReview", () => ({
  reviewChronicleForeshadows: reviewForeshadows,
}));
vi.mock("@/application/narrative-extraction/artifactRepository", () => ({
  loadInlineJsonArtifact: async () => null,
}));
vi.mock("@/application/narrative-extraction/d4ForeshadowReview", { spy: true });
const discardUnreadable = vi.hoisted(() => vi.fn());
const readBundle = vi.hoisted(() => vi.fn());
vi.mock("@/application/narrative-extraction/nativeApi", () => ({
  narrativeExtractionGetRunReviewBundle: readBundle,
  narrativeExtractionDiscardUnreadableD4Proposal: discardUnreadable,
}));
vi.mock("@/application/narrative-extraction/runRepository", () => ({
  getRun: async () => ({ run: { status: "completed", coverageJson: {} } }),
}));

const editorMocks = vi.hoisted(() => ({
  saveScene: vi.fn(),
}));
vi.mock("@/features/editor/editorSaveRegistry", () => editorMocks);

const treeApiMocks = vi.hoisted(() => ({
  loadSceneContents: vi.fn(),
  listNodes: vi.fn(),
  loadProjectNarrativeSourceRows: vi.fn(),
}));
vi.mock("@/features/tree/api", () => treeApiMocks);

const sceneLengthMocks = vi.hoisted(() => ({ measure: vi.fn() }));
vi.mock(
  "@/application/narrative-extraction/sceneBodyLength",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/sceneBodyLength")
    >()),
    measureSceneCanonicalBodyLength: sceneLengthMocks.measure,
  }),
);

const sameSceneMocks = vi.hoisted(() => ({ read: vi.fn() }));
const refreshChronicleReview = vi.hoisted(() =>
  vi.fn().mockResolvedValue("applied"),
);
const approveMock = vi.hoisted(() => vi.fn());
const retryApply = vi.hoisted(() => vi.fn());
const readOrder = vi.hoisted(() => vi.fn());
vi.mock("./extraction/chronicleProposalActions", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./extraction/chronicleProposalActions")
  >()),
  approveAndApplyChronicleProposal: approveMock,
  getChronicleProposalActionTarget: async () => ({
    kind: "target",
    target: { proposal: { existingEvents: [] } },
  }),
  retryChronicleProposalApply: retryApply,
  getChronicleProposalApplyOrder: readOrder,
}));
vi.mock("./chronicleExtractionApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chronicleExtractionApi")>()),
  hasApprovedUnappliedProposalForScene: sameSceneMocks.read,
  refreshChronicleReview,
}));

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMocks }));

// 取り込みの有効化の試験。policy の 2 command（get と set）だけを横取りし、他の command は
// 元の invoke へ流す。既定の get は manual-apply（フッターに出ない）にし、既存の試験は変えない。
type PolicyReply =
  | Record<string, unknown>
  | Promise<Record<string, unknown>>
  | Error;
const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  actual: undefined as
    | undefined
    | ((command: string, args?: Record<string, unknown>) => Promise<unknown>),
}));
const policyReplies = vi.hoisted(() => ({
  get: [] as PolicyReply[],
  set: [] as PolicyReply[],
}));
vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  tauriMocks.actual = actual.invoke as unknown as (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
  return { ...actual, invoke: tauriMocks.invoke };
});

function policyPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    runtimeMode: "manual-apply",
    effectiveMode: "manual-apply",
    maintenanceEnabled: false,
    maintenancePreviewAllowed: false,
    genericImportEnabled: false,
    backgroundAiEnabled: false,
    version: 1,
    ...overrides,
  };
}

function answerPolicy(
  queue: PolicyReply[],
  fallback: PolicyReply,
): Promise<unknown> {
  const reply = queue.shift() ?? fallback;
  if (reply instanceof Error) return Promise.reject(reply);
  return Promise.resolve(reply);
}

beforeEach(() => {
  policyReplies.get.length = 0;
  policyReplies.set.length = 0;
  tauriMocks.invoke.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      if (command === "narrative_runtime_policy_get") {
        return answerPolicy(policyReplies.get, policyPayload());
      }
      if (command === "narrative_runtime_policy_set") {
        return answerPolicy(
          policyReplies.set,
          new Error("unexpected narrative_runtime_policy_set"),
        );
      }
      return tauriMocks.actual
        ? tauriMocks.actual(command, args)
        : Promise.reject(new Error(`unmocked invoke: ${command}`));
    },
  );
});

import { changeUiLanguage } from "@/lib/i18n";
import { ChronicleExtractDialog } from "./ChronicleExtractDialog";
import type { ChronicleProposalActionRef } from "./extraction/chronicleProposalActions";
import { chronicleCurrentSceneOptionValue } from "./chronicleExtractScene";
import type { D4GateReason } from "@/application/narrative-extraction/aiTasks/d4SendContract";
import { SceneBodyLengthError } from "@/application/narrative-extraction/sceneBodyLength";
import { saveForeshadowReview } from "@/application/narrative-extraction/d4ForeshadowReview";
import type { ChronicleScope } from "./chronicleScope";
import {
  resetChronicleExtractionStoreForTests,
  useChronicleExtractionStore,
  buildProposalSafetyFlags,
  type ChronicleReviewProposal,
} from "./chronicleExtractionStore";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { _resetMutationAuthorityForTests } from "@/features/concurrency/mutationAuthority";
import type { ChronicleTaskResumeCandidate } from "@/application/narrative-extraction/nativeApi";

const SCOPE_A: ChronicleScope = {
  workspacePath: "/workspace-a",
  openRevision: 1,
  projectId: "project-a",
};
const SCOPE_B: ChronicleScope = {
  workspacePath: "/workspace-b",
  openRevision: 2,
  projectId: "project-b",
};

const CHRONICLE_TASK_CHAIN = [
  "source.snapshot@1",
  "source.window-plan@1",
  "chronicle.observe-events@1",
  "evidence.resolve@1",
  "chronicle.merge-local-observations@1",
  "chronicle.cluster-event-observations@1",
  "chronicle.synthesize-event@1",
  "chronicle.match-existing-events@1",
  "chronicle.plan-proposals@1",
] as const;

function recoveryCandidate(
  runId: string,
  availability: ChronicleTaskResumeCandidate["availability"] = "ready",
): ChronicleTaskResumeCandidate {
  const catalogDigest = `sha256:${"a".repeat(64)}`;
  const coordinatorContractDigest = `sha256:${"b".repeat(64)}`;
  return {
    runId,
    projectId: SCOPE_A.projectId,
    status: "running",
    scopeJson: { folderId: "folder-a", sceneIds: ["scene-a"] },
    specJson: {
      kind: "chronicle.extract.run-spec@2",
      domain: "chronicle",
      version: 2,
      taskChain: [...CHRONICLE_TASK_CHAIN],
      executionMode: "deterministic-fallback",
      existingEventsCatalogDigest: catalogDigest,
      coordinatorContractDigest,
    },
    runSpecDigest: `sha256:${"c".repeat(64)}`,
    snapshotDigest: `sha256:${"d".repeat(64)}`,
    catalogDigest,
    executionMode: "deterministic-fallback",
    coordinatorContractDigest,
    completedTaskKinds: [...CHRONICLE_TASK_CHAIN.slice(0, 6)],
    nextTask: {
      taskId: `task:${runId}`,
      taskKind: "chronicle.synthesize-event@1",
      status: availability === "lease-held" ? "running" : "queued",
      leaseExpiresAt:
        availability === "lease-held" ? "2099-01-01T00:00:00.000Z" : null,
    },
    availability,
    blockedCode:
      availability === "blocked" ? "NEX_CHRONICLE_RESUME_BLOCKED" : null,
    language: "ja",
    existingEventsCatalog: {
      kind: "chronicle.existing-events-catalog@1",
      events: [],
    },
    createdAt: "2026-08-10T00:00:00.000Z",
    startedAt: "2026-08-10T00:00:01.000Z",
  };
}

function node(
  id: string,
  nodeType: "folder" | "scene",
  parentId: string | null,
): TreeNodeData {
  return {
    id,
    projectId: "project-a",
    parentId,
    nodeType,
    title: id,
    synopsis: null,
    intent: null,
    sortOrder: id,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
  };
}

function publishScope(scope: ChronicleScope): void {
  useProjectStore.setState({ currentProjectId: scope.projectId });
  useWorkspaceStore.setState({
    activeWorkspaceId:
      scope.projectId === "project-a" ? "workspace-a-id" : "workspace-b-id",
    activeWorkspacePath: scope.workspacePath,
    workspaceOpenRevision: scope.openRevision,
    workspaceSwitchInProgress: false,
    workspaceHydrated: true,
  });
  setCurrentWorkspaceIdentity({
    path: scope.workspacePath,
    openRevision: scope.openRevision,
  });
}

function seedProjection(
  overrides: Partial<ChronicleReviewProposal> = {},
): void {
  const proposal: ChronicleReviewProposal = {
    proposalId: "proposal-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "approved",
    applicability: "applicable",
    displayTitle: "抽出候補",
    payload: {
      eventId: "event-1",
      title: "抽出候補",
      note: null,
      actuality: "actual",
      significance: "major",
      evidenceAnchorIds: ["anchor-1"],
      evidenceDocumentRefs: ["doc-1"],
      disclosure: { secret: false, revealDocumentRef: "doc-1" },
      unresolvedMetadata: {
        participantSurfaces: [],
        locationSurface: null,
        temporalExpressions: [],
      },
    },
    plannedTitle: "抽出候補",
    plannedMatch: { status: "none" },
    match: { status: "none" },
    evidence: [
      {
        anchorId: "anchor-1",
        quote: "本文",
        documentRef: "doc-1",
        sceneId: "scene-a",
        method: "exact",
      },
    ],
    safety: buildProposalSafetyFlags({
      match: { status: "none" },
      actuality: "actual",
      evidenceMethods: ["exact"],
    }),
    probableDuplicateChoice: null,
    redecide: null,
    ...overrides,
    application: overrides.application ?? null,
  };
  useChronicleExtractionStore.getState().setProjection({
    runId: "run-1",
    projectId: SCOPE_A.projectId,
    workspacePath: SCOPE_A.workspacePath,
    openRevision: SCOPE_A.openRevision,
    proposalSetId: "proposal-set-1",
    status: "completed",
    coverage: {
      mode: "complete",
      windowCount: 1,
      completedWindows: 1,
      gaps: [],
    },
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
    proposals: [proposal],
  });
}

async function analyze(): Promise<void> {
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: "folder-a" },
  });
  fireEvent.click(screen.getByRole("button", { name: "解析" }));
  await waitFor(() =>
    expect(extractionMocks.startChronicleExtraction).toHaveBeenCalled(),
  );
}

describe("ChronicleExtractDialog run-path cutover", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetMutationAuthorityForTests();
    resetChronicleExtractionStoreForTests();
    publishScope(SCOPE_A);
    useTreeStore.setState({
      activeSceneId: "",
      nodes: [
        node("folder-a", "folder", null),
        node("scene-a", "scene", "folder-a"),
      ],
    });
    apiMocks.listEvents.mockResolvedValue([]);
    treeApiMocks.loadSceneContents.mockResolvedValue(
      new Map([
        [
          "scene-a",
          JSON.stringify({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "本文" }],
              },
            ],
          }),
        ],
      ]),
    );
    extractionMocks.startChronicleExtraction.mockImplementation(async () => {
      seedProjection();
      return { runId: "run-1" };
    });
    extractionMocks.discoverChronicleTaskResumeCandidates.mockReset();
    extractionMocks.discoverChronicleTaskResumeCandidates.mockResolvedValue([]);
    extractionMocks.discardChronicleTaskResumeCandidate.mockReset();
    extractionMocks.discardChronicleTaskResumeCandidate.mockResolvedValue({
      runId: "run-discarded",
    });
    extractionMocks.resumeChronicleExtraction.mockReset();
    extractionMocks.applyChronicleExtractionReview.mockResolvedValue(1);
    extractionMocks.restoreChronicleExtractionReview.mockResolvedValue(null);
  });

  it("作品全体の承認が外れた提案の入口は、結果が無くても押せる", async () => {
    const onShowRemovedApprovals = vi.fn();
    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
        onShowRemovedApprovals={onShowRemovedApprovals}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "作品全体の承認が外れた提案を見る",
      }),
    );
    expect(onShowRemovedApprovals).toHaveBeenCalledTimes(1);
  });

  it("keeps the dialog, run, selection and active draft after another card is imported", async () => {
    seedProjection({ status: "unreviewed" });
    const store = useChronicleExtractionStore.getState();
    const current = store.projection!;
    const other = {
      ...current.proposals[0]!,
      proposalId: "proposal-other",
      revisionId: "rev-other",
      displayTitle: "別の提案",
    };
    store.setProjection({
      ...current,
      proposals: [...current.proposals, other],
    });
    store.selectProposal(other.proposalId);
    const onOpenChange = vi.fn();
    const onImported = vi.fn();
    const ref = {
      runId: current.runId,
      projectId: current.projectId,
      proposalSetId: current.proposalSetId,
      proposalId: current.proposals[0]!.proposalId,
      revisionId: current.proposals[0]!.revisionId,
    };
    approveMock.mockResolvedValueOnce({
      kind: "applied",
      ref,
      commitId: "commit-a",
      applied: true,
    });
    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        onOpenChange={onOpenChange}
        onImported={onImported}
      />,
    );
    await waitFor(() =>
      expect(refreshChronicleReview).toHaveBeenCalledTimes(1),
    );
    refreshChronicleReview.mockImplementationOnce(async () => {
      const state = useChronicleExtractionStore.getState();
      const row = current.proposals[0]!;
      state.applyNativeReviewRows(current, [
        {
          proposalId: row.proposalId,
          bulkApproval: null,
          sync: {
            revisionId: row.revisionId!,
            payload: row.payload!,
            status: "approved",
            application: {
              commitId: "commit-a",
              revisionId: row.revisionId!,
              applicationKind: "normal",
              appliedEntityKind: "chronicle-event",
              appliedEntityId: "event-1",
              createdAt: "2026-12-06T00:00:00Z",
              compensatesApplicationId: null,
            },
            reconciliationEnvelopeDigest: null,
            reconciliationEnvelopeSchemaVersion: null,
            match: row.match,
            redecide: null,
            probableDuplicateChoice: null,
          },
        },
      ]);
      return "applied";
    });
    const draft = screen.getByTestId("chronicle-proposal-title-input");
    fireEvent.change(draft, { target: { value: "編集中の題" } });
    fireEvent.click(screen.getAllByRole("button", { name: "承認" })[0]!);
    expect(await screen.findByText("年表に取り込みました")).toBeVisible();
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(useChronicleExtractionStore.getState().projection?.runId).toBe(
      current.runId,
    );
    expect(useChronicleExtractionStore.getState().selectedProposalId).toBe(
      other.proposalId,
    );
    expect(screen.getByTestId("chronicle-proposal-title-input")).toHaveValue(
      "編集中の題",
    );
  });

  const batchLabel = "承認済みをまとめて年表に入れる";
  const batchButton = () => screen.getByRole("button", { name: batchLabel });

  function seedBatch() {
    seedProjection();
    const projection = useChronicleExtractionStore.getState().projection!;
    const first = projection.proposals[0];
    useChronicleExtractionStore.getState().setProjection({
      ...projection,
      proposals: [
        first,
        { ...first, proposalId: "p2", revisionId: "r2", proposalKey: "k2" },
        { ...first, proposalId: "p3", revisionId: "r3", proposalKey: "k3" },
        { ...first, proposalId: "waiting", status: "unreviewed" },
        {
          ...first,
          proposalId: "imported",
          application: {
            commitId: "commit-existing",
            revisionId: first.revisionId!,
            appliedEntityKind: "chronicle-event",
            appliedEntityId: "event-existing",
            createdAt: "2026-08-26T00:00:00.000Z",
            applicationKind: "normal",
            compensatesApplicationId: null,
          },
        },
      ],
    });
    readOrder.mockResolvedValue({
      createdAt: "2026-08-26",
      proposalSetId: projection.proposalSetId,
      indexByProposalId: new Map([
        ["proposal-1", 0],
        ["p2", 1],
        ["p3", 2],
      ]),
    });
    return projection;
  }

  function pendingApply() {
    let resolve!: (result: unknown) => void;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  const applied = (ref: ChronicleProposalActionRef) => ({
    kind: "applied",
    ref,
    commitId: "new-commit",
    applied: true,
  });
  const renderBatch = (onImported = vi.fn()) =>
    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        onOpenChange={vi.fn()}
        onImported={onImported}
      />,
    );

  it("shows no batch action with zero approved and unapplied proposals", () => {
    seedProjection({ status: "unreviewed" });
    renderBatch();
    expect(screen.queryByRole("button", { name: batchLabel })).toBeNull();
  });

  it("imports a partially settled Run serially, keeps the lock and continues after failure", async () => {
    seedBatch();
    const pending = pendingApply();
    retryApply
      .mockReset()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(applied);
    const onImported = vi.fn();
    renderBatch(onImported);
    expect(screen.queryByTestId("chronicle-partial-apply-blocked")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "未適用の提案を破棄" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeEnabled();
    expect(screen.getByText("取り込み済み（再適用しません）")).toBeTruthy();

    act(() => {
      fireEvent.click(batchButton());
      fireEvent.click(batchButton());
    });
    await waitFor(() => expect(retryApply).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
      "1/3 件目",
    );
    expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(1);
    for (const button of screen.getAllByRole("button", { name: "却下" })) {
      expect(button).toBeDisabled();
    }
    expect(screen.getByDisplayValue("抽出候補")).toBeDisabled();
    expect(useChronicleExtractionStore.getState().tryBeginApplyMutation()).toBe(
      false,
    );
    await act(async () =>
      pending.resolve({
        kind: "failed",
        ref: retryApply.mock.calls[0][0],
        stage: "apply",
        code: "TEST_FAILURE",
        applied: false,
        approvalRecorded: true,
        retry: "apply-only",
        evidenceChanged: false,
        changedSceneIds: [],
      }),
    );
    expect(retryApply.mock.calls.map(([ref]) => ref.proposalId)).toEqual([
      "proposal-1",
      "p2",
      "p3",
    ]);
    expect(retryApply.mock.calls[0][0]).toMatchObject({
      projectId: SCOPE_A.projectId,
      runId: "run-1",
    });
    expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
      "2 件を年表に追加、1 件は取り込みに失敗",
    );
    expect(
      screen.getByText(/年表に入れられませんでした.*承認済み/),
    ).toBeInTheDocument();
    expect(
      extractionMocks.applyChronicleExtractionReview,
    ).not.toHaveBeenCalled();
    expect(refreshChronicleReview).toHaveBeenCalledTimes(2);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(0);
  });

  it.each(["stop", "project", "run", "unmount"] as const)(
    "stops between proposals on %s and keeps the lock until the first call settles",
    async (stop) => {
      const projection = seedBatch();
      const pending = pendingApply();
      retryApply.mockReset().mockReturnValueOnce(pending.promise);
      const onImported = vi.fn();
      const view = renderBatch(onImported);
      fireEvent.click(batchButton());
      await waitFor(() => expect(retryApply).toHaveBeenCalledTimes(1));

      if (stop === "stop")
        fireEvent.click(
          screen.getByRole("button", { name: "次の件から止める" }),
        );
      if (stop === "project") act(() => publishScope(SCOPE_B));
      if (stop === "run")
        act(() => {
          useChronicleExtractionStore
            .getState()
            .setProjection({ ...projection, runId: "run-2" });
          useChronicleExtractionStore.getState().setProjection(projection);
        });
      if (stop === "unmount") view.unmount();
      expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(
        1,
      );
      await act(async () =>
        pending.resolve(applied(retryApply.mock.calls[0][0])),
      );
      expect(retryApply).toHaveBeenCalledTimes(1);
      expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(
        0,
      );
      if (stop === "stop") {
        expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
          "2 件は停止で未処理",
        );
      } else {
        expect(screen.queryByTestId("chronicle-batch-status")).toBeNull();
      }
    },
  );

  it("disables batch apply while another review mutation is in flight", () => {
    seedProjection();
    renderBatch();
    expect(batchButton()).toBeEnabled();
    act(() => {
      useChronicleExtractionStore.getState().tryBeginReviewMutation();
    });
    expect(batchButton()).toBeDisabled();
    fireEvent.click(batchButton());
    expect(retryApply).not.toHaveBeenCalled();
    act(() => useChronicleExtractionStore.getState().endReviewMutation());
    expect(batchButton()).toBeEnabled();
  });

  const notices = {
    ja: {
      incomplete:
        "見直しを完了できませんでした。もう一度見直すと取り込める場合があります。",
      range:
        "見直す範囲が大きすぎるため、送りませんでした。場面を減らして、もう一度見直してください。",
      model:
        "このモデルは伏線の見直しに対応していないため、送りませんでした。別のモデルを選んでください。",
    },
    en: {
      incomplete:
        "The review could not be completed. Running the review again may import them.",
      range:
        "The review range is too large, so nothing was sent. Select fewer scenes and try again.",
      model:
        "This model doesn't support the foreshadowing review, so nothing was sent. Choose a different model.",
    },
  };
  const expectedNotice = {
    changed: "incomplete",
    "recheck-failed": "incomplete",
    "invalid-input": "incomplete",
    "send-failed": "incomplete",
    truncated: "incomplete",
    "over-estimate": "range",
    "undecided-band": "model",
    "no-scenes": null,
    "no-workspace": null,
    blocked: null,
    "send-refused": null,
    "invalid-response": null,
  } as const satisfies Record<D4GateReason, keyof typeof notices.ja | null>;

  function receiveFailure(reason: D4GateReason) {
    const store = useChronicleExtractionStore.getState();
    act(() =>
      store.receiveForeshadowReview(store.projection!, { ok: false, reason }),
    );
  }

  it.each(Object.keys(expectedNotice) as D4GateReason[])(
    "伏線の見直し：%s の案内だけを日英で表示する",
    async (reason) => {
      seedProjection();
      renderBatch();
      expect(screen.queryByRole("status")).toBeNull();
      receiveFailure(reason);
      const key = expectedNotice[reason];
      try {
        for (const lng of ["ja", "en"] as const) {
          await act(() => changeUiLanguage(lng));
          if (key === null) {
            expect(screen.queryByRole("status")).toBeNull();
          } else {
            const status = screen.getByRole("status");
            expect(status).toBeVisible();
            expect(status.textContent).toBe(notices[lng][key]);
          }
        }
      } finally {
        await act(() => changeUiLanguage("ja"));
      }
    },
  );

  it.each([
    ["切替", { path: SCOPE_B.workspacePath, openRevision: 1 }],
    ["開き直し", { path: SCOPE_A.workspacePath, openRevision: 2 }],
    ["閉鎖", null],
  ] as const)("伏線の見直し：作業場の%s後は changed を出さない", (_, next) => {
    seedProjection();
    renderBatch();
    receiveFailure("changed");
    expect(screen.getByText(notices.ja.incomplete)).toBeVisible();
    act(() => setCurrentWorkspaceIdentity(next));
    expect(screen.queryByRole("status")).toBeNull();
    receiveFailure("changed");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("伏線の見直し：未知の理由に既定の案内を出さない", () => {
    seedProjection();
    renderBatch();
    receiveFailure("future-reason" as D4GateReason);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("伏線の見直し：次の解析開始時に前の案内を消す", async () => {
    renderBatch();
    await analyze();
    for (const reason of [
      "send-failed",
      "over-estimate",
      "undecided-band",
    ] as const) {
      receiveFailure(reason);
      expect(screen.getByRole("status").textContent).toBe(
        notices.ja[expectedNotice[reason]],
      );
      extractionMocks.startChronicleExtraction.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "解析" }));
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledOnce(),
      );
      expect(screen.queryByRole("status")).toBeNull();
    }
  });

  it("再表示で同じ見直しの bundle を読み直し、破棄後もその run の結果で更新する", async () => {
    seedProjection();
    const runId = "review-2";
    const ref = { runId, projectId: SCOPE_A.projectId };
    const bundle = {
      ...ref,
      proposals: [],
      proposalSet: {
        ...ref,
        setKind: "d4.foreshadow.review@1",
        proposalSetId: "s",
      },
    };
    const unreadable = [
      { proposalId: "unreadable", code: "NEX_D4_UNREADABLE_REVISION" },
    ];
    readBundle
      .mockResolvedValueOnce({ ...bundle, unreadable })
      .mockResolvedValueOnce({ ...bundle, unreadable: [] });
    useChronicleExtractionStore.setState({
      foreshadowReview: {
        ok: true,
        outcome: "accepted",
        candidates: [],
        dropped: [],
        sentEntries: [],
        sentForeshadowIds: [],
        counts: { droppedEntries: 0, detailsExcluded: 0 },
        maxCandidates: 14,
        atCandidateLimit: false,
        promptVersion: "foreshadow-review-prompt@3",
        responseVersion: "foreshadow-review-response@1",
        view: {
          runId,
          sceneNames: new Map(),
          dropped: [],
          proposals: [],
          unreadable: [],
        },
      },
    });
    vi.stubGlobal(
      "confirm",
      vi.fn(() => true),
    );
    try {
      renderBatch();
      fireEvent.click(
        await screen.findByRole("button", { name: "この提案を破棄" }),
      );
      await waitFor(() =>
        expect(discardUnreadable).toHaveBeenCalledWith(
          ref.projectId,
          "unreadable",
        ),
      );
      await waitFor(() =>
        expect(screen.queryByText("読めなかった提案 1 件")).toBeNull(),
      );
      expect(readBundle.mock.calls.slice(-2)).toEqual([[ref], [ref]]);
      expect(screen.getByText("抽出候補")).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  async function closeBeforeReview(closeDuring: "extraction" | "review") {
    const { startChronicleExtraction } =
      await import("./chronicleExtractionApi");
    extractionMocks.startChronicleExtraction.mockImplementationOnce(
      startChronicleExtraction,
    );
    readBundle.mockResolvedValueOnce({
      runId: "run-1",
      projectId: SCOPE_A.projectId,
      proposals: [],
    });
    let finishExtraction!: () => void;
    const extracting = new Promise<void>((resolve) => {
      finishExtraction = resolve;
    });
    const result = {
      runId: "run-1",
      proposals: [],
      savedProposals: [],
      savedProposalSetId: "set",
      snapshot: {
        origin: { projectId: SCOPE_A.projectId },
        documents: [
          { ref: "D000001", origin: { nodeId: "scene-a" }, title: "雨の駅" },
        ],
      },
    };
    coordinator.mockReturnValueOnce(extracting.then(() => result));
    let finish!: () => void;
    reviewForeshadows.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () =>
          resolve({
            ok: true,
            outcome: "all-dropped",
            candidates: [],
            dropped: [{ index: 8, reason: "invalid-link", sceneId: "scene-a" }],
          });
      }),
    );
    const dialog = (open: boolean) => (
      <ChronicleExtractDialog
        open={open}
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />
    );
    const { rerender } = render(dialog(true));
    await analyze();
    await waitFor(() => expect(coordinator).toHaveBeenCalledOnce());
    if (closeDuring === "extraction") rerender(dialog(false));
    finishExtraction();
    await waitFor(() => expect(reviewForeshadows).toHaveBeenCalledOnce());
    if (closeDuring === "review") rerender(dialog(false));
    else expect(useChronicleExtractionStore.getState().projection).toBeNull();
    return { finish, reopen: () => rerender(dialog(true)) };
  }

  it("抽出待ちに閉じても見直しを一度だけ保存し、投影なしで結果を保持する", async () => {
    const { finish } = await closeBeforeReview("extraction");
    finish();
    await waitFor(() =>
      expect(
        useChronicleExtractionStore.getState().foreshadowReview?.view?.dropped,
      ).toHaveLength(1),
    );
    expect(saveForeshadowReview).toHaveBeenCalledOnce();
    expect(useChronicleExtractionStore.getState().projection).toBeNull();
    const current = vi.mocked(saveForeshadowReview).mock.calls[0][3];
    expect(current()).toBe(true);
    publishScope({ ...SCOPE_A, openRevision: 2 });
    expect(current()).toBe(false);
  });

  it("抽出待ちに閉じた後、同じ年表を復元すると見直しを表示する", async () => {
    const { finish, reopen } = await closeBeforeReview("extraction");
    finish();
    await waitFor(() =>
      expect(
        useChronicleExtractionStore.getState().foreshadowReview?.view,
      ).toBeTruthy(),
    );
    extractionMocks.restoreChronicleExtractionReview.mockImplementationOnce(
      async () => seedProjection(),
    );
    reopen();
    expect(await screen.findByText("取り込めなかった項目 1 件")).toBeVisible();
    expect(screen.getByText(/雨の駅/u)).toBeVisible();
  });

  it("抽出待ちに閉じた後、作業場を開き直したら見直しを受信も保存もしない", async () => {
    const { finish } = await closeBeforeReview("extraction");
    publishScope({ ...SCOPE_A, openRevision: 2 });
    finish();
    await reviewForeshadows.mock.results[0].value;
    await vi.dynamicImportSettled();
    expect(saveForeshadowReview).not.toHaveBeenCalled();
    expect(useChronicleExtractionStore.getState().foreshadowReview).toBeNull();
  });

  it("開始時の保存先には閉じた後でも結果が届き、同じ抽出を開き直すと帯が出る", async () => {
    const { finish, reopen } = await closeBeforeReview("review");
    finish();
    await waitFor(() =>
      expect(
        useChronicleExtractionStore.getState().foreshadowReview?.view?.dropped,
      ).toHaveLength(1),
    );
    reopen();
    expect(await screen.findByText("取り込めなかった項目 1 件")).toBeVisible();
    expect(screen.getByText(/雨の駅/u)).toBeVisible();
    expect(screen.queryByText("伏線の提案")).toBeNull();
    expect(screen.queryByText(/読めなかった提案/u)).toBeNull();
  });

  it("見直し中も承認でき、閉じて開き直した後に見直しが終わっても提案が残る", async () => {
    const { startChronicleExtraction } =
      await import("./chronicleExtractionApi");
    const receive = vi.fn();
    extractionMocks.startChronicleExtraction.mockImplementationOnce((request) =>
      startChronicleExtraction(request, receive),
    );
    seedProjection({ status: "unreviewed" });
    const proposal =
      useChronicleExtractionStore.getState().projection!.proposals[0];
    useChronicleExtractionStore.getState().clearProjection();
    readBundle.mockResolvedValueOnce({
      runId: "run-1",
      projectId: SCOPE_A.projectId,
      proposals: [
        {
          ...proposal,
          proposalSetId: "proposal-set-1",
          currentRevisionId: proposal.revisionId,
          payloadJson: proposal.payload,
        },
      ],
    });
    coordinator.mockResolvedValueOnce({
      runId: "run-1",
      snapshot: {
        documents: [{ origin: { kind: "project-node", nodeId: "scene-a" } }],
      },
      proposals: [proposal.payload],
      savedProposals: [{ ...proposal, proposalKey: "event-1:0" }],
      savedProposalSetId: "proposal-set-1",
    });
    let finish!: () => void;
    reviewForeshadows.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const dialog = (open: boolean) => (
      <ChronicleExtractDialog
        open={open}
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />
    );
    const { rerender } = render(dialog(true));
    await analyze();
    try {
      await waitFor(() => expect(reviewForeshadows).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "承認" })).toBeEnabled(),
      );
      expect(receive).not.toHaveBeenCalled();
      rerender(dialog(false));
      rerender(dialog(true));
      expect(await screen.findByText("抽出候補")).toBeVisible();
    } finally {
      await act(async () => {
        finish();
      });
    }
    expect(receive).toHaveBeenCalledOnce();
    expect(screen.getByText("抽出候補")).toBeVisible();
  });

  it("LLM待機中にscopeが変わると候補を破棄してDialogを閉じる", async () => {
    let resolveStart!: (value: { runId: string }) => void;
    extractionMocks.startChronicleExtraction.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    );
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={onOpenChange}
      />,
    );

    await analyze();
    publishScope(SCOPE_B);
    rerender(
      <ChronicleExtractDialog
        open
        scope={SCOPE_B}
        isActive
        onOpenChange={onOpenChange}
      />,
    );
    await act(async () => {
      seedProjection();
      resolveStart({ runId: "run-stale" });
      await Promise.resolve();
    });

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByText("抽出候補")).toBeNull();
    expect(
      extractionMocks.applyChronicleExtractionReview,
    ).not.toHaveBeenCalled();
  });

  it("非アクティブ化するとPortal上のDialogも閉じる", async () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={onOpenChange}
      />,
    );

    rerender(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive={false}
        onOpenChange={onOpenChange}
      />,
    );

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("投影が残っていても、開くと取り込み済みの提案の状態を読み直す（SRD/1 RA7）", async () => {
    seedProjection();
    refreshChronicleReview.mockClear();
    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(refreshChronicleReview).toHaveBeenCalledTimes(1),
    );
    expect(
      extractionMocks.restoreChronicleExtractionReview,
    ).not.toHaveBeenCalled();
  });

  it("閉じている間に出来事が消えても、開き直すと「却下」が出る（SRD/1 RA7）", async () => {
    seedProjection({
      status: "approved",
      application: {
        commitId: "commit-1",
        revisionId: "rev-1",
        appliedEntityKind: "event",
        appliedEntityId: "event-1",
        createdAt: "2026-11-26T09:00:00.000Z",
        applicationKind: "normal",
        compensatesApplicationId: null,
      },
    });
    const refresh = refreshChronicleReview;
    refresh.mockClear();
    const { rerender } = render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText("取り込み済み（再適用しません）"),
    ).toBeTruthy();
    rerender(
      <ChronicleExtractDialog
        open={false}
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    // While closed, the event is removed: the next read returns Native's state.
    refresh.mockImplementationOnce(async () => {
      const store = useChronicleExtractionStore.getState();
      const current = store.projection!;
      store.setProjection({
        ...current,
        proposals: current.proposals.map((proposal) => ({
          ...proposal,
          status: "rejected" as const,
          redecide: {
            rejectedBy: "event-removed" as const,
            removedVia: "screen-delete" as const,
            rejectedAt: "2026-11-26T10:00:00.000Z",
            reapproval: { available: true, reason: null },
          },
        })),
      });
      return "applied";
    });
    rerender(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByText("却下（出来事を消したため）", { exact: false }),
    ).toBeTruthy();
    expect(screen.queryByText("取り込み済み（再適用しません）")).toBeNull();
  });

  it("投影が無ければ復元し、読み直しは復元に任せる（SRD/1 RA7）", async () => {
    refreshChronicleReview.mockClear();
    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(
        extractionMocks.restoreChronicleExtractionReview,
      ).toHaveBeenCalled(),
    );
    expect(refreshChronicleReview).not.toHaveBeenCalled();
  });

  it("保存済み候補の実在性不整合を再解析案内として通知する", async () => {
    extractionMocks.restoreChronicleExtractionReview.mockRejectedValue(
      new Error("NEX_CHRONICLE_REANALYSIS_REQUIRED: invalid saved support"),
    );
    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenCalledWith(
        "保存済みの抽出候補を復元できません。本文から再解析してください。",
      ),
    );
    expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
  });

  it("復元した投影を保存しても、開いているダイアログは再読込できる", async () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={onOpenChange}
      />,
    );
    const restore = extractionMocks.restoreChronicleExtractionReview;
    await waitFor(() => expect(restore).toHaveBeenCalled());
    const dialogIsCurrent = restore.mock.lastCall?.[1] as () => boolean;
    act(() => seedProjection());
    expect(dialogIsCurrent()).toBe(true);
    rerender(
      <ChronicleExtractDialog
        open={false}
        scope={SCOPE_A}
        isActive
        onOpenChange={onOpenChange}
      />,
    );
    expect(dialogIsCurrent()).toBe(false);
  });

  it.each(["closed", "scope-changed"] as const)(
    "失効した%sダイアログへの遅延復元エラーは通知しない",
    async (invalidation) => {
      let rejectRestore!: (error: Error) => void;
      extractionMocks.restoreChronicleExtractionReview.mockReturnValue(
        new Promise((_, reject) => {
          rejectRestore = reject;
        }),
      );
      const onOpenChange = vi.fn();
      const { rerender } = render(
        <ChronicleExtractDialog
          open
          scope={SCOPE_A}
          isActive
          onOpenChange={onOpenChange}
        />,
      );
      if (invalidation === "scope-changed") act(() => publishScope(SCOPE_B));
      rerender(
        <ChronicleExtractDialog
          open={invalidation !== "closed"}
          scope={invalidation === "scope-changed" ? SCOPE_B : SCOPE_A}
          isActive
          onOpenChange={onOpenChange}
        />,
      );
      await act(async () => {
        rejectRestore(
          new Error("NEX_CHRONICLE_REANALYSIS_REQUIRED: invalid saved support"),
        );
      });
      expect(toastMocks.error).not.toHaveBeenCalled();
    },
  );

  it("再オープン時に同scopeの投影を保持し、legacy propose を呼ばない", async () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={onOpenChange}
      />,
    );

    await analyze();
    expect(await screen.findByText("抽出候補")).toBeTruthy();

    rerender(
      <ChronicleExtractDialog
        open={false}
        scope={SCOPE_A}
        isActive
        onOpenChange={onOpenChange}
      />,
    );
    rerender(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={onOpenChange}
      />,
    );

    expect(await screen.findByText("抽出候補")).toBeTruthy();
    expect(extractionMocks.restoreChronicleExtractionReview).toHaveBeenCalled();
  });

  it("cold-start候補を複数明示し、選んだexact Runだけを再開してfresh開始しない", async () => {
    const first = recoveryCandidate("run-recovery-first");
    const second = recoveryCandidate("run-recovery-second");
    useChronicleExtractionStore
      .getState()
      .setRecoveryCandidates(SCOPE_A, [first, second]);
    extractionMocks.resumeChronicleExtraction.mockImplementation(
      async ({ candidate }: { candidate: ChronicleTaskResumeCandidate }) => {
        seedProjection();
        useChronicleExtractionStore
          .getState()
          .completeCandidateResume(candidate.runId);
        return { runId: candidate.runId };
      },
    );

    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );

    expect(await screen.findByText("前回中断した抽出があります")).toBeTruthy();
    expect(
      screen.getByTitle("run-recovery-first · 2026-08-10T00:00:00.000Z")
        .textContent,
    ).toContain("run-recovery-first · 2026-08-10T00:00:00.000Z");
    expect(
      screen.getByTitle("run-recovery-second · 2026-08-10T00:00:00.000Z")
        .textContent,
    ).toContain("run-recovery-second · 2026-08-10T00:00:00.000Z");
    const resumeButtons = screen.getAllByRole("button", {
      name: /^再開 run-recovery-/u,
    });
    expect(resumeButtons).toHaveLength(2);
    fireEvent.click(resumeButtons[1]!);

    await waitFor(() =>
      expect(extractionMocks.resumeChronicleExtraction).toHaveBeenCalledWith(
        expect.objectContaining({
          candidate: expect.objectContaining({
            runId: "run-recovery-second",
          }),
          workspacePath: SCOPE_A.workspacePath,
          openRevision: SCOPE_A.openRevision,
        }),
        useChronicleExtractionStore.getState().foreshadowReceiver,
      ),
    );
    expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
    expect(await screen.findByText("抽出候補")).toBeTruthy();
  });

  it("lease-held候補を表示したまま再開もfresh解析も許可しない", async () => {
    const held = recoveryCandidate("run-lease-held", "lease-held");
    useChronicleExtractionStore
      .getState()
      .setRecoveryCandidates(SCOPE_A, [held]);

    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );

    const heldButton = await screen.findByRole("button", {
      name: "処理中 run-lease-held",
    });
    expect(heldButton).toBeDisabled();
    expect(
      screen.queryByRole("button", {
        name: "中断Runを破棄 run-lease-held",
      }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "解析" })).toBeDisabled();
    expect(extractionMocks.resumeChronicleExtraction).not.toHaveBeenCalled();
    expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
  });

  it("candidate discovery failureをblocked表示し、fresh解析へfallbackしない", async () => {
    useChronicleExtractionStore
      .getState()
      .blockRecovery(SCOPE_A, "NEX_CHRONICLE_RESUME_DISCOVERY_FAILED");

    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );

    expect(
      await screen.findByText(
        "中断した抽出の状態を確認できません。新しい解析は開始されません。",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "解析" })).toBeDisabled();
    expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
  });

  it("Snapshot未完了のblocked Runを明示的に破棄し、その後だけfresh解析を許可する", async () => {
    const blocked = recoveryCandidate("run-snapshot-incomplete", "blocked");
    useChronicleExtractionStore
      .getState()
      .setRecoveryCandidates(SCOPE_A, [blocked]);
    extractionMocks.discardChronicleTaskResumeCandidate.mockImplementation(
      async () => {
        useChronicleExtractionStore
          .getState()
          .setRecoveryCandidates(SCOPE_A, []);
        return { runId: blocked.runId };
      },
    );

    render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );

    expect(await screen.findByText("前回中断した抽出があります")).toBeTruthy();
    expect(screen.getByRole("button", { name: "解析" })).toBeDisabled();
    expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", {
        name: "中断Runを破棄 run-snapshot-incomplete",
      }),
    );
    await waitFor(() =>
      expect(
        extractionMocks.discardChronicleTaskResumeCandidate,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          candidate: expect.objectContaining({
            runId: "run-snapshot-incomplete",
          }),
          workspacePath: SCOPE_A.workspacePath,
          openRevision: SCOPE_A.openRevision,
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "解析" })).toBeEnabled(),
    );
    expect(screen.getByRole("combobox")).toHaveValue("folder-a");
    expect(toastMocks.success).toHaveBeenCalledWith(
      "中断した抽出を破棄しました。新しい解析を開始できます。",
    );

    fireEvent.click(screen.getByRole("button", { name: "解析" }));
    await waitFor(() =>
      expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(1),
    );
  });
});

describe("ChronicleExtractDialog 場面 1 つの抽出（SSE/1）", () => {
  const sceneA = chronicleCurrentSceneOptionValue("scene-a");

  function sceneNode(
    id: string,
    parentId: string | null,
    title: string,
  ): TreeNodeData {
    return { ...node(id, "scene", parentId), title };
  }

  function seedTree(activeSceneId: string): void {
    useTreeStore.setState({
      activeSceneId,
      nodes: [
        node("folder-a", "folder", null),
        sceneNode("scene-a", "folder-a", "第一場"),
        sceneNode("scene-b", "folder-a", "第二場"),
        sceneNode("scene-root", null, "直下の場面"),
        { ...node("note-1", "scene", "folder-a"), nodeType: "note" },
      ],
    });
  }

  function renderDialog() {
    return render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
  }

  function select(value: string): void {
    fireEvent.change(screen.getByRole("combobox"), { target: { value } });
  }

  function pressAnalyze(): void {
    fireEvent.click(screen.getByRole("button", { name: "解析" }));
  }

  function startCall(): Record<string, unknown> {
    const call = extractionMocks.startChronicleExtraction.mock.calls[0];
    if (!call) throw new Error("startChronicleExtraction was not called");
    return call[0] as Record<string, unknown>;
  }

  function seedPendingProjection(
    statuses: ChronicleReviewProposal["status"][],
  ): void {
    seedProjection();
    const current = useChronicleExtractionStore.getState().projection;
    const base = current?.proposals[0];
    if (!current || !base) throw new Error("expected seeded projection");
    useChronicleExtractionStore.getState().setProjection({
      ...current,
      proposals: statuses.map((status, index) => ({
        ...base,
        proposalId: `proposal-${index}`,
        revisionId: `rev-${index}`,
        proposalKey: `key-${index}`,
        status,
        displayTitle: `候補${index}`,
        payload: base.payload
          ? {
              ...base.payload,
              eventId: `event-${index}`,
              title: `候補${index}`,
            }
          : null,
      })),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    _resetMutationAuthorityForTests();
    resetChronicleExtractionStoreForTests();
    publishScope(SCOPE_A);
    seedTree("scene-a");
    apiMocks.listEvents.mockResolvedValue([]);
    treeApiMocks.loadSceneContents.mockResolvedValue(new Map());
    extractionMocks.startChronicleExtraction.mockReset();
    extractionMocks.startChronicleExtraction.mockResolvedValue({
      runId: "run-1",
    });
    extractionMocks.discoverChronicleTaskResumeCandidates.mockReset();
    extractionMocks.discoverChronicleTaskResumeCandidates.mockResolvedValue([]);
    extractionMocks.discardChronicleTaskResumeCandidate.mockReset();
    extractionMocks.restoreChronicleExtractionReview.mockResolvedValue(null);
    sceneLengthMocks.measure.mockReset();
    sceneLengthMocks.measure.mockResolvedValue({ canonicalLength: 100 });
    sameSceneMocks.read.mockReset();
    sameSceneMocks.read.mockResolvedValue(false);
  });

  describe("S5/S6 対象の選択", () => {
    it("開いている場面を「今の場面：題」として選べ、select と解析は 1 つのまま", () => {
      renderDialog();
      const option = screen.getByRole("option", { name: "今の場面：第一場" });
      expect(option).toHaveValue(sceneA);
      expect((option as HTMLOptionElement).disabled).toBe(false);
      expect(screen.getAllByRole("combobox")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "解析" })).toHaveLength(1);
      expect(
        screen.queryByTestId("chronicle-extract-current-scene-unavailable"),
      ).toBeNull();
      // フォルダの option の value はフォルダの id のまま。
      expect(screen.getByRole("option", { name: "folder-a" })).toHaveValue(
        "folder-a",
      );
    });

    it("題が空なら（無名）を出す", () => {
      useTreeStore.setState({
        nodes: useTreeStore
          .getState()
          .nodes.map((n) => (n.id === "scene-a" ? { ...n, title: "" } : n)),
      });
      renderDialog();
      expect(
        screen.getByRole("option", { name: "今の場面：（無名）" }),
      ).toBeTruthy();
    });

    it.each([
      ["", "エディタで場面を開くと、その場面だけを抽出できます。"],
      ["note-1", "開いているのは場面ではないため、今の場面としては選べません"],
      [
        "scene-root",
        "フォルダに入っていない場面は、今の場面としては選べません",
      ],
      ["missing-node", "エディタで場面を開くと、その場面だけを抽出できます。"],
    ])("activeSceneId=%j は選べず、理由を出す", (activeSceneId, reason) => {
      seedTree(activeSceneId);
      renderDialog();
      const option = screen.getByRole("option", { name: "今の場面" });
      expect((option as HTMLOptionElement).disabled).toBe(true);
      expect(
        screen.getByTestId("chronicle-extract-current-scene-unavailable"),
      ).toHaveTextContent(reason);
      expect(screen.getAllByRole("combobox")).toHaveLength(1);
    });

    it("開いている場面は描くたびに導く（後から開いた場面が選べる）", () => {
      seedTree("");
      renderDialog();
      expect(screen.getByRole("option", { name: "今の場面" })).toBeTruthy();
      act(() => useTreeStore.setState({ activeSceneId: "scene-b" }));
      expect(
        screen.getByRole("option", { name: "今の場面：第二場" }),
      ).toBeTruthy();
    });
  });

  describe("開始（S5/S7）", () => {
    it("場面を選んで解析すると、親のフォルダと場面 1 つで requested-direct-children を渡す", async () => {
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(startCall()).toEqual(
        expect.objectContaining({
          projectId: "project-a",
          folderId: "folder-a",
          sceneIds: ["scene-a"],
          sceneScopeMode: "requested-direct-children",
        }),
      );
      // 保存の後に長さを見る。木の全走査（本文の一括読み込み）はしない。
      expect(editorMocks.saveScene).toHaveBeenCalledWith("scene-a");
      expect(sceneLengthMocks.measure).toHaveBeenCalledWith(
        "project-a",
        "scene-a",
      );
      expect(treeApiMocks.loadSceneContents).not.toHaveBeenCalled();
    });

    it("フォルダを選ぶと、今までどおり全場面で sceneScopeMode を渡さない", async () => {
      renderDialog();
      select("folder-a");
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      const request = startCall();
      expect(request["folderId"]).toBe("folder-a");
      expect(request["sceneIds"]).toEqual(["scene-a", "scene-b"]);
      expect("sceneScopeMode" in request).toBe(false);
      expect(sceneLengthMocks.measure).not.toHaveBeenCalled();
      expect(sameSceneMocks.read).not.toHaveBeenCalled();
    });

    it("選んだ後に開いている場面が変わっても、選んだ場面を対象にし、両方を保存する", async () => {
      renderDialog();
      select(sceneA);
      act(() => useTreeStore.setState({ activeSceneId: "scene-b" }));
      expect(screen.getByRole("combobox")).toHaveValue(sceneA);
      expect(
        screen.getByRole("option", { name: "今の場面：第二場" }),
      ).toBeTruthy();
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(startCall()["sceneIds"]).toEqual(["scene-a"]);
      expect(editorMocks.saveScene).toHaveBeenCalledWith("scene-b");
      expect(editorMocks.saveScene).toHaveBeenCalledWith("scene-a");
    });

    it("本文が 0 字なら始めず、知らせを出す", async () => {
      sceneLengthMocks.measure.mockResolvedValue({ canonicalLength: 0 });
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await waitFor(() =>
        expect(toastMocks.error).toHaveBeenCalledWith(
          "本文が空のため抽出できません。",
        ),
      );
      expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "解析" })).toBeEnabled();
    });

    it.each([6000, 6001, 12001, 60000])(
      "%i 字でも、長い場面の知らせは出ず、1 回で始まる",
      async (canonicalLength) => {
        sceneLengthMocks.measure.mockResolvedValue({ canonicalLength });
        renderDialog();
        select(sceneA);
        pressAnalyze();
        await waitFor(() =>
          expect(
            extractionMocks.startChronicleExtraction,
          ).toHaveBeenCalledTimes(1),
        );
        expect(
          screen.queryByTestId("chronicle-extract-start-notices"),
        ).toBeNull();
        expect(
          screen.queryByTestId("chronicle-extract-notice-long-scene"),
        ).toBeNull();
        // 長さは測るが、知らせのためには使わない。1 回の押下で測るのは 1 回。
        expect(sceneLengthMocks.measure).toHaveBeenCalledTimes(1);
        expect(toastMocks.error).not.toHaveBeenCalled();
      },
    );

    it("SceneBodyLengthError は一般の失敗として扱い、始めない", async () => {
      sceneLengthMocks.measure.mockRejectedValue(
        new SceneBodyLengthError("SCENE_BODY_UNREADABLE", "bad"),
      );
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await waitFor(() =>
        expect(toastMocks.error).toHaveBeenCalledWith("抽出に失敗しました"),
      );
      expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
    });

    it("選んだ後に場面が消えたら、始めずに理由を出す", async () => {
      renderDialog();
      select(sceneA);
      act(() =>
        useTreeStore.setState({
          nodes: useTreeStore
            .getState()
            .nodes.filter((n) => n.id !== "scene-a"),
        }),
      );
      pressAnalyze();
      await waitFor(() =>
        expect(toastMocks.error).toHaveBeenCalledWith(
          "選んだ場面が見つからないか、フォルダに入っていません。選び直してください。",
        ),
      );
      expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
      expect(screen.getByRole("combobox")).toHaveValue("");
    });

    it("選んだ後に場面がフォルダの外へ移されたら、始めない", async () => {
      renderDialog();
      select(sceneA);
      act(() =>
        useTreeStore.setState({
          nodes: useTreeStore
            .getState()
            .nodes.map((n) =>
              n.id === "scene-a" ? { ...n, parentId: null } : n,
            ),
        }),
      );
      pressAnalyze();
      await waitFor(() => expect(toastMocks.error).toHaveBeenCalled());
      expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
    });
  });

  describe("S8 前の組の提案", () => {
    it("画面の組に未取り込みの提案が残っていても止めず、1 回の解析で始めて toast で知らせる（場面でもフォルダでも）", async () => {
      for (const choose of [sceneA, "folder-a"]) {
        extractionMocks.startChronicleExtraction.mockClear();
        toastMocks.info.mockClear();
        seedPendingProjection(["approved", "held", "rejected"]);
        const { unmount } = renderDialog();
        select(choose);
        pressAnalyze();
        await waitFor(() =>
          expect(
            extractionMocks.startChronicleExtraction,
          ).toHaveBeenCalledTimes(1),
        );
        expect(
          screen.queryByTestId("chronicle-extract-start-notices"),
        ).toBeNull();
        expect(toastMocks.info).toHaveBeenCalledTimes(1);
        const message = String(toastMocks.info.mock.calls[0]?.[0]);
        expect(message).toContain(
          "前の組に、取り込みや拒否がまだの提案が2件あります。前の組の提案は、この組とは別にそのまま保存されています。",
        );
        expect(message).toContain(
          "秘密の印を外した提案は、取り込まなくても関連する過去シーンに使われることがあります。",
        );
        expect(toastMocks.error).not.toHaveBeenCalled();
        unmount();
        resetChronicleExtractionStoreForTests();
      }
    });

    it("止める知らせと同時に当たるときは、一覧の間は toast を出さず、始めるときに出す", async () => {
      sameSceneMocks.read.mockResolvedValue(true);
      seedPendingProjection(["unreviewed"]);
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await screen.findByTestId("chronicle-extract-start-notices");
      expect(toastMocks.info).not.toHaveBeenCalled();
      expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(toastMocks.info).toHaveBeenCalledTimes(1);
    });

    it("未取り込みの提案が無ければ toast を出さない", async () => {
      seedPendingProjection(["rejected"]);
      renderDialog();
      select("folder-a");
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(toastMocks.info).not.toHaveBeenCalled();
    });

    it("未取り込みが無ければ（拒否だけ・取り込み済みだけ）知らせず 1 回で始まる", async () => {
      seedPendingProjection(["rejected"]);
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(
        screen.queryByTestId("chronicle-extract-start-notices"),
      ).toBeNull();
    });

    it("画面に組が無ければ（通常の流れ）知らせず 1 回で始まる", async () => {
      renderDialog();
      select("folder-a");
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
    });
  });

  describe("S8b 同じ場面の承認済みで取り込んでいない提案", () => {
    it("該当があれば 1 回目は知らせ、2 回目で始まる", async () => {
      sameSceneMocks.read.mockResolvedValue(true);
      renderDialog();
      select(sceneA);
      pressAnalyze();
      expect(
        await screen.findByTestId(
          "chronicle-extract-notice-same-scene-approved",
        ),
      ).toHaveTextContent("承認済みで取り込んでいない提案があります");
      expect(sameSceneMocks.read).toHaveBeenCalledWith({
        projectId: "project-a",
        sceneId: "scene-a",
      });
      expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
    });

    it("該当が無ければ 1 回で始まる", async () => {
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(
        screen.queryByTestId("chronicle-extract-start-notices"),
      ).toBeNull();
    });

    it("読み取りが失敗したら知らせを出さず、抽出は今までどおり進む", async () => {
      sameSceneMocks.read.mockRejectedValue(new Error("native down"));
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(
        screen.queryByTestId("chronicle-extract-start-notices"),
      ).toBeNull();
      expect(toastMocks.error).not.toHaveBeenCalled();
    });

    it("長い場面でも、出る知らせは同じ場面の知らせだけ", async () => {
      sceneLengthMocks.measure.mockResolvedValue({ canonicalLength: 7000 });
      sameSceneMocks.read.mockResolvedValue(true);
      seedPendingProjection(["unreviewed"]);
      renderDialog();
      select(sceneA);
      pressAnalyze();
      await screen.findByTestId("chronicle-extract-start-notices");
      expect(
        screen.queryByTestId("chronicle-extract-notice-long-scene"),
      ).toBeNull();
      expect(
        screen.getByTestId("chronicle-extract-notice-same-scene-approved"),
      ).toBeTruthy();
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
    });
  });

  it("対象の選択を変えると知らせが消え、最初からになる", async () => {
    sameSceneMocks.read.mockResolvedValue(true);
    renderDialog();
    select(sceneA);
    pressAnalyze();
    await screen.findByTestId("chronicle-extract-start-notices");

    select("folder-a");
    expect(screen.queryByTestId("chronicle-extract-start-notices")).toBeNull();
    select(sceneA);
    pressAnalyze();
    await screen.findByTestId("chronicle-extract-start-notices");
    // 選び直したので、2 回押すまで始まらない。
    expect(extractionMocks.startChronicleExtraction).not.toHaveBeenCalled();
  });

  describe("S9 再開の候補と破棄の後", () => {
    function sceneRunCandidate(
      runId: string,
      scopeJson: { folderId: string; sceneIds: string[] },
      availability: ChronicleTaskResumeCandidate["availability"] = "blocked",
    ): ChronicleTaskResumeCandidate {
      return { ...recoveryCandidate(runId, availability), scopeJson };
    }

    it("場面 1 つの候補は題、消えた場面は削除済み、フォルダの候補は今のまま", async () => {
      useChronicleExtractionStore.getState().setRecoveryCandidates(SCOPE_A, [
        sceneRunCandidate("run-scene", {
          folderId: "folder-a",
          sceneIds: ["scene-a"],
        }),
        sceneRunCandidate("run-gone", {
          folderId: "folder-a",
          sceneIds: ["scene-gone"],
        }),
        sceneRunCandidate("run-folder", {
          folderId: "folder-a",
          sceneIds: ["scene-a", "scene-b"],
        }),
      ]);
      renderDialog();
      const rowText = (runId: string) =>
        screen.getByTitle(`${runId} · 2026-08-10T00:00:00.000Z`).textContent;
      expect(rowText("run-scene")).toContain("場面：第一場");
      expect(rowText("run-gone")).toContain("場面（削除済み）");
      expect(rowText("run-folder")).toContain("folder-a ·");
    });

    it("配下の場面がその 1 つだけのフォルダの候補は、場面 1 つの形でもフォルダの表示", () => {
      useTreeStore.setState({
        nodes: useTreeStore.getState().nodes.filter((n) => n.id !== "scene-b"),
      });
      useChronicleExtractionStore.getState().setRecoveryCandidates(SCOPE_A, [
        sceneRunCandidate("run-single", {
          folderId: "folder-a",
          sceneIds: ["scene-a"],
        }),
      ]);
      renderDialog();
      const text = screen.getByTitle(
        "run-single · 2026-08-10T00:00:00.000Z",
      ).textContent;
      expect(text).toContain("folder-a ·");
      expect(text).not.toContain("場面：");
    });

    async function discard(
      candidate: ChronicleTaskResumeCandidate,
    ): Promise<void> {
      useChronicleExtractionStore
        .getState()
        .setRecoveryCandidates(SCOPE_A, [candidate]);
      extractionMocks.discardChronicleTaskResumeCandidate.mockImplementation(
        async () => {
          useChronicleExtractionStore
            .getState()
            .setRecoveryCandidates(SCOPE_A, []);
          return { runId: candidate.runId };
        },
      );
      renderDialog();
      fireEvent.click(
        await screen.findByRole("button", {
          name: `中断Runを破棄 ${candidate.runId}`,
        }),
      );
      await waitFor(() =>
        expect(toastMocks.success).toHaveBeenCalledWith(
          "中断した抽出を破棄しました。新しい解析を開始できます。",
        ),
      );
    }

    it("場面 1 つの抽出を破棄すると、その場面（開いていなくても）が選ばれ、場面として始まる", async () => {
      seedTree("scene-b");
      await discard(
        sceneRunCandidate("run-scene", {
          folderId: "folder-a",
          sceneIds: ["scene-a"],
        }),
      );
      expect(screen.getByRole("combobox")).toHaveValue(sceneA);
      expect(screen.getByRole("option", { name: "場面：第一場" })).toBeTruthy();
      pressAnalyze();
      await waitFor(() =>
        expect(extractionMocks.startChronicleExtraction).toHaveBeenCalledTimes(
          1,
        ),
      );
      expect(startCall()).toEqual(
        expect.objectContaining({
          folderId: "folder-a",
          sceneIds: ["scene-a"],
          sceneScopeMode: "requested-direct-children",
        }),
      );
    });

    it("場面が消えた・フォルダの外へ移された場合は未選択", async () => {
      useTreeStore.setState({
        nodes: useTreeStore
          .getState()
          .nodes.map((n) =>
            n.id === "scene-a" ? { ...n, parentId: null } : n,
          ),
      });
      await discard(
        sceneRunCandidate("run-scene", {
          folderId: "folder-a",
          sceneIds: ["scene-a"],
        }),
      );
      expect(screen.getByRole("combobox")).toHaveValue("");
    });

    it("フォルダの抽出（場面が複数）は今までどおりフォルダ", async () => {
      await discard(
        sceneRunCandidate("run-folder", {
          folderId: "folder-a",
          sceneIds: ["scene-a", "scene-b"],
        }),
      );
      expect(screen.getByRole("combobox")).toHaveValue("folder-a");
    });

    it("配下の場面がその 1 つだけのフォルダは、場面 1 つの形でもフォルダに戻す", async () => {
      useTreeStore.setState({
        nodes: useTreeStore.getState().nodes.filter((n) => n.id !== "scene-b"),
      });
      await discard(
        sceneRunCandidate("run-single", {
          folderId: "folder-a",
          sceneIds: ["scene-a"],
        }),
      );
      expect(screen.getByRole("combobox")).toHaveValue("folder-a");
    });
  });
});

describe("ChronicleExtractDialog 取り込みを有効にする（P0d）", () => {
  const ENABLE_BUTTON = "取り込みを有効にする…";
  const STOPPED_TEXT = "この作業場では取り込みが止まっています。";
  const CONFIRM_TITLE = "年表への取り込みを有効にしますか";
  const DONE_TEXT = "年表への取り込みを有効にしました。";
  const STALE_TEXT =
    "この作業場の設定が別の場所で変わりました。一覧を読み直してから、もう一度お試しください。";
  const FAILED_TEXT = "取り込みを有効にできませんでした。";

  function reviewOnly(
    version: number,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return policyPayload({
      runtimeMode: "review-only",
      effectiveMode: "review-only",
      version,
      ...overrides,
    });
  }

  function manualApply(
    version: number,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return policyPayload({
      runtimeMode: "manual-apply",
      effectiveMode: "manual-apply",
      version,
      ...overrides,
    });
  }

  function renderDialog() {
    return render(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
  }

  function callsTo(command: string): unknown[][] {
    return tauriMocks.invoke.mock.calls.filter(([name]) => name === command);
  }

  function setArgs(): unknown[] {
    return callsTo("narrative_runtime_policy_set").map(([, args]) => args);
  }

  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function confirmDialog(): HTMLElement | null {
    return screen.queryByRole("dialog", { name: CONFIRM_TITLE });
  }

  async function openConfirm(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole("button", { name: ENABLE_BUTTON }));
    return screen.findByRole("dialog", { name: CONFIRM_TITLE });
  }

  async function confirmEnable(): Promise<void> {
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "有効にする" }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    _resetMutationAuthorityForTests();
    resetChronicleExtractionStoreForTests();
    publishScope(SCOPE_A);
    useTreeStore.setState({
      activeSceneId: undefined,
      nodes: [node("folder-a", "folder", null)],
    });
    apiMocks.listEvents.mockResolvedValue([]);
    extractionMocks.discoverChronicleTaskResumeCandidates.mockReset();
    extractionMocks.discoverChronicleTaskResumeCandidates.mockResolvedValue([]);
    extractionMocks.restoreChronicleExtractionReview.mockResolvedValue(null);
  });

  it("取り込みが止まっている（review-only）では説明とボタンを出し、manual-apply では出さない", async () => {
    policyReplies.get.push(reviewOnly(3));
    const first = renderDialog();
    expect(await screen.findByText(STOPPED_TEXT)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: ENABLE_BUTTON })).toBeEnabled();
    first.unmount();

    policyReplies.get.push(manualApply(3));
    renderDialog();
    await flush();
    expect(callsTo("narrative_runtime_policy_get")).toHaveLength(2);
    expect(screen.queryByText(STOPPED_TEXT)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: ENABLE_BUTTON }),
    ).not.toBeInTheDocument();
  });

  it("実効が disabled（hard-disable）の review-only では出さない", async () => {
    policyReplies.get.push(reviewOnly(3, { effectiveMode: "disabled" }));
    renderDialog();
    await flush();
    expect(callsTo("narrative_runtime_policy_get")).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: ENABLE_BUTTON }),
    ).not.toBeInTheDocument();
  });

  it("提案のレビューがある時のフッターにも出す", async () => {
    seedProjection();
    policyReplies.get.push(reviewOnly(3));
    renderDialog();
    expect(
      await screen.findByRole("button", { name: ENABLE_BUTTON }),
    ).toBeInTheDocument();
  });

  it("キャンセルでは何も送らない", async () => {
    policyReplies.get.push(reviewOnly(3));
    renderDialog();
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
    await waitFor(() => expect(confirmDialog()).not.toBeInTheDocument());
    await flush();
    expect(callsTo("narrative_runtime_policy_get")).toHaveLength(1);
    expect(callsTo("narrative_runtime_policy_set")).toHaveLength(0);
  });

  it("有効にすると、最新の版を expectedVersion にし、ほかの 3 つは最新で読んだ値のまま送る", async () => {
    policyReplies.get.push(
      reviewOnly(3),
      reviewOnly(5, { maintenanceEnabled: true, backgroundAiEnabled: true }),
      manualApply(6, { maintenanceEnabled: true, backgroundAiEnabled: true }),
    );
    policyReplies.set.push(
      manualApply(6, { maintenanceEnabled: true, backgroundAiEnabled: true }),
    );
    renderDialog();
    await confirmEnable();
    await waitFor(() => expect(setArgs()).toHaveLength(1));
    expect(setArgs()[0]).toEqual({
      payload: {
        expectedVersion: 5,
        runtimeMode: "manual-apply",
        maintenanceEnabled: true,
        genericImportEnabled: false,
        backgroundAiEnabled: true,
      },
    });
  });

  it("成功で完了の文（status）が出て、説明とボタンは消える", async () => {
    policyReplies.get.push(reviewOnly(3), reviewOnly(3), manualApply(4));
    policyReplies.set.push(manualApply(4));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(DONE_TEXT)).toHaveAttribute(
      "role",
      "status",
    );
    expect(screen.queryByText(STOPPED_TEXT)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: ENABLE_BUTTON }),
    ).not.toBeInTheDocument();
    expect(confirmDialog()).not.toBeInTheDocument();
    expect(setArgs()).toHaveLength(1);
  });

  it("送信が失敗し、読み直した版が変わっていたら版違いの文（alert）。文字列は見ない", async () => {
    policyReplies.get.push(reviewOnly(3), reviewOnly(3), reviewOnly(4));
    policyReplies.set.push(new Error("ipc unavailable"));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(STALE_TEXT)).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.queryByText(FAILED_TEXT)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: ENABLE_BUTTON })).toBeEnabled();
  });

  it("送信が版違いの文字列で失敗しても、読み直した版が同じなら失敗の文（alert）", async () => {
    policyReplies.get.push(reviewOnly(3), reviewOnly(3), reviewOnly(3));
    policyReplies.set.push(new Error("runtime policy version conflict"));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(FAILED_TEXT)).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.queryByText(STALE_TEXT)).not.toBeInTheDocument();
  });

  it("送信も読み直しも失敗したら失敗の文", async () => {
    policyReplies.get.push(
      reviewOnly(3),
      reviewOnly(3),
      new Error("get failed"),
    );
    policyReplies.set.push(new Error("ipc unavailable"));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(FAILED_TEXT)).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.queryByText(STALE_TEXT)).not.toBeInTheDocument();
    // 読み直せなかったので、表示中の policy を残す（ボタンは残り、もう一度できる）。
    expect(screen.getByRole("button", { name: ENABLE_BUTTON })).toBeEnabled();
  });

  it("最新を読んだら review-only でなくなっていた時は送らず、説明とボタンを消す", async () => {
    policyReplies.get.push(reviewOnly(3), manualApply(4));
    renderDialog();
    await confirmEnable();
    await waitFor(() => expect(confirmDialog()).not.toBeInTheDocument());
    await flush();
    expect(callsTo("narrative_runtime_policy_set")).toHaveLength(0);
    expect(
      screen.queryByRole("button", { name: ENABLE_BUTTON }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(FAILED_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByText(STALE_TEXT)).not.toBeInTheDocument();
  });

  it("最新の読み取りが失敗したら送らず、失敗の文を出し、ボタンは残す", async () => {
    policyReplies.get.push(reviewOnly(3), new Error("get failed"));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(FAILED_TEXT)).toHaveAttribute(
      "role",
      "alert",
    );
    await waitFor(() => expect(confirmDialog()).not.toBeInTheDocument());
    expect(callsTo("narrative_runtime_policy_set")).toHaveLength(0);
    expect(screen.getByRole("button", { name: ENABLE_BUTTON })).toBeEnabled();
  });

  it("閉じた時は表示中の policy を捨て、開き直すと読み直す", async () => {
    policyReplies.get.push(reviewOnly(3), manualApply(4));
    const first = renderDialog();
    expect(await screen.findByText(STOPPED_TEXT)).toBeInTheDocument();
    first.rerender(
      <ChronicleExtractDialog
        open={false}
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    first.rerender(
      <ChronicleExtractDialog
        open
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    await flush();
    expect(callsTo("narrative_runtime_policy_get")).toHaveLength(2);
    expect(screen.queryByText(STOPPED_TEXT)).not.toBeInTheDocument();
  });

  it("送信中は「有効にする」と「キャンセル」を押せず、二重に送らない", async () => {
    let resolveSet!: (value: Record<string, unknown>) => void;
    policyReplies.get.push(reviewOnly(3), reviewOnly(3), manualApply(4));
    policyReplies.set.push(
      new Promise<Record<string, unknown>>((resolve) => {
        resolveSet = resolve;
      }),
    );
    renderDialog();
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "有効にする" }));
    await waitFor(() => expect(setArgs()).toHaveLength(1));
    expect(
      within(dialog).getByRole("button", { name: "有効にする" }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "キャンセル" }),
    ).toBeDisabled();
    resolveSet(manualApply(4));
    expect(await screen.findByText(DONE_TEXT)).toBeInTheDocument();
    expect(setArgs()).toHaveLength(1);
  });

  it("送る前に閉じた後で最新の読み取りが返っても、送らない", async () => {
    let resolveLatest!: (value: Record<string, unknown>) => void;
    policyReplies.get.push(
      reviewOnly(3),
      new Promise<Record<string, unknown>>((resolve) => {
        resolveLatest = resolve;
      }),
    );
    const { rerender } = renderDialog();
    await confirmEnable();
    await waitFor(() =>
      expect(callsTo("narrative_runtime_policy_get")).toHaveLength(2),
    );
    rerender(
      <ChronicleExtractDialog
        open={false}
        scope={SCOPE_A}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    resolveLatest(reviewOnly(5));
    await flush();
    expect(callsTo("narrative_runtime_policy_set")).toHaveLength(0);
  });

  it("set の応答が壊れていても、読み直しが manual-apply なら完了の文（status）。版違いの文は出ない", async () => {
    policyReplies.get.push(reviewOnly(3), reviewOnly(3), manualApply(4));
    policyReplies.set.push(policyPayload({ version: null }));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(DONE_TEXT)).toHaveAttribute(
      "role",
      "status",
    );
    expect(screen.queryByText(STALE_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByText(FAILED_TEXT)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: ENABLE_BUTTON }),
    ).not.toBeInTheDocument();
  });

  it("set の応答が壊れて読み直しも有効でなければ、版違いではなく失敗の文（alert）", async () => {
    policyReplies.get.push(reviewOnly(3), reviewOnly(3), reviewOnly(4));
    policyReplies.set.push(policyPayload({ version: null }));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(FAILED_TEXT)).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.queryByText(STALE_TEXT)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: ENABLE_BUTTON })).toBeEnabled();
  });

  it("送る前の最新の応答が壊れていたら、送らず、失敗の文を出し、ボタンは残す", async () => {
    policyReplies.get.push(reviewOnly(3), reviewOnly(3, { version: null }));
    renderDialog();
    await confirmEnable();
    expect(await screen.findByText(FAILED_TEXT)).toHaveAttribute(
      "role",
      "alert",
    );
    await waitFor(() => expect(confirmDialog()).not.toBeInTheDocument());
    expect(callsTo("narrative_runtime_policy_set")).toHaveLength(0);
    expect(screen.getByRole("button", { name: ENABLE_BUTTON })).toBeEnabled();
  });

  it("送る前の読み取りの間に作業場を切り替えたら、送らず、文も出さない", async () => {
    let resolveLatest!: (value: Record<string, unknown>) => void;
    policyReplies.get.push(
      reviewOnly(3),
      new Promise<Record<string, unknown>>((resolve) => {
        resolveLatest = resolve;
      }),
    );
    const { rerender } = renderDialog();
    await confirmEnable();
    await waitFor(() =>
      expect(callsTo("narrative_runtime_policy_get")).toHaveLength(2),
    );
    publishScope(SCOPE_B);
    rerender(
      <ChronicleExtractDialog
        open
        scope={SCOPE_B}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    // 作業場 A の読みは後から返るが、送らない（set が呼ばれない）。
    resolveLatest(reviewOnly(5));
    await flush();
    expect(callsTo("narrative_runtime_policy_set")).toHaveLength(0);
    expect(screen.queryByText(DONE_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByText(STALE_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByText(FAILED_TEXT)).not.toBeInTheDocument();
  });

  it("送る前の読み取りの間に作業場を切り替えたら、確認ダイアログを文なしで閉じ、古い読みで表示を変えない", async () => {
    let resolveLatest!: (value: Record<string, unknown>) => void;
    policyReplies.get.push(
      reviewOnly(3),
      new Promise<Record<string, unknown>>((resolve) => {
        resolveLatest = resolve;
      }),
    );
    const { rerender } = renderDialog();
    await confirmEnable();
    await waitFor(() =>
      expect(callsTo("narrative_runtime_policy_get")).toHaveLength(2),
    );
    publishScope(SCOPE_B);
    // 親は閉じず、画面は開いたまま作業場だけが変わる（確認だけを閉じる形）。
    rerender(
      <ChronicleExtractDialog
        open
        scope={SCOPE_B}
        isActive
        onOpenChange={vi.fn()}
      />,
    );
    resolveLatest(manualApply(5));
    await waitFor(() => expect(confirmDialog()).not.toBeInTheDocument());
    expect(callsTo("narrative_runtime_policy_set")).toHaveLength(0);
    expect(screen.queryByText(DONE_TEXT)).not.toBeInTheDocument();
    // 古い読み（manual-apply）で表示を変えない。ボタンは残る。
    expect(screen.getByRole("button", { name: ENABLE_BUTTON })).toBeEnabled();
  });
});
