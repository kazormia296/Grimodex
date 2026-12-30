// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHRONICLE_EXTRACT_ARTIFACT_KINDS as kinds } from "@/application/narrative-extraction/extractionContract";
import { CHRONICLE_EVENT_PROPOSAL_KIND } from "@/features/narrative-extraction/proposals/chronicleEventProposal";
import { ChronicleExtractionProgress } from "./ChronicleExtractionProgress";
import {
  buildProposalSafetyFlags,
  resetChronicleExtractionStoreForTests,
  useChronicleExtractionStore,
  type ChronicleExtractionReviewProjection,
  type ChronicleReviewProposal,
  type ProbableDuplicateChoice,
} from "./chronicleExtractionStore";
import type { CreateChronicleEventProposalPayloadV1 } from "@/features/narrative-extraction/proposals/chronicleEventProposal";

const approveMock = vi.hoisted(() => vi.fn());
const decideMock = vi.hoisted(() => vi.fn());
const retryApplyMock = vi.hoisted(() => vi.fn());
const readApplyOrder = vi.hoisted(() => vi.fn());
const refreshReviewMock = vi.hoisted(() => vi.fn());
const listEventsMock = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const candidatesMock = vi.hoisted(() => vi.fn());
// The re-read of one proposal: the default is the empty one; U4d tests set their own.
const targetMock = vi.hoisted(() =>
  vi.fn<(actionRef: { proposalId: string }) => Promise<unknown>>(async () => ({
    kind: "target",
    target: { proposal: { existingEvents: [] } },
  })),
);

vi.mock("./extraction/chronicleProposalActions", () => ({
  getChronicleProposalActionTarget: targetMock,
  approveAndApplyChronicleProposal: approveMock,
  recordChronicleProposalRejectionOrHold: decideMock,
  resolveChronicleProposalDuplicate: decideDuplicateMock,
  resolveChronicleProposalCandidates: candidatesMock,
  retryChronicleProposalApply: retryApplyMock,
  getChronicleProposalApplyOrder: readApplyOrder,
}));
const decideDuplicateMock = vi.hoisted(() => vi.fn());
const reviseMock = vi.hoisted(() => vi.fn());
const bulkMock = vi.hoisted(() => vi.fn());
const reapproveMock = vi.hoisted(() => vi.fn());
const bundleMock = vi.hoisted(() => vi.fn());
const recordRevisionMock = vi.hoisted(() => vi.fn());
const recordDecisionMock = vi.hoisted(() => vi.fn());
const redecidableMock = vi.hoisted(() => vi.fn());
const reapproveAppliedMock = vi.hoisted(() => vi.fn());

vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/nativeApi")
    >()),
    narrativeExtractionGetRunReviewBundle: bundleMock,
    narrativeExtractionListRedecidableProposals: redecidableMock,
    narrativeExtractionReapproveAppliedProposals: reapproveAppliedMock,
  }),
);
// The batch apply reads the narrative runtime policy first. In the browser mock
// that read waits for sql.js initialisation (about a second), which can outlast
// the test's waitFor. Resolve it directly so the wait only covers the test's own
// steps; the policy value itself is not part of these expectations.
vi.mock(
  "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi",
  () => ({
    getNarrativeRuntimePolicy: vi.fn(async () => null),
  }),
);
vi.mock("./extraction/compiler", () => ({
  compileCreateChronicleEventOperation: vi.fn(),
}));
vi.mock("./api", () => ({ listEvents: listEventsMock }));
vi.mock(
  "@/application/narrative-extraction/commitCoordinator",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/commitCoordinator")
    >()),
    prepareChronicleCommit: vi
      .fn()
      .mockRejectedValue(new Error("NARRATIVE_REVIEW_ONLY: settings")),
  }),
);

vi.mock("./chronicleExtractionApi", async () => {
  const actual = await vi.importActual<
    typeof import("./chronicleExtractionApi")
  >("./chronicleExtractionApi");
  return {
    ...actual,
    refreshChronicleReview: refreshReviewMock,
    recordChronicleProposalRevision: recordRevisionMock,
    recordChronicleProposalDecision: recordDecisionMock,
    reviseChronicleProposal: reviseMock,
    bulkApproveChronicleProposals: bulkMock,
    reapproveChronicleProposals: reapproveMock,
  };
});

import i18next from "@/lib/i18n";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { ChronicleProposalActionResult } from "./extraction/chronicleProposalActions";
import {
  chronicleActionResultText,
  ensureChronicleActionResultTranslations,
} from "./chronicleActionResultText";
import { ChronicleProposalReview } from "./ChronicleProposalReview";
import { ChronicleReapproveAllDialog } from "./ChronicleReapproveAllDialog";
import { ChronicleBulkApproveCommandError } from "./chronicleExtractionApi";

const ref = {
  projectId: "project-a",
  runId: "run-1",
  proposalSetId: "proposal-set-1",
  proposalId: "proposal-1",
  revisionId: "rev-1",
};

function payload(
  overrides: Partial<CreateChronicleEventProposalPayloadV1> = {},
): CreateChronicleEventProposalPayloadV1 {
  return {
    eventId: "event-1",
    title: "教会への砲撃",
    note: "補足メモ",
    actuality: "actual",
    significance: "scene-level",
    evidenceAnchorIds: ["anchor-1"],
    evidenceDocumentRefs: ["doc-1"],
    disclosure: { secret: true, revealDocumentRef: "doc-1" },
    unresolvedMetadata: {
      participantSurfaces: ["マルフーシャ", "ライカ"],
      locationSurface: "教会",
      temporalExpressions: ["翌朝"],
    },
    ...overrides,
  };
}

function proposal(
  overrides: Partial<ChronicleReviewProposal> = {},
): ChronicleReviewProposal {
  const base = payload();
  return {
    proposalId: "proposal-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: base.title,
    payload: base,
    plannedTitle: base.title,
    plannedMatch: { status: "none" },
    match: { status: "none" },
    evidence: [
      {
        anchorId: "anchor-1",
        quote: "教会の尖塔が砲撃で崩れ落ちた",
        documentRef: "doc-1",
        sceneId: "scene-1",
        sceneTitle: "教会籠城",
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
}

function projection(
  proposals: ChronicleReviewProposal[],
): ChronicleExtractionReviewProjection {
  return {
    runId: "run-1",
    projectId: "project-a",
    workspacePath: "/workspace-a",
    openRevision: 1,
    proposalSetId: "proposal-set-1",
    status: "completed",
    coverage: {
      mode: "partial",
      windowCount: 14,
      completedWindows: 12,
      gaps: [{ sourceRef: "src-a", reason: "Window 失敗" }],
    },
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 8,
      failed: 1,
      cancelled: 0,
    },
    proposals,
  };
}

describe("ChronicleExtractionProgress", () => {
  it("shows window progress, gaps, and proposal count", () => {
    render(
      <ChronicleExtractionProgress
        coverage={{
          windowCount: 14,
          completedWindows: 12,
          gaps: [{ reason: "Window 失敗", sourceRef: "src-a" }],
        }}
        taskCounts={{
          queued: 0,
          running: 0,
          completed: 8,
          failed: 1,
          cancelled: 0,
        }}
        proposalCount={8}
      />,
    );
    expect(screen.getByText(/解析 12\/14 Window/)).toBeInTheDocument();
    expect(screen.getByText(/1件の範囲欠落/)).toBeInTheDocument();
    expect(screen.getByText(/8件の提案/)).toBeInTheDocument();
    expect(screen.getByTestId("chronicle-extraction-gaps")).toHaveTextContent(
      "Window 失敗",
    );
  });
});

beforeEach(() => {
  publishCurrentProjectId("project-a");
  setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
});
afterEach(() => {
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

describe("ChronicleProposalReview", () => {
  beforeEach(() => {
    resetChronicleExtractionStoreForTests();
    publishCurrentProjectId("project-a");
    vi.clearAllMocks();
    publishCurrentProjectId("project-a");
    setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
    refreshReviewMock.mockReset().mockResolvedValue("applied");
    approveMock
      .mockReset()
      .mockImplementation(async (actionRef: typeof ref) => {
        const state = useChronicleExtractionStore.getState();
        state.reviseProposalFields(
          actionRef.proposalId,
          "rev-child",
          null,
          { status: "none" },
          { secret: false },
        );
        state.updateProposalStatus(actionRef.proposalId, "approved");
        return {
          kind: "approved-not-applied",
          ref: { ...actionRef, revisionId: "rev-child" },
          reason: "review-only",
          applied: false,
          approvalRecorded: true,
        };
      });
    decideMock
      .mockReset()
      .mockImplementation(
        async (actionRef: typeof ref, decision: "held" | "rejected") => {
          useChronicleExtractionStore
            .getState()
            .updateProposalStatus(actionRef.proposalId, decision);
          return {
            kind: "decision-recorded",
            ref: actionRef,
            decision,
            applied: false,
          };
        },
      );
    retryApplyMock.mockReset();
    decideDuplicateMock
      .mockReset()
      .mockImplementation(
        async (
          review: Extract<
            ChronicleProposalActionResult,
            { kind: "duplicate-review-required" }
          >,
          choice: "hold" | "skip-as-same" | "create-as-new",
        ) => {
          useChronicleExtractionStore
            .getState()
            .setProbableDuplicateChoice(review.ref.proposalId, choice);
          return choice === "create-as-new"
            ? {
                kind: "approved-not-applied",
                ref: review.ref,
                reason: "review-only",
                applied: false,
                approvalRecorded: true,
              }
            : {
                kind: "decision-recorded",
                ref: review.ref,
                decision: choice === "hold" ? "held" : "rejected",
                applied: false,
              };
        },
      );
    reviseMock.mockImplementation(
      async (args: {
        proposalId: string;
        patch: { title?: string; note?: string | null };
      }) => {
        const current = useChronicleExtractionStore
          .getState()
          .projection?.proposals.find(
            (item) => item.proposalId === args.proposalId,
          );
        const match =
          args.patch.title === undefined
            ? (current?.match ?? ({ status: "none" } as const))
            : args.patch.title.trim() === current?.plannedTitle
              ? current.plannedMatch
              : ({
                  status: "probable-duplicate",
                  candidates: ["撤退命令"],
                  reasons: ["title"],
                } as const);
        useChronicleExtractionStore
          .getState()
          .reviseProposalFields(
            args.proposalId,
            "rev-native-2",
            "sha256:review-revision-envelope",
            match,
            args.patch,
          );
      },
    );
    bulkMock.mockResolvedValue({
      runId: "run-1",
      approved: 0,
      skipped: [],
      failed: [],
      stopped: false,
      notSent: 0,
      refreshed: true,
      remaining: 0,
    });
  });

  it("renders list + detail split with evidence and unresolved metadata", () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal()]));
    render(<ChronicleProposalReview />);

    expect(screen.getByTestId("chronicle-proposal-review")).toBeInTheDocument();
    expect(
      screen.queryByTestId("chronicle-proposal-reveal-input"),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByText("Proposal一覧")).toBeInTheDocument();
    expect(screen.getByText("詳細")).toBeInTheDocument();
    expect(screen.getByDisplayValue("教会への砲撃")).toBeInTheDocument();
    expect(
      screen.getByText(/「教会の尖塔が砲撃で崩れ落ちた」/),
    ).toBeInTheDocument();
    expect(screen.getByText(/実際に発生 \/ scene-level/)).toBeInTheDocument();
    expect(
      screen.getByText(/参加者: マルフーシャ、ライカ/),
    ).toBeInTheDocument();
    expect(screen.getByText(/場所: 教会/)).toBeInTheDocument();
  });

  it("delegates approval of a marked proposal to PR 1 and records the decision on its child", async () => {
    const parent = payload();
    const child = {
      ...parent,
      disclosure: { ...parent.disclosure, secret: false },
    };
    const artifact = (artifactKind: string, payloadJson: unknown) => ({
      runId: ref.runId,
      artifactKind,
      payloadJson,
      payloadStorage: "inline-json",
    });
    bundleMock.mockResolvedValueOnce({
      ...ref,
      proposalSet: { ...ref, setKind: "chronicle.extract.review@1" },
      proposals: [
        {
          ...ref,
          kind: CHRONICLE_EVENT_PROPOSAL_KIND,
          proposalKey: "event-1:0",
          currentRevisionId: ref.revisionId,
          status: "unreviewed",
          payloadJson: parent,
        },
      ],
      artifacts: [
        artifact(kinds.proposals, {
          planned: [{ proposal: parent, match: { status: "none" } }],
        }),
        artifact(kinds.snapshot, { snapshot: { documents: [] } }),
        artifact(kinds.resolvedEvidence, { anchors: [] }),
      ],
    });
    recordRevisionMock.mockResolvedValueOnce({ revisionId: "rev-child" });
    recordDecisionMock.mockResolvedValueOnce(undefined);
    const actual = await vi.importActual<
      typeof import("./extraction/chronicleProposalActions")
    >("./extraction/chronicleProposalActions");
    approveMock.mockImplementationOnce(actual.approveAndApplyChronicleProposal);
    refreshReviewMock.mockImplementationOnce(async () => {
      const state = useChronicleExtractionStore.getState();
      state.applyNativeReviewRows(
        { ...ref, workspacePath: "/workspace-a", openRevision: 1 },
        [
          {
            proposalId: ref.proposalId,
            bulkApproval: null,
            sync: {
              revisionId: "rev-child",
              payload: child,
              status: "approved",
              reconciliationEnvelopeDigest: null,
              reconciliationEnvelopeSchemaVersion: null,
              match: { status: "none" },
              redecide: null,
              application: null,
              probableDuplicateChoice: null,
            },
          },
        ],
      );
      return "applied";
    });
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          bulkApproval: { eligible: false, reasons: ["r3-significance"] },
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    expect(
      await screen.findByText(
        "承認済み・年表への取り込みは設定で止まっています",
      ),
    ).toBeVisible();
    expect(approveMock).toHaveBeenCalledWith(ref);
    expect(reviseMock).not.toHaveBeenCalled();
    expect(recordRevisionMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expectedCurrentRevisionId: ref.revisionId,
        payload: child,
      }),
    );
    expect(recordDecisionMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        proposalId: ref.proposalId,
        revisionId: "rev-child",
        decision: "approved",
      }),
    );
  });

  it.each([
    ["create-as-new", "別の出来事として入れる"],
    ["skip-as-same", "同じものとして入れない"],
    ["hold", "保留"],
  ] as const)(
    "sends %s from both duplicate origins without a candidate name",
    async (choice, label) => {
      const state = useChronicleExtractionStore.getState();
      const known = proposal({
        match: {
          status: "probable-duplicate",
          candidates: [],
          reasons: ["human-title-revision"],
        },
      });
      state.setProjection(projection([known]));
      const view = render(<ChronicleProposalReview key="review" />);
      fireEvent.click(screen.getByRole("button", { name: label }));
      await waitFor(() =>
        expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(
          0,
        ),
      );
      expect(decideDuplicateMock).toHaveBeenCalledWith(
        expect.objectContaining({ ref, origin: "review" }),
        choice,
      );

      const duplicate = {
        kind: "duplicate-review-required",
        ref,
        origin: "apply",
        approvalRecorded: true,
        applied: false,
      } as const;
      retryApplyMock.mockResolvedValueOnce(duplicate);
      act(() =>
        state.setProjection(projection([proposal({ status: "approved" })])),
      );
      view.rerender(<ChronicleProposalReview key="apply" />);
      fireEvent.click(screen.getByRole("button", { name: "年表に入れる" }));
      expect(
        await screen.findByText(/承認済み・取り込み待ちです/),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(decideDuplicateMock).toHaveBeenLastCalledWith(duplicate, choice);
    },
  );

  it.each(["project", "run"] as const)(
    "drops a pending result after a %s switch and keeps a second click out",
    async (switchKind) => {
      let finish!: (result: ChronicleProposalActionResult) => void;
      approveMock.mockReturnValueOnce(
        new Promise<ChronicleProposalActionResult>((resolve) => {
          finish = resolve;
        }),
      );
      const state = useChronicleExtractionStore.getState();
      const start = projection([proposal()]);
      state.setProjection(start);
      const onImported = vi.fn();
      render(<ChronicleProposalReview onImported={onImported} />);
      const approve = screen.getByRole("button", { name: "承認" });
      act(() => {
        approve.click();
        approve.click();
      });
      expect(approveMock).toHaveBeenCalledTimes(1);
      act(() => {
        if (switchKind === "project") publishCurrentProjectId("project-b");
        state.setProjection(
          switchKind === "project"
            ? { ...start, projectId: "project-b" }
            : { ...start, runId: "run-2" },
        );
      });
      await act(async () =>
        finish({ kind: "applied", ref, commitId: "commit-1", applied: true }),
      );
      expect(
        screen.queryByText("年表に取り込みました"),
      ).not.toBeInTheDocument();
      expect(refreshReviewMock).not.toHaveBeenCalled();
      expect(onImported).not.toHaveBeenCalled();
    },
  );

  it("requires a confirmed refresh before a write with an unknown outcome can be sent again", async () => {
    approveMock.mockResolvedValueOnce({
      kind: "failed",
      ref,
      stage: "apply",
      code: "NIR IR Revision",
      approvalRecorded: true,
      applied: "unknown",
      retry: "reload",
      evidenceChanged: false,
      changedSceneIds: [],
    });
    refreshReviewMock.mockResolvedValueOnce("failed");
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal()]));
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    expect(await screen.findByText(/取り込みを確認できません/)).toBeVisible();
    expect(screen.getByRole("button", { name: "承認" })).toBeDisabled();
    expect(approveMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "承認" })).toBeEnabled(),
    );
    expect(refreshReviewMock).toHaveBeenCalledTimes(2);
  });

  it("publishes decision persistence as a shared Apply interlock", async () => {
    let resolveDecision!: (result: ChronicleProposalActionResult) => void;
    approveMock.mockReturnValueOnce(
      new Promise<ChronicleProposalActionResult>((resolve) => {
        resolveDecision = resolve;
      }),
    );
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal()]));
    render(<ChronicleProposalReview />);

    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    await waitFor(() =>
      expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(
        1,
      ),
    );
    expect(screen.getByRole("button", { name: "却下" })).toBeDisabled();

    await act(async () => {
      resolveDecision({ kind: "stale", ref });
      await Promise.resolve();
    });
    expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(0);
  });

  it("shows already-satisfied as completed / not applicable", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          applicability: "already-satisfied",
          payload: null,
          match: { status: "already-satisfied", existingRef: "ev-old" },
          displayTitle: "既存登録済み",
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    expect(
      screen.getByText(/既に同じEventが登録されています。適用不要/),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("chronicle-proposal-title-input"),
    ).not.toBeInTheDocument();
  });

  it("offers probable-duplicate choices", async () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          match: {
            status: "probable-duplicate",
            candidates: ["教会砲撃"],
            reasons: ["title"],
          },
          safety: buildProposalSafetyFlags({
            match: {
              status: "probable-duplicate",
              candidates: ["教会砲撃"],
              reasons: ["title"],
            },
            actuality: "actual",
            evidenceMethods: ["exact"],
          }),
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    expect(
      screen.queryByRole("button", { name: "承認" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "同じものとして入れない" }),
    );
    await waitFor(() => {
      expect(
        useChronicleExtractionStore.getState().projection?.proposals[0]
          ?.probableDuplicateChoice,
      ).toBe("skip-as-same");
    });
    expect(
      useChronicleExtractionStore.getState().projection?.proposals[0]?.status,
    ).toBe("rejected");
    expect(decideDuplicateMock).toHaveBeenCalledWith(
      expect.objectContaining({ ref, origin: "review" }),
      "skip-as-same",
    );
  });

  it("restores ordinary review controls after an exact sealed-title revert", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ status: "approved" })]));
    render(<ChronicleProposalReview />);
    const input = screen.getByTestId("chronicle-proposal-title-input");
    fireEvent.change(input, { target: { value: "撤退命令" } });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(
        useChronicleExtractionStore.getState().projection?.proposals[0]
          ?.displayTitle,
      ).toBe("撤退命令");
    });
    const updated =
      useChronicleExtractionStore.getState().projection?.proposals[0];
    expect(updated?.status).toBe("unreviewed");
    expect(updated?.revisionId).toBe("rev-native-2");
    expect(updated?.match).toEqual({
      status: "probable-duplicate",
      candidates: ["撤退命令"],
      reasons: ["title"],
    });
    expect(
      screen.queryByRole("button", { name: "承認" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "同じものとして入れない" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "別の出来事として入れる" }),
    ).toBeEnabled();
    fireEvent.click(
      screen.getByRole("button", { name: "別の出来事として入れる" }),
    );
    await waitFor(() => {
      expect(
        useChronicleExtractionStore.getState().projection?.proposals[0]
          ?.probableDuplicateChoice,
      ).toBe("create-as-new");
    });

    expect(screen.getByRole("button", { name: "年表に入れる" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "同じものとして入れない" }),
    ).toBeEnabled();

    const revertedInput = screen.getByTestId("chronicle-proposal-title-input");
    fireEvent.change(revertedInput, {
      target: { value: "教会への砲撃" },
    });
    fireEvent.blur(revertedInput);
    await waitFor(() => {
      expect(
        useChronicleExtractionStore.getState().projection?.proposals[0]
          ?.displayTitle,
      ).toBe("教会への砲撃");
    });
    const reverted =
      useChronicleExtractionStore.getState().projection?.proposals[0];
    expect(reverted?.status).toBe("unreviewed");
    expect(reverted?.match).toEqual({ status: "none" });
    expect(reverted?.probableDuplicateChoice).toBeNull();
    expect(
      screen.queryByRole("button", { name: "別の出来事として入れる" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "承認" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "却下" })).toBeEnabled();
    expect(reviseMock).toHaveBeenCalledTimes(2);
  });
});

const ELIGIBLE = { eligible: true, reasons: [] } as const;

function bulkOutcome(
  overrides: Partial<{
    runId: string;
    approved: number;
    approvedRows: {
      proposalId: string;
      revisionId: string;
      decisionId: string;
    }[];
    skipped: { proposalId: string; reasons: string[] }[];
    failed: { proposalId: string; code: string }[];
    stopped: boolean;
    notSent: number;
    refreshed: boolean;
    remaining: number;
    candidateEvents: number;
  }> = {},
) {
  return {
    runId: "run-1",
    approved: 0,
    approvedRows: [],
    skipped: [],
    failed: [],
    stopped: false,
    notSent: 0,
    refreshed: true,
    remaining: 0,
    candidateEvents: 0,
    ...overrides,
  };
}

describe("ChronicleProposalReview: bulk approve (BAO/1)", () => {
  beforeEach(() => {
    resetChronicleExtractionStoreForTests();
    vi.clearAllMocks();
    bulkMock.mockResolvedValue(bulkOutcome());
    retryApplyMock.mockReset();
    refreshReviewMock.mockReset().mockResolvedValue("applied");
    readApplyOrder.mockReset().mockResolvedValue({
      createdAt: "2026-08-26",
      proposalSetId: projection([]).proposalSetId,
      indexByProposalId: new Map([
        ["proposal-1", 0],
        ["prior", 1],
        ["skipped", 2],
        ["failed", 3],
      ]),
    });
  });

  const child = {
    proposalId: "proposal-1",
    revisionId: "child-revision",
    decisionId: "decision",
  };

  const batchButton = () =>
    screen.getByRole("button", { name: "承認済みをまとめて年表に入れる" });
  const renderFooter = (button: React.ReactNode) => button;
  const batchFailure = {
    kind: "failed",
    ref,
    stage: "apply",
    code: "NEX_TEST",
    applied: false,
    approvalRecorded: true,
    retry: "apply-only",
    evidenceChanged: false,
    changedSceneIds: [],
  } as const;

  it.each(["completion", "exception"])(
    "blocks project reapproval until E2 releases its slot after %s",
    async (ending) => {
      useChronicleExtractionStore
        .getState()
        .setProjection(projection([proposal({ status: "approved" })]));
      let finish!: (value: ChronicleProposalActionResult) => void;
      retryApplyMock.mockReturnValueOnce(
        new Promise<ChronicleProposalActionResult>((resolve) => {
          finish = resolve;
        }),
      );
      redecidableMock.mockResolvedValue({
        items: [
          {
            proposalId: "removed",
            revisionId: "r-removed",
            title: "年表の提案",
            evidenceSceneIds: [],
            evidenceSceneIdsTruncated: false,
            rejectedAt: "2026-12-06T00:00:00Z",
            removedVia: null,
          },
        ],
        total: 1,
        limit: 50,
        nextCursor: null,
      });
      reapproveAppliedMock.mockResolvedValue({
        approved: [{ proposalId: "removed" }],
        skipped: [],
        failed: [],
        stopped: false,
      });
      const onImported = () => {
        if (ending === "exception") throw new Error("E2 completion failed");
      };
      const tree = (open: boolean) => (
        <>
          <ChronicleProposalReview
            renderFooter={renderFooter}
            onImported={onImported}
          />
          <ChronicleReapproveAllDialog
            projectId={ref.projectId}
            open={open}
            onOpenChange={vi.fn()}
          />
        </>
      );
      const view = render(tree(false));
      fireEvent.click(batchButton());
      await waitFor(() => expect(retryApplyMock).toHaveBeenCalledTimes(1));
      view.rerender(tree(true));
      const reapproveButton = await screen.findByRole("button", {
        name: "「年表の提案」を承認し直す",
      });
      fireEvent.click(reapproveButton);
      expect(
        await screen.findByText(
          "別の操作が進行中です。終わってからもう一度押してください。",
        ),
      ).toBeVisible();
      expect(reapproveAppliedMock).not.toHaveBeenCalled();
      await act(async () =>
        finish({ kind: "applied", ref, commitId: "c1", applied: true }),
      );
      fireEvent.click(reapproveButton);
      expect(await screen.findByText("1 件を承認し直しました。")).toBeVisible();
      expect(reapproveAppliedMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["E2", "E3"])(
    "shows each %s result on its proposal card with the individual actions",
    async (mode) => {
      const outcomes = [
        {
          proposalId: "proposal-1",
          result: {
            kind: "duplicate-review-required",
            ref,
            origin: "apply",
            approvalRecorded: true,
            applied: false,
          },
          message: "承認済み・取り込み待ちです",
          buttons: ["別の出来事として入れる", "同じものとして入れない", "保留"],
        },
        {
          proposalId: "prior",
          result: batchFailure,
          message: "年表に入れられませんでした",
          buttons: ["取り込みだけやり直す"],
        },
        {
          proposalId: "skipped",
          result: {
            kind: "approved-not-applied",
            ref,
            approvalRecorded: true,
            applied: false,
            reason: "review-only",
          },
          message: "承認済み・年表への取り込みは設定で止まっています",
          buttons: ["年表に入れる"],
        },
        {
          proposalId: "failed",
          result: {
            ...batchFailure,
            code: "IPC_TIMEOUT",
            stage: "prepare",
            retry: "reload",
          },
          message: "取り込みを確認できません",
          buttons: ["再読み込み"],
        },
        {
          proposalId: "stale",
          result: { kind: "stale", ref },
          message: "この提案の状態が変わりました",
          buttons: ["再読み込み"],
        },
      ] satisfies {
        proposalId: string;
        result: ChronicleProposalActionResult;
        message: string;
        buttons: string[];
      }[];
      const rows = outcomes.map(({ proposalId }) =>
        proposal({ proposalId, status: "approved" }),
      );
      const state = useChronicleExtractionStore.getState();
      const current = projection(rows);
      if (mode === "E3") {
        state.setProjection(
          projection(
            rows.map((row) => ({
              ...row,
              status: "unreviewed",
              bulkApproval: ELIGIBLE,
            })),
          ),
        );
        bulkMock.mockImplementation(async () => {
          useChronicleExtractionStore.setState({ projection: current });
          return bulkOutcome({
            approved: rows.length,
            approvedRows: rows.map(({ proposalId }) => ({
              proposalId,
              revisionId: ref.revisionId,
              decisionId: "decision",
            })),
          });
        });
      } else {
        state.setProjection(current);
      }
      readApplyOrder.mockResolvedValue({
        createdAt: "2026-12-06",
        proposalSetId: ref.proposalSetId,
        indexByProposalId: new Map(
          rows.map(({ proposalId }, index) => [proposalId, index]),
        ),
      });
      retryApplyMock.mockImplementation(async (actionRef: typeof ref) => ({
        ...outcomes.find(
          ({ proposalId }) => proposalId === actionRef.proposalId,
        )?.result,
        ref: actionRef,
      }));
      render(<ChronicleProposalReview renderFooter={renderFooter} />);
      fireEvent.click(
        mode === "E2"
          ? batchButton()
          : screen.getByTestId("chronicle-bulk-approve-safe"),
      );
      await waitFor(() =>
        expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
          "1 件は確認待ち",
        ),
      );
      for (const { proposalId, message, buttons } of outcomes) {
        const card = within(
          screen.getByTestId(`chronicle-proposal-card-${proposalId}`),
        );
        expect(
          card.getByTestId(`chronicle-action-result-${proposalId}`),
        ).toHaveTextContent(message);
        for (const name of buttons)
          expect(card.getByRole("button", { name })).toBeEnabled();
      }
      fireEvent.click(batchButton());
      await waitFor(() => expect(retryApplyMock).toHaveBeenCalledTimes(9));
      expect(
        retryApplyMock.mock.calls.filter(
          ([target]) => target.proposalId === "failed",
        ),
      ).toHaveLength(1);
    },
  );

  it.each(["applied", "already-applied"] as const)(
    "clears an earlier card failure after an E2 %s result",
    async (kind) => {
      useChronicleExtractionStore
        .getState()
        .setProjection(projection([proposal({ status: "approved" })]));
      retryApplyMock
        .mockResolvedValueOnce(batchFailure)
        .mockResolvedValueOnce({ kind, ref, commitId: "c1", applied: true });
      render(<ChronicleProposalReview renderFooter={renderFooter} />);
      fireEvent.click(screen.getByRole("button", { name: "年表に入れる" }));
      expect(
        await screen.findByTestId("chronicle-action-result-proposal-1"),
      ).toHaveTextContent("年表に入れられませんでした");
      fireEvent.click(batchButton());
      await waitFor(() =>
        expect(
          screen.queryByTestId("chronicle-action-result-proposal-1"),
        ).toBeNull(),
      );
    },
  );

  it("holds the operation slot from approval into review-only import and uses only Native's approved child", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(
        projection([
          proposal({ bulkApproval: ELIGIBLE }),
          proposal({ proposalId: "prior", status: "approved" }),
          proposal({ proposalId: "skipped", bulkApproval: ELIGIBLE }),
          proposal({ proposalId: "failed", bulkApproval: ELIGIBLE }),
        ]),
      );
    bulkMock.mockResolvedValue(
      bulkOutcome({
        approved: 1,
        approvedRows: [child],
        skipped: [{ proposalId: "skipped", reasons: ["revision-changed"] }],
        failed: [{ proposalId: "failed", code: "NEX_TEST" }],
      }),
    );
    retryApplyMock.mockImplementation(async (ref) => {
      expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(
        1,
      );
      expect(
        useChronicleExtractionStore.getState().tryBeginApplyMutation(),
      ).toBe(false);
      return {
        kind: "approved-not-applied",
        ref,
        reason: "review-only",
        approvalRecorded: true,
        applied: false,
      };
    });
    const onImported = vi.fn();
    render(<ChronicleProposalReview onImported={onImported} />);
    fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
    const note = await screen.findByTestId("chronicle-bulk-approve-result");
    expect(note).toHaveTextContent("1 件を承認しました");
    expect(note).toHaveTextContent("承認の対象外 1 件");
    expect(note).toHaveTextContent("承認の失敗 1 件");
    expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
      "1 件は承認済み・年表への取り込みは設定で止まっています",
    );
    expect(retryApplyMock).toHaveBeenCalledExactlyOnceWith({
      ...ref,
      revisionId: child.revisionId,
    });
    expect(refreshReviewMock).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it.each(["stopped", "unknown"])(
    "leaves newly approved rows for E2 when approval is %s",
    async (state) => {
      useChronicleExtractionStore
        .getState()
        .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
      const reflectApproval = () =>
        useChronicleExtractionStore
          .getState()
          .updateProposalStatus(child.proposalId, "approved");
      bulkMock.mockImplementation(async () => {
        if (state === "stopped") {
          reflectApproval();
          return bulkOutcome({
            approved: 1,
            approvedRows: [child],
            stopped: true,
          });
        }
        throw new Error("UNKNOWN");
      });
      refreshReviewMock.mockImplementation(async () => {
        reflectApproval();
        return "applied";
      });
      render(<ChronicleProposalReview renderFooter={(button) => button} />);
      fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
      await waitFor(() =>
        expect(
          screen.getByRole("button", {
            name: "承認済みをまとめて年表に入れる",
          }),
        ).toBeEnabled(),
      );
      expect(retryApplyMock).not.toHaveBeenCalled();
      expect(refreshReviewMock).toHaveBeenCalledTimes(
        state === "unknown" ? 1 : 0,
      );
    },
  );

  it("counts, marks and enables by Native's judgement only", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        // Plan-time flags are green, but Native has said nothing: no mark.
        proposal({ proposalId: "flags-green", bulkApproval: null }),
        proposal({
          proposalId: "native-eligible",
          proposalKey: "k2",
          bulkApproval: ELIGIBLE,
          safety: {
            fresh: false,
            evidenceExact: false,
            actualitySettled: false,
            noDuplicate: false,
            lossless: false,
            noDeps: false,
            riskLow: false,
          },
        }),
        proposal({
          proposalId: "native-not",
          proposalKey: "k3",
          bulkApproval: { eligible: false, reasons: ["r3-significance"] },
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    expect(screen.getByTestId("chronicle-bulk-approve-safe")).toHaveTextContent(
      "条件を満たす提案をまとめて承認 (1)",
    );
    expect(screen.getByTestId("chronicle-bulk-approve-safe")).toBeEnabled();
    expect(
      screen.getByTestId("chronicle-proposal-bulk-target-native-eligible"),
    ).toHaveTextContent("まとめて承認の対象");
    expect(
      screen.queryByTestId("chronicle-proposal-bulk-target-flags-green"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("chronicle-proposal-bulk-target-native-not"),
    ).not.toBeInTheDocument();
  });

  it("always explains what the button does, and is disabled for zero targets", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          bulkApproval: { eligible: false, reasons: ["r3-significance"] },
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    const description = screen.getByTestId(
      "chronicle-bulk-approve-description",
    );
    expect(description).toHaveTextContent("まとめて承認の対象はありません。");
    expect(screen.getByTestId("chronicle-bulk-approve-safe")).toBeDisabled();
  });

  it("says the judgement could not be read, not 'no targets', when it is unknown", () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(
        projection([
          proposal({ bulkApproval: ELIGIBLE }),
          proposal({ proposalId: "p2", proposalKey: "k2", bulkApproval: null }),
        ]),
      );
    render(<ChronicleProposalReview />);
    expect(
      screen.getByTestId("chronicle-bulk-approve-unknown"),
    ).toHaveTextContent(
      "まとめて承認の対象を確かめられませんでした。画面を開き直してください。",
    );
    expect(
      screen.queryByTestId("chronicle-bulk-approve-description"),
    ).not.toBeInTheDocument();
  });

  it("does not call a decided proposal a target even if Native's judgement is older", () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(
        projection([proposal({ status: "approved", bulkApproval: ELIGIBLE })]),
      );
    render(<ChronicleProposalReview />);
    expect(
      screen.queryByTestId("chronicle-proposal-bulk-target-proposal-1"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("chronicle-bulk-approve-safe")).toBeDisabled();
  });

  it("clears the result of the last bulk approval when a one-at-a-time operation succeeds", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    decideMock.mockResolvedValue(undefined);
    bulkMock.mockResolvedValue(bulkOutcome({ approved: 1 }));
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
    await screen.findByTestId("chronicle-bulk-approve-result");
    fireEvent.click(screen.getByRole("button", { name: "却下" }));
    await waitFor(() =>
      expect(
        screen.queryByTestId("chronicle-bulk-approve-result"),
      ).not.toBeInTheDocument(),
    );
  });

  it("says the list could not be re-read when the whole command failed and the re-read failed", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    bulkMock.mockRejectedValueOnce(
      new ChronicleBulkApproveCommandError(new Error("NEX_BULK_DOWN"), false),
    );
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
    const error = await screen.findByTestId("chronicle-proposal-persist-error");
    expect(error).toHaveTextContent(
      "まとめて承認に失敗しました。一覧も読み直せませんでした。画面を開き直してください。",
    );
  });

  it("re-reads the list after an unexpected approval error", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    bulkMock.mockRejectedValueOnce(new Error("unexpected"));
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
    const error = await screen.findByTestId("chronicle-proposal-persist-error");
    expect(error).toHaveTextContent("一覧を読み直しました");
    expect(refreshReviewMock).toHaveBeenCalledTimes(1);
  });

  it("shows 'checking' while the first judgement read is in flight, not 'reopen'", () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: null })]));
    useChronicleExtractionStore.setState({ bulkJudgementReads: 1 });
    render(<ChronicleProposalReview />);
    expect(
      screen.getByTestId("chronicle-bulk-approve-loading"),
    ).toHaveTextContent("確かめています");
    expect(
      screen.queryByTestId("chronicle-bulk-approve-unknown"),
    ).not.toBeInTheDocument();
  });

  it("shows the count in the explanation", () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    render(<ChronicleProposalReview />);
    expect(
      screen.getByTestId("chronicle-bulk-approve-description"),
    ).toHaveTextContent("条件を満たす提案 1 件の秘密の印を外して承認します");
  });

  it("calls the command once on click, blocks a second run, and shows the result", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    let resolveBulk!: (value: ReturnType<typeof bulkOutcome>) => void;
    bulkMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveBulk = resolve;
      }),
    );
    render(<ChronicleProposalReview />);
    const button = screen.getByTestId("chronicle-bulk-approve-safe");
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(bulkMock).toHaveBeenCalledTimes(1);
    expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(1);
    // The Apply interlock: Apply cannot start while the bulk run is in flight.
    expect(useChronicleExtractionStore.getState().tryBeginApplyMutation()).toBe(
      false,
    );

    await act(async () => {
      resolveBulk(
        bulkOutcome({
          approved: 3,
          skipped: [
            { proposalId: "x", reasons: ["revision-changed"] },
            { proposalId: "y", reasons: ["revision-changed", "edited"] },
          ],
          failed: [{ proposalId: "z", code: "NEX_FAIL" }],
          remaining: 5,
        }),
      );
      await Promise.resolve();
    });
    const result = await screen.findByTestId("chronicle-bulk-approve-result");
    expect(result).toHaveTextContent("3 件を承認しました。");
    expect(result).toHaveTextContent("承認の対象外 2 件");
    expect(result).toHaveTextContent("承認の失敗 1 件");
    expect(result).toHaveTextContent("承認の前に提案が変わりました");
    expect(result).toHaveTextContent("個別に決める提案が 5 件残っています。");
    expect(result).not.toHaveTextContent("途中で止まりました");
    expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(0);
  });

  it("says when Native stopped partway, when the list is stale, and when some were not sent", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    bulkMock.mockResolvedValue(
      bulkOutcome({ stopped: true, refreshed: false, notSent: 7 }),
    );
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
    const result = await screen.findByTestId("chronicle-bulk-approve-result");
    expect(result).toHaveTextContent("途中で止まりました");
    expect(result).toHaveTextContent("一覧を読み直せませんでした");
    expect(result).toHaveTextContent("7 件は送っていません");
  });

  it("does not show a result after another Run became active", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
    await screen.findByTestId("chronicle-bulk-approve-result");
    act(() => {
      useChronicleExtractionStore.getState().setProjection({
        ...projection([proposal({ bulkApproval: null })]),
        runId: "run-2",
      });
    });
    expect(
      screen.queryByTestId("chronicle-bulk-approve-result"),
    ).not.toBeInTheDocument();
  });

  it("shows a general failure when the whole command fails, and can be retried", async () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    bulkMock.mockRejectedValueOnce(new Error("NEX_BULK_DOWN"));
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByTestId("chronicle-bulk-approve-safe"));
    const error = await screen.findByTestId("chronicle-proposal-persist-error");
    expect(error).toHaveTextContent("まとめて承認に失敗しました");
    expect(
      screen.queryByTestId("chronicle-bulk-approve-result"),
    ).not.toBeInTheDocument();
    expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(0);
    await waitFor(() =>
      expect(screen.getByTestId("chronicle-bulk-approve-safe")).toBeEnabled(),
    );
  });

  it("is disabled while Apply owns the review boundary", () => {
    useChronicleExtractionStore
      .getState()
      .setProjection(projection([proposal({ bulkApproval: ELIGIBLE })]));
    useChronicleExtractionStore.getState().tryBeginApplyMutation();
    render(<ChronicleProposalReview />);
    expect(screen.getByTestId("chronicle-bulk-approve-safe")).toBeDisabled();
  });

  it("shows one reason line for a non-target, reasons-to-show first, and none for review state", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          proposalId: "multi",
          bulkApproval: {
            eligible: false,
            reasons: ["edited", "r2-attribution", "r4-actuality"],
          },
        }),
        proposal({
          proposalId: "state-only",
          proposalKey: "k2",
          bulkApproval: { eligible: false, reasons: ["approved", "applied"] },
        }),
        proposal({
          proposalId: "unknown-judgement",
          proposalKey: "k3",
          bulkApproval: null,
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    expect(
      screen.getByTestId("chronicle-proposal-reasons-multi"),
    ).toHaveTextContent(
      "登場人物の発言や心の声の中の出来事です 試みたが成らなかった／阻まれた出来事です 編集した提案です",
    );
    expect(
      screen.queryByTestId("chronicle-proposal-reasons-state-only"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("chronicle-proposal-reasons-unknown-judgement"),
    ).not.toBeInTheDocument();
  });

  it("adds no reason line for a duplicate the card already shows", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          match: {
            status: "probable-duplicate",
            candidates: ["教会砲撃"],
            reasons: ["title"],
          },
          bulkApproval: { eligible: false, reasons: ["probable-duplicate"] },
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    expect(
      screen.getByText("同じ出来事が年表にあるかもしれません"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("chronicle-proposal-reasons-proposal-1"),
    ).not.toBeInTheDocument();
  });

  it("moves unreviewed proposals with a reason to show to the top, for display only", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          proposalId: "plain-1",
          proposalKey: "k1",
          bulkApproval: ELIGIBLE,
        }),
        proposal({
          proposalId: "shown-1",
          proposalKey: "k2",
          bulkApproval: { eligible: false, reasons: ["r3-significance"] },
        }),
        proposal({
          proposalId: "plain-2",
          proposalKey: "k3",
          bulkApproval: ELIGIBLE,
        }),
        proposal({
          proposalId: "shown-2",
          proposalKey: "k4",
          bulkApproval: { eligible: false, reasons: ["r1-narrative-frame"] },
        }),
        proposal({
          proposalId: "decided",
          proposalKey: "k5",
          status: "approved",
          bulkApproval: {
            eligible: false,
            reasons: ["approved", "r3-significance"],
          },
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    const shown = screen
      .getAllByTestId(/^chronicle-proposal-card-/)
      .map((node) => node.getAttribute("data-testid"));
    expect(shown).toEqual([
      "chronicle-proposal-card-shown-1",
      "chronicle-proposal-card-shown-2",
      "chronicle-proposal-card-plain-1",
      "chronicle-proposal-card-plain-2",
      "chronicle-proposal-card-decided",
    ]);
    // The store's order is untouched.
    expect(
      useChronicleExtractionStore
        .getState()
        .projection?.proposals.map((row) => row.proposalId),
    ).toEqual(["plain-1", "shown-1", "plain-2", "shown-2", "decided"]);
  });
});

describe("ChronicleProposalReview: approve again (SRD/1 RA7)", () => {
  const APPLICATION: NonNullable<ChronicleReviewProposal["application"]> = {
    commitId: "commit-1",
    revisionId: "rev-1",
    appliedEntityKind: "event",
    appliedEntityId: "event-1",
    createdAt: "2026-11-26T09:00:00.000Z",
    applicationKind: "normal",
    compensatesApplicationId: null,
  };
  const removed = (
    reapproval: { available: boolean; reason: string | null } = {
      available: true,
      reason: null,
    },
  ): ChronicleReviewProposal["redecide"] => ({
    rejectedBy: "event-removed",
    removedVia: "screen-delete",
    rejectedAt: "2026-11-26T10:00:00.000Z",
    reapproval: reapproval as never,
  });
  const outcome = (
    overrides: Partial<{
      approved: number;
      skipped: { proposalId: string; reason: string }[];
      failed: { proposalId: string; code: string }[];
      stopped: boolean;
      refreshed: boolean;
    }> = {},
  ) => ({
    approved: 1,
    skipped: [],
    failed: [],
    stopped: false,
    refreshed: true,
    ...overrides,
  });

  beforeEach(() => {
    resetChronicleExtractionStoreForTests();
    vi.clearAllMocks();
    reapproveMock.mockResolvedValue(outcome());
  });

  it("shows a removed proposal as rejected with what removed it, not as imported", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          status: "rejected",
          application: APPLICATION,
          redecide: removed(),
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    const card = screen.getByTestId("chronicle-proposal-card-proposal-1");
    expect(
      screen.getByTestId("chronicle-proposal-removed-proposal-1"),
    ).toHaveTextContent("却下（出来事を消したため）");
    expect(
      screen.getByTestId("chronicle-proposal-removed-proposal-1"),
    ).toHaveTextContent("年表での削除で外れました");
    expect(card).not.toHaveTextContent("取り込み済み（再適用しません）");
    expect(
      screen.getByTestId("chronicle-proposal-reapprove-proposal-1"),
    ).toBeEnabled();
    // Approve, reject and hold stay hidden for an applied proposal.
    expect(card).not.toHaveTextContent("却下しました");
    expect(
      screen.getByTestId("chronicle-proposal-applied-detail"),
    ).toHaveTextContent("この提案の承認は外れています");
  });

  it("keeps an applied proposal that Native did not take off as imported", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          status: "approved",
          application: APPLICATION,
          redecide: {
            rejectedBy: null,
            removedVia: null,
            rejectedAt: null,
            reapproval: { available: false, reason: "already-approved" },
          },
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    expect(
      screen.getByTestId("chronicle-proposal-card-proposal-1"),
    ).toHaveTextContent("取り込み済み（再適用しません）");
    expect(
      screen.queryByTestId("chronicle-proposal-reapprove-proposal-1"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("chronicle-reapprove-all"),
    ).not.toBeInTheDocument();
  });

  it("drops a previous failure when a reread observes the same proposal has been imported", async () => {
    const row = proposal({ status: "approved" });
    useChronicleExtractionStore.getState().setProjection(projection([row]));
    retryApplyMock.mockResolvedValueOnce({
      kind: "failed",
      ref,
      stage: "apply",
      code: "NEX_TEST",
      applied: false,
      approvalRecorded: true,
      retry: "apply-only",
      evidenceChanged: false,
      changedSceneIds: [],
    });
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByRole("button", { name: "年表に入れる" }));
    expect(
      await screen.findByTestId("chronicle-action-result-proposal-1"),
    ).toHaveTextContent("年表に入れられませんでした");
    act(() =>
      useChronicleExtractionStore.setState({
        projection: projection([{ ...row, application: APPLICATION }]),
      }),
    );
    expect(
      screen.getByTestId("chronicle-proposal-card-proposal-1"),
    ).toHaveTextContent("取り込み済み（再適用しません）");
    expect(
      screen.queryByTestId("chronicle-action-result-proposal-1"),
    ).toBeNull();
  });

  it("disables the button and says why when Native says it cannot be approved again", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          status: "rejected",
          application: APPLICATION,
          redecide: removed({ available: false, reason: "event-missing" }),
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    expect(
      screen.getByTestId("chronicle-proposal-reapprove-proposal-1"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("chronicle-proposal-reapprove-blocked-proposal-1"),
    ).toHaveTextContent("取り込んだ出来事が年表にありません");
    expect(screen.getByTestId("chronicle-reapprove-all")).toBeDisabled();
  });

  it("does not claim imported or rejected when the state could not be checked", () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          status: "approved",
          application: APPLICATION,
          redecide: "unverified",
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    const card = screen.getByTestId("chronicle-proposal-card-proposal-1");
    expect(
      screen.getByTestId("chronicle-proposal-unverified-proposal-1"),
    ).toHaveTextContent("確かめられませんでした");
    expect(card).not.toHaveTextContent("取り込み済み（再適用しません）");
    expect(card).not.toHaveTextContent("却下（出来事を消したため）");
    expect(
      screen.queryByTestId("chronicle-proposal-reapprove-proposal-1"),
    ).not.toBeInTheDocument();
  });

  it("approves one proposal again from its card and shows the result", async () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          status: "rejected",
          application: APPLICATION,
          redecide: removed(),
        }),
      ]),
    );
    render(<ChronicleProposalReview />);
    fireEvent.click(
      screen.getByTestId("chronicle-proposal-reapprove-proposal-1"),
    );
    await waitFor(() =>
      expect(reapproveMock).toHaveBeenCalledWith(["proposal-1"]),
    );
    expect(
      await screen.findByTestId("chronicle-reapprove-result"),
    ).toHaveTextContent("1 件を承認し直しました。");
  });

  it("shows the proposal as imported again once the re-read says it was approved", async () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          status: "rejected",
          application: APPLICATION,
          redecide: removed(),
        }),
      ]),
    );
    // The command re-reads the review itself; stand in for that re-read.
    reapproveMock.mockImplementationOnce(async () => {
      const store = useChronicleExtractionStore.getState();
      const current = store.projection!;
      store.setProjection({
        ...current,
        proposals: current.proposals.map((item) => ({
          ...item,
          status: "approved" as const,
          redecide: {
            rejectedBy: null,
            removedVia: null,
            rejectedAt: null,
            reapproval: {
              available: false,
              reason: "already-approved" as const,
            },
          },
        })),
      });
      return outcome();
    });
    render(<ChronicleProposalReview />);
    fireEvent.click(
      screen.getByTestId("chronicle-proposal-reapprove-proposal-1"),
    );
    expect(
      await screen.findByText("取り込み済み（再適用しません）"),
    ).toBeTruthy();
    expect(
      screen.queryByTestId("chronicle-proposal-removed-proposal-1"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("chronicle-reapprove-all"),
    ).not.toBeInTheDocument();
  });

  it("counts only what Native says can be approved again, and sends the whole screen", async () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          proposalId: "can",
          proposalKey: "k1",
          status: "rejected",
          application: APPLICATION,
          redecide: removed(),
        }),
        proposal({
          proposalId: "cannot",
          proposalKey: "k2",
          status: "rejected",
          application: APPLICATION,
          redecide: removed({ available: false, reason: "revision-changed" }),
        }),
        proposal({ proposalId: "unapplied", proposalKey: "k3" }),
      ]),
    );
    reapproveMock.mockResolvedValueOnce(
      outcome({
        approved: 1,
        skipped: [{ proposalId: "cannot", reason: "revision-changed" }],
      }),
    );
    render(<ChronicleProposalReview />);
    const button = screen.getByTestId("chronicle-reapprove-all");
    expect(button).toHaveTextContent(
      "出来事を消して外れた提案をまとめて承認し直す (1)",
    );
    fireEvent.click(button);
    await waitFor(() => expect(reapproveMock).toHaveBeenCalledWith(undefined));
    const result = await screen.findByTestId("chronicle-reapprove-result");
    expect(result).toHaveTextContent("1 件は飛ばしました（");
    expect(result).toHaveTextContent("取り込んだ後に提案が変わりました");
  });

  it("says whether the list was re-read when the whole command failed", async () => {
    useChronicleExtractionStore.getState().setProjection(
      projection([
        proposal({
          status: "rejected",
          application: APPLICATION,
          redecide: removed(),
        }),
      ]),
    );
    reapproveMock.mockRejectedValueOnce(
      new ChronicleBulkApproveCommandError(new Error("boom"), false),
    );
    render(<ChronicleProposalReview />);
    fireEvent.click(screen.getByTestId("chronicle-reapprove-all"));
    expect(
      await screen.findByTestId("chronicle-proposal-persist-error"),
    ).toHaveTextContent("一覧も読み直せませんでした");
  });
});

describe("shared author-facing action results", () => {
  const failure = {
    kind: "failed",
    ref,
    stage: "apply",
    applied: false,
    approvalRecorded: true,
    code: "NIR IR Revision NEX_RAW_ERROR",
    retry: "apply-only",
    evidenceChanged: false,
    changedSceneIds: [],
  } as const;
  const cases = [
    [
      { kind: "applied", ref, commitId: "c", applied: true },
      "年表に取り込みました",
      "Added to the timeline.",
    ],
    [
      { kind: "already-applied", ref, commitId: "c", applied: true },
      "すでに年表に入っています",
      "Already in the timeline.",
    ],
    [
      {
        kind: "approved-not-applied",
        ref,
        reason: "review-only",
        applied: false,
        approvalRecorded: true,
      },
      "承認済み・年表への取り込みは設定で止まっています",
      "Approved. Timeline import is turned off in settings.",
    ],
    [
      {
        kind: "approved-not-applied",
        ref,
        reason: "engine-disabled",
        applied: false,
        approvalRecorded: true,
      },
      "承認済み・現在は年表への取り込みを利用できません",
      "Approved. Timeline import is currently unavailable.",
    ],
    [
      { kind: "decision-recorded", ref, decision: "rejected", applied: false },
      "却下しました",
      "Rejected.",
    ],
    [
      { kind: "decision-recorded", ref, decision: "held", applied: false },
      "保留しました",
      "Put on hold.",
    ],
    [
      { kind: "stale", ref },
      "この提案の状態が変わりました。一覧を読み直してください",
      "This proposal has changed. Refresh the list.",
    ],
    [
      {
        kind: "duplicate-review-required",
        ref,
        origin: "review",
        approvalRecorded: false,
        applied: false,
      },
      "同じ出来事が年表にあるかもしれません 承認する前に選んでください",
      "A matching event may already be in the timeline. Choose how to proceed before approving.",
    ],
    [
      {
        kind: "duplicate-review-required",
        ref,
        origin: "apply",
        approvalRecorded: true,
        applied: false,
      },
      "同じ出来事が年表にあるかもしれません 承認済み・取り込み待ちです",
      "A matching event may already be in the timeline. Approved and waiting to be added to the timeline.",
    ],
    [
      { ...failure, stage: "target", approvalRecorded: "unknown" },
      "提案を読み込めませんでした 承認を確認できません",
      "Could not load the proposal. Approval could not be confirmed.",
    ],
    [
      { ...failure, stage: "revision", approvalRecorded: false },
      "編集内容を保存できませんでした 承認は未記録",
      "Could not save the changes. Approval was not recorded.",
    ],
    [
      { ...failure, stage: "decision", approvalRecorded: false },
      "判断を記録できませんでした 承認は未記録",
      "Could not record the decision. Approval was not recorded.",
    ],
    [
      { ...failure, stage: "prepare" },
      "取り込みを準備できませんでした 承認済み",
      "Could not prepare the import. Approved.",
    ],
    [
      { ...failure, applied: "unknown" },
      "年表に入れられませんでした 承認済み 取り込みを確認できません。一覧を読み直してください",
      "Could not add to the timeline. Approved. Could not confirm the import. Refresh the list.",
    ],
  ] as const satisfies readonly (readonly [
    ChronicleProposalActionResult,
    string,
    string,
  ])[];

  it.each(cases)(
    "localizes $0.kind in both languages without internal terms",
    (result, ja, en) => {
      ensureChronicleActionResultTranslations();
      for (const [lang, expected] of [
        ["ja", ja],
        ["en", en],
      ] as const) {
        const text = chronicleActionResultText(i18next.getFixedT(lang), result);
        expect(text).toBe(expected);
        expect(text).not.toMatch(/\b(?:NIR|IR|Revision)\b|NEX_RAW_ERROR/u);
      }
    },
  );

  it.each([
    [
      "ja",
      "根拠の場面が変わりました（教会、広場）",
      "根拠の場面が変わりました。",
    ],
    [
      "en",
      "Evidence changed in 教会, 広場.",
      "The evidence scenes have changed.",
    ],
  ] as const)(
    "uses scene names for evidence changes in %s, with a fallback",
    (lang, named, fallback) => {
      const t = i18next.getFixedT(lang);
      const result = { ...failure, evidenceChanged: true };
      expect(chronicleActionResultText(t, result, ["教会", "広場"])).toContain(
        named,
      );
      expect(chronicleActionResultText(t, result)).toContain(fallback);
    },
  );
});

describe("ChronicleProposalReview: candidate rows (U5b)", () => {
  function candidateProposal(overrides: Partial<ChronicleReviewProposal> = {}) {
    return proposal({
      existingEvents: [
        { eventId: "event-10", reasons: ["same-title"] },
        {
          eventId: "event-11",
          reasons: ["same-quote", "previously-different"],
        },
      ],
      ...overrides,
    });
  }

  function titleMatched(overrides: Partial<ChronicleReviewProposal> = {}) {
    const match = {
      status: "probable-duplicate",
      candidates: ["撤退命令"],
      reasons: ["title"],
    } as const;
    return candidateProposal({
      match,
      safety: buildProposalSafetyFlags({
        match,
        actuality: "actual",
        evidenceMethods: ["exact"],
      }),
      ...overrides,
    });
  }

  function openReview(proposals: ChronicleReviewProposal[]) {
    useChronicleExtractionStore.getState().setProjection(projection(proposals));
    return render(<ChronicleProposalReview />);
  }

  async function settle() {
    await waitFor(() =>
      expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(
        0,
      ),
    );
  }

  beforeEach(() => {
    resetChronicleExtractionStoreForTests();
    publishCurrentProjectId("project-a");
    setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
    vi.clearAllMocks();
    refreshReviewMock.mockReset().mockResolvedValue("applied");
    listEventsMock.mockReset().mockResolvedValue([
      { id: "event-10", title: "教会砲撃" },
      { id: "event-11", title: "撤退命令" },
    ]);
    candidatesMock
      .mockReset()
      .mockImplementation(
        async (actionRef: typeof ref, choice: ProbableDuplicateChoice) =>
          choice === "create-as-new"
            ? {
                kind: "approved-not-applied",
                ref: actionRef,
                reason: "review-only",
                applied: false,
                approvalRecorded: true,
              }
            : {
                kind: "decision-recorded",
                ref: actionRef,
                decision: choice === "hold" ? "held" : "rejected",
                applied: false,
              },
      );
    decideDuplicateMock
      .mockReset()
      .mockImplementation(
        async (
          review: { ref: typeof ref },
          choice: ProbableDuplicateChoice,
        ) => ({
          kind: "decision-recorded",
          ref: review.ref,
          decision: choice === "hold" ? "held" : "rejected",
          applied: false,
        }),
      );
  });

  it("shows the rows in Native's order with their reasons, and the heading once", async () => {
    openReview([candidateProposal()]);
    const rows = await screen.findByTestId(
      "chronicle-candidate-rows-proposal-1",
    );
    const items = within(rows).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("教会砲撃");
    expect(items[0]).toHaveTextContent("同じ題");
    expect(items[1]).toHaveTextContent("撤退命令");
    expect(items[1]).toHaveTextContent("同じ引用、前に違うと答えた");
    expect(
      screen.getAllByText("同じ出来事が年表にあるかもしれません"),
    ).toHaveLength(1);
    expect(screen.queryByText(/重複候補：/)).not.toBeInTheDocument();
  });

  it("reads nothing when no open proposal has candidates", async () => {
    openReview([candidateProposal({ applicability: "already-satisfied" })]);
    expect(
      screen.queryByTestId("chronicle-candidate-rows-proposal-1"),
    ).not.toBeInTheDocument();
    expect(listEventsMock).not.toHaveBeenCalled();
  });

  it("hides the duplicate-candidate line while the rows show", async () => {
    const candidateName = "撤退命令";
    const catalogEntry = {
      ref: candidateName,
      sourceKey: "source-1",
      title: candidateName,
      note: null,
      version: 1,
      linkedDocumentSourceKeys: [],
      participantEntityRefs: [],
      startTime: null,
      endTime: null,
      digest: "sha256:candidate",
    };
    useChronicleExtractionStore.getState().setProjection({
      ...projection([titleMatched()]),
      existingEventsCatalog: [catalogEntry],
    });
    render(<ChronicleProposalReview />);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    expect(screen.queryByText(/重複候補：/)).not.toBeInTheDocument();
    expect(
      screen.getAllByText("同じ出来事が年表にあるかもしれません"),
    ).toHaveLength(1);
  });

  it("answers a candidates-only card with one row, sending the shown number", async () => {
    openReview([
      candidateProposal({
        existingEvents: [{ eventId: "event-10", reasons: ["same-title"] }],
      }),
    ]);
    fireEvent.click(
      await screen.findByRole("button", { name: "別の出来事として入れる" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        projectId: "project-a",
        runId: "run-1",
        proposalId: "proposal-1",
        revisionId: "rev-1",
      }),
      "create-as-new",
      ["event-10"],
    );
    expect(decideDuplicateMock).not.toHaveBeenCalled();
  });

  it("answers 'same' on a candidates-only card with one row with its number as both lists", async () => {
    openReview([
      candidateProposal({
        existingEvents: [{ eventId: "event-10", reasons: ["same-title"] }],
      }),
    ]);
    fireEvent.click(
      await screen.findByRole("button", { name: "同じものとして入れない" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        proposalId: "proposal-1",
        revisionId: "rev-1",
      }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
  });

  it("sends the shown number with 'hold' on a candidates-only card, since an empty list is refused", async () => {
    openReview([
      candidateProposal({
        existingEvents: [{ eventId: "event-10", reasons: ["same-title"] }],
      }),
    ]);
    // Wait for the rows: before the titles are read, "保留" is the plain hold.
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    fireEvent.click(screen.getByRole("button", { name: "保留" }));
    await settle();
    expect(candidatesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "hold",
      ["event-10"],
    );
  });

  it("with two rows: no card-level 'same'; each row answers its own number with all numbers", async () => {
    openReview([candidateProposal()]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    const sameButtons = screen.getAllByRole("button", {
      name: "同じものとして入れない",
    });
    expect(sameButtons).toHaveLength(2);
    fireEvent.click(sameButtons[1]);
    await settle();
    expect(candidatesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "skip-as-same",
      ["event-10", "event-11"],
      "event-11",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "別の出来事として入れる" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(2);
    expect(candidatesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "create-as-new",
      ["event-10", "event-11"],
    );
  });

  it("ties each row's button to its row title", async () => {
    openReview([candidateProposal()]);
    const [first] = await screen.findAllByRole("button", {
      name: "同じものとして入れない",
    });
    const describedBy = first.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")).toHaveTextContent(
      "教会砲撃",
    );
  });

  it("does not ask a candidates-only card again once this revision is answered 'different'", async () => {
    openReview([
      candidateProposal({
        status: "approved",
        probableDuplicateChoice: "create-as-new",
      }),
    ]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    expect(
      screen.queryByRole("button", { name: "別の出来事として入れる" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "同じものとして入れない" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "年表に入れる" })).toBeEnabled();
  });

  it("keeps a title-matched card's choices after 'different', and each row's 'same' too", async () => {
    openReview([
      titleMatched({
        status: "approved",
        probableDuplicateChoice: "create-as-new",
      }),
    ]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    expect(
      screen.getByRole("button", { name: "別の出来事として入れる" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "保留" })).toBeEnabled();
    expect(
      screen.getAllByRole("button", { name: "同じものとして入れない" }),
    ).toHaveLength(2);
  });

  it("with a title match and one row, the card's 'same' sends its number", async () => {
    listEventsMock.mockResolvedValue([{ id: "event-10", title: "教会砲撃" }]);
    openReview([
      titleMatched({
        existingEvents: [{ eventId: "event-10", reasons: ["same-title"] }],
      }),
    ]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    fireEvent.click(
      screen.getByRole("button", { name: "同じものとして入れない" }),
    );
    await settle();
    expect(decideDuplicateMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ref, origin: "review" }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
  });

  it("keeps a title-matched 'hold' free of numbers", async () => {
    listEventsMock.mockResolvedValue([{ id: "event-10", title: "教会砲撃" }]);
    openReview([
      titleMatched({
        existingEvents: [{ eventId: "event-10", reasons: ["same-title"] }],
      }),
    ]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    fireEvent.click(screen.getByRole("button", { name: "保留" }));
    await settle();
    expect(decideDuplicateMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ref, origin: "review" }),
      "hold",
    );
  });

  it("leaves out a number the timeline no longer has", async () => {
    listEventsMock.mockResolvedValue([{ id: "event-11", title: "撤退命令" }]);
    openReview([candidateProposal()]);
    const rows = await screen.findByTestId(
      "chronicle-candidate-rows-proposal-1",
    );
    expect(within(rows).getAllByRole("listitem")).toHaveLength(1);
    expect(within(rows).getByText("撤退命令")).toBeInTheDocument();
    expect(screen.queryByText("教会砲撃")).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "同じものとして入れない" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "skip-as-same",
      ["event-11"],
      "event-11",
    );
  });

  it("reads an empty title as untitled, and leaves out a reason sign the table does not have", async () => {
    listEventsMock.mockResolvedValue([
      { id: "event-10", title: "" },
      { id: "event-11", title: "撤退命令" },
    ]);
    openReview([
      candidateProposal({
        existingEvents: [
          {
            eventId: "event-10",
            reasons: ["unknown-sign" as never, "same-title"],
          },
          { eventId: "event-11", reasons: ["same-quote"] },
        ],
      }),
    ]);
    const rows = await screen.findByTestId(
      "chronicle-candidate-rows-proposal-1",
    );
    const [first] = within(rows).getAllByRole("listitem");
    expect(first).toHaveTextContent("（題なし）");
    expect(first).toHaveTextContent("同じ題");
    expect(first).not.toHaveTextContent("unknown-sign");
  });

  it("shows no rows when the read fails, and the other choices stay as they are", async () => {
    listEventsMock.mockRejectedValue(new Error("read failed"));
    openReview([candidateProposal()]);
    await waitFor(() => expect(listEventsMock).toHaveBeenCalled());
    await act(async () => {});
    expect(
      screen.queryByTestId("chronicle-candidate-rows-proposal-1"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "承認" })).toBeEnabled();
  });

  it("starts a failed candidates-only answer again through the candidates path", async () => {
    candidatesMock
      .mockReset()
      .mockResolvedValueOnce({
        kind: "failed",
        ref,
        stage: "decision",
        code: "UNKNOWN",
        applied: false,
        approvalRecorded: false,
        retry: "duplicate-choice",
        evidenceChanged: false,
        changedSceneIds: [],
      })
      .mockResolvedValueOnce({
        kind: "approved-not-applied",
        ref,
        reason: "review-only",
        applied: false,
        approvalRecorded: true,
      });
    openReview([
      candidateProposal({
        existingEvents: [{ eventId: "event-10", reasons: ["same-title"] }],
      }),
    ]);
    fireEvent.click(
      await screen.findByRole("button", { name: "別の出来事として入れる" }),
    );
    expect(
      await screen.findByText(/判断を記録できませんでした/),
    ).toBeInTheDocument();
    await settle();
    fireEvent.click(
      screen.getByRole("button", { name: "重複の判断を選び直す" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "別の出来事として入れる" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(2);
    expect(candidatesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "create-as-new",
      ["event-10"],
    );
    expect(decideDuplicateMock).not.toHaveBeenCalled();
  });

  it("highlights the answered 'same' on every row of a two-row card", async () => {
    openReview([
      candidateProposal({ probableDuplicateChoice: "skip-as-same" }),
    ]);
    const sameButtons = await screen.findAllByRole("button", {
      name: "同じものとして入れない",
    });
    expect(sameButtons).toHaveLength(2);
    for (const button of sameButtons) {
      expect(button).toHaveClass("bg-primary/10");
    }
  });

  it("keeps the rows' 'same' plain before any answer", async () => {
    openReview([candidateProposal()]);
    const sameButtons = await screen.findAllByRole("button", {
      name: "同じものとして入れない",
    });
    expect(sameButtons).toHaveLength(2);
    for (const button of sameButtons) {
      expect(button).not.toHaveClass("bg-primary/10");
    }
  });

  it.each<[string, Partial<ChronicleReviewProposal>]>([
    [
      "one row",
      { existingEvents: [{ eventId: "event-10", reasons: ["same-title"] }] },
    ],
    ["two rows", {}],
  ])(
    "keeps a plain 'reject' on a candidates-only card with %s, recorded as a rejection",
    async (_rows, overrides) => {
      decideMock.mockResolvedValueOnce({
        kind: "decision-recorded",
        ref,
        decision: "rejected",
        applied: false,
      });
      openReview([candidateProposal(overrides)]);
      await screen.findByTestId("chronicle-candidate-rows-proposal-1");
      fireEvent.click(screen.getByRole("button", { name: "却下" }));
      await settle();
      expect(decideMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ proposalId: "proposal-1" }),
        "rejected",
      );
      expect(candidatesMock).not.toHaveBeenCalled();
    },
  );

  it("shows no rows and no choices once the card is taken into the chronicle", async () => {
    openReview([candidateProposal()]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    act(() => {
      useChronicleExtractionStore.getState().setProjection(
        projection([
          candidateProposal({
            application: {
              commitId: "commit-1",
              revisionId: "rev-1",
              appliedEntityKind: "event",
              appliedEntityId: "event-12",
              createdAt: "2026-12-15T00:00:00Z",
              applicationKind: "normal",
              compensatesApplicationId: null,
            },
          }),
        ]),
      );
    });
    await waitFor(() =>
      expect(
        screen.queryByTestId("chronicle-candidate-rows-proposal-1"),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByTestId("chronicle-duplicate-choices-proposal-1"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "別の出来事として入れる" }),
    ).not.toBeInTheDocument();
  });

  it("shows the duplicate heading once when a duplicate result comes with the rows", async () => {
    retryApplyMock.mockResolvedValueOnce({
      kind: "duplicate-review-required",
      ref,
      origin: "apply",
      approvalRecorded: true,
      applied: false,
    });
    openReview([
      candidateProposal({
        status: "approved",
        probableDuplicateChoice: "create-as-new",
      }),
    ]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    fireEvent.click(screen.getByRole("button", { name: "年表に入れる" }));
    await settle();
    expect(
      screen.getByTestId("chronicle-duplicate-choices-proposal-1"),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(/同じ出来事が年表にあるかもしれません/),
    ).toHaveLength(1);
  });

  it("keeps the rows' 'same' disabled while an answer is being recorded", async () => {
    let finish!: (result: ChronicleProposalActionResult) => void;
    candidatesMock.mockReturnValueOnce(
      new Promise<ChronicleProposalActionResult>((resolve) => {
        finish = resolve;
      }),
    );
    openReview([candidateProposal()]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    fireEvent.click(
      screen.getByRole("button", { name: "別の出来事として入れる" }),
    );
    const sameButtons = screen.getAllByRole("button", {
      name: "同じものとして入れない",
    });
    expect(sameButtons).toHaveLength(2);
    for (const button of sameButtons) {
      expect(button).toBeDisabled();
    }
    finish({
      kind: "approved-not-applied",
      ref,
      reason: "review-only",
      applied: false,
      approvalRecorded: true,
    });
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(1);
  });

  it("answers through the duplicate path once a candidates-only card has an apply duplicate", async () => {
    retryApplyMock.mockResolvedValueOnce({
      kind: "duplicate-review-required",
      ref,
      origin: "apply",
      approvalRecorded: true,
      applied: false,
    });
    openReview([
      candidateProposal({
        status: "approved",
        probableDuplicateChoice: "create-as-new",
      }),
    ]);
    await screen.findByTestId("chronicle-candidate-rows-proposal-1");
    fireEvent.click(screen.getByRole("button", { name: "年表に入れる" }));
    await settle();
    const sameButtons = screen.getAllByRole("button", {
      name: "同じものとして入れない",
    });
    fireEvent.click(sameButtons[1]);
    await settle();
    expect(decideDuplicateMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ origin: "apply" }),
      "skip-as-same",
      ["event-10", "event-11"],
      "event-11",
    );
    expect(candidatesMock).not.toHaveBeenCalled();
  });
});

describe("ChronicleProposalReview: same as before (U4d)", () => {
  type Hint = NonNullable<ChronicleReviewProposal["existingEvents"]>[number];

  function asSame(
    proposalId: string,
    existingEvents: Hint[],
    overrides: Partial<ChronicleReviewProposal> = {},
  ) {
    return proposal({
      proposalId,
      proposalKey: `key-${proposalId}`,
      revisionId: `rev-${proposalId}`,
      existingEvents,
      ...overrides,
    });
  }

  function titleMatchedBy(proposalId: string, existingEvents: Hint[]) {
    const match = {
      status: "probable-duplicate",
      candidates: ["撤退命令"],
      reasons: ["title"],
    } as const;
    return asSame(proposalId, existingEvents, {
      match,
      safety: buildProposalSafetyFlags({
        match,
        actuality: "actual",
        evidenceMethods: ["exact"],
      }),
    });
  }

  // Targets: proposal-1 (one "same" answer), proposal-5 (approved, the same answer
  // is the first of its two candidates), proposal-6 (title-matched, the duplicate entry).
  const target1 = asSame("proposal-1", [
    { eventId: "event-10", reasons: ["same-title", "previously-same"] },
  ]);
  const target5 = asSame(
    "proposal-5",
    [
      { eventId: "event-11", reasons: ["same-quote", "previously-same"] },
      { eventId: "event-10", reasons: ["same-title"] },
    ],
    { status: "approved" },
  );
  const target6 = titleMatchedBy("proposal-6", [
    { eventId: "event-10", reasons: ["same-title", "previously-same"] },
  ]);
  // Not targets: a "different" answer on a candidate, two "same" answers, a current
  // "same" answer, and an already satisfied proposal.
  const notTargets = [
    asSame("proposal-2", [
      { eventId: "event-10", reasons: ["same-title", "previously-same"] },
      { eventId: "event-11", reasons: ["same-quote", "previously-different"] },
    ]),
    asSame("proposal-3", [
      { eventId: "event-10", reasons: ["previously-same"] },
      { eventId: "event-11", reasons: ["previously-same"] },
    ]),
    asSame(
      "proposal-4",
      [{ eventId: "event-10", reasons: ["previously-same"] }],
      { probableDuplicateChoice: "skip-as-same" },
    ),
    asSame(
      "proposal-7",
      [{ eventId: "event-10", reasons: ["previously-same"] }],
      { applicability: "already-satisfied" },
    ),
  ];

  // The re-read of each proposal, as the store has it now.
  function liveHints(hints: Record<string, readonly Hint[]>) {
    targetMock.mockImplementation(
      async (actionRef: { proposalId: string }) => ({
        kind: "target",
        target: {
          proposal: {
            application: null,
            latestDecision: null,
            existingEvents: hints[actionRef.proposalId] ?? [],
          },
        },
      }),
    );
  }

  function liveFrom(...rows: ChronicleReviewProposal[]) {
    liveHints(
      Object.fromEntries(
        rows.map((row) => [row.proposalId, row.existingEvents ?? []]),
      ),
    );
  }

  function openReview(rows: ChronicleReviewProposal[]) {
    useChronicleExtractionStore.getState().setProjection(projection(rows));
    return render(<ChronicleProposalReview />);
  }

  async function settle() {
    await waitFor(() =>
      expect(useChronicleExtractionStore.getState().reviewMutationCount).toBe(
        0,
      ),
    );
  }

  beforeEach(() => {
    resetChronicleExtractionStoreForTests();
    publishCurrentProjectId("project-a");
    setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
    vi.clearAllMocks();
    refreshReviewMock.mockReset().mockResolvedValue("applied");
    listEventsMock.mockReset().mockResolvedValue([
      { id: "event-10", title: "教会砲撃" },
      { id: "event-11", title: "撤退命令" },
    ]);
    candidatesMock
      .mockReset()
      .mockImplementation(async (actionRef: typeof ref) => ({
        kind: "decision-recorded",
        ref: actionRef,
        decision: "rejected",
        applied: false,
      }));
    decideDuplicateMock
      .mockReset()
      .mockImplementation(async (review: { ref: typeof ref }) => ({
        kind: "decision-recorded",
        ref: review.ref,
        decision: "rejected",
        applied: false,
      }));
  });

  afterEach(() => {
    targetMock.mockImplementation(async () => ({
      kind: "target",
      target: { proposal: { existingEvents: [] } },
    }));
  });

  it("counts the targets before the press, then writes that many through the card's entries", async () => {
    liveFrom(target1, target5, target6);
    openReview([target1, target5, target6, ...notTargets]);
    const button = await screen.findByRole("button", {
      name: "前と同じ扱いにする（3件）",
    });
    expect(button).toBeEnabled();
    expect(
      screen.getByTestId("chronicle-same-batch-description"),
    ).toHaveTextContent(
      "前に『同じ』と答えた出来事が一つに決まる提案だけを、年表に追加せずに片づけます。",
    );
    fireEvent.click(button);
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(2);
    expect(candidatesMock).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
    expect(candidatesMock).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "proposal-5" }),
      "skip-as-same",
      ["event-11", "event-10"],
      "event-11",
    );
    expect(decideDuplicateMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        origin: "review",
        ref: expect.objectContaining({ proposalId: "proposal-6" }),
      }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
    const result = screen.getByTestId("chronicle-same-batch-result");
    expect(result).toHaveTextContent(
      "3 件を、前と同じ扱いにして年表に入れずに片づけました。",
    );
    expect(result).not.toHaveTextContent("状態が変化");
    expect(result).not.toHaveTextContent("失敗しました");
  });

  it("writes nothing for a target whose 'same' answer is gone at the re-read", async () => {
    liveHints({
      "proposal-1": target1.existingEvents ?? [],
      "proposal-5": [
        { eventId: "event-11", reasons: ["same-quote"] },
        { eventId: "event-10", reasons: ["same-title"] },
      ],
    });
    openReview([target1, target5]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（2件）" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
    const result = screen.getByTestId("chronicle-same-batch-result");
    expect(result).toHaveTextContent(
      "1 件を、前と同じ扱いにして年表に入れずに片づけました。",
    );
    expect(result).toHaveTextContent("1 件は提案の状態が変化");
  });

  it("writes nothing for a target whose candidate numbers changed after the count", async () => {
    liveHints({
      "proposal-1": target1.existingEvents ?? [],
      "proposal-5": [
        { eventId: "event-11", reasons: ["same-quote", "previously-same"] },
        { eventId: "event-10", reasons: ["same-title"] },
        { eventId: "event-13", reasons: ["same-quote"] },
      ],
    });
    openReview([target1, target5]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（2件）" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(1);
    expect(candidatesMock).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
    expect(screen.getByTestId("chronicle-same-batch-result")).toHaveTextContent(
      "1 件は提案の状態が変化",
    );
  });

  it("shows no count and no description when no proposal has exactly one 'same' answer", async () => {
    openReview(notTargets);
    const button = await screen.findByRole("button", {
      name: "前と同じ扱いにする（0件）",
    });
    expect(button).toBeDisabled();
    expect(
      screen.queryByTestId("chronicle-same-batch-description"),
    ).not.toBeInTheDocument();
  });

  it("reports a write that fails as failed, and the others as written", async () => {
    liveFrom(target1, target5);
    candidatesMock.mockImplementation(async (actionRef: typeof ref) =>
      actionRef.proposalId === "proposal-1"
        ? {
            kind: "failed",
            ref: actionRef,
            stage: "decision",
            code: "UNKNOWN",
            applied: false,
            approvalRecorded: true,
            retry: "reload",
            evidenceChanged: false,
            changedSceneIds: [],
          }
        : {
            kind: "decision-recorded",
            ref: actionRef,
            decision: "rejected",
            applied: false,
          },
    );
    openReview([target1, target5]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（2件）" }),
    );
    await settle();
    const result = screen.getByTestId("chronicle-same-batch-result");
    expect(result).toHaveTextContent(
      "1 件を、前と同じ扱いにして年表に入れずに片づけました。",
    );
    expect(result).toHaveTextContent(
      "1 件は、前と同じ扱いの記録に失敗しました。",
    );
  });

  it("keeps the button disabled while the targets are being written", async () => {
    let finish!: (result: ChronicleProposalActionResult) => void;
    candidatesMock.mockReturnValueOnce(
      new Promise<ChronicleProposalActionResult>((resolve) => {
        finish = resolve;
      }),
    );
    liveFrom(target1);
    openReview([target1]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    expect(
      screen.getByRole("button", { name: "前と同じ扱いにする（1件）" }),
    ).toBeDisabled();
    fireEvent.click(
      screen.getByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    finish({
      kind: "decision-recorded",
      ref,
      decision: "rejected",
      applied: false,
    });
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(1);
  });

  it("counts a write that rejects as failed, and goes on to the next target", async () => {
    liveHints({
      "proposal-1": target1.existingEvents ?? [],
      "proposal-5": target5.existingEvents ?? [],
      "proposal-6": [],
    });
    candidatesMock.mockImplementation(async (actionRef: typeof ref) => {
      if (actionRef.proposalId === "proposal-1") throw new Error("NEX_DOWN");
      return {
        kind: "decision-recorded",
        ref: actionRef,
        decision: "rejected",
        applied: false,
      };
    });
    openReview([target1, target5, target6]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（3件）" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(2);
    expect(decideDuplicateMock).not.toHaveBeenCalled();
    const result = screen.getByTestId("chronicle-same-batch-result");
    expect(result).toHaveTextContent(
      "1 件を、前と同じ扱いにして年表に入れずに片づけました。",
    );
    expect(result).toHaveTextContent("1 件は提案の状態が変化");
    expect(result).toHaveTextContent(
      "1 件は、前と同じ扱いの記録に失敗しました。",
    );
  });

  it("writes no more once the screen is gone, and still re-reads the list", async () => {
    const pending: Array<{
      actionRef: typeof ref;
      resolve: (result: ChronicleProposalActionResult) => void;
    }> = [];
    // Only the first write waits; a later write (which the code must not make) answers at
    // once, so a broken build fails this test and does not leave a write pending for the rest.
    candidatesMock.mockImplementation((actionRef: typeof ref) => {
      if (pending.length > 0) {
        return Promise.resolve({
          kind: "decision-recorded",
          ref: actionRef,
          decision: "rejected",
          applied: false,
        });
      }
      return new Promise<ChronicleProposalActionResult>((resolve) => {
        pending.push({ actionRef, resolve });
      });
    });
    liveFrom(target1, target5);
    const view = openReview([target1, target5]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（2件）" }),
    );
    await waitFor(() => expect(pending).toHaveLength(1));
    view.unmount();
    pending[0].resolve({
      kind: "decision-recorded",
      ref: pending[0].actionRef,
      decision: "rejected",
      applied: false,
    });
    await settle();
    expect(candidatesMock).toHaveBeenCalledTimes(1);
    expect(refreshReviewMock).toHaveBeenCalledTimes(1);
  });

  it.each(["skip-as-same", "create-as-new"] as const)(
    "does not write a target whose answer on this revision is already %s",
    async (choice) => {
      targetMock.mockImplementation(
        async (actionRef: { proposalId: string }) => ({
          kind: "target",
          target: {
            proposal: {
              application: null,
              latestDecision: {
                proposalId: actionRef.proposalId,
                revisionId: `rev-${actionRef.proposalId}`,
                decisionJson: { probableDuplicateChoice: choice },
              },
              existingEvents: target1.existingEvents ?? [],
            },
          },
        }),
      );
      openReview([target1]);
      fireEvent.click(
        await screen.findByRole("button", {
          name: "前と同じ扱いにする（1件）",
        }),
      );
      await settle();
      expect(candidatesMock).not.toHaveBeenCalled();
      expect(
        screen.getByTestId("chronicle-same-batch-result"),
      ).toHaveTextContent("1 件は提案の状態が変化");
    },
  );

  it("ignores an answer that belongs to another revision of the proposal", async () => {
    targetMock.mockImplementation(
      async (actionRef: { proposalId: string }) => ({
        kind: "target",
        target: {
          proposal: {
            application: null,
            latestDecision: {
              proposalId: actionRef.proposalId,
              revisionId: "rev-older",
              decisionJson: { probableDuplicateChoice: "create-as-new" },
            },
            existingEvents: target1.existingEvents ?? [],
          },
        },
      }),
    );
    openReview([target1]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    await settle();
    expect(candidatesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ proposalId: "proposal-1" }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
  });

  it("does not write a target that Native reports as applied at the re-read", async () => {
    targetMock.mockImplementation(async () => ({
      kind: "target",
      target: {
        proposal: {
          application: { commitId: "commit-1" },
          latestDecision: null,
          existingEvents: target1.existingEvents ?? [],
        },
      },
    }));
    openReview([target1]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    await settle();
    expect(candidatesMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("chronicle-same-batch-result")).toHaveTextContent(
      "1 件は提案の状態が変化",
    );
  });

  it.each(["approve", "record-decision", "reload"] as const)(
    "does not count a card whose failed answer still stands (retry: %s)",
    async (retry) => {
      candidatesMock.mockResolvedValueOnce({
        kind: "failed",
        ref: { ...ref, proposalId: "proposal-1", revisionId: "rev-proposal-1" },
        stage: "decision",
        code: "UNKNOWN",
        applied: false,
        approvalRecorded: false,
        retry,
        evidenceChanged: false,
        changedSceneIds: [],
      });
      liveFrom(target1);
      openReview([target1]);
      fireEvent.click(
        await screen.findByRole("button", {
          name: "前と同じ扱いにする（1件）",
        }),
      );
      await settle();
      expect(
        screen.getByRole("button", { name: "前と同じ扱いにする（0件）" }),
      ).toBeDisabled();
    },
  );

  it("does not count a card that needs a reload after its answer was stale", async () => {
    candidatesMock.mockResolvedValueOnce({
      kind: "stale",
      ref: { ...ref, proposalId: "proposal-1", revisionId: "rev-proposal-1" },
    });
    liveFrom(target1);
    openReview([target1]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    await settle();
    expect(
      screen.getByRole("button", { name: "前と同じ扱いにする（0件）" }),
    ).toBeDisabled();
  });

  it("answers an approved title-matched card through the duplicate entry, with approval recorded", async () => {
    const approved = {
      ...titleMatchedBy("proposal-8", [
        { eventId: "event-10", reasons: ["same-title", "previously-same"] },
      ]),
      status: "approved" as const,
    };
    liveFrom(approved);
    openReview([approved]);
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    await settle();
    expect(decideDuplicateMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        origin: "review",
        approvalRecorded: true,
        ref: expect.objectContaining({ proposalId: "proposal-8" }),
      }),
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
  });

  it("answers a card that holds an apply duplicate result through that result", async () => {
    const approved = {
      ...titleMatchedBy("proposal-8", [
        { eventId: "event-10", reasons: ["same-title", "previously-same"] },
      ]),
      status: "approved" as const,
    };
    liveFrom(approved);
    openReview([approved]);
    const duplicate = {
      kind: "duplicate-review-required",
      ref: { ...ref, proposalId: "proposal-8", revisionId: "rev-proposal-8" },
      origin: "apply",
      approvalRecorded: true,
      applied: false,
    } as const;
    retryApplyMock.mockResolvedValueOnce(duplicate);
    fireEvent.click(screen.getByRole("button", { name: "年表に入れる" }));
    await settle();
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    await settle();
    expect(decideDuplicateMock).toHaveBeenCalledExactlyOnceWith(
      duplicate,
      "skip-as-same",
      ["event-10"],
      "event-10",
    );
  });

  it("says the list could not be re-read when the last re-read fails", async () => {
    liveFrom(target1);
    openReview([target1]);
    refreshReviewMock.mockResolvedValueOnce("failed");
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（1件）" }),
    );
    await settle();
    expect(screen.getByTestId("chronicle-same-batch-result")).toHaveTextContent(
      "一覧を読み直せませんでした。表示が古い可能性があります。年表を開き直してください。",
    );
  });

  it("shows no target for a proposal that already has an application", async () => {
    openReview([
      asSame(
        "proposal-9",
        [{ eventId: "event-10", reasons: ["previously-same"] }],
        {
          application: {
            commitId: "commit-1",
            revisionId: "rev-1",
            appliedEntityKind: "event",
            appliedEntityId: "event-12",
            createdAt: "2026-12-15T00:00:00Z",
            applicationKind: "normal",
            compensatesApplicationId: null,
          },
        },
      ),
    ]);
    expect(
      await screen.findByRole("button", { name: "前と同じ扱いにする（0件）" }),
    ).toBeDisabled();
  });
});
