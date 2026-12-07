// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { CodexEntityProposalReview } from "./CodexEntityProposalReview";
import { useReapplyLedgerStore } from "./identityCorrection/reapplyLedgerStore";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexEntityReviewProposal,
  type CodexStructureExtractionReviewProjection,
} from "./codexStructureExtractionStore";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  reapply: vi.fn(),
  refresh: vi.fn(),
  ledgerList: vi.fn(),
}));
vi.mock("./identityCorrection/pendingReapply", () => ({
  listPendingReapply: mocks.ledgerList,
  addPendingReapply: vi.fn(async () => {}),
  removePendingReapply: vi.fn(async () => {}),
}));
vi.mock("./identityCorrectionApi", () => ({
  listIdentityCorrectionRules: mocks.list,
  createIdentityCorrectionRule: mocks.create,
  supersedeIdentityCorrectionRule: vi.fn(),
  reapplyIdentityCorrectionRule: mocks.reapply,
}));
vi.mock("./codexStructureExtractionApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codexStructureExtractionApi")>()),
  decideCodexStructureProposal: vi.fn(async () => {}),
  reviseCodexStructureProposal: vi.fn(async () => {}),
  refreshCodexStructureReviewAfterRuleReapply: mocks.refresh,
}));

function bindProposal(surface: string): CodexEntityReviewProposal {
  return {
    proposalId: "p1",
    revisionId: "rev-p1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: surface,
    proposal: bindExistingCodexEntityProposal(
      {
        narrativeEntityId: "ne-1",
        canonicalName: surface,
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: {
          kind: "bind-existing",
          entityRef: "K0001",
          enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
        },
      },
      { proposalId: "p1" },
    ),
    evidence: [
      {
        anchorId: "a-1",
        quote: "ミラは来た（架空）",
        documentRef: "D000001",
        sceneId: "scene-1",
        sceneTitle: "第1章",
        method: "exact",
      },
    ],
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "bind-existing",
      typeStatus: "resolved",
      evidenceMethods: ["exact"],
      hasExistingCandidates: true,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
  };
}

function publish(overrides: Partial<CodexEntityReviewProposal> = {}) {
  const projection: CodexStructureExtractionReviewProjection = {
    runId: "run-1",
    projectId: "project-a",
    workspacePath: "/workspace-a",
    openRevision: 1,
    proposalSetId: "ps-1",
    status: "completed",
    coverage: { mode: "full", windowCount: 1, completedWindows: 1, gaps: [] },
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
    proposals: [{ ...bindProposal("ミラ"), ...overrides }],
    relationProposals: [],
    baseDetailProposals: [],
    phaseProposals: [],
    entityCount: 1,
    relationCount: 0,
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 0,
    approvedCount: 0,
    catalog: {
      entities: [
        {
          ref: "K0001",
          sourceKey: "entry-hawk",
          name: "ミラ・ホーク",
          typeRef: "T0001",
          expectedVersion: 1,
          aliases: [],
        },
        {
          ref: "K0002",
          sourceKey: "entry-thorn",
          name: "ミラ・ソーン",
          typeRef: "T0001",
          expectedVersion: 1,
          aliases: [],
        },
      ],
      types: [
        {
          ref: "T0001",
          sourceKey: "character",
          slug: "character",
          label: "人物",
        },
      ],
    },
    existingRelations: [],
  };
  const store = useCodexStructureExtractionStore.getState();
  store.setProjection(projection);
  store.selectProposal("p1");
}

describe("CodexEntityProposalReview: 次からも覚える", () => {
  beforeEach(() => {
    resetCodexStructureExtractionStoreForTests();
    mocks.list.mockReset().mockResolvedValue([]);
    mocks.create.mockReset().mockResolvedValue({ id: "new-rev-1" });
    mocks.reapply.mockReset().mockResolvedValue({
      counts: {
        bound: 1,
        unbound: 0,
        restored: 0,
        unchanged: 0,
        conflict: 0,
        sceneSplit: 0,
        stale: 0,
        authorEdited: 0,
        heldByAuthor: 0,
        approved: 0,
        relatedDecided: 0,
        entryUnavailable: 0,
        unsupported: 0,
      },
    });
    mocks.refresh.mockReset().mockResolvedValue(undefined);
    mocks.ledgerList.mockReset().mockResolvedValue([]);
    useReapplyLedgerStore.setState({ busy: {}, pending: {} });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("旗が閉じている間は、規則を読まず区画も出さない", async () => {
    publish();
    render(<CodexEntityProposalReview />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.list).not.toHaveBeenCalled();
    expect(screen.queryByTestId("codex-remember-rule")).not.toBeInTheDocument();
  });

  it("旗を開くと、既存の項目に結んだ提案に区画を出す（遅延 chunk）", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish();
    render(<CodexEntityProposalReview />);
    expect(
      await screen.findByTestId(
        "codex-remember-rule-offer",
        {},
        { timeout: 10_000 },
      ),
    ).toHaveTextContent("次の解析から「ミラ」を「ミラ・ホーク」に結びます");
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("project-a"));
  });
  it("旗を開くと、規則で結んだ提案に「規則で結んだ」と選び直しを出す（旗が閉じている間と、規則で結んでいない提案には出さない）", async () => {
    publish({ learnedRuleBound: true });
    const closed = render(<CodexEntityProposalReview />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("codex-rebind-rule")).not.toBeInTheDocument();
    closed.unmount();

    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    const open = render(<CodexEntityProposalReview />);
    expect(
      await screen.findByTestId(
        "codex-rebind-rule-badge",
        {},
        { timeout: 10_000 },
      ),
    ).toHaveTextContent("規則で結んだ");
    expect(screen.getByTestId("codex-rebind-rule-target")).toHaveTextContent(
      "ミラ・ホーク",
    );
    open.unmount();

    publish({ learnedRuleBound: false });
    render(<CodexEntityProposalReview />);
    await screen.findByTestId(
      "codex-remember-rule-offer",
      {},
      { timeout: 10_000 },
    );
    expect(screen.queryByTestId("codex-rebind-rule")).not.toBeInTheDocument();
  });

  it("覚えた後に読み直しが成功しても、選択は変わらず、確認画面の本体に結果の知らせが残る", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish();
    // 読み直しは、確認画面の store を Native の最新の版に差し替える（提案の ID は変わらない）。
    mocks.refresh.mockImplementation(async () => {
      const store = useCodexStructureExtractionStore.getState();
      const projection = store.projection!;
      store.setProjection({
        ...projection,
        proposals: [...projection.proposals],
      });
    });
    render(<CodexEntityProposalReview />);
    fireEvent.click(
      await screen.findByTestId(
        "codex-remember-rule-button",
        {},
        { timeout: 10_000 },
      ),
    );
    expect(
      await screen.findByTestId("codex-remember-rule-done"),
    ).toHaveTextContent("覚えました");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(useCodexStructureExtractionStore.getState().selectedProposalId).toBe(
      "p1",
    );
    expect(screen.getByTestId("codex-entity-name-input")).toHaveValue("ミラ");
  });

  it("読み直しに失敗すると、古い結び先を残さないよう画面の控えを捨てる（そのとき区画の知らせも画面ごと消える）", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish();
    mocks.refresh.mockRejectedValue(new Error("read failed"));
    render(<CodexEntityProposalReview />);
    fireEvent.click(
      await screen.findByTestId(
        "codex-remember-rule-button",
        {},
        { timeout: 10_000 },
      ),
    );
    await waitFor(() =>
      expect(useCodexStructureExtractionStore.getState().projection).toBeNull(),
    );
    // 当て直しは済んでいて、控えは残っていない（「もう一度反映する」は出ない）。
    expect(mocks.reapply).toHaveBeenCalledTimes(1);
    expect(useReapplyLedgerStore.getState().pending["project-a"]).toEqual([]);
    expect(
      screen.queryByTestId("codex-remember-rule-failed"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("codex-remember-rule-done"),
    ).not.toBeInTheDocument();
  });
});
