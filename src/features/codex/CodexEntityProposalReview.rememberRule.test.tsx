// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { CodexEntityProposalReview } from "./CodexEntityProposalReview";
import {
  useReapplyLedgerStore,
  workspaceKey,
} from "./identityCorrection/reapplyLedgerStore";
import { ruleRow } from "./identityCorrection/ruleRowFixture";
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
  ledgerAdd: vi.fn(async () => {}),
  ledgerRemove: vi.fn(async () => {}),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("./identityCorrection/pendingReapply", () => ({
  listPendingReapply: mocks.ledgerList,
  addPendingReapply: mocks.ledgerAdd,
  removePendingReapply: mocks.ledgerRemove,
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
    originSurface: surface,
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
    setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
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
    mocks.ledgerAdd.mockClear();
    mocks.ledgerRemove.mockClear();
    useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());
  });
  afterEach(() => {
    setCurrentWorkspaceIdentity(null);
    vi.unstubAllEnvs();
  });

  it("旗を閉じた却下済み提案は、規則を読まず覚える区画を出さない", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "false");
    await import("./identityCorrection/ProposalRuleSections");
    publish({ status: "rejected" });
    await act(async () => {
      render(<CodexEntityProposalReview />);
    });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(screen.queryByTestId("codex-remember-exclusion")).toBeNull();
  });

  it.each(["name", "alias"] as const)(
    "却下した表記が項目の %s と一致しても、覚えるを押した時だけ保存し再表示する",
    async (match) => {
      vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
      publish({ status: "rejected" });
      const store = useCodexStructureExtractionStore.getState();
      const projection = store.projection!;
      const catalog = projection.catalog!;
      store.setProjection({
        ...projection,
        catalog: {
          ...catalog,
          entities: catalog.entities.map((e) =>
            e.sourceKey === "entry-hawk"
              ? {
                  ...e,
                  ...(match === "name"
                    ? { name: "ミラ" }
                    : { aliases: ["ミラ"] }),
                }
              : e,
          ),
        },
      });
      mocks.create.mockImplementation(async () => {
        const rule = ruleRow({
          id: "negative-rev",
          kind: "cannot-link-surface",
          entry_id: "entry-hawk",
        });
        mocks.list.mockResolvedValue([rule]);
        return rule;
      });
      mocks.reapply.mockResolvedValueOnce({
        counts: { bound: 0, unbound: 2, restored: 0 },
      });
      render(<CodexEntityProposalReview />);
      const button = await screen.findByTestId(
        "codex-remember-exclusion-button",
      );
      // 内部の版 ID は画面に出さない（区画は却下した提案の詳細の中にある）。
      expect(
        screen.getByTestId("codex-remember-exclusion"),
      ).not.toHaveTextContent("rev-p1");
      expect(mocks.create).not.toHaveBeenCalled();
      fireEvent.click(button);
      fireEvent.click(button);
      expect(await screen.findByText(/に結ばないと覚えています/)).toBeVisible();
      expect(
        screen.queryByTestId("codex-remember-exclusion-button"),
      ).toBeNull();
      expect(mocks.create).toHaveBeenCalledExactlyOnceWith("project-a", {
        kind: "cannot-link-surface",
        scopeKind: "any",
        surfaceText: "ミラ",
        entryId: "entry-hawk",
      });
      expect(mocks.reapply).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        "negative-rev",
      );
      expect(
        await screen.findByText("確認待ち 2 件の結び先を外しました。"),
      ).toBeVisible();
    },
  );

  it.each(["any", "exact"] as const)(
    "押下時に現行の正の規則 (%s) があれば保存せず撤回を案内する",
    async (scope) => {
      vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
      publish({ status: "rejected" });
      render(<CodexEntityProposalReview />);
      const button = await screen.findByTestId(
        "codex-remember-exclusion-button",
      );
      mocks.list.mockResolvedValue([
        ruleRow({
          entry_id: "entry-hawk",
          scope_kind: scope,
          scope_scene_id: scope === "exact" ? "scene-1" : null,
        }),
      ]);
      fireEvent.click(button);
      expect(
        await screen.findByText(/この表記をこの項目に結ぶ規則があります/),
      ).toBeVisible();
      expect(
        screen.queryByTestId("codex-remember-exclusion-button"),
      ).toBeNull();
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  it("普通に拒否するだけでは規則を作らない", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish();
    render(<CodexEntityProposalReview />);
    await screen.findByTestId("codex-remember-rule-button");
    fireEvent.click(screen.getByRole("button", { name: "拒否" }));
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("読み直し直後に同じ負の規則が保存されても覚えている表示に戻る", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish({ status: "rejected" });
    mocks.create.mockImplementation(async () => {
      mocks.list.mockResolvedValue([
        ruleRow({ kind: "cannot-link-surface", entry_id: "entry-hawk" }),
      ]);
      throw new Error("IDENTITY_CORRECTION_CANNOT_LINK_SURFACE_DUPLICATE");
    });
    render(<CodexEntityProposalReview />);
    fireEvent.click(
      await screen.findByTestId("codex-remember-exclusion-button"),
    );
    expect(await screen.findByText(/に結ばないと覚えています/)).toBeVisible();
    expect(mocks.reapply).not.toHaveBeenCalled();
  });

  it("根拠・元の表記・版が無い、または取り込み済みの却下提案には覚える区画を出さない", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish({ status: "rejected" });
    render(<CodexEntityProposalReview />);
    await screen.findByTestId("codex-remember-exclusion-button");
    mocks.list.mockClear();
    for (const overrides of [
      { evidence: [] },
      { originSurface: undefined },
      { revisionId: undefined },
      {
        application: {
          revisionId: "rev-p1",
          appliedEntityId: "entry-hawk",
          appliedEntityKind: "codex.entry",
        },
      },
    ] satisfies Partial<CodexEntityReviewProposal>[]) {
      act(() => publish({ status: "rejected", ...overrides }));
      expect(
        screen.queryByTestId("codex-remember-exclusion-button"),
      ).toBeNull();
    }
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("負の規則を覚えた後の反映失敗は、開き直しても同じ版を再試行できる", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish({ status: "rejected" });
    const rule = ruleRow({
      id: "negative-rev",
      kind: "cannot-link-surface",
      entry_id: "entry-hawk",
    });
    mocks.create.mockImplementation(async () => {
      mocks.list.mockResolvedValue([rule]);
      return rule;
    });
    mocks.ledgerAdd.mockImplementationOnce(async () => {
      mocks.ledgerList.mockResolvedValue([{ id: rule.id, kind: "learn" }]);
    });
    mocks.reapply.mockRejectedValueOnce(new Error("busy"));
    const view = render(<CodexEntityProposalReview />);
    fireEvent.click(
      await screen.findByTestId("codex-remember-exclusion-button"),
    );
    await screen.findByTestId("codex-remember-rule-failed");
    view.unmount();
    useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());

    render(<CodexEntityProposalReview />);
    await screen.findByText(/に結ばないと覚えています/);
    fireEvent.click(
      await screen.findByRole("button", { name: "もう一度反映する" }),
    );
    await screen.findByTestId("codex-remember-rule-done");
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.reapply.mock.calls).toEqual([
      ["project-a", rule.id],
      ["project-a", rule.id],
    ]);
    expect(mocks.ledgerRemove).toHaveBeenCalledWith("project-a", rule.id);
  });

  it.each(["revision", "project", "status", "pair"] as const)(
    "規則を読み直している間に %s が変わった時は表示していた組を保存しない",
    async (change) => {
      vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
      publish({ status: "rejected" });
      render(<CodexEntityProposalReview />);
      const button = await screen.findByTestId(
        "codex-remember-exclusion-button",
      );
      let finishRead!: (rules: []) => void;
      mocks.list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      fireEvent.click(button);
      const store = useCodexStructureExtractionStore.getState();
      const projection = store.projection!;
      const proposal = projection.proposals[0]!;
      act(() =>
        store.setProjection({
          ...projection,
          projectId: change === "project" ? "project-b" : projection.projectId,
          proposals: [
            {
              ...proposal,
              ...(change === "revision" && { revisionId: "rev-p2" }),
              ...(change === "status" && { status: "unreviewed" }),
              ...(change === "pair" && { originSurface: "ミ" }),
            },
          ],
        }),
      );
      await act(async () => finishRead([]));
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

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

  it("読み直しに失敗すると、古い結び先を残さないよう画面の控えを捨て、覚えたことを画面の外で知らせる", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    mocks.toast.warning.mockClear();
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
    expect(
      useReapplyLedgerStore.getState().pending[
        workspaceKey("project-a", "/workspace-a")
      ],
    ).toEqual([]);
    expect(
      screen.queryByTestId("codex-remember-rule-failed"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("codex-remember-rule-done"),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.toast.warning).toHaveBeenCalledWith(
        "覚えました。ただし、確認画面の読み直しに失敗しました。",
      ),
    );
    expect(mocks.toast.warning).toHaveBeenCalledTimes(1);
  });

  it("読み直しを待つ間に別の作品の確認画面になっていたら、捨てず、知らせない", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    mocks.toast.warning.mockClear();
    publish();
    mocks.refresh.mockImplementation(async () => {
      const store = useCodexStructureExtractionStore.getState();
      store.setProjection({
        ...store.projection!,
        projectId: "project-b",
        runId: "run-b",
      });
      throw new Error("read failed");
    });
    render(<CodexEntityProposalReview />);
    fireEvent.click(
      await screen.findByTestId(
        "codex-remember-rule-button",
        {},
        { timeout: 10_000 },
      ),
    );
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        useReapplyLedgerStore.getState().busy[
          workspaceKey("project-a", "/workspace-a")
        ],
      ).toBeFalsy(),
    );
    expect(
      useCodexStructureExtractionStore.getState().projection?.projectId,
    ).toBe("project-b");
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("当て直しにも失敗した時は、覚えたという知らせを出さない", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    mocks.toast.warning.mockClear();
    publish();
    mocks.reapply.mockRejectedValue(new Error("reapply failed"));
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
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });
});
