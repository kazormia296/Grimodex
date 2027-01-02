// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import * as runRepository from "@/application/narrative-extraction/runRepository";
import type { CodexRelationHypothesis } from "@/features/narrative-extraction/ir/inferences/codexRelationHypothesis";
import {
  bindExistingCodexEntityProposal,
  createNewBindCodexEntityProposal,
  unresolvedBindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toastMocks }));

const appendRevisionMock = vi.hoisted(() => vi.fn());
const approveMock = vi.hoisted(() => vi.fn());
const otherDecisionMock = vi.hoisted(() => vi.fn());
vi.mock(
  import("@/application/narrative-extraction/proposalRepository"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    appendRevision: appendRevisionMock,
    reviseAndDecideAsHuman: approveMock,
    appendHumanDecision: otherDecisionMock,
  }),
);
const commitMock = vi.hoisted(() => vi.fn());
vi.mock(
  import("@/application/narrative-extraction/codexCommitCoordinator"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    prepareAndApplyCodexCommit: commitMock,
  }),
);
const reviseMock = vi.hoisted(() => vi.fn());
const applyMock = vi.hoisted(() => vi.fn());
const readEntriesMock = vi.hoisted(() => vi.fn());
const loadEntriesMock = vi.hoisted(() => vi.fn());
vi.mock("./codexStructureExtractionApi", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./codexStructureExtractionApi")>();
  return {
    ...actual,
    applyCodexStructureExtractionReview: applyMock,
    reviseCodexStructureProposal: reviseMock,
    readCurrentCodexEntries: readEntriesMock,
    restoreCodexStructureExtractionReview: vi.fn(async () => null),
  };
});
const currentProjectIdMock = vi.hoisted(() => ({ value: "p1" }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => currentProjectIdMock.value,
  getCurrentProjectLanguage: () => "ja",
}));

import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useTreeStore } from "@/features/tree/treeStore";
import { restoreCodexStructureExtractionReview } from "./codexStructureExtractionApi";
import { CodexStructureExtractDialog } from "./CodexStructureExtractDialog";
import { compileCreateCodexEntryOperation } from "./extraction/compiler";
import {
  registerRelationDraftFlusher,
  relationEditWaitPolicy,
  trackRelationEdit,
} from "./relationEditQueue";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
} from "./codexStructureExtractionStore";
import { useCodexStore } from "./codexStore";
import {
  baseReview,
  phaseReview,
} from "./extraction-ui/statePhaseReviewFixtures";
import { useWorkspaceStore } from "@/features/workspace/store";

function publishApprovedProjection() {
  useWorkspaceStore.setState({
    activeWorkspacePath: "/w",
    workspaceOpenRevision: 1,
  } as never);
  const entry = { name: "ミナ", aliases: [], summary: "見習い" };
  const operation = compileCreateCodexEntryOperation({
    ...entry,
    narrativeEntityId: "ne-1",
    typeSlug: "character",
    entryId: "entry-mina",
  });
  const proposal = createNewBindCodexEntityProposal(
    {
      narrativeEntityId: "ne-1",
      canonicalName: entry.name,
      aliases: [],
      coarseClass: "person",
      typeResolution: { status: "resolved", typeRef: "T0001" },
      binding: { kind: "create-new", entry },
    },
    { proposalId: "c1" },
  );
  useCodexStructureExtractionStore.getState().setProjection({
    runId: "run-1",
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
        proposalId: "c1",
        revisionId: "rev-c1",
        proposalKey: "key-c1",
        status: "approved",
        applicability: "applicable",
        displayTitle: "ミナ",
        proposal,
        compiledOperation: { ...operation, payload: { ...operation.payload } },
        evidence: [],
        safety: buildCodexEntityProposalSafetyFlags({
          bindingKind: "create-new",
          typeStatus: "resolved",
          evidenceMethods: ["exact"],
          hasExistingCandidates: false,
          hasProperNameMention: true,
          aliasesAllExplicit: true,
        }),
      },
    ],
    relationProposals: [],
    baseDetailProposals: [],
    phaseProposals: [],
    entityCount: 1,
    relationCount: 0,
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 0,
    approvedCount: 1,
    catalog: null,
  });
}

/**
 * 承認済みの Entity 2 件（ミナ・ヨル）と、その間の承認済みの関係 rel-1（ミナ → 師匠 → ヨル）を置く。
 * 承認数は 3。関係の欄を見せて、その関係を選んだ状態にする。
 */
function publishApprovedRelationProjection() {
  publishApprovedProjection();
  const base = useCodexStructureExtractionStore.getState().projection;
  if (!base) throw new Error("projection を準備できていません");
  const second = createNewBindCodexEntityProposal(
    {
      narrativeEntityId: "ne-2",
      canonicalName: "ヨル",
      aliases: [],
      coarseClass: "person",
      typeResolution: { status: "resolved", typeRef: "T0001" },
      binding: {
        kind: "create-new",
        entry: { name: "ヨル", aliases: [], summary: null },
      },
    },
    { proposalId: "c2" },
  );
  const hypothesis: CodexRelationHypothesis = {
    hypothesisId: "h-rel-1",
    observationRefs: ["obs-1"],
    subjectResolved: true,
    objectResolved: true,
    payload: {
      subjectEntityId: "ne-1",
      objectEntityId: "ne-2",
      predicate: "師匠",
      family: "social",
      validity: "current",
      directionality: "directed",
      forwardLabelSuggestion: "師匠",
      inverseLabelSuggestion: "弟子",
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
    logicalRef: "rel-1",
    relation: {
      relationType: "師匠",
      directionality: "directed",
      forwardLabel: "師匠",
      inverseLabel: "弟子",
    },
    dependencyProposalIds: ["c1", "c2"],
    createId: () => "rel-1",
  });
  if (!relation) throw new Error("関係の提案を作れませんでした");
  useCodexStructureExtractionStore.getState().setProjection({
    ...base,
    proposals: [
      ...base.proposals,
      {
        proposalId: "c2",
        revisionId: "rev-c2",
        proposalKey: "key-c2",
        status: "approved",
        applicability: "applicable",
        displayTitle: "ヨル",
        proposal: second,
        evidence: [],
        safety: buildCodexEntityProposalSafetyFlags({
          bindingKind: "create-new",
          typeStatus: "resolved",
          evidenceMethods: ["exact"],
          hasExistingCandidates: false,
          hasProperNameMention: true,
          aliasesAllExplicit: true,
        }),
      },
    ],
    relationProposals: [
      {
        proposalId: "rel-1",
        revisionId: "rev-rel-1",
        proposalKey: "key-rel-1",
        status: "approved",
        applicability: "applicable",
        displayTitle: "ミナ → 師匠 → ヨル",
        proposal: relation,
        evidence: [],
        subjectLabel: "ミナ",
        objectLabel: "ヨル",
      },
    ],
    entityCount: 2,
    relationCount: 1,
  });
  useCodexStructureExtractionStore.getState().selectRelationProposal("rel-1");
}

function expectEntityInputsDisabled() {
  expect(screen.getByTestId("codex-entity-name-input")).toBeDisabled();
  expect(screen.getByTestId("codex-entity-summary-input")).toBeDisabled();
}

function expectEntityInputsEnabled() {
  expect(screen.getByTestId("codex-entity-name-input")).toBeEnabled();
  expect(screen.getByTestId("codex-entity-summary-input")).toBeEnabled();
}

describe("CodexStructureExtractDialog の適用", () => {
  beforeEach(() => {
    currentProjectIdMock.value = "p1";
    // 画面の内容（publishApprovedProjection）を作った作業場を開いておく。
    setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
    resetCodexStructureExtractionStoreForTests();
    appendRevisionMock.mockReset();
    approveMock.mockReset().mockResolvedValue({ revisionId: "rev-approved" });
    otherDecisionMock.mockReset().mockResolvedValue(undefined);
    commitMock.mockClear();
    reviseMock.mockReset().mockResolvedValue(undefined);
    applyMock.mockReset();
    readEntriesMock.mockReset();
    loadEntriesMock.mockReset().mockResolvedValue(undefined);
    // 画面の store は絞り込まれうるので、Apply には DB から読んだ全体を渡す。
    readEntriesMock.mockResolvedValue([
      {
        id: "entry-riku",
        name: "リク",
        aliases: null,
        type: "character",
        version: 7,
      },
      {
        id: "entry-sora",
        name: "ソラ",
        aliases: null,
        type: "character",
        version: 2,
      },
    ]);
    toastMocks.error.mockClear();
    toastMocks.warning.mockClear();
    toastMocks.success.mockClear();
    useCodexStore.setState({
      loadEntries: loadEntriesMock,
      entries: [
        {
          id: "entry-riku",
          name: "リク",
          aliases: null,
          type: "character",
          version: 7,
        },
      ],
    } as never);
  });

  it("今の Codex の Entry（名前つき）を渡し、全部が外れて 0 件のときは報告して review を残す", async () => {
    publishApprovedProjection();
    const onOpenChange = vi.fn();
    applyMock.mockImplementation(
      async (input: {
        onEntityApprovalsExcluded?: (
          excluded: readonly {
            proposalId: string;
            displayTitle: string;
            reason: string;
          }[],
        ) => void;
      }) => {
        input.onEntityApprovalsExcluded?.([
          { proposalId: "b1", displayTitle: "リク", reason: "stale-version" },
        ]);
        return 0;
      },
    );
    render(
      <CodexStructureExtractDialog
        open
        onOpenChange={onOpenChange}
        folderId="f1"
      />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(readEntriesMock).toHaveBeenCalledWith("p1");
    // store（リクだけ）でなく、DB から読んだ全体（ソラも）を名前つきで渡す。
    expect(
      applyMock.mock.calls[0]?.[0].entries.map(
        (entry: { id: string }) => entry.id,
      ),
    ).toEqual(["entry-riku", "entry-sora"]);
    expect(applyMock.mock.calls[0]?.[0].entries[0]).toMatchObject({
      name: "リク",
      version: 7,
    });
    await waitFor(() => expect(toastMocks.warning).toHaveBeenCalledTimes(1));
    expect(toastMocks.warning.mock.calls[0]?.[0]).toContain("承認し直せ");
    expect(toastMocks.success).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(
      useCodexStructureExtractionStore.getState().projection,
    ).not.toBeNull();
  });

  it("一部が取り込めたときは報告した上で閉じる", async () => {
    publishApprovedProjection();
    const onOpenChange = vi.fn();
    applyMock.mockImplementation(
      async (input: {
        onEntityApprovalsExcluded?: (
          excluded: readonly {
            proposalId: string;
            displayTitle: string;
            reason: string;
          }[],
        ) => void;
      }) => {
        input.onEntityApprovalsExcluded?.([
          { proposalId: "b1", displayTitle: "リク", reason: "stale-version" },
        ]);
        return 2;
      },
    );
    render(
      <CodexStructureExtractDialog
        open
        onOpenChange={onOpenChange}
        folderId="f1"
      />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toastMocks.warning).toHaveBeenCalledTimes(1);
    // 外れた提案名と、開き直せば承認し直せることを伝える（review は閉じる）。
    expect(toastMocks.warning.mock.calls[0]?.[0]).toContain("リク");
    expect(toastMocks.warning.mock.calls[0]?.[0]).toContain("開き直す");
    expect(toastMocks.success).toHaveBeenCalledTimes(1);
  });

  it("成功後に一覧を再読込し、再読込失敗でも閉じる", async () => {
    publishApprovedProjection();
    applyMock.mockResolvedValue(1);
    loadEntriesMock.mockRejectedValue(new Error("reload failed"));
    const onOpenChange = vi.fn();
    render(
      <CodexStructureExtractDialog
        open
        onOpenChange={onOpenChange}
        folderId="f1"
      />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(loadEntriesMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("policy の拒否を作者向けに表示し、review を残す", async () => {
    publishApprovedProjection();
    applyMock.mockRejectedValue(
      new Error(
        "NARRATIVE_REVIEW_ONLY: domain apply requires manual-apply or automatic runtime mode",
      ),
    );
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    expectEntityInputsDisabled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "この作品では、Codex への取り込みはまだ使えません。承認・拒否は記録されます。",
    );
    expectEntityInputsEnabled();
    expect(screen.getByTestId("codex-structure-apply")).toBeEnabled();
    expect(
      useCodexStructureExtractionStore.getState().projection,
    ).not.toBeNull();
  });

  it("engine disabled と通常エラーは個別の文または元の文を表示する", async () => {
    publishApprovedProjection();
    const onOpenChange = vi.fn();
    render(
      <CodexStructureExtractDialog
        open
        onOpenChange={onOpenChange}
        folderId="f1"
      />,
    );
    applyMock.mockRejectedValueOnce(
      new Error("NARRATIVE_ENGINE_DISABLED: narrative engine hard-disabled"),
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "構造抽出は、アプリの設定で止められています。",
    );
    applyMock.mockRejectedValueOnce(new Error("unexpected failure"));
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "unexpected failure",
    );
  });

  it("全件が除外されたときは一覧を再読込しない", async () => {
    publishApprovedProjection();
    applyMock.mockImplementation(
      async (input: {
        onEntityApprovalsExcluded?: (
          excluded: readonly {
            proposalId: string;
            displayTitle: string;
            reason: string;
          }[],
        ) => void;
      }) => {
        input.onEntityApprovalsExcluded?.([
          { proposalId: "b1", displayTitle: "リク", reason: "stale-version" },
        ]);
        return 0;
      },
    );
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(toastMocks.warning).toHaveBeenCalled());
    expect(loadEntriesMock).not.toHaveBeenCalled();
  });
  it("外れた提案が多いときは、toast に先頭の数件と +N だけを出す", async () => {
    publishApprovedProjection();
    applyMock.mockImplementation(
      async (input: {
        onEntityApprovalsExcluded?: (
          excluded: readonly {
            proposalId: string;
            displayTitle: string;
            reason: string;
          }[],
        ) => void;
      }) => {
        input.onEntityApprovalsExcluded?.(
          Array.from({ length: 8 }, (_, index) => ({
            proposalId: `b${index}`,
            displayTitle: `名前${index}`,
            reason: "stale-version",
          })),
        );
        return 0;
      },
    );
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(toastMocks.warning).toHaveBeenCalledTimes(1));
    const message = toastMocks.warning.mock.calls[0]?.[0] as string;
    expect(message).toContain("名前0");
    expect(message).toContain("名前4");
    expect(message).not.toContain("名前5");
    expect(message).toContain("+3");
  });

  it("送信中の関係の直しが済むまで、まとめての適用を待つ", async () => {
    publishApprovedProjection();
    const edit = deferred();
    trackRelationEdit(edit.promise);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();
    expect(applyMock).not.toHaveBeenCalled();

    edit.resolve(true);
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
  });

  it("送信中の関係の直しが失敗したら、まとめての適用はしない", async () => {
    publishApprovedProjection();
    const edit = deferred();
    trackRelationEdit(edit.promise);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();
    expectEntityInputsDisabled();

    edit.resolve(false);
    // 失敗の後、処理中の表示が解けるまで待ってから、適用されていないことを見る（確定前に見ない）。
    await waitFor(() => {
      expectEntityInputsEnabled();
      expect(screen.getByTestId("codex-structure-apply")).not.toBeDisabled();
    });
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("まとめての適用の前に、名前欄の打ちかけを送り出す", async () => {
    publishApprovedProjection();
    const flush = vi.fn();
    const unregister = registerRelationDraftFlusher(flush);
    try {
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={vi.fn()}
          folderId="f1"
        />,
      );
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
      expect(flush).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it("待つ間に作品が切り替わったら、まとめての適用はしない", async () => {
    publishApprovedProjection();
    const edit = deferred();
    trackRelationEdit(edit.promise);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();

    currentProjectIdMock.value = "p2";
    edit.resolve(true);
    await flushAll();
    expect(applyMock).not.toHaveBeenCalled();
  });

  describe("適用の途中の作業場", () => {
    const switchWorkspace = () =>
      setCurrentWorkspaceIdentity({ path: "/copy", openRevision: 1 });

    async function pressApply() {
      publishApprovedProjection();
      const onOpenChange = vi.fn();
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={onOpenChange}
          folderId="f1"
        />,
      );
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await flushAll();
      return onOpenChange;
    }

    /** 一覧の再読込・画面の状態の片付け・画面を閉じる、のどれもしていない。 */
    function expectReviewUntouched(onOpenChange: ReturnType<typeof vi.fn>) {
      expect(loadEntriesMock).not.toHaveBeenCalled();
      expect(
        useCodexStructureExtractionStore.getState().projection,
      ).not.toBeNull();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(toastMocks.error).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }

    it("今の Codex を読む間に替わったら、適用も知らせもしない", async () => {
      readEntriesMock.mockImplementationOnce(async () => {
        switchWorkspace();
        return [];
      });
      const onOpenChange = await pressApply();
      expect(readEntriesMock).toHaveBeenCalledTimes(1);
      expect(applyMock).not.toHaveBeenCalled();
      expect(toastMocks.success).not.toHaveBeenCalled();
      expectReviewUntouched(onOpenChange);
    });

    it("適用が commit せずに抜けたら（null）、成功を知らせず、画面を片付けず、閉じない", async () => {
      applyMock.mockResolvedValueOnce(null);
      const onOpenChange = await pressApply();
      expect(applyMock).toHaveBeenCalledTimes(1);
      expect(toastMocks.success).not.toHaveBeenCalled();
      expectReviewUntouched(onOpenChange);
    });

    it("commit の間に替わったら、成功は知らせるが、いまの作業場の画面には触らない", async () => {
      applyMock.mockImplementationOnce(async () => {
        switchWorkspace();
        return 1;
      });
      const onOpenChange = await pressApply();
      expect(toastMocks.success).toHaveBeenCalledTimes(1);
      expectReviewUntouched(onOpenChange);
    });

    it.each([
      { label: "切り替えの途中", identity: null },
      { label: "別の作業場", identity: { path: "/copy", openRevision: 1 } },
      { label: "開き直しの後", identity: { path: "/w", openRevision: 2 } },
    ])(
      "押した時が$labelなら、Codex を読まず、適用も知らせもしない",
      async ({ identity }) => {
        setCurrentWorkspaceIdentity(identity);
        const onOpenChange = await pressApply();
        expect(readEntriesMock).not.toHaveBeenCalled();
        expect(applyMock).not.toHaveBeenCalled();
        expect(toastMocks.success).not.toHaveBeenCalled();
        expectReviewUntouched(onOpenChange);
      },
    );

    it("同じなら 1 回適用して閉じる", async () => {
      applyMock.mockResolvedValueOnce(1);
      const onOpenChange = await pressApply();
      expect(applyMock).toHaveBeenCalledTimes(1);
      expect(toastMocks.success).toHaveBeenCalledTimes(1);
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it("上限までに送信が済まない時は、まとめての適用をせず、処理中の表示を解いて知らせる", async () => {
    const limit = relationEditWaitPolicy.limitMs;
    relationEditWaitPolicy.limitMs = 20;
    try {
      publishApprovedProjection();
      trackRelationEdit(deferred().promise);
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={vi.fn()}
          folderId="f1"
        />,
      );
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      expectEntityInputsDisabled();
      await waitFor(() => {
        expectEntityInputsEnabled();
        expect(screen.getByTestId("codex-structure-apply")).not.toBeDisabled();
      });

      expect(applyMock).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
    } finally {
      relationEditWaitPolicy.limitMs = limit;
    }
  });

  it("上限を超えた後も、送信が済むまで押し直しはまとめての適用をしない", async () => {
    const limit = relationEditWaitPolicy.limitMs;
    relationEditWaitPolicy.limitMs = 20;
    try {
      publishApprovedProjection();
      const edit = deferred();
      trackRelationEdit(edit.promise);
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={vi.fn()}
          folderId="f1"
        />,
      );
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await waitFor(() =>
        expect(screen.getByTestId("codex-structure-apply")).not.toBeDisabled(),
      );
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await waitFor(() =>
        expect(screen.getByTestId("codex-structure-apply")).not.toBeDisabled(),
      );
      expect(applyMock).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledTimes(2);

      edit.resolve(true);
      await flushAll();
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    } finally {
      relationEditWaitPolicy.limitMs = limit;
    }
  });

  it("別の抽出の送信中の直しは、まとめての適用を待たせない", async () => {
    publishApprovedProjection();
    const base = useCodexStructureExtractionStore.getState().projection;
    if (!base) throw new Error("projection was not published");
    const otherRun = deferred();
    useCodexStructureExtractionStore
      .getState()
      .setProjection({ ...base, runId: "run-other" });
    trackRelationEdit(otherRun.promise);
    useCodexStructureExtractionStore.getState().setProjection(base);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
  });

  it("上限を超えた後に待っていた直しが保存されても、まとめての適用は勝手に走らない", async () => {
    const limit = relationEditWaitPolicy.limitMs;
    relationEditWaitPolicy.limitMs = 20;
    try {
      publishApprovedProjection();
      const before = useCodexStructureExtractionStore.getState().projection;
      const edit = deferred();
      trackRelationEdit(edit.promise);
      const onOpenChange = vi.fn();
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={onOpenChange}
          folderId="f1"
        />,
      );
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await waitFor(() =>
        expect(screen.getByTestId("codex-structure-apply")).not.toBeDisabled(),
      );
      expect(applyMock).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(useCodexStructureExtractionStore.getState().projection).toBe(
        before,
      );

      edit.resolve(true);
      await flushAll();
      expect(applyMock).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(useCodexStructureExtractionStore.getState().projection).toBe(
        before,
      );
    } finally {
      relationEditWaitPolicy.limitMs = limit;
    }
  });

  it("名前欄が変換中なら、まとめての適用はしない", async () => {
    publishApprovedProjection();
    const unregister = registerRelationDraftFlusher(() => "composing");
    try {
      const onOpenChange = vi.fn();
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={onOpenChange}
          folderId="f1"
        />,
      );
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await flushAll();
      expect(applyMock).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("待つ間に承認済みの関係の名前を直して承認が外れたら、まとめての適用はせず、画面も閉じず、関係は承認待ちとして残る", async () => {
    publishApprovedRelationProjection();
    const edit = deferred();
    trackRelationEdit(edit.promise);
    const onOpenChange = vi.fn();
    render(
      <CodexStructureExtractDialog
        open
        onOpenChange={onOpenChange}
        folderId="f1"
      />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    const countAtPress =
      useCodexStructureExtractionStore.getState().projection?.approvedCount ??
      0;
    expect(countAtPress).toBe(3);
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();
    expect(applyMock).not.toHaveBeenCalled();

    // 待つ間に、承認済みの関係の名前を直す（store の本当の操作。承認は外れる）
    act(() => {
      useCodexStructureExtractionStore
        .getState()
        .reviseRelationFields("rel-1", { forwardLabel: "仲間" });
    });
    const renamed = useCodexStructureExtractionStore
      .getState()
      .projection?.relationProposals.find(
        (item) => item.proposalId === "rel-1",
      );
    expect(renamed?.status).toBe("unreviewed");
    expect(
      useCodexStructureExtractionStore.getState().projection?.approvedCount,
    ).toBe(countAtPress - 1);

    edit.resolve(true);
    await waitFor(() =>
      expect(screen.getByTestId("codex-structure-apply")).not.toBeDisabled(),
    );
    expect(applyMock).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    // 関係は承認待ちのまま残り、承認の操作が出ている（自動では承認されない）
    expect(
      useCodexStructureExtractionStore
        .getState()
        .projection?.relationProposals.find(
          (item) => item.proposalId === "rel-1",
        )?.status,
    ).toBe("unreviewed");
    expect(screen.getByTestId("codex-relation-approve-rel-1")).toBeDefined();
  });

  describe("Entity の保存と承認", () => {
    function openReview(binding?: "bind-existing" | "unresolved") {
      publishApprovedRelationProjection();
      const { projection, setProjection } =
        useCodexStructureExtractionStore.getState();
      if (!projection) throw new Error("projection を準備できていません");
      const [first, second] = projection.proposals;
      const payload = first.proposal.payload;
      const proposal =
        binding === "bind-existing"
          ? bindExistingCodexEntityProposal(
              {
                ...payload,
                binding: {
                  kind: binding,
                  entityRef: "entry-riku",
                  enrichment: {
                    aliasesToAdd: [],
                    summary: { kind: "fill-if-empty", value: "見習い" },
                  },
                },
              },
              { proposalId: first.proposalId },
            )
          : binding === "unresolved"
            ? unresolvedBindCodexEntityProposal(
                {
                  ...payload,
                  binding: {
                    kind: binding,
                    candidates: [],
                    allowCreateNew: true,
                  },
                },
                { proposalId: first.proposalId },
              )
            : first.proposal;
      setProjection({
        ...projection,
        proposals: [
          {
            ...first,
            proposal,
            status: "unreviewed",
            applicability: binding === "unresolved" ? "blocked" : "applicable",
            compiledOperation: undefined,
            evidence: [
              {
                anchorId: "anchor-1",
                documentRef: "D000001",
                quote: "ミナ",
                method: "exact",
              },
            ],
          },
          second,
        ],
        relationProposals: [],
      });
      const onOpenChange = vi.fn();
      const dialog = (open: boolean) => (
        <CodexStructureExtractDialog
          open={open}
          onOpenChange={onOpenChange}
          folderId="f1"
        />
      );
      const view = render(dialog(true));
      return {
        onOpenChange,
        setOpen: (open: boolean) => view.rerender(dialog(open)),
      };
    }

    const summary = () => screen.getByTestId("codex-entity-summary-input");
    const card = (id: string) =>
      within(screen.getByTestId(`codex-entity-proposal-card-${id}`));
    const approve = (action: string) =>
      action === "承認"
        ? card("c1").getByRole("button", { name: "承認" })
        : screen.getByTestId("codex-bulk-approve-safe");

    it("承認直後にタブを替えても、押した時の概要を保存して一度だけ承認し、戻ると承認済みになる", async () => {
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      reviseMock.mockImplementation(api.reviseCodexStructureProposal);
      const edit = deferred();
      appendRevisionMock.mockImplementationOnce(async () => {
        await edit.promise;
        return { revisionId: "rev-edited" };
      });
      openReview();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(approve("承認"));
      fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
      expect(screen.queryByTestId("codex-entity-summary-input")).toBeNull();
      expect(approveMock).not.toHaveBeenCalled();
      edit.resolve(true);
      await flushAll();
      expect(appendRevisionMock).toHaveBeenCalledTimes(1);
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(approveMock.mock.calls[0][0]).toMatchObject({
        proposalId: "c1",
        expectedCurrentRevisionId: "rev-edited",
        payloadJson: { compiledOperation: { payload: { summary: "騎士" } } },
      });
      fireEvent.click(screen.getByTestId("codex-structure-tab-entity"));
      expect(summary()).toHaveValue("騎士");
      expect(card("c1").getByText("☑")).toBeInTheDocument();
      expect(approve("承認")).toBeDisabled();
      expect(toastMocks.error).not.toHaveBeenCalled();
    });

    it("承認直後の概要の打ち直しは受け付けず、押した時の入力だけ保存して承認する", async () => {
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      reviseMock.mockImplementation(api.reviseCodexStructureProposal);
      appendRevisionMock.mockResolvedValueOnce({ revisionId: "rev-first" });
      openReview();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(approve("承認"));
      fireEvent.change(summary(), { target: { value: "騎士団長" } });
      fireEvent.blur(summary());
      await flushAll();
      expect(appendRevisionMock).toHaveBeenCalledTimes(1);
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(approveMock.mock.calls[0][0]).toMatchObject({
        expectedCurrentRevisionId: "rev-first",
        payloadJson: { compiledOperation: { payload: { summary: "騎士" } } },
      });
      expect(summary()).toHaveValue("騎士");
      expect(toastMocks.error).not.toHaveBeenCalled();
    });

    it("承認直後に閉じても、既存 Entry を読み終えて一度だけ承認する", async () => {
      const view = openReview("bind-existing");
      fireEvent.click(approve("承認"));
      expect(readEntriesMock).toHaveBeenCalledWith("p1");
      fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
      expect(view.onOpenChange).toHaveBeenCalledWith(false);
      view.setOpen(false);
      expect(screen.queryByTestId("codex-entity-summary-input")).toBeNull();
      await flushAll();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(approveMock.mock.calls[0][0]).toMatchObject({
        projectId: "p1",
        proposalId: "c1",
        expectedCurrentRevisionId: "rev-c1",
      });
      view.setOpen(true);
      expect(card("c1").getByText("☑")).toBeInTheDocument();
      expect(toastMocks.error).not.toHaveBeenCalled();
    });

    it.each([
      ["作品", "bind-existing"],
      ["作品", undefined],
      ["提案の版", "bind-existing"],
    ] as const)(
      "承認直後に%sが替わったら、承認せずに知らせ、戻っても未確認のままにする（%s）",
      async (change, binding) => {
        const view = openReview(binding);
        fireEvent.click(approve("承認"));
        expect(readEntriesMock).toHaveBeenCalledTimes(binding ? 1 : 0);
        if (change === "作品") {
          currentProjectIdMock.value = "p2";
        } else {
          const { projection, setProjection } =
            useCodexStructureExtractionStore.getState();
          if (!projection) throw new Error("projection を準備できていません");
          const [first, second] = projection.proposals;
          act(() =>
            setProjection({
              ...projection,
              proposals: [{ ...first, revisionId: "rev-other" }, second],
            }),
          );
        }
        await flushAll();
        expect(approveMock).not.toHaveBeenCalled();
        expect(toastMocks.error).toHaveBeenCalledExactlyOnceWith(
          "承認の保存に失敗しました",
        );
        view.setOpen(false);
        currentProjectIdMock.value = "p1";
        view.setOpen(true);
        expect(card("c1").getByText("□")).toBeInTheDocument();
        expect(approve("承認")).toBeEnabled();
      },
    );

    it("承認を二度押ししても、判断もその後の適用も一度だけ送る", async () => {
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      applyMock.mockImplementationOnce(api.applyCodexStructureExtractionReview);
      openReview();
      const button = approve("承認");
      fireEvent.click(button);
      fireEvent.click(button);
      await flushAll();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(button).toBeDisabled();
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await flushAll();
      expect(commitMock).toHaveBeenCalledTimes(1);
      expect(commitMock.mock.calls[0][0]).toMatchObject({
        requestId: expect.any(String),
        operations: expect.arrayContaining([
          expect.objectContaining({
            proposalId: "c1",
            revisionId: "rev-approved",
          }),
        ]),
      });
    });

    it("結び付け済みの概要を空にすると、保存も承認も概要を補わない", async () => {
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      reviseMock.mockImplementation(api.reviseCodexStructureProposal);
      appendRevisionMock.mockResolvedValue({ revisionId: "rev-cleared" });
      openReview("bind-existing");
      expect(summary()).toHaveValue("見習い");
      fireEvent.change(summary(), { target: { value: "" } });
      fireEvent.click(approve("承認"));
      await flushAll();
      const empty = {
        reviewPayload: {
          binding: { enrichment: { summary: { kind: "leave" } } },
        },
      };
      expect(appendRevisionMock.mock.calls[0][0].payloadJson).toMatchObject(
        empty,
      );
      expect(approveMock.mock.calls[0][0]).toMatchObject({
        expectedCurrentRevisionId: "rev-cleared",
        payloadJson: {
          ...empty,
          compiledOperation: { kind: "codex.entity.bind-existing" },
        },
      });
      expect(summary()).toHaveValue("");
    });

    it("結び付けが未解決なら保存先のない概要だけ入力できない", async () => {
      openReview("unresolved");
      expect(screen.getByTestId("codex-entity-name-input")).toBeEnabled();
      expect(summary()).toBeDisabled();
      await userEvent.setup().type(summary(), "騎士");
      expect(summary()).toHaveValue("");
      expect(reviseMock).not.toHaveBeenCalled();
    });

    it.each(["承認", "一括承認"])(
      "別カードに移っても、元の提案の保存中と失敗後は%sを通さない",
      async (action) => {
        const edit = deferred();
        reviseMock.mockImplementationOnce(async () => {
          await edit.promise;
          throw new Error("save failed");
        });
        openReview();
        fireEvent.change(summary(), { target: { value: "騎士" } });
        fireEvent.blur(summary());
        fireEvent.click(card("c2").getByText("ヨル"));
        expect(summary()).toHaveValue("");
        expect(approve(action)).toBeEnabled();
        fireEvent.click(approve(action));
        await flushAll();
        expect(approveMock).not.toHaveBeenCalled();
        edit.resolve(false);
        await flushAll();
        expect(toastMocks.error).toHaveBeenCalledWith("save failed");
        expect(approveMock).not.toHaveBeenCalled();
        fireEvent.click(approve(action));
        await flushAll();
        expect(approveMock).not.toHaveBeenCalled();
        expect(reviseMock).toHaveBeenCalledTimes(1);

        const api = await vi.importActual<
          typeof import("./codexStructureExtractionApi")
        >("./codexStructureExtractionApi");
        reviseMock.mockImplementation(api.reviseCodexStructureProposal);
        appendRevisionMock.mockResolvedValue({ revisionId: "rev-retried" });
        fireEvent.click(card("c1").getByText("ミナ"));
        expect(summary()).toHaveValue("騎士");
        fireEvent.blur(summary());
        fireEvent.click(card("c2").getByText("ヨル"));
        fireEvent.click(approve(action));
        await flushAll();
        expect(approveMock).toHaveBeenCalledTimes(1);
        expect(approveMock.mock.calls[0][0]).toMatchObject({
          expectedCurrentRevisionId: "rev-retried",
          payloadJson: { compiledOperation: { payload: { summary: "騎士" } } },
        });
      },
    );

    it.each(["カード", "タブ", "閉じる", "Escape"])(
      "保存失敗後に%sで離れて戻ると、元の欄に文が残り再送できる",
      async (leave) => {
        reviseMock.mockRejectedValueOnce(new Error("save failed"));
        const view = openReview();
        fireEvent.change(summary(), { target: { value: "騎士" } });
        fireEvent.blur(summary());
        await flushAll();
        expect(toastMocks.error).toHaveBeenCalledWith("save failed");
        if (leave === "カード") {
          fireEvent.click(card("c2").getByText("ヨル"));
          expect(summary()).toHaveValue("");
          fireEvent.click(card("c1").getByText("ミナ"));
        } else if (leave === "タブ") {
          fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
          fireEvent.click(screen.getByTestId("codex-structure-tab-entity"));
        } else {
          if (leave === "Escape") {
            fireEvent.keyDown(document.body, { key: "Escape" });
          } else {
            fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
          }
          expect(view.onOpenChange).toHaveBeenCalledWith(false);
          view.setOpen(false);
          expect(screen.queryByTestId("codex-entity-summary-input")).toBeNull();
          view.setOpen(true);
        }
        await flushAll();
        expect(summary()).toHaveValue("騎士");
        expect(reviseMock).toHaveBeenCalledTimes(1);
        fireEvent.blur(summary());
        await flushAll();
        expect(reviseMock).toHaveBeenCalledTimes(2);
        expect(reviseMock).toHaveBeenLastCalledWith({
          proposalId: "c1",
          patch: { summary: "騎士" },
        });
      },
    );

    it("タブを離れた後で保存が失敗したら、適用で打ちかけを破棄しない", async () => {
      const edit = deferred();
      reviseMock.mockImplementationOnce(async () => {
        await edit.promise;
        throw new Error("save failed");
      });
      openReview();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
      edit.resolve(false);
      await flushAll();
      expect(toastMocks.error).toHaveBeenCalledWith("save failed");
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      await flushAll();
      expect(applyMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("codex-structure-tab-entity"));
      expect(summary()).toHaveValue("騎士");
    });

    const decision = (name: string, id = "c1") =>
      card(id).getByRole("button", { name });
    const applyButton = () => screen.getByTestId("codex-structure-apply");
    function expectRowBusy() {
      for (const name of ["承認", "拒否", "保留"]) {
        expect(decision(name)).toBeDisabled();
      }
      expectEntityInputsDisabled();
      expect(approve("一括承認")).toBeDisabled();
      expect(applyButton()).toBeDisabled();
    }

    it("タブを替え、閉じて開いても、読取中の承認は止めず、反映後に適用を受け付ける", async () => {
      const read = deferred();
      readEntriesMock.mockImplementationOnce(async () => {
        // 再描画前の適用も入口で断る。
        applyButton().click();
        await read.promise;
        return [
          {
            id: "entry-riku",
            name: "リク",
            aliases: null,
            type: "character",
            version: 7,
          },
        ];
      });
      const view = openReview("bind-existing");
      fireEvent.click(approve("承認"));
      fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
      expect(applyButton()).toBeDisabled();
      fireEvent.click(applyButton());
      view.setOpen(false);
      view.setOpen(true);
      fireEvent.click(screen.getByTestId("codex-structure-tab-entity"));
      expectRowBusy();
      read.resolve(true);
      await flushAll();
      expect(applyMock).not.toHaveBeenCalled();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).not.toHaveBeenCalled();
      expectEntityInputsEnabled();
      expect(decision("拒否")).toBeEnabled();
      expect(applyButton()).toBeEnabled();
      fireEvent.click(applyButton());
      await flushAll();
      expect(applyMock).toHaveBeenCalledTimes(1);
    });

    it("個別承認の保存から反映まで同じ行と一括・適用だけを止め、反映後は拒否に変えられる", async () => {
      const edit = deferred();
      const send = deferred();
      reviseMock.mockReturnValueOnce(edit.promise);
      approveMock.mockImplementationOnce(async () => {
        await send.promise;
        return { revisionId: "rev-approved" };
      });
      openReview();
      expect(approve("一括承認")).toBeEnabled();
      expect(applyButton()).toBeEnabled();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(approve("承認"));
      expectRowBusy();
      for (const name of ["承認", "拒否", "保留"]) {
        fireEvent.click(decision(name));
      }
      fireEvent.click(approve("一括承認"));
      fireEvent.click(applyButton());
      expect(decision("拒否", "c2")).toBeEnabled();
      fireEvent.click(card("c2").getByText("ヨル"));
      expectEntityInputsEnabled();
      fireEvent.click(card("c1").getByText("ミナ"));
      expectRowBusy();
      expect(approveMock).not.toHaveBeenCalled();
      edit.resolve(true);
      await flushAll();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expectRowBusy();
      send.resolve(true);
      await flushAll();
      expect(card("c1").getByText("☑")).toBeInTheDocument();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(otherDecisionMock).not.toHaveBeenCalled();
      expect(applyMock).not.toHaveBeenCalled();
      expectEntityInputsEnabled();
      expect(applyButton()).toBeEnabled();
      fireEvent.click(decision("拒否"));
      await flushAll();
      expect(otherDecisionMock).toHaveBeenCalledTimes(1);
      expect(card("c1").getByText("☒")).toBeInTheDocument();
    });

    it("一括承認の途中は適用できず、完了後に除外の知らせなしで適用できる", async () => {
      const send = deferred();
      approveMock.mockImplementationOnce(async () => {
        await send.promise;
        return { revisionId: "rev-approved" };
      });
      openReview();
      const { projection, setProjection } =
        useCodexStructureExtractionStore.getState();
      act(() =>
        setProjection({
          ...projection!,
          proposals: projection!.proposals.map((row) => ({
            ...row,
            status: "unreviewed",
          })),
          baseDetailProposals: [{ ...baseReview(), status: "approved" }],
        }),
      );
      expect(applyButton()).toBeEnabled();
      fireEvent.click(approve("一括承認"));
      await flushAll();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expectEntityInputsEnabled();
      expect.soft(applyButton()).toBeDisabled();
      fireEvent.click(applyButton());
      await flushAll();
      send.resolve(true);
      await flushAll();
      expect.soft(toastMocks.warning).not.toHaveBeenCalled();
      expect(applyMock).not.toHaveBeenCalled();
      expect(approveMock).toHaveBeenCalledTimes(2);
      expect(applyButton()).toBeEnabled();
      fireEvent.click(applyButton());
      await flushAll();
      expect(applyMock).toHaveBeenCalledTimes(1);
    });

    async function roundTrip() {
      const original = useCodexStructureExtractionStore.getState().projection!;
      const nodes = useTreeStore.getState().nodes;
      onTestFinished(() => useTreeStore.setState({ nodes }));
      act(() =>
        useTreeStore.setState({
          nodes: ["f1", "f2"].map((id) => ({
            id,
            parentId: null,
            nodeType: "folder",
            title: id,
            sortOrder: id,
          })),
        } as never),
      );
      vi.mocked(restoreCodexStructureExtractionReview)
        .mockResolvedValueOnce({ ...original, folderId: "f2", runId: "run-2" })
        .mockResolvedValueOnce(original);
      for (const value of ["f2", "f1"]) {
        fireEvent.change(screen.getByTestId("codex-structure-folder-select"), {
          target: { value },
        });
        await flushAll();
        expect(
          useCodexStructureExtractionStore.getState().projection?.folderId,
        ).toBe(value);
        if (value === "f2") expect(approve("承認")).toBeEnabled();
      }
    }

    it.each(["承認", "一括承認"])(
      "%sの送信中にフォルダを往復して押し直しても、判断も適用する項目も重複しない",
      async (action) => {
        const api = await vi.importActual<
          typeof import("./codexStructureExtractionApi")
        >("./codexStructureExtractionApi");
        applyMock.mockImplementationOnce(
          api.applyCodexStructureExtractionReview,
        );
        const send = deferred();
        approveMock.mockImplementationOnce(async () => {
          await send.promise;
          return { revisionId: "rev-approved" };
        });
        openReview();
        fireEvent.click(approve(action));
        await flushAll();
        expect(approveMock).toHaveBeenCalledTimes(1);
        await roundTrip();
        expect.soft(approve("承認")).toBeDisabled();
        expect.soft(approve("一括承認")).toBeDisabled();
        expect.soft(applyButton()).toBeDisabled();
        fireEvent.click(approve("承認"));
        await flushAll();
        send.resolve(true);
        await flushAll();
        expect(approveMock).toHaveBeenCalledTimes(1);
        expect(decision("拒否")).toBeEnabled();
        expect(applyButton()).toBeEnabled();
        fireEvent.click(applyButton());
        await flushAll();
        expect(commitMock).toHaveBeenCalledTimes(1);
        expect(commitMock.mock.calls[0][0].operations).toMatchObject([
          { proposalId: "c1", revisionId: "rev-approved" },
          { proposalId: "c2", revisionId: "rev-c2" },
        ]);
      },
    );

    it.each(["送信失敗", "読取中断"])(
      "フォルダの往復後に%sした判断の印を外し、承認し直せる",
      async (outcome) => {
        const wait = deferred();
        if (outcome === "送信失敗") {
          const getRun = vi
            .spyOn(runRepository, "getRun")
            .mockRejectedValueOnce(new Error("run not found"));
          onTestFinished(() => getRun.mockRestore());
          approveMock.mockImplementationOnce(async () => {
            await wait.promise;
            throw new Error("send failed");
          });
          openReview();
        } else {
          readEntriesMock.mockImplementationOnce(async () => {
            await wait.promise;
            return [];
          });
          openReview("bind-existing");
        }
        fireEvent.click(approve("承認"));
        await flushAll();
        await roundTrip();
        expect.soft(approve("承認")).toBeDisabled();
        wait.resolve(true);
        await flushAll();
        expect(approve("承認")).toBeEnabled();
        expect(applyButton()).toBeEnabled();
        fireEvent.click(approve("承認"));
        await flushAll();
        expect(approveMock).toHaveBeenCalledTimes(
          outcome === "送信失敗" ? 2 : 1,
        );
        expect(card("c1").getByText("☑")).toBeInTheDocument();
      },
    );

    it("作品切替後は往復前と同じ番号でも承認でき、古い応答は新しい判断の印を外さない", async () => {
      const read = deferred();
      const send = deferred();
      readEntriesMock.mockImplementationOnce(async () => {
        await read.promise;
        return [];
      });
      approveMock.mockImplementationOnce(async () => {
        await send.promise;
        return { revisionId: "rev-new" };
      });
      openReview("bind-existing");
      fireEvent.click(approve("承認"));
      await roundTrip();
      act(() => {
        setCurrentWorkspaceIdentity(null);
        setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
      });
      expect(approve("承認")).toBeEnabled();
      fireEvent.click(approve("承認"));
      read.resolve(true);
      await flushAll();
      expectRowBusy();
      send.resolve(true);
      await flushAll();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(decision("拒否")).toBeEnabled();
      expect(applyButton()).toBeEnabled();
    });

    it("個別の拒否を待つ行は一括から外した件数を知らせ、別の行だけを承認する", async () => {
      const send = deferred();
      otherDecisionMock.mockReturnValueOnce(send.promise);
      openReview();
      act(() =>
        useCodexStructureExtractionStore
          .getState()
          .updateProposalStatus("c2", "unreviewed"),
      );
      fireEvent.click(decision("拒否"));
      fireEvent.click(approve("一括承認"));
      await flushAll();
      expect(approveMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ proposalId: "c2" }),
      );
      expect(toastMocks.warning).toHaveBeenCalledExactlyOnceWith(
        "1 件は承認の直前に条件が変わったため、一括から外しました",
      );
      expect(decision("承認")).toBeDisabled();
      send.resolve(true);
      await flushAll();
      expect(card("c1").getByText("☒")).toBeInTheDocument();
      expect(card("c2").getByText("☑")).toBeInTheDocument();
      expect(approveMock).toHaveBeenCalledTimes(1);
    });

    it.each(["拒否", "承認", "保留"])(
      "一括承認の送信中に同じ行の%sを押しても、一括の承認だけを一度書く",
      async (name) => {
        const send = deferred();
        approveMock.mockImplementationOnce(async () => {
          await send.promise;
          return { revisionId: "rev-approved" };
        });
        openReview();
        fireEvent.click(approve("一括承認"));
        await flushAll();
        expect(approveMock).toHaveBeenCalledTimes(1);
        fireEvent.click(decision(name));
        await flushAll();
        send.resolve(true);
        await flushAll();
        expect(otherDecisionMock).not.toHaveBeenCalled();
        expect(approveMock).toHaveBeenCalledTimes(1);
        expect(card("c1").getByText("☑")).toBeInTheDocument();
        expect(decision("拒否")).toBeEnabled();
      },
    );

    it.each(["拒否", "保留"])(
      "%sの送信中も同じ行を止め、反映後に承認を受け付ける",
      async (name) => {
        const send = deferred();
        otherDecisionMock.mockReturnValueOnce(send.promise);
        openReview();
        fireEvent.click(decision(name));
        await flushAll();
        expectRowBusy();
        send.resolve(true);
        await flushAll();
        expect(decision(name)).toBeDisabled();
        expectEntityInputsEnabled();
        fireEvent.click(approve("承認"));
        await flushAll();
        expect(approveMock).toHaveBeenCalledTimes(1);
      },
    );

    it.each(["拒否", "保留"])(
      "変換中の blur 後に%sしたら、判断中の確定で変換途中の文字を送らない",
      async (name) => {
        const send = deferred();
        otherDecisionMock.mockReturnValueOnce(send.promise);
        openReview();
        fireEvent.compositionStart(summary());
        fireEvent.change(summary(), { target: { value: "きし" } });
        fireEvent.blur(summary());
        fireEvent.click(decision(name));
        expectRowBusy();
        fireEvent.change(summary(), { target: { value: "騎士" } });
        fireEvent.compositionEnd(summary());
        send.resolve(true);
        await flushAll();
        expect(reviseMock).not.toHaveBeenCalled();
        expect(summary()).toHaveValue("見習い");
        fireEvent.change(summary(), { target: { value: "再入力" } });
        fireEvent.blur(summary());
        expect(reviseMock).toHaveBeenCalledExactlyOnceWith({
          proposalId: "c1",
          patch: { summary: "再入力" },
        });
        await flushAll();
      },
    );

    it("別の Entity の保存が失敗しても、この行の保存後に一度だけ承認する", async () => {
      const other = deferred();
      reviseMock.mockImplementationOnce(async () => {
        await other.promise;
        throw new Error("別の行の保存失敗");
      });
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      reviseMock.mockImplementationOnce(api.reviseCodexStructureProposal);
      appendRevisionMock.mockResolvedValueOnce({ revisionId: "rev-edited" });
      openReview();
      fireEvent.click(card("c2").getByText("ヨル"));
      fireEvent.change(summary(), { target: { value: "師匠" } });
      fireEvent.blur(summary());
      fireEvent.click(card("c1").getByText("ミナ"));
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(approve("承認"));
      other.resolve(false);
      await flushAll();
      expect(toastMocks.error).toHaveBeenCalledExactlyOnceWith(
        "別の行の保存失敗",
      );
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(approveMock.mock.calls[0][0]).toMatchObject({
        proposalId: "c1",
        expectedCurrentRevisionId: "rev-edited",
        payloadJson: { compiledOperation: { payload: { summary: "騎士" } } },
      });
      fireEvent.click(card("c2").getByText("ヨル"));
      expect(summary()).toHaveValue("師匠");
    });

    it.each(["失敗", "送信中"])(
      "関係の保留が%sでも Entity を一度だけ承認し、両方の処理が終わる",
      async (outcome) => {
        const relation = deferred();
        otherDecisionMock.mockImplementationOnce(async () => {
          if (!(await relation.promise)) throw new Error("save failed");
        });
        publishApprovedRelationProjection();
        render(
          <CodexStructureExtractDialog
            open
            onOpenChange={vi.fn()}
            folderId="f1"
          />,
        );
        fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
        fireEvent.click(screen.getByRole("button", { name: "保留" }));
        await flushAll();
        expect(otherDecisionMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            proposalId: "rel-1",
            decision: "deferred",
          }),
        );
        fireEvent.click(screen.getByTestId("codex-structure-tab-entity"));
        act(() =>
          useCodexStructureExtractionStore
            .getState()
            .updateProposalStatus("c1", "unreviewed"),
        );
        const edit = deferred();
        reviseMock.mockReturnValueOnce(edit.promise);
        fireEvent.change(summary(), { target: { value: "騎士" } });
        fireEvent.blur(summary());
        fireEvent.click(approve("承認"));
        if (outcome === "失敗") {
          // 画面だけの run なので、失敗後の再読込でブラウザ用 DB は起動しない。
          const getRun = vi
            .spyOn(runRepository, "getRun")
            .mockRejectedValueOnce(new Error("run not found"));
          onTestFinished(() => getRun.mockRestore());
          relation.resolve(false);
        }
        await flushAll();
        expect(approveMock).not.toHaveBeenCalled();
        expectRowBusy();
        edit.resolve(true);
        await flushAll();
        expect
          .soft(approveMock)
          .toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ proposalId: "c1" }),
          );
        expect.soft(decision("拒否")).toBeEnabled();
        if (outcome === "送信中") {
          relation.resolve(true);
          await flushAll();
          expect(
            useCodexStructureExtractionStore.getState().projection
              ?.relationProposals[0].status,
          ).toBe("deferred");
          expect(toastMocks.error).not.toHaveBeenCalled();
        } else {
          expect(toastMocks.error).toHaveBeenCalledExactlyOnceWith(
            "関係の保存に失敗しました",
          );
        }
        expect(approveMock).toHaveBeenCalledTimes(1);
      },
    );

    it("自分の保存が失敗したら一度だけ知らせ、入力を残して再保存後に承認できる", async () => {
      reviseMock.mockRejectedValueOnce(null);
      openReview();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(approve("承認"));
      expectRowBusy();
      await flushAll();
      expect(approveMock).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledExactlyOnceWith(
        "Summary の保存に失敗しました",
      );
      expect(summary()).toHaveValue("騎士");
      expectEntityInputsEnabled();
      expect(approve("承認")).toBeEnabled();
      fireEvent.blur(summary());
      fireEvent.click(approve("承認"));
      await flushAll();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
    });

    it("変換中の個別承認は送らず、承認できなかったことを知らせる", async () => {
      openReview();
      fireEvent.compositionStart(summary());
      fireEvent.change(summary(), { target: { value: "きし" } });
      fireEvent.click(approve("承認"));
      await flushAll();
      expect(approveMock).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledExactlyOnceWith(
        "承認の保存に失敗しました",
      );
      expect(approve("承認")).toBeEnabled();
    });

    it("保存失敗で操作を戻し、再保存後に一括承認を受け付ける", async () => {
      reviseMock.mockRejectedValueOnce(new Error("save failed"));
      openReview();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(approve("承認"));
      expectRowBusy();
      await flushAll();
      expect(approveMock).not.toHaveBeenCalled();
      expectEntityInputsEnabled();
      expect(summary()).toHaveValue("騎士");
      expect(applyButton()).toBeEnabled();
      expect(approve("一括承認")).toBeEnabled();
      for (const name of ["承認", "拒否", "保留"]) {
        expect(decision(name)).toBeEnabled();
      }
      fireEvent.blur(summary());
      fireEvent.click(approve("一括承認"));
      await flushAll();
      expect(reviseMock).toHaveBeenCalledTimes(2);
      expect(approveMock).toHaveBeenCalledTimes(1);
    });

    it("保存待ちの上限で中止したら行を戻し、保存後に改めて承認できる", async () => {
      const edit = deferred();
      reviseMock.mockReturnValueOnce(edit.promise);
      openReview();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      const previous = relationEditWaitPolicy.limitMs;
      try {
        relationEditWaitPolicy.limitMs = 1;
        fireEvent.click(approve("承認"));
        expectRowBusy();
        await waitFor(() => expect(approve("承認")).toBeEnabled());
        expectEntityInputsEnabled();
        edit.resolve(true);
        await flushAll();
        expect(approveMock).not.toHaveBeenCalled();
        fireEvent.click(approve("承認"));
        await flushAll();
        expect(approveMock).toHaveBeenCalledTimes(1);
      } finally {
        relationEditWaitPolicy.limitMs = previous;
      }
    });

    it("一括承認の保存待ちで適用が始まったら、保存が済んでも承認しない", async () => {
      const edit = deferred();
      const apply = deferred();
      reviseMock.mockReturnValueOnce(edit.promise);
      applyMock.mockReturnValueOnce(apply.promise);
      openReview();
      fireEvent.change(summary(), { target: { value: "騎士" } });
      fireEvent.click(approve("一括承認"));
      expect(reviseMock).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByTestId("codex-structure-apply"));
      expectEntityInputsDisabled();
      edit.resolve(true);
      await flushAll();
      expect(applyMock).toHaveBeenCalledTimes(1);
      expect(approveMock).not.toHaveBeenCalled();
      apply.resolve(true);
      await flushAll();
    });
  });

  describe("Entity の変換中の blur", () => {
    function openReview() {
      publishApprovedProjection();
      useCodexStructureExtractionStore
        .getState()
        .updateProposalStatus("c1", "unreviewed");
      return render(
        <CodexStructureExtractDialog
          open
          onOpenChange={vi.fn()}
          folderId="f1"
        />,
      );
    }

    it.each([
      ["名前", "codex-entity-name-input", "canonicalName", "美奈"],
      ["概要", "codex-entity-summary-input", "summary", "騎士見習い"],
    ])("%sは変換が終わった時に一度だけ送る", async (_, id, key, value) => {
      openReview();
      const input = screen.getByTestId(id);
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      expect(reviseMock).not.toHaveBeenCalled();

      fireEvent.compositionEnd(input);
      expect(reviseMock).toHaveBeenCalledTimes(1);
      expect(reviseMock).toHaveBeenCalledWith({
        proposalId: "c1",
        patch: { [key]: value },
      });
      fireEvent.blur(input);
      await flushAll();
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: `${value}追記` } });
      fireEvent.compositionEnd(input);
      expect(reviseMock).toHaveBeenCalledTimes(1);
    });

    it("確定直後に承認を押すと、予約した保存が済んだ名前で承認する", async () => {
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      reviseMock.mockImplementation(api.reviseCodexStructureProposal);
      const edit = deferred();
      appendRevisionMock.mockImplementation(async () => {
        await edit.promise;
        return { revisionId: "rev-edited" };
      });
      openReview();
      const input = screen.getByTestId("codex-entity-name-input");
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "みな" } });
      fireEvent.blur(input);
      fireEvent.change(input, { target: { value: "美奈" } });
      fireEvent.compositionEnd(input);
      expect(reviseMock).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "承認" }));
      await flushAll();
      expect(approveMock).not.toHaveBeenCalled();
      expect(appendRevisionMock).toHaveBeenCalledTimes(1);

      edit.resolve(true);
      await flushAll();
      expect(approveMock).toHaveBeenCalledTimes(1);
      expect(approveMock.mock.calls[0][0]).toMatchObject({
        expectedCurrentRevisionId: "rev-edited",
        payloadJson: { compiledOperation: { payload: { name: "美奈" } } },
      });
    });

    it.each(["承認", "一括承認"])(
      "確定前の%sでは古い値を通さず、確定時に保存だけを送る",
      async (action) => {
        openReview();
        const input = screen.getByTestId("codex-entity-summary-input");
        fireEvent.compositionStart(input);
        fireEvent.change(input, { target: { value: "騎士" } });
        fireEvent.blur(input);
        const approve =
          action === "承認"
            ? screen.getByRole("button", { name: "承認" })
            : screen.getByTestId("codex-bulk-approve-safe");
        expect(approve).toBeEnabled();
        fireEvent.click(approve);
        await flushAll();
        expect(reviseMock).not.toHaveBeenCalled();
        expect(approveMock).not.toHaveBeenCalled();
        fireEvent.compositionEnd(input);
        await flushAll();
        expect(reviseMock).toHaveBeenCalledTimes(1);
        expect(approveMock).not.toHaveBeenCalled();
      },
    );

    it("予約した保存が失敗したら承認せず、次の blur で送り直す", async () => {
      reviseMock.mockRejectedValueOnce(new Error("save failed"));
      openReview();
      const input = screen.getByTestId("codex-entity-summary-input");
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "騎士" } });
      fireEvent.blur(input);
      fireEvent.compositionEnd(input);
      fireEvent.click(screen.getByRole("button", { name: "承認" }));
      await flushAll();
      expect(approveMock).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(input).toHaveValue("騎士");
      fireEvent.blur(input);
      await flushAll();
      expect(reviseMock).toHaveBeenCalledTimes(2);
      expect(reviseMock).toHaveBeenLastCalledWith({
        proposalId: "c1",
        patch: { summary: "騎士" },
      });
    });

    it("確定前に閉じたら、変換直前の打ちかけだけを送る", async () => {
      const view = openReview();
      const input = screen.getByTestId("codex-entity-name-input");
      fireEvent.change(input, { target: { value: "美奈" } });
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "美奈こ" } });
      fireEvent.blur(input);
      view.unmount();
      await flushAll();
      expect(reviseMock).toHaveBeenCalledTimes(1);
      expect(reviseMock).toHaveBeenCalledWith({
        proposalId: "c1",
        patch: { canonicalName: "美奈" },
      });
    });
  });

  it("Entity の名前が変換中なら、未確定の文字を保存せず適用もしない", async () => {
    publishApprovedProjection();
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    const field = screen.getByTestId("codex-entity-name-input");
    field.focus();
    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value: "ミナついか" } });
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();
    expect(reviseMock).not.toHaveBeenCalled();
    expect(applyMock).not.toHaveBeenCalled();
    expect(field).toHaveValue("ミナついか");
  });

  it("Entity の概要の保存に失敗したら、適用せず入力を残す", async () => {
    publishApprovedProjection();
    reviseMock.mockRejectedValueOnce(new Error("save failed"));
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    const field = screen.getByTestId("codex-entity-summary-input");
    await userEvent.setup().type(field, "追記");
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
    expect(applyMock).not.toHaveBeenCalled();
    expect(field).toBeEnabled();
    expect(field).toHaveValue("見習い追記");
  });

  it.each([
    ["名前", "codex-entity-name-input", "name", "ミナ", true],
    ["概要", "codex-entity-summary-input", "summary", "見習い", false],
  ] as const)(
    "Entity の%sを打ってすぐ適用しても、古い値を取り込まず再承認した入力を取り込む",
    async (_, testId, key, original, keepFocus) => {
      const user = userEvent.setup();
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      reviseMock.mockImplementation(api.reviseCodexStructureProposal);
      applyMock.mockImplementation(api.applyCodexStructureExtractionReview);
      const edit = deferred();
      appendRevisionMock.mockImplementation(async () => {
        await edit.promise;
        return { revisionId: "rev-edited" };
      });
      publishApprovedProjection();
      const onOpenChange = vi.fn();
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={onOpenChange}
          folderId="f1"
        />,
      );
      const field = screen.getByTestId(testId);
      const apply = screen.getByTestId("codex-structure-apply");
      await user.type(field, "追記");
      expect(field).toHaveFocus();
      expect(field).toHaveValue(`${original}追記`);
      // フォーカスが残る押下と、クリックで blur から保存が始まった直後の押下。
      if (keepFocus) fireEvent.click(apply);
      else await user.click(apply);
      await flushAll();
      expect(commitMock).not.toHaveBeenCalled();
      expect(reviseMock).toHaveBeenCalledTimes(1);
      expect(appendRevisionMock).toHaveBeenCalledTimes(1);
      expect(apply).toBeDisabled();

      edit.resolve(true);
      await flushAll();
      expect(applyMock).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(field).toHaveValue(`${original}追記`);
      const approve = screen.getByRole("button", { name: "承認" });
      expect(approve).toBeEnabled();
      await user.click(approve);
      await waitFor(() => expect(apply).toBeEnabled());
      const operation =
        approveMock.mock.calls[0][0].payloadJson.compiledOperation;
      expect(operation).toMatchObject({
        kind: "codex.entry.create",
        payload: { [key]: `${original}追記` },
      });
      await user.click(apply);
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      expect(commitMock.mock.calls[0][0].operations).toEqual([
        { proposalId: "c1", revisionId: "rev-approved", operation },
      ]);
    },
  );

  it.each([
    ["entity", "codex-entity-proposal-card-c2", "codex-bulk-approve-safe"],
    ["relation", "codex-relation-proposal-card-rel-1", null],
    [
      "states",
      "base-detail-proposal-card-base-1",
      "codex-state-phase-bulk-approve-safe",
    ],
    [
      "states",
      "phase-proposal-card-phase-1",
      "codex-state-phase-bulk-approve-safe",
    ],
  ] as const)(
    "適用中だけ %s タブの判断と一括承認を止める（%s）",
    async (tab, cardId, bulkId) => {
      publishApprovedRelationProjection();
      const { projection, setProjection } =
        useCodexStructureExtractionStore.getState();
      if (!projection) throw new Error("projection を準備できていません");
      setProjection({
        ...projection,
        proposals: projection.proposals.map((item) =>
          tab === "entity" && item.proposalId === "c2"
            ? { ...item, status: "unreviewed" }
            : item,
        ),
        relationProposals:
          tab === "entity"
            ? []
            : projection.relationProposals.map((item) => ({
                ...item,
                status: "unreviewed",
              })),
        baseDetailProposals: [baseReview()],
        phaseProposals: [phaseReview()],
      });
      const edit = deferred();
      trackRelationEdit(edit.promise);
      render(
        <CodexStructureExtractDialog
          open
          onOpenChange={vi.fn()}
          folderId="f1"
        />,
      );
      const apply = screen.getByTestId("codex-structure-apply");
      fireEvent.click(apply);
      expect(apply).toBeDisabled();
      fireEvent.click(screen.getByTestId(`codex-structure-tab-${tab}`));
      const card = within(screen.getByTestId(cardId));
      const buttons = ["承認", "拒否", "保留"].map((name) =>
        card.getByRole("button", { name }),
      );
      if (bulkId) buttons.push(screen.getByTestId(bulkId));
      else
        expect(
          screen.getByTestId("codex-relation-bulk-approve-disabled"),
        ).toHaveTextContent("一括承認なし");
      for (const button of buttons) expect.soft(button).toBeDisabled();

      edit.resolve(false);
      await waitFor(() => expect(apply).toBeEnabled());
      for (const button of buttons) expect(button).toBeEnabled();
    },
  );

  it.each([
    ["名前", "codex-entity-name-input", "ミナ"],
    ["概要", "codex-entity-summary-input", "見習い"],
  ])(
    "適用中に Entity タブへ戻っても%sは入力できず、成功後に開き直すと入力できる",
    async (_, testId, approved) => {
      const user = userEvent.setup();
      const api = await vi.importActual<
        typeof import("./codexStructureExtractionApi")
      >("./codexStructureExtractionApi");
      applyMock.mockImplementationOnce(api.applyCodexStructureExtractionReview);
      publishApprovedRelationProjection();
      const edit = deferred();
      trackRelationEdit(edit.promise);
      const onOpenChange = vi.fn();
      const dialog = (open: boolean) => (
        <CodexStructureExtractDialog
          open={open}
          onOpenChange={onOpenChange}
          folderId="f1"
        />
      );
      const view = render(dialog(true));
      await user.click(screen.getByTestId("codex-structure-tab-relation"));
      await user.click(screen.getByTestId("codex-structure-apply"));
      await user.click(screen.getByTestId("codex-structure-tab-entity"));
      expect(applyMock).not.toHaveBeenCalled();

      // 入力後はフォーカスを動かさず、関係の保存を完了させる。
      const field = screen.getByTestId(testId);
      await user.type(field, "追記");
      expect.soft(field).toHaveValue(approved);
      expect.soft(field).toBeDisabled();
      edit.resolve(true);
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      expect(reviseMock).not.toHaveBeenCalled();
      expect(commitMock.mock.calls[0][0].operations[0]).toMatchObject({
        proposalId: "c1",
        revisionId: "rev-c1",
        operation: {
          kind: "codex.entry.create",
          payload: { entryId: "entry-mina", name: "ミナ", summary: "見習い" },
        },
      });
      expect(useCodexStructureExtractionStore.getState().projection).toBeNull();

      view.rerender(dialog(false));
      act(publishApprovedProjection);
      view.rerender(dialog(true));
      const next = screen.getByTestId(testId);
      await user.type(next, "追記");
      expect(next).toHaveValue(`${approved}追記`);
    },
  );

  it("まとめての適用の待ち中は、関係の名前欄を触れなくする", async () => {
    publishApprovedRelationProjection();
    applyMock.mockResolvedValue(1);
    const edit = deferred();
    trackRelationEdit(edit.promise);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-tab-relation"));
    expect(
      (screen.getByTestId("codex-relation-forward-label") as HTMLInputElement)
        .disabled,
    ).toBe(false);
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();
    expect(
      (screen.getByTestId("codex-relation-forward-label") as HTMLInputElement)
        .disabled,
    ).toBe(true);

    edit.resolve(true);
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
  });

  it("待つ間に閉じたら、待ちが明けてもまとめての適用はしない", async () => {
    publishApprovedProjection();
    const edit = deferred();
    trackRelationEdit(edit.promise);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();
    expectEntityInputsDisabled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await flushAll();

    edit.resolve(true);
    await flushAll();
    expect(applyMock).not.toHaveBeenCalled();
    expect(
      useCodexStructureExtractionStore.getState().projection,
    ).not.toBeNull();
  });

  it("待つ間に二度押しされても、まとめての適用は 1 回だけ行う", async () => {
    publishApprovedProjection();
    const edit = deferred();
    trackRelationEdit(edit.promise);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    fireEvent.click(screen.getByTestId("codex-structure-apply"));
    await flushAll();

    edit.resolve(true);
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    await flushAll();
    expect(applyMock).toHaveBeenCalledTimes(1);
  });

  it("押した時の承認が外れ、別の項目が承認されて件数が同じでも、適用しない", async () => {
    publishApprovedProjection();
    const base = useCodexStructureExtractionStore.getState().projection;
    if (!base) throw new Error("projection was not published");
    const first = base.proposals[0];
    const second = {
      ...first,
      proposalId: "c2",
      revisionId: "rev-c2",
      proposalKey: "key-c2",
      status: "unreviewed" as const,
      displayTitle: "ヨル",
      proposal: createNewBindCodexEntityProposal(
        {
          narrativeEntityId: "ne-2",
          canonicalName: "ヨル",
          aliases: [],
          coarseClass: "person",
          typeResolution: { status: "resolved", typeRef: "T0001" },
          binding: {
            kind: "create-new",
            entry: { name: "ヨル", aliases: [], summary: null },
          },
        },
        { proposalId: "c2" },
      ),
    };
    useCodexStructureExtractionStore
      .getState()
      .setProjection({ ...base, proposals: [first, second] });
    const edit = deferred();
    trackRelationEdit(edit.promise);
    render(
      <CodexStructureExtractDialog open onOpenChange={vi.fn()} folderId="f1" />,
    );
    fireEvent.click(screen.getByTestId("codex-structure-apply"));

    // 待つ間に、押した時の承認（c1）が外れ、別の項目（c2）が承認される。承認数は 1 のまま。
    const waiting = useCodexStructureExtractionStore.getState().projection;
    if (!waiting) throw new Error("projection was cleared");
    useCodexStructureExtractionStore.getState().setProjection({
      ...waiting,
      proposals: [
        { ...first, status: "unreviewed" as const },
        { ...second, status: "approved" as const },
      ],
    });
    edit.resolve(true);
    await flushAll();
    expect(applyMock).not.toHaveBeenCalled();
  });
});

/** 送った後の解決（複数の非同期の段）を、マクロタスクまで流しきる。 */
function flushAll() {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * 送信中の直しの解決を、試験から切り替える（resolve の値で成否を決める）。試験が途中で落ちても、
 * 解けないまま後続の試験へ送信中の数を残さないよう、後始末で未解決のものを解く。
 */
const unresolvedEdits: ((value: boolean) => void)[] = [];
afterEach(() => {
  for (const release of unresolvedEdits.splice(0)) release(true);
  setCurrentWorkspaceIdentity(null);
});

function deferred(): {
  readonly promise: Promise<boolean>;
  readonly resolve: (value: boolean) => void;
} {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((res) => {
    resolve = res;
  });
  unresolvedEdits.push(resolve);
  return { promise, resolve };
}
