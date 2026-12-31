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
import type { CodexRelationHypothesis } from "@/features/narrative-extraction/ir/inferences/codexRelationHypothesis";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { CodexStructureExtractDialog } from "./CodexStructureExtractDialog";
import { resetCodexStructureExtractionApiCachesForTests } from "./codexStructureExtractionApi";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexRelationReviewProposal,
} from "./codexStructureExtractionStore";
import { useCodexStore } from "./codexStore";
import { buildCodexRelationSemanticKey } from "./extraction/relationVocabulary";
import { trackRelationEdit } from "./relationEditQueue";

/*
 * 画面の経路で、名前の直し・端の入れ替えが既存の関係に一致したあとの承認と適用を試験する。
 * 直し・入れ替えは実物（reviseCodexStructureRelation・swapCodexStructureRelationEndpoints）を使い、
 * 保存の口（repository）と適用だけを差し替える。上限（10 秒）は縮めず、待ちは既定の 1 秒で判定する。
 */

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMocks }));

const applyMock = vi.hoisted(() => vi.fn());
const readEntriesMock = vi.hoisted(() => vi.fn());
const loadEntriesMock = vi.hoisted(() => vi.fn());
vi.mock("./codexStructureExtractionApi", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./codexStructureExtractionApi")>();
  return {
    ...actual,
    applyCodexStructureExtractionReview: applyMock,
    readCurrentCodexEntries: readEntriesMock,
    restoreCodexStructureExtractionReview: vi.fn(async () => null),
  };
});

// 画面だけに載せた run は、送信失敗後の再読み込みでも見つからない。ブラウザ用 DB は起動しない。
vi.mock(
  "@/application/narrative-extraction/runRepository",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/runRepository")
    >()),
    getRun: vi.fn().mockRejectedValue(new Error("run not found")),
  }),
);

const appendDecisionMock = vi.hoisted(() => vi.fn());
const appendHumanDecisionMock = vi.hoisted(() => vi.fn());
const appendRevisionMock = vi.hoisted(() => vi.fn());
const reviseAndDecideAsHumanMock = vi.hoisted(() => vi.fn());
const saveProposalSetMock = vi.hoisted(() => vi.fn());
const buildNativeReconciliationEnvelopeMock = vi.hoisted(() => vi.fn());
const buildSnapshotSourceBasisMock = vi.hoisted(() => vi.fn());
vi.mock(
  "@/application/narrative-extraction/proposalRepository",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/proposalRepository")
    >()),
    saveProposalSet: saveProposalSetMock,
    buildNativeReconciliationEnvelope: buildNativeReconciliationEnvelopeMock,
    buildSnapshotSourceBasis: buildSnapshotSourceBasisMock,
    appendDecision: appendDecisionMock,
    appendHumanDecision: appendHumanDecisionMock,
    appendRevision: appendRevisionMock,
    reviseAndDecideAsHuman: reviseAndDecideAsHumanMock,
  }),
);

const currentProjectIdMock = vi.hoisted(() => ({ value: "p1" }));
vi.mock("@/features/project/projectStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/project/projectStore")>()),
  getCurrentProjectId: () => currentProjectIdMock.value,
}));

type Scenario = "revise" | "swap";

const SCENARIOS = [
  { label: "名前の直し", scenario: "revise" },
  { label: "端の入れ替え", scenario: "swap" },
] as const satisfies readonly { label: string; scenario: Scenario }[];

const MINA = "entry-mina";
const YORU = "entry-yoru";

const safety = buildCodexEntityProposalSafetyFlags({
  bindingKind: "create-new",
  typeStatus: "resolved",
  evidenceMethods: ["exact"],
  hasExistingCandidates: true,
  hasProperNameMention: true,
  aliasesAllExplicit: true,
});

function entityProposal(args: {
  readonly proposalId: string;
  readonly narrativeEntityId: string;
  readonly canonicalName: string;
  readonly entityRef: string;
}) {
  return bindExistingCodexEntityProposal(
    {
      narrativeEntityId: args.narrativeEntityId,
      canonicalName: args.canonicalName,
      aliases: [],
      coarseClass: "person",
      typeResolution: { status: "resolved", typeRef: "T0001" },
      binding: {
        kind: "bind-existing",
        entityRef: args.entityRef,
        enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
      },
    },
    { proposalId: args.proposalId },
  );
}

function relationProposal(args: {
  readonly logicalRef: string;
  readonly forwardLabel: string;
  readonly inverseLabel: string;
}) {
  const hypothesis: CodexRelationHypothesis = {
    hypothesisId: `hyp-${args.logicalRef}`,
    observationRefs: [],
    subjectResolved: true,
    objectResolved: true,
    payload: {
      subjectEntityId: "ne-1",
      objectEntityId: "ne-2",
      predicate: "friend_of",
      family: "social",
      validity: "current",
      directionality: "directed",
      forwardLabelSuggestion: args.forwardLabel,
      inverseLabelSuggestion: args.inverseLabel,
    },
    epistemic: {
      polarity: "affirmed",
      commitment: "story-fact",
      support: "direct",
      narrativeFrame: "primary",
    },
  };
  const relation = createCodexRelationProposalFromHypothesis({
    hypothesis,
    gate: { kind: "proposal", validity: "current" },
    logicalRef: args.logicalRef,
    relation: {
      relationType: "friend_of",
      directionality: "directed",
      forwardLabel: args.forwardLabel,
      inverseLabel: args.inverseLabel,
    },
    dependencyProposalIds: ["ent-1", "ent-2"],
    createId: () => args.logicalRef,
  });
  if (!relation) throw new Error(`関係 ${args.logicalRef} を作れませんでした`);
  return relation;
}

/** 三つ目の関係（ミナ → 同僚 → ヨル、承認できる）。二つの判断の並びを試すときだけ足す。 */
function thirdRelationProposal(): CodexRelationReviewProposal {
  return {
    proposalId: "rel-3",
    revisionId: "rev-rel-3",
    proposalKey: "rel-key-3",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "ミナ → 同僚 → ヨル",
    proposal: relationProposal({
      logicalRef: "rel-3",
      forwardLabel: "同僚",
      inverseLabel: "同僚",
    }),
    evidence: [],
    subjectLabel: "ミナ",
    objectLabel: "ヨル",
  };
}

/**
 * ミナ・ヨルは承認済み。rel-1 は「ミナ → 友人／師匠 → ヨル」で未審査。
 * 既存の関係が一つあり、rel-1 は直し（名前）か入れ替え（端）でそれに一致する。
 * rel-2（ミナ → 協力 → ヨル）は一致しないので、承認できる。
 */
function publishReview(
  runId: string,
  scenario: Scenario,
  options: { readonly thirdRelation?: boolean } = {},
): void {
  // revise: 既存は「ミナ → 師匠 → ヨル」。rel-1 の名前を師匠にして一致させる。
  // swap:   既存は「ヨル → 師匠 → ミナ」。rel-1（ミナ → 師匠 → ヨル）の端を入れ替えて一致させる。
  const existing =
    scenario === "revise" ? { from: MINA, to: YORU } : { from: YORU, to: MINA };
  const rel1Forward = scenario === "revise" ? "友人" : "師匠";
  const semanticKey = buildCodexRelationSemanticKey({
    projectId: "p1",
    fromCodexId: existing.from,
    toCodexId: existing.to,
    relationType: "friend_of",
    directionality: "directed",
    forwardLabel: "師匠",
    inverseLabel: "弟子",
  });
  useCodexStructureExtractionStore.getState().setProjection({
    runId,
    projectId: "p1",
    workspacePath: "/w",
    openRevision: 1,
    proposalSetId: "ps-1",
    folderId: "f1",
    status: "completed",
    coverage: {},
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
    proposals: [
      {
        proposalId: "ent-1",
        revisionId: "rev-ent-1",
        proposalKey: "ne-1",
        status: "approved",
        applicability: "applicable",
        displayTitle: "ミナ",
        // 関係の承認は、承認済みの両端の操作（entryId）から保存の対応表を作る。無いと拒まれる。
        compiledOperation: {
          kind: "codex.entity.bind-existing",
          payload: { entryId: MINA, narrativeEntityId: "ne-1", baseVersion: 1 },
        },
        proposal: entityProposal({
          proposalId: "ent-1",
          narrativeEntityId: "ne-1",
          canonicalName: "ミナ",
          entityRef: "K0001",
        }),
        evidence: [],
        safety,
      },
      {
        proposalId: "ent-2",
        revisionId: "rev-ent-2",
        proposalKey: "ne-2",
        status: "approved",
        applicability: "applicable",
        displayTitle: "ヨル",
        compiledOperation: {
          kind: "codex.entity.bind-existing",
          payload: { entryId: YORU, narrativeEntityId: "ne-2", baseVersion: 1 },
        },
        proposal: entityProposal({
          proposalId: "ent-2",
          narrativeEntityId: "ne-2",
          canonicalName: "ヨル",
          entityRef: "K0002",
        }),
        evidence: [],
        safety,
      },
    ],
    relationProposals: [
      {
        proposalId: "rel-1",
        revisionId: "rev-rel-1",
        proposalKey: "rel-key-1",
        status: "unreviewed",
        applicability: "applicable",
        displayTitle: `ミナ → ${rel1Forward} → ヨル`,
        proposal: relationProposal({
          logicalRef: "rel-1",
          forwardLabel: rel1Forward,
          inverseLabel: "弟子",
        }),
        evidence: [],
        subjectLabel: "ミナ",
        objectLabel: "ヨル",
      },
      {
        proposalId: "rel-2",
        revisionId: "rev-rel-2",
        proposalKey: "rel-key-2",
        status: "unreviewed",
        applicability: "applicable",
        displayTitle: "ミナ → 協力 → ヨル",
        proposal: relationProposal({
          logicalRef: "rel-2",
          forwardLabel: "協力",
          inverseLabel: "協力",
        }),
        evidence: [],
        subjectLabel: "ミナ",
        objectLabel: "ヨル",
      },
      ...(options.thirdRelation ? [thirdRelationProposal()] : []),
    ],
    entityCount: 2,
    relationCount: options.thirdRelation ? 3 : 2,
    baseDetailProposals: [],
    phaseProposals: [],
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 0,
    approvedCount: 2,
    catalog: {
      entities: [
        { ref: "K0001", sourceKey: MINA, name: "ミナ", typeRef: "T0001" },
        { ref: "K0002", sourceKey: YORU, name: "ヨル", typeRef: "T0001" },
      ],
      types: [
        {
          ref: "T0001",
          sourceKey: "character",
          slug: "character",
          label: "character",
        },
      ],
    },
    existingRelations: [
      {
        ref: "R0001",
        sourceKey: "rel-existing",
        semanticKey,
        fromCodexId: existing.from,
        toCodexId: existing.to,
        relationType: "friend_of",
        directionality: "directed",
        forwardLabel: "師匠",
        inverseLabel: "弟子",
      },
    ],
  });
  useCodexStructureExtractionStore.getState().selectRelationProposal("rel-1");
}

function relationOf(proposalId: string) {
  return useCodexStructureExtractionStore
    .getState()
    .projection?.relationProposals.find(
      (item) => item.proposalId === proposalId,
    );
}

/**
 * 画面で直す（名前欄の確定、または端の入れ替え）→ 一致を確かめる → rel-2 を承認する。
 * 押す前に、一致・直しの 1 回・エラーの知らせなしを確かめる（前提が崩れていたら、その行で落ちる）。
 */
async function matchThenApprove(runId: string, scenario: Scenario) {
  publishReview(runId, scenario);
  render(
    <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
  );
  fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));

  if (scenario === "revise") {
    const input = screen.getByTestId(
      "codex-relation-forward-label",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "師匠" } });
    fireEvent.blur(input);
  } else {
    fireEvent.click(screen.getByTestId("codex-relation-swap-endpoints"));
  }

  await waitFor(() =>
    expect(relationOf("rel-1")?.applicability).toBe("already-satisfied"),
  );
  expect(appendRevisionMock).toHaveBeenCalledTimes(1);
  expect(toastMocks.error).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
  await waitFor(() => expect(relationOf("rel-2")?.status).toBe("approved"));
}

describe("画面で、直しと入れ替えが既存の関係に一致したあとの承認と適用", () => {
  beforeEach(() => {
    setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
    currentProjectIdMock.value = "p1";
    useWorkspaceStore.setState({
      activeWorkspacePath: "/w",
      workspaceOpenRevision: 1,
    } as never);
    resetCodexStructureExtractionStoreForTests();
    resetCodexStructureExtractionApiCachesForTests();
    applyMock.mockReset().mockResolvedValue(1);
    readEntriesMock.mockReset().mockResolvedValue([]);
    loadEntriesMock.mockReset().mockResolvedValue(undefined);
    appendRevisionMock.mockReset().mockResolvedValue({ revisionId: "rev-new" });
    appendDecisionMock.mockReset().mockResolvedValue({});
    appendHumanDecisionMock.mockReset().mockResolvedValue({});
    reviseAndDecideAsHumanMock
      .mockReset()
      .mockResolvedValue({ revisionId: "rev-rel-2-approved" });
    saveProposalSetMock.mockReset();
    buildNativeReconciliationEnvelopeMock.mockReset();
    buildSnapshotSourceBasisMock.mockReset();
    toastMocks.error.mockClear();
    toastMocks.success.mockClear();
    toastMocks.warning.mockClear();
    useCodexStore.setState({
      loadEntries: loadEntriesMock,
      entries: [],
    } as never);
  });

  afterEach(() => {
    setCurrentWorkspaceIdentity(null);
  });

  it("表の名前の入力と端の入れ替えに合わせ、登録済みになっても読み方を表示する", async () => {
    publishReview("run-reading", "swap");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    expect(screen.getByText("ヨルはミナの師匠")).toBeInTheDocument();
    const label = screen.getByTestId("codex-relation-forward-label");
    fireEvent.change(label, { target: { value: "父" } });
    expect(screen.getByText("ヨルはミナの父")).toBeInTheDocument();
    expect(appendRevisionMock).not.toHaveBeenCalled();
    fireEvent.change(label, { target: { value: "師匠" } });
    fireEvent.blur(label);
    fireEvent.click(screen.getByTestId("codex-relation-swap-endpoints"));
    expect(await screen.findByText("ミナはヨルの師匠")).toBeInTheDocument();
    expect(screen.queryByText("ヨルはミナの師匠")).not.toBeInTheDocument();
  });

  it("英語でも矢印の先が元の項目から見た関係名になる", () => {
    expect(
      i18next.getFixedT("en")("codex.relation.reading", {
        from: "Laika",
        to: "Belka",
        label: "father",
      }),
    ).toBe("Belka is Laika's father");
  });

  describe.each(SCENARIOS)(
    "$label で既存の関係に一致したあと",
    ({ scenario }) => {
      it("別の関係の承認が、待たずに通る", async () => {
        await matchThenApprove(`run-${scenario}-approve`, scenario);
      });

      it("まとめての適用が、待たずに通る", async () => {
        await matchThenApprove(`run-${scenario}-apply`, scenario);
        fireEvent.click(screen.getByTestId("codex-structure-apply"));
        await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
      });
    },
  );

  it("承認の送信を保留したまま適用を押すと、承認が済むまで待ち、承認を含めて適用する", async () => {
    publishReview("run-held-approve", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const send = deferredSend<{ revisionId: string }>();
    reviseAndDecideAsHumanMock.mockReturnValueOnce(send.promise);

    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    // 適用の呼び出しの時点で、承認が済んでいることを記録する（適用が成功すると画面の投影は消える）。
    let approvedWhenApplied: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      approvedWhenApplied = relationOf("rel-2")?.status;
      return 1;
    });
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await settleTicks();
    expect(applyMock).not.toHaveBeenCalled();

    await act(async () => {
      send.resolve({ revisionId: "rev-rel-2-held" });
    });
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(approvedWhenApplied).toBe("approved");
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("承認の送信が失敗したら、保留していた適用は行わず、画面は開いたまま残る", async () => {
    publishReview("run-failed-approve", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const send = deferredSend<{ revisionId: string }>();
    reviseAndDecideAsHumanMock.mockReturnValueOnce(send.promise);

    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    const reject = within(
      screen.getByTestId("codex-relation-proposal-card-rel-2"),
    ).getByRole("button", { name: "拒否" });
    expect(reject).toBeEnabled();
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    expect(reject).toBeDisabled();
    await act(async () => {
      send.reject(new Error("send failed"));
    });
    // 知らせと、適用ボタンの処理中の表示が解けるまで待ってから、適用されていないことを見る。
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        (screen.getByTestId("codex-structure-apply") as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(applyMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("codex-structure-extract-dialog")).toBeTruthy();
    expect(relationOf("rel-2")?.status).not.toBe("approved");
    expect(reject).toBeEnabled();
  });

  it("名前の直しが送信中のまま承認し、そのまま適用を押しても、承認が済むまで適用は待ち、承認を含めて適用する", async () => {
    publishReview("run-name-then-approve", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    // 名前の直しを送信中のままにする（承認は、この直しが済むのを待ってから送る）。
    const name = deferredSend<boolean>();
    trackRelationEdit(name.promise);
    const approval = deferredSend<{ revisionId: string }>();
    reviseAndDecideAsHumanMock.mockReturnValueOnce(approval.promise);

    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    let approvedWhenApplied: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      approvedWhenApplied = relationOf("rel-2")?.status;
      return 1;
    });
    fireEvent.click(screen.getByTestId("codex-structure-apply"));

    await act(async () => {
      name.resolve(true);
    });
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    // 承認が送信中のあいだは、適用しない。
    await settleTicks();
    expect(applyMock).not.toHaveBeenCalled();

    await act(async () => {
      approval.resolve({ revisionId: "rev-rel-2-after-name" });
    });
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(approvedWhenApplied).toBe("approved");
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("承認が送信中のまま別の関係を承認して適用を押しても、両方が済むまで適用は待ち、両方を含めて適用する", async () => {
    publishReview("run-two-approvals", "revise", { thirdRelation: true });
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const first = deferredSend<{ revisionId: string }>();
    const second = deferredSend<{ revisionId: string }>();
    reviseAndDecideAsHumanMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-3"));
    let appliedStatuses: (string | undefined)[] = [];
    applyMock.mockImplementationOnce(async () => {
      appliedStatuses = [
        relationOf("rel-2")?.status,
        relationOf("rel-3")?.status,
      ];
      return 2;
    });
    fireEvent.click(screen.getByTestId("codex-structure-apply"));

    await act(async () => {
      first.resolve({ revisionId: "rev-rel-2-held" });
    });
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(2),
    );
    // 最初の承認が済んでも、後の承認が送信中のあいだは、適用しない。
    await settleTicks();
    expect(applyMock).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ revisionId: "rev-rel-3-held" });
    });
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(appliedStatuses).toEqual(["approved", "approved"]);
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("別の関係の拒否の送信が失敗しても、その間に押した承認は送られ、適用は行わない", async () => {
    publishReview("run-reject-fails", "revise", { thirdRelation: true });
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const rejection = deferredSend<object>();
    appendHumanDecisionMock.mockReturnValueOnce(rejection.promise);
    rejectRelation("rel-3");
    await waitFor(() =>
      expect(appendHumanDecisionMock).toHaveBeenCalledTimes(1),
    );

    // 拒否の送信を待たずに、承認は送られる（拒否の失敗で、承認が黙って落ちない）。
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );

    await act(async () => {
      rejection.reject(new Error("send failed"));
    });
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalled());
    await waitFor(() => expect(relationOf("rel-2")?.status).toBe("approved"));
    expect(applyMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("codex-structure-extract-dialog")).toBeTruthy();
  });

  it("拒否の送信を保留したまま適用を押すと、拒否が済むまで適用は待つ", async () => {
    publishReview("run-held-reject", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const rejection = deferredSend<object>();
    appendHumanDecisionMock.mockReturnValueOnce(rejection.promise);
    rejectRelation("rel-2");
    await waitFor(() =>
      expect(appendHumanDecisionMock).toHaveBeenCalledTimes(1),
    );

    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await settleTicks();
    expect(applyMock).not.toHaveBeenCalled();

    await act(async () => {
      rejection.resolve({});
    });
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("名前の直しが送信中のまま承認し、直しが失敗しても、承認は送られず、適用も行わない", async () => {
    publishReview("run-name-fails", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const name = deferredSend<boolean>();
    trackRelationEdit(name.promise);

    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await act(async () => {
      name.resolve(false);
    });
    await settleTicks();

    expect(reviseAndDecideAsHumanMock).not.toHaveBeenCalled();
    expect(applyMock).not.toHaveBeenCalled();
    // 承認は送られず、関係は未確認のまま。承認は押し直せる。
    expect(relationOf("rel-2")?.status).toBe("unreviewed");
    await waitFor(() =>
      expect(
        (
          screen.getByTestId(
            "codex-relation-approve-rel-2",
          ) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
  });

  it("待つ間の名前の直しで承認が外れたら、適用せず、承認し直す知らせを出し、画面は閉じない", async () => {
    publishReview("run-rename-lost", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    await waitFor(() => expect(relationOf("rel-2")?.status).toBe("approved"));

    // 名前の直しを送信中のままにして、適用を押す（押した時は、rel-2 は承認済み）。
    const name = deferredSend<boolean>();
    trackRelationEdit(name.promise);
    fireEvent.click(screen.getByTestId("codex-structure-apply"));

    // 名前の保存が済んだ時の状態（名前が変わり、承認は未確認に戻る）を写して、保存を完了させる。
    await act(async () => {
      renameRelationAsSaved("rel-2", "仲間");
      name.resolve(true);
    });
    await waitFor(() => expect(toastMocks.warning).toHaveBeenCalledTimes(1));
    expect(toastMocks.warning).toHaveBeenCalledWith(
      i18next.t("codex.structureReview.relationReview.approvalLostOnApply"),
    );
    await waitFor(() =>
      expect(
        (screen.getByTestId("codex-structure-apply") as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(applyMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("codex-structure-extract-dialog")).toBeTruthy();
    expect(relationOf("rel-2")?.status).toBe("unreviewed");
  });

  it.each([
    {
      label: "端の入れ替え",
      edit: () =>
        useCodexStructureExtractionStore
          .getState()
          .swapRelationEndpoints("rel-2"),
    },
    {
      label: "双方向への変更",
      edit: () =>
        useCodexStructureExtractionStore
          .getState()
          .reviseRelationFields("rel-2", { directionality: "symmetric" }),
    },
  ])(
    "待つ間の$labelで承認が外れたら、適用せず、同じ知らせを出す",
    async ({ edit }) => {
      publishReview("run-edit-lost", "revise");
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={vi.fn()}
          folderId="f1"
        />,
      );
      fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
      fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
      await waitFor(() => expect(relationOf("rel-2")?.status).toBe("approved"));

      const saving = deferredSend<boolean>();
      trackRelationEdit(saving.promise);
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await act(async () => {
        edit();
        saving.resolve(true);
      });

      await waitFor(() => expect(toastMocks.warning).toHaveBeenCalledTimes(1));
      expect(toastMocks.warning).toHaveBeenCalledWith(
        i18next.t("codex.structureReview.relationReview.approvalLostOnApply"),
      );
      expect(applyMock).not.toHaveBeenCalled();
      expect(relationOf("rel-2")?.status).toBe("unreviewed");
    },
  );

  it("保存中に適用を押しても、承認が外れなければ、知らせを出さずに適用する", async () => {
    publishReview("run-saving-keeps", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    await waitFor(() => expect(relationOf("rel-2")?.status).toBe("approved"));

    const saving = deferredSend<boolean>();
    trackRelationEdit(saving.promise);
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await act(async () => {
      saving.resolve(true);
    });

    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(toastMocks.warning).not.toHaveBeenCalled();
  });

  it("承認が外れた時の知らせの文は、決めた文のまま", () => {
    const key = "codex.structureReview.relationReview.approvalLostOnApply";
    expect(i18next.getFixedT("ja")(key)).toBe(
      "内容を直したため、この関係の承認が外れています。承認し直してから、もう一度適用してください",
    );
    expect(i18next.getFixedT("en")(key)).toBe(
      "This relation was changed, so its approval was removed. Approve it again, then apply.",
    );
  });

  it("別の関係の名前の直しが失敗した時は、その間に承認が外れた関係があっても、承認し直す知らせは出さない", async () => {
    publishReview("run-rename-fails-with-loss", "revise", {
      thirdRelation: true,
    });
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    await waitFor(() => expect(relationOf("rel-2")?.status).toBe("approved"));
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-3"));
    await waitFor(() => expect(relationOf("rel-3")?.status).toBe("approved"));

    // rel-2 の名前の保存は済み（承認は外れる）、rel-3 の名前の保存は失敗する。
    const renamed = deferredSend<boolean>();
    const failed = deferredSend<boolean>();
    trackRelationEdit(renamed.promise);
    trackRelationEdit(failed.promise);
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await act(async () => {
      renameRelationAsSaved("rel-2", "仲間");
      renamed.resolve(true);
      failed.resolve(false);
    });
    await waitFor(() =>
      expect(
        (screen.getByTestId("codex-structure-apply") as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(applyMock).not.toHaveBeenCalled();
    expect(toastMocks.warning).not.toHaveBeenCalled();
    expect(screen.getByTestId("codex-structure-extract-dialog")).toBeTruthy();
  });

  // 同じ関係の判断は、後から押したものが最後になる（送っていない前の判断は送らない）。
  // 試験は、最後に送った判断（DB に最後に残る判断）と、適用された関係の状態で見る。
  it("承認のあとに却下を押すと、却下が最後の判断になり、適用には入らない", async () => {
    publishReview("run-approve-then-reject", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    let appliedStatus: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      appliedStatus = relationOf("rel-2")?.status;
      return 1;
    });
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    rejectRelation("rel-2");
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(lastDecisionSentFor("rel-2")).toBe("rejected");
    expect(appliedStatus).not.toBe("approved");
  });

  it("承認のあとに保留を押すと、保留が最後の判断になり、適用には入らない", async () => {
    publishReview("run-approve-then-defer", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    let appliedStatus: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      appliedStatus = relationOf("rel-2")?.status;
      return 1;
    });
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    deferRelation("rel-2");
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(lastDecisionSentFor("rel-2")).toBe("deferred");
    expect(appliedStatus).not.toBe("approved");
  });

  it("却下のあとに承認を押すと、承認が最後の判断になり、適用に入る", async () => {
    publishReview("run-reject-then-approve", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    let appliedStatus: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      appliedStatus = relationOf("rel-2")?.status;
      return 2;
    });
    rejectRelation("rel-2");
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(lastDecisionSentFor("rel-2")).toBe("approved");
    expect(appliedStatus).toBe("approved");
  });

  it("承認の送信が済む前に却下を押すと、却下は承認の応答のあとに送られ、適用は却下の結果を待つ", async () => {
    publishReview("run-reject-during-approval", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const approval = deferredSend<{ revisionId: string }>();
    reviseAndDecideAsHumanMock.mockReturnValueOnce(approval.promise);
    let appliedStatus: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      appliedStatus = relationOf("rel-2")?.status;
      return 2;
    });
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    rejectRelation("rel-2");
    await settleTicks();
    // 承認の応答が来る前は、却下を送らない（先に送ると、あとから届く承認が最後になる）。
    expect(appendHumanDecisionMock).not.toHaveBeenCalled();

    await act(async () => {
      approval.resolve({ revisionId: "rev-rel-2-approved" });
    });
    await waitFor(() =>
      expect(appendHumanDecisionMock).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(lastDecisionSentFor("rel-2")).toBe("rejected");
    expect(appliedStatus).not.toBe("approved");
  });

  it("名前の直しの送信中に承認し、そのあと却下すると、承認は送られず、却下が最後の判断になり、適用には入らない", async () => {
    publishReview("run-name-pending-approve-reject", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const name = deferredSend<boolean>();
    trackRelationEdit(name.promise);
    let appliedStatus: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      appliedStatus = relationOf("rel-2")?.status;
      return 2;
    });
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    rejectRelation("rel-2");
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await act(async () => {
      name.resolve(true);
    });
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    // 取り消した承認は送らない（名前の直しが済んでも、承認は出ない）。
    expect(reviseAndDecideAsHumanMock).not.toHaveBeenCalled();
    expect(lastDecisionSentFor("rel-2")).toBe("rejected");
    expect(appliedStatus).not.toBe("approved");
  });

  it("名前の直しの送信中に、一方の関係を承認し、別の関係を却下しても、承認は取り消されず、両方の判断がそれぞれ残る", async () => {
    publishReview("run-two-relations-mixed", "revise", {
      thirdRelation: true,
    });
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const name = deferredSend<boolean>();
    trackRelationEdit(name.promise);
    let appliedStatuses: (string | undefined)[] = [];
    applyMock.mockImplementationOnce(async () => {
      appliedStatuses = [
        relationOf("rel-2")?.status,
        relationOf("rel-3")?.status,
      ];
      return 2;
    });
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    rejectRelation("rel-3");
    await waitFor(() =>
      expect(appendHumanDecisionMock).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await act(async () => {
      name.resolve(true);
    });
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1);
    expect(
      (reviseAndDecideAsHumanMock.mock.calls[0]?.[0] as { proposalId: string })
        .proposalId,
    ).toBe("rel-2");
    expect(lastDecisionSentFor("rel-3")).toBe("rejected");
    expect(appliedStatuses).toEqual(["approved", "rejected"]);
  });

  it("却下の送信が失敗したら、適用は行わない", async () => {
    publishReview("run-reject-fails-apply", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    appendHumanDecisionMock.mockRejectedValueOnce(new Error("send failed"));
    rejectRelation("rel-2");
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        (screen.getByTestId("codex-structure-apply") as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(applyMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("codex-structure-extract-dialog")).toBeTruthy();
  });
  it("却下（☒）のまま適用すると、その関係は適用に入らない", async () => {
    publishReview("run-rejected-then-apply", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    let appliedStatus: string | undefined;
    applyMock.mockImplementationOnce(async () => {
      appliedStatus = relationOf("rel-2")?.status;
      return 1;
    });
    rejectRelation("rel-2");
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(lastDecisionSentFor("rel-2")).toBe("rejected");
    expect(appliedStatus).toBe("rejected");
  });

  // 承認の待ちの最中に別のタブへ切り替えても、押した承認は送られる（基点では押した時に送られていた）。
  it("名前の直しの送信中に承認を押し、そのあと別のタブへ切り替えても、承認は送られる", async () => {
    publishReview("run-approve-then-tab-switch", "revise");
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const name = deferredSend<boolean>();
    trackRelationEdit(name.promise);
    fireEvent.click(screen.getByTestId("codex-relation-approve-rel-2"));
    // 関係の画面を外す（人物のタブへ切り替える）。確認の画面は開いたまま。
    fireEvent.click(screen.getByTestId("codex-structure-tab-entity"));
    await act(async () => {
      name.resolve(true);
    });
    await waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    expect(lastDecisionSentFor("rel-2")).toBe("approved");
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
});

type SendOutcome<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
};

/** 承認の送信を、試験から解決・失敗させる（送信中のまま保留できる）。 */
function deferredSend<T>(): SendOutcome<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 関係の「拒否」を押す（送信中のまま保留できる）。 */
function rejectRelation(proposalId: string) {
  const card = screen.getByTestId(`codex-relation-proposal-card-${proposalId}`);
  fireEvent.click(within(card).getByRole("button", { name: "拒否" }));
}

/**
 * 名前の保存が済んだあとの状態を、ストアに写す（名前の欄が変わり、承認は未確認に戻る）。
 * 保存そのものは送らない。画面の状態の写しだけを更新する。
 */
function renameRelationAsSaved(proposalId: string, forwardLabel: string): void {
  const projection = useCodexStructureExtractionStore.getState().projection;
  if (!projection) throw new Error("確認の画面がありません");
  useCodexStructureExtractionStore.getState().setProjection({
    ...projection,
    relationProposals: projection.relationProposals.map((item) =>
      item.proposalId === proposalId
        ? {
            ...item,
            status: "unreviewed" as const,
            proposal: {
              ...item.proposal,
              payload: {
                ...item.proposal.payload,
                relation: { ...item.proposal.payload.relation, forwardLabel },
              },
            },
          }
        : item,
    ),
  });
}

/** 関係の「保留」を押す。 */
function deferRelation(proposalId: string) {
  const card = screen.getByTestId(`codex-relation-proposal-card-${proposalId}`);
  fireEvent.click(within(card).getByRole("button", { name: "保留" }));
}

/**
 * 関係の判断のうち、最後に送ったもの（DB に最後に残る判断）。
 * 承認（reviseAndDecideAsHuman）と却下・保留（appendHumanDecision）の送信を、呼ばれた順で並べる。
 */
function lastDecisionSentFor(proposalId: string): string | undefined {
  const sent: { readonly order: number; readonly decision: string }[] = [];
  reviseAndDecideAsHumanMock.mock.calls.forEach((args, index) => {
    const input = args[0] as { proposalId: string; decision: string };
    if (input.proposalId === proposalId) {
      sent.push({
        order: reviseAndDecideAsHumanMock.mock.invocationCallOrder[index] ?? 0,
        decision: input.decision,
      });
    }
  });
  appendHumanDecisionMock.mock.calls.forEach((args, index) => {
    const input = args[0] as { proposalId: string; decision: string };
    if (input.proposalId === proposalId) {
      sent.push({
        order: appendHumanDecisionMock.mock.invocationCallOrder[index] ?? 0,
        decision: input.decision,
      });
    }
  });
  sent.sort((a, b) => a.order - b.order);
  return sent[sent.length - 1]?.decision;
}

/** 送信の解決の後の段（マクロタスク）を、少し待って流しきる。 */
function settleTicks() {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}
